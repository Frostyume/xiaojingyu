import test from 'node:test';
import assert from 'node:assert/strict';
import { openCenter } from './center-ui-harness.mjs';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';

function personaRoute(state) {
  return (method, path, body) => {
    if (path === '/api/mood/history?days=7') {
      return {
        status: 200,
        json: {
          ok: true,
          days: 7,
          current: { v: 0.35, a: 0.42, e: 0.68 },
          mode: 'happy',
          state: { label: '开心微醺', cause: state.moodCause || '和群友聊猫猫', setPoint: 0.15, valence: 0.35, arousal: 0.42 },
          summary: {
            current: { v: 0.35, a: 0.42, e: 0.68 },
            change24h: { v: 0.12 },
            span7dV: 0.48,
            causeCoverage: 0.75,
            modeCounts: { happy: 6, calm: 3 },
            recent: [{ at: Date.UTC(2026, 11, 16, 10, 0), label: '开心', cause: '收到猫图' }],
          },
          points: Array.from({ length: 60 }, (_, i) => ({ v: (i % 10) * 0.08 - 0.3, a: 0.4, e: 0.6 })),
        },
      };
    }
    if (path === '/api/status') {
      return {
        status: 200,
        json: {
          ok: true,
          role: state.currentRole,
          roleMode: state.roleMode,
          ownerQQ: '222000',
          allowGroups: ['111000'],
        },
      };
    }
    if (path === '/api/sessions') {
      if (state.emptySessions) return { status: 200, json: { ok: true, sessions: [] } };
      return {
        status: 200,
        json: {
          ok: true,
          sessions: [
            { key: 'group:111', name: '测试猫群' },
            { key: 'private:222', name: '主人私聊' },
          ],
        },
      };
    }
    if (path === '/api/roles') {
      return {
        status: 200,
        json: {
          ok: true,
          current: state.currentRole,
          roles: state.roles.map(r => r.name),
          summaries: state.roles,
          limits: { nameMax: 32, contentMaxBytes: 65536, injectMaxChars: state.injectMax },
        },
      };
    }
    if (path.startsWith('/api/roles/content?')) {
      const name = decodeURIComponent(path.split('name=')[1] || '');
      const found = state.roles.find(r => r.name === name);
      if (!found) return { status: 404, json: { ok: false, error: '不存在' } };
      return {
        status: 200,
        json: {
          ok: true,
          name,
          content: found.content,
          chars: found.content.length,
          bytes: found.content.length,
          warnings: found.warnings || [],
        },
      };
    }
    if (path === '/api/role-mode' && method === 'POST') {
      state.roleMode = body.mode === 'silent' ? 'silent' : 'active';
      return { status: 200, json: { ok: true, roleMode: state.roleMode } };
    }
    if (path === '/api/role' && method === 'POST') {
      state.currentRole = body.role || null;
      return { status: 200, json: { ok: true, role: state.currentRole } };
    }
    if (path === '/api/roles/create' && method === 'POST') {
      state.roles.push({
        name: body.name,
        content: body.content,
        chars: body.content.length,
        bytes: body.content.length,
        excerpt: body.content.slice(0, 20),
        truncated: false,
        charsV1: body.content.length,
        charsV2: body.content.length,
        injectedV1: body.content.length,
        injectedV2: body.content.length,
        hasModeTags: false,
      });
      return { status: 200, json: { ok: true, role: body.name, warnings: ['新建提示词检查通过'] } };
    }
    if (path === '/api/roles/rename' && method === 'POST') {
      const target = state.roles.find(r => r.name === body.from);
      if (!target) return { status: 404, json: { ok: false, error: '不存在' } };
      target.name = body.to;
      if (state.currentRole === body.from) state.currentRole = body.to;
      return { status: 200, json: { ok: true, role: body.to, renamed: true } };
    }
    if (path === '/api/roles/update' && method === 'POST') {
      const target = state.roles.find(r => r.name === body.name);
      if (!target) return { status: 404, json: { ok: false, error: '不存在' } };
      target.content = body.content;
      target.chars = body.content.length;
      return { status: 200, json: { ok: true, role: body.name, chars: body.content.length, warnings: ['服务端检查提示'] } };
    }
    if (path === '/api/roles/delete' && method === 'POST') {
      const clearedCurrent = state.currentRole === body.name;
      state.roles = state.roles.filter(r => r.name !== body.name);
      if (clearedCurrent) state.currentRole = null;
      return { status: 200, json: { ok: true, deleted: body.name, clearedCurrent } };
    }
    if (path === '/api/roles/limit' && method === 'POST') {
      state.injectMax = body.maxInjectChars;
      return { status: 200, json: { ok: true, maxInjectChars: state.injectMax } };
    }
    if (path.startsWith('/api/preset/sim-prompt?')) {
      return {
        status: 200,
        json: {
          ok: true,
          content: state.simContent,
          chars: state.simContent.length,
          bytes: state.simContent.length,
          warnings: ['仿真预设告警示例'],
          status: { label: '群聊剧场', installed: true },
        },
      };
    }
    if (path === '/api/preset/sim-prompt' && method === 'POST') {
      if (body.content === state.simContent) {
        return { status: 200, json: { ok: true, unchanged: true, synced: true, requiresRestart: false, status: { label: '群聊剧场' } } };
      }
      state.simContent = body.content;
      return { status: 200, json: { ok: true, synced: true, requiresRestart: true, warnings: [], status: { label: '群聊剧场' } } };
    }
    if (path === '/api/preset/sim-prompt/restore' && method === 'POST') {
      state.simContent = '已还原的仿真提示词内容';
      return { status: 200, json: { ok: true, restoredFrom: 'qq-chat-v2.bak.yaml', requiresRestart: true } };
    }
    if (path.startsWith('/api/relationships?')) {
      return {
        status: 200,
        json: {
          ok: true,
          rows: [
            { userId: '1001', displayName: '小橘', stage: 3, stageLabel: '熟人', bond: 72, interactionCount: 15 },
          ],
        },
      };
    }
    if (path.startsWith('/api/simulation/person-dossiers?')) {
      const people = Array.from({ length: 14 }, (_, i) => ({
        personId: 'person:test-alpha-' + String(i + 1).padStart(4, '0'),
        name: i === 0 ? '小橘' : '群友' + (i + 1),
        stageLabel: i === 0 ? '很熟的朋友' : '路人',
        lastInteraction: Date.UTC(2026, 11, 16, 12, i),
      }));
      return { status: 200, json: { ok: true, people } };
    }
    if (path.startsWith('/api/simulation/person-dossier?')) {
      return { status: 200, json: { ok: true, dossier: state.dossier } };
    }
    if (path === '/api/simulation/person-dossier' && method === 'POST') {
      if (body.action === 'clear') {
        state.dossier.impression = { summary: '', visibility: 'group', source: 'owner', cleared: true, provenance: 'owner', updatedAt: Date.now() };
      } else if (body.impression) {
        state.dossier.impression = {
          ...state.dossier.impression,
          summary: body.impression.summary,
          visibility: body.impression.visibility,
          source: 'owner',
          cleared: false,
          provenance: 'owner',
          updatedAt: Date.now(),
        };
      }
      if (body.ownerNote !== undefined) state.dossier.ownerNote = body.ownerNote;
      return { status: 200, json: { ok: true, dossier: state.dossier } };
    }
    return undefined;
  };
}

