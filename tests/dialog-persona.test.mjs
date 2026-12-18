import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { selectRoleText, LEGACY_ROLE_LINE_RE } from '../services/persona/role-card.js';

// Evaluate the entry point's binding and helper without booting the bridge,
// opening real role files, enabling a model or changing any mode's access.
const source = readFileSync(new URL('../app/whale.js', import.meta.url), 'utf8');
const helper = ['roleHintForMode', 'currentRoleHint', 'isCjkLikeChar', 'convertExampleSpacesToComma',
  'currentSimulationRoleHint'].map(name => {
  const start = source.indexOf('  function ' + name + '(');
  const end = source.indexOf('\n  }', start);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end + 4);
}).join('\n');
const binding = source.match(/^    ownerCommitments = (bindOwnerCommitments\(\{[\s\S]*?^    \}\));/m)?.[1];
assert.ok(helper && binding, 'expected the bridge persona binding and role selector');
const card = [
  '# 共同段', '保留这一句',
  '## 表达 [legacy]', '旧版表达',
  '## 表达 [simulation]', '仿真表达',
].join('\n');

function capturePersona(raw = card) {
  const context = {
    currentMode: 'chat', currentRoleName: () => '样本鲸', roleRawContent: () => raw,
    roleInjectMaxChars: 1200, selectRoleText, LEGACY_ROLE_LINE_RE,
    bindOwnerCommitments: options => options.persona,
    process: { env: {} }, STATE_DIR: '', cfg: {}, db: null, jobQueue: null, outbox: null,
    readPagePreview: null, projectPaperPolicy: null, buildAccess: null,
    nightQuietConfig: () => ({}), reminderQuietDeferMs: null,
    notificationSource: () => assert.fail('reading the persona must not query private notification settings'),
    configWriter: null, resyncFeatureSchedules: null,
  };
  const persona = runInNewContext(helper + '\n' + binding, context);
  return mode => {
    context.currentMode = mode;
    return persona();
  };
}

for (const mode of ['chat', 'closed-agent', 'reserved', 'simulation']) {
  test('dialog persona: live bridge callback selects only the applicable section in ' + mode, () => {
    const persona = capturePersona();
    const expected = mode === 'simulation' ? '仿真表达' : '旧版表达';
    assert.equal(persona(mode), '样本鲸\n# 共同段\n保留这一句\n## 表达\n' + expected);
  });
}

test('dialog persona: the desktop uses the same example and legacy-line handling as QQ simulation', () => {
  const persona = capturePersona('# 角色\n无须回复时输出 [SILENT]\n## 回复示例\n今天 早安');
  const hint = persona('simulation');
  assert.doesNotMatch(hint, /SILENT/);
  assert.match(hint, /今天，早安/);
});

import { whaleCore, whalePersona } from '../integrations/dsh/whale-workspace/lib/whale-persona.js';
test('shared persona separates private style from tool authority', () => {
  const normal = whalePersona({ channel: 'desktop', persona: 'PRIVATE' });
  assert.ok(normal.includes(whaleCore));
  assert.doesNotMatch(normal, /PRIVATE|qq_send|whale_time/);
  const paired = whalePersona({ channel: 'paired', persona: '回答偏好：分步说明', tools: ['whale_time'] });
  assert.ok(paired.includes(whaleCore));
  assert.match(paired, /分步说明/);
  assert.match(paired, /whale_time/);
  assert.doesNotMatch(paired, /whale_search|whale_read_page|开启本轮联网/);
  const next = whalePersona({ channel: 'paired', persona: '回答偏好：分步说明', continued: true });
  assert.ok(next.includes(whaleCore));
  assert.match(next, /分步说明/);
  assert.match(next, /本机时区/);
  assert.doesNotMatch(next, /whale_time|whale_search|搜索摘要|开启本轮联网/);
});