function makeState() {
  return {
    currentRole: '猫娘',
    roleMode: 'active',
    injectMax: 10000,
    simContent: '初始仿真提示词',
    roles: [
      {
        name: '猫娘',
        content: '活泼可爱的小猫娘',
        chars: 9,
        bytes: 27,
        excerpt: '活泼可爱的小猫娘',
        truncated: false,
        charsV1: 9,
        charsV2: 9,
        injectedV1: 9,
        injectedV2: 9,
        hasModeTags: false,
      },
      {
        name: '学姐',
        content: '温柔耐心的学姐',
        chars: 12000,
        bytes: 36000,
        excerpt: '温柔耐心的学姐',
        truncated: true,
        charsV1: 11000,
        charsV2: 12000,
        injectedV1: 10000,
        injectedV2: 10000,
        hasModeTags: true,
      },
    ],
    dossier: {
      identity: {
        currentAddress: '橘哥',
        qq: ['1001'],
        aliases: [{ name: '小橘', sourceLabel: '群名片', firstSeen: Date.UTC(2026, 10, 1), lastSeen: Date.UTC(2026, 11, 15) }],
        sharedGroups: ['group:111'],
        firstMet: Date.UTC(2026, 10, 1),
        lastInteraction: Date.UTC(2026, 11, 16),
      },
      relationship: {
        stageLabel: '很熟的朋友',
        axes: { affection: 78, trust: 82, familiarity: 65, rapport: 70 },
        recentChange: { reason: '一起熬夜打游戏', at: Date.UTC(2026, 11, 15) },
        openItems: [{ summary: '借的漫画还没还', at: Date.UTC(2026, 11, 14) }],
      },
      impression: {
        summary: '热心肠但偶尔熬夜',
        visibility: 'owner',
        source: 'derived',
        cleared: false,
        provenance: 'observed',
        confidence: 0.85,
        updatedAt: Date.UTC(2026, 11, 15),
        facets: { personality: { text: '直率热心', provenance: 'observed', confidence: 0.8 } },
      },
      memories: {
        mode: 'subject_person_id',
        total: 3,
        topics: ['猫', '熬夜'],
        recent: [{ topic: '猫', fact: '养了一只三花猫', provenance: 'observed', at: Date.UTC(2026, 11, 10) }],
      },
      experiences: [{ topic: '游戏', summary: '周末联机通关', at: Date.UTC(2026, 11, 12) }],
      boundaries: [{ text: '不喜欢被催稿', provenance: 'observed', confidence: 0.9 }],
      preferences: [{ text: '喜欢冰美式' }],
      style: [{ text: '叫他橘哥' }],
      ownerNote: '老朋友',
    },
  };
}

test('persona: header, mood polyline, role editor, save-as copy, delete safety, warnings, and draft persistence', async t => {
  const state = makeState();
  const ui = await openCenter(t, { route: personaRoute(state) });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('人格与角色');

  // P1 header + silent mode
  const headPanel = page.locator('.wh-panel', { hasText: '人格与角色' }).first();
  assert.match(await headPanel.innerText(), /当前人格：猫娘 ｜ 状态：正常/);
  assert.match(await headPanel.innerText(), /静默时群友消息不投递 agent，仅管理员可对话。/);

  // B6 mood panel
  const moodPanel = page.locator('.wh-panel', { hasText: '心情曲线（mood v3）' });
  const moodText = await moodPanel.innerText();
  for (const part of ['开心微醺', 'valence 0.35 / arousal 0.42 / energy 0.68', '原因：和群友聊猫猫', '设定点 0.15', '24h Δv 0.12', '7d 跨度 0.48', '有原因变化 75%', '模式：happy 6 · calm 3', '最近变化：']) {
    assert.ok(moodText.includes(part), part);
  }
  const polyPoints = await moodPanel.locator('svg polyline').getAttribute('points');
  assert.equal(polyPoints.trim().split(/\s+/).length, 48);

  // P2 role cards & badges
  const rolePanel = page.locator('.wh-panel', { hasText: '人格管理' });
  const roleText = await rolePanel.innerText();
  for (const part of ['启用中', '超出上限', '分代内容', '按模式注入：当前 10000 / 旧版 10000 字符', '共 2 个 · 点卡片载入编辑，点「启用」切换']) {
    assert.ok(roleText.includes(part), part);
  }

  // P4 name input does NOT default to active role; deleting with empty name is blocked safely
  const nameInput = rolePanel.getByLabel('人格名（中文 / 字母 / 数字 / 横线）');
  const contentInput = rolePanel.getByLabel('人格提示词（Markdown）');
  assert.equal(await nameInput.inputValue(), '');
  await rolePanel.getByRole('button', { name: '删除人格' }).click();
  await rolePanel.getByText('请先选择或填写要删除的人格名').waitFor();
  assert.ok(!ui.calls.some(c => c.path === '/api/roles/delete'));

  // P10 unsaved draft preserved when toggling silent mode or refreshing mood
  await nameInput.fill('草稿人格');
  await contentInput.fill('这里写 [SILENT] 空格分隔 测试警告');
  await rolePanel.getByText(/含旧版仿真专用指令/).waitFor();
  await headPanel.getByRole('button', { name: '开启静默' }).click();
  await ui.waitForCall(c => c.path === '/api/role-mode' && c.body.mode === 'silent');
  assert.match(await headPanel.innerText(), /当前人格：猫娘 ｜ 状态：静默/);
  assert.equal(await nameInput.inputValue(), '草稿人格');
  assert.equal(await contentInput.inputValue(), '这里写 [SILENT] 空格分隔 测试警告');

  state.moodCause = '刚喝了冰拿铁';
  await moodPanel.getByRole('button', { name: '刷新心情曲线' }).click();
  await moodPanel.getByText(/刚喝了冰拿铁/).waitFor();
  assert.equal(await contentInput.inputValue(), '这里写 [SILENT] 空格分隔 测试警告');

  // P3 load role -> edit mode, rename + update with trim
  await rolePanel.locator('.wh-pe-role-card', { hasText: '猫娘' }).click();
  await rolePanel.getByText('已载入「猫娘」（8 字符）').waitFor();
  assert.equal(await nameInput.inputValue(), '猫娘');
  await nameInput.fill('甜心猫娘');
  await contentInput.fill('  新的猫娘内容  ');
  await rolePanel.getByRole('button', { name: '保存修改' }).click();
  const renameCall = await ui.waitForCall(c => c.path === '/api/roles/rename');
  assert.deepEqual(renameCall.body, { from: '猫娘', to: '甜心猫娘' });
  const updateCall = await ui.waitForCall(c => c.path === '/api/roles/update');
  assert.deepEqual(updateCall.body, { name: '甜心猫娘', content: '新的猫娘内容' });
  await rolePanel.getByText('✅ 已保存「甜心猫娘」').waitFor();

  // B1 另存为副本 uses /api/roles/create (NOT rename)
  await rolePanel.getByRole('button', { name: '另存为副本' }).click();
  const dupInput = rolePanel.getByLabel('把当前内容另存为新的人格，名称：');
  assert.equal(await dupInput.inputValue(), '甜心猫娘-副本');
  await dupInput.fill('甜心猫娘-二号');
  await rolePanel.getByRole('button', { name: '确认另存' }).click();
  const createCall = await ui.waitForCall(c => c.path === '/api/roles/create');
  assert.deepEqual(createCall.body, { name: '甜心猫娘-二号', content: '新的猫娘内容' });
  await rolePanel.getByText('✅ 已另存为「甜心猫娘-二号」').waitFor();
  assert.equal(await nameInput.inputValue(), '甜心猫娘-二号');

  // P4 delete confirm wording + clearedCurrent message
  await rolePanel.locator('.wh-pe-role-card', { hasText: '甜心猫娘' }).first().click();
  await rolePanel.getByRole('button', { name: '删除人格' }).click();
  await rolePanel.getByText('确定删除人格「甜心猫娘」？该操作不可撤销（roles/甜心猫娘.md）。').waitFor();
  await rolePanel.getByRole('button', { name: '确认执行' }).click();
  await ui.waitForCall(c => c.path === '/api/roles/delete' && c.body.name === '甜心猫娘');
  await rolePanel.getByText('已删除「甜心猫娘」，并清除了当前启用的人格').waitFor();
  assert.equal(await nameInput.inputValue(), '');

  // P6 inject limit validation
  const limitInput = rolePanel.getByLabel('注入上限（字符）');
  await limitInput.fill('500');
  await rolePanel.getByRole('button', { name: '保存上限' }).click();
  await rolePanel.getByText('请输入 1000~20000 之间的整数').waitFor();
  await limitInput.fill('12000');
  await rolePanel.getByRole('button', { name: '保存上限' }).click();
  await ui.waitForCall(c => c.path === '/api/roles/limit' && c.body.maxInjectChars === 12000);
  await rolePanel.getByText('✅ 已设为 12000 字符，下一条消息生效').waitFor();

  assert.deepEqual(ui.errors, []);
});

test('persona: sim-prompt edit/cancel/save-confirm/restore-confirm', async t => {
  const state = makeState();
  const ui = await openCenter(t, { route: personaRoute(state) });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('人格与角色');

  const simPanel = page.locator('.wh-panel', { hasText: '仿真提示词（预设内置）' }).last();
  const simArea = simPanel.getByLabel('提示词内容');
  assert.equal(await simArea.evaluate(el => el.readOnly), true);
  assert.equal(await simPanel.getByRole('button', { name: '保存并同步到 DSH' }).isDisabled(), true);
  assert.equal(await simPanel.getByRole('button', { name: '取消编辑' }).isDisabled(), true);
  assert.match(await simPanel.innerText(), /群聊剧场 · 7 字符 · 已同步到 DSH/);
  assert.match(await simPanel.innerText(), /⚠️ 仿真预设告警示例/);

  // Enter edit mode & cancel
  await simPanel.getByRole('button', { name: '编辑', exact: true }).click();
  await simPanel.getByText(/编辑中：改完点「保存并同步到 DSH」/).waitFor();
  assert.equal(await simArea.evaluate(el => el.readOnly), false);
  await simArea.fill('临时修改');
  await simPanel.getByRole('button', { name: '取消编辑' }).click();
  assert.equal(await simArea.inputValue(), '初始仿真提示词');
  await simPanel.getByText('已放弃修改').waitFor();

  // Save with confirm
  await simPanel.getByRole('button', { name: '编辑', exact: true }).click();
  await simArea.fill('更新后的仿真提示词');
  await simPanel.getByRole('button', { name: '保存并同步到 DSH' }).click();
  await simPanel.getByText('保存会改写该代预设的源文件并同步到 DSH 的 preset 目录（新会话生效，进行中的会话需重置或重启 DSH）。确定继续？').waitFor();
  await simPanel.getByRole('button', { name: '确认执行' }).click();
  const saveCall = await ui.waitForCall(c => c.path === '/api/preset/sim-prompt' && c.method === 'POST');
  assert.deepEqual(saveCall.body, { preset: 'qq-chat-v2', content: '更新后的仿真提示词' });
  await simPanel.getByText('✅ 已保存并同步到 DSH；重启 DSH 后生效').waitFor();
  assert.match(await simPanel.innerText(), /已保存，待重启 DSH/);

  // Restore with confirm
  await simPanel.getByRole('button', { name: '还原上次备份' }).click();
  await simPanel.getByText('还原到该代预设上一次保存前的备份？当前改动会丢失（原文件会先自动备份）。').waitFor();
  await simPanel.getByRole('button', { name: '确认执行' }).click();
  await ui.waitForCall(c => c.path === '/api/preset/sim-prompt/restore');
  await simPanel.getByText('✅ 已还原（qq-chat-v2.bak.yaml）；重启 DSH 后生效').waitFor();
  assert.equal(await simArea.inputValue(), '已还原的仿真提示词内容');

  assert.deepEqual(ui.errors, []);
});

test('persona: person dossier object impression, relationship axes, SVG graph, full card, and session fallback', async t => {
  const state = makeState();
  state.emptySessions = true;
  const ui = await openCenter(t, { route: personaRoute(state) });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('人格与角色');

  const dossierPanel = page.locator('.wh-panel', { hasText: '人物档案' });
  // Fallback options from /api/status
  const options = await dossierPanel.getByLabel('会话').locator('option').allInnerTexts();
  assert.deepEqual(options, ['主人私聊', '群 111000']);

  // SVG relationship graph + full 14 people (not capped at 12)
  await dossierPanel.locator('svg[aria-label="关系图谱"]').waitFor();
  assert.equal(await dossierPanel.locator('.wh-pe-person').count(), 14);

  // Full dossier card sections
  const text = await dossierPanel.innerText();
  for (const expected of ['橘哥', '群名片', '好感78 · 信任82 · 熟悉65 · 默契70', '一起熬夜打游戏', '借的漫画还没还', '热心肠但偶尔熬夜', '观察到 · 置信度 0.85', '直率热心', '养了一只三花猫', '周末联机通关', '不喜欢被催稿', '喜欢冰美式', '叫他橘哥', '老朋友']) {
    assert.ok(text.includes(expected), expected);
  }

  // B5 editor rules: derived impression -> empty textarea + derived placeholder, visibility='owner' (仅主人), relationship.axes meters
  const impInput = dossierPanel.getByLabel('印象摘要（≤120 字）');
  const visSelect = dossierPanel.getByLabel('可见范围');
  const noteInput = dossierPanel.getByLabel('主人备注（仅主人私聊/控制台）');
  assert.equal(await impInput.inputValue(), '');
  assert.equal(await impInput.getAttribute('placeholder'), '当前是自动归纳，可改写成你确认过的版本');
  assert.equal(await impInput.getAttribute('maxlength'), '120');
  assert.equal(await noteInput.getAttribute('maxlength'), '300');
  assert.equal(await visSelect.inputValue(), 'owner');
  assert.deepEqual(await visSelect.locator('option').allInnerTexts(), ['群聊可见', '仅主人', '公开']);
  assert.ok(text.includes('好感') && text.includes('78'));

  // Save impression, save note, clear impression
  await impInput.fill('确认过的印象');
  await visSelect.selectOption('public');
  await dossierPanel.getByRole('button', { name: '保存印象' }).click();
  const impSave = await ui.waitForCall(c => c.path === '/api/simulation/person-dossier' && c.method === 'POST' && Boolean(c.body.impression));
  assert.deepEqual(impSave.body, {
    key: 'private:222000',
    personId: 'person:test-alpha-0001',
    action: 'update',
    impression: { summary: '确认过的印象', visibility: 'public' },
  });
  await dossierPanel.getByText('印象已保存。').waitFor();
  assert.equal(await impInput.inputValue(), '确认过的印象');

  await noteInput.fill('更新后的备注');
  await dossierPanel.getByRole('button', { name: '保存备注' }).click();
  await dossierPanel.getByText('备注已保存。').waitFor();

  await dossierPanel.getByRole('button', { name: '清空印象' }).click();
  await dossierPanel.getByRole('button', { name: '确认执行' }).click();
  await dossierPanel.getByText('印象已清空。').waitFor();
  assert.equal(await impInput.inputValue(), '');

  assert.deepEqual(ui.errors, []);
});
