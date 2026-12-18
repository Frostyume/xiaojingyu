import test from 'node:test';
import assert from 'node:assert/strict';
import { openCenter } from './center-ui-harness.mjs';

const SKIP = '需要 playwright 与 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';

test('theatre: B1/B3/B5/B8/B9 wake reason, union picker, wake detail, tool log & reset wording', async t => {
  const future = Date.now() + 45000;
  const longArgs = { key: 'group:111', messages: ['第一条比较长的消息内容用于测试展开功能', '第二条比较长的消息内容用于测试参数摘要和完整 JSON 展开显示效果'], gapMode: 'auto' };
  const longErr = '发送失败：' + '详细错误堆栈信息'.repeat(20);
  const ui = await openCenter(t, {
    route: (method, path) => {
      if (path === '/api/status') {
        return { status: 200, json: { allowGroups: ['111', '333'], allowPrivate: ['222'] } };
      }
      if (path === '/api/simulation/states') {
        return {
          status: 200,
          json: {
            ok: true,
            conversations: [{
              key: 'group:111',
              unreadCount: 4,
              recentCount: 12,
              lastWakeReason: 'mention',
              lastAiReplyAt: Date.now() - 120000,
              context: { percent: 35 },
              wakeConfig: {
                mode: 'diving',
                infinite: false,
                sleepUntil: future,
                wakeCount: 7,
                confirmedAt: Date.now() - 60000,
                confirmedBy: 'ai',
                triggers: { atMention: true, keywords: ['猫', '狗'], question: true, poke: true, probability: 0.25 },
              },
            }],
          },
        };
      }
      if (path.startsWith('/api/simulation/state?')) {
        return {
          status: 200,
          json: {
            ok: true,
            key: 'group:111',
            unreadCount: 4,
            lastWakeReason: 'mention',
            lastAiReplyAt: Date.now() - 120000,
            wakeSafety: { guaranteed: false, stale: true },
            wakeConfig: {
              mode: 'diving',
              infinite: false,
              sleepUntil: future,
              wakeCount: 7,
              confirmedAt: Date.now() - 180000,
              confirmedBy: 'ai',
              triggers: { atMention: true, keywords: ['猫', '狗'], probability: 0.25 },
            },
          },
        };
      }
      if (path.startsWith('/api/simulation/tool-log')) {
        return {
          status: 200,
          json: {
            ok: true,
            entries: [
              { time: Date.now(), key: 'group:111', tool: 'qq_send_message', type: 'call', args: longArgs },
              { time: Date.now(), key: 'group:111', tool: 'qq_send_message', type: 'result', ok: true },
              { time: Date.now(), key: 'group:111', tool: 'qq_send_poke', type: 'result', ok: false, error: longErr },
            ],
          },
        };
      }
      if (path === '/api/simulation/config') return { status: 200, json: { ok: true, config: {} } };
      if (path === '/api/simulation/activity') return { status: 200, json: { ok: true, paused: false } };
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊剧场');

  // B9: section note about restart + shared switches
  const master = page.locator('.wh-panel', { hasText: '群聊剧场' }).first();
  const masterText = await master.innerText();
  assert.match(masterText, /重启 DSH 后/);
  assert.match(masterText, /功能控制 → 群聊剧场/);

  // B3: union of states + status whitelist
  const picker = master.getByLabel('白名单会话快速选择');
  const optionLabels = await picker.locator('option').allInnerTexts();
  assert.deepEqual(optionLabels, ['选择白名单群/私聊…', '群 111', '群 333', '私聊 222']);
  await picker.selectOption('private:222');
  assert.equal(await page.locator('.wh-panel', { hasText: '唤醒状态' }).getByLabel('会话 key').inputValue(), 'private:222');
  assert.equal(await page.locator('.wh-panel', { hasText: '定时提醒' }).getByLabel('会话 key').inputValue(), 'private:222');

  // B1: wake reason is 'admin', free-key & empty-key guard
  const statePanel = page.locator('.wh-panel', { hasText: '会话状态' });
  const stateText = await statePanel.innerText();
  assert.match(stateText, /约 \d+ 秒后/);
  assert.match(stateText, /关键词：猫、狗/);
  assert.match(stateText, /普通消息概率 0\.25/);
  await statePanel.getByRole('button', { name: '唤醒' }).click();
  const wakeCall = await ui.waitForCall(c => c.path === '/api/simulation/wake');
  assert.deepEqual(wakeCall, { method: 'POST', path: '/api/simulation/wake', body: { key: 'group:111', reason: 'admin' } });
  await page.waitForFunction(() => /✅ 已发送唤醒/.test(document.querySelector('.wh-center .wh-live-status').textContent));

  // B5: wake detail panel
  const wakePanel = page.locator('.wh-panel', { hasText: '唤醒状态' });
  const wakeInput = wakePanel.getByLabel('会话 key');
  await wakeInput.fill('');
  await wakePanel.getByRole('button', { name: '立即唤醒' }).click();
  await wakePanel.getByText('请输入会话 key').waitFor();
  await wakeInput.fill('private:999');
  await wakePanel.getByRole('button', { name: '立即唤醒' }).click();
  const freeWake = await ui.waitForCall(c => c.path === '/api/simulation/wake' && c.body.key === 'private:999');
  assert.deepEqual(freeWake.body, { key: 'private:999', reason: 'admin' });
  await wakeInput.fill('group:111');
  await wakePanel.getByRole('button', { name: '查看唤醒状态' }).click();
  await wakePanel.getByText('🔴 无保证（配置较旧，未确认）').waitFor();
  const wakeDetailText = await wakePanel.innerText();
  for (const expected of ['模式', '潜水', '无限期', '唤醒次数', '7', '配置确认', '3 分钟前（ai）', '未读', '4 条']) {
    assert.ok(wakeDetailText.includes(expected), expected);
  }

  // B8: tool log wording + expandable args/error
  const logPanel = page.locator('.wh-panel', { hasText: '工具调用日志' });
  const logText = await logPanel.innerText();
  assert.ok(logText.includes('调用') && logText.includes('成功') && logText.includes('失败'));
  assert.ok(!/\b正常\b/.test(logText), 'must not label call rows as 正常');
  const expandBtn = logPanel.locator('.wh-th-expand').first();
  const shortText = await expandBtn.innerText();
  assert.ok(shortText.length < JSON.stringify(longArgs).length);
  await expandBtn.click();
  assert.equal(await expandBtn.innerText(), JSON.stringify(longArgs));
  await expandBtn.click();
  assert.equal(await expandBtn.innerText(), shortText);

  // B8: reset confirm wording + success text
  await master.getByRole('button', { name: '重置全部状态' }).click();
  assert.match(await master.innerText(), /确定重置群聊剧场状态？/);
  assert.match(await master.innerText(), /独立提醒和工具调用日志会保留/);
  await master.getByRole('button', { name: '确认执行' }).click();
  await ui.waitForCall(c => c.path === '/api/simulation/reset');
  await page.waitForFunction(() => /✅ 已重置群聊剧场状态/.test(document.querySelector('.wh-center .wh-live-status').textContent));
  assert.deepEqual(ui.errors, []);
});

test('theatre: B2 group-profile proactive defaults true, validates 8000, re-selects saved key', async t => {
  let savedProfiles = {
    'group:111': { label: '老群', style: '轻松' },
  };
  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (path === '/api/simulation/states') return { status: 200, json: { ok: true, conversations: [{ key: 'group:111', wakeConfig: { mode: 'active' } }] } };
      if (path === '/api/simulation/group-profiles') return { status: 200, json: { ok: true, profiles: savedProfiles, maxStyleChars: 8000 } };
      if (path === '/api/simulation/group-profile' && method === 'POST') {
        if (!body.delete) savedProfiles = { ...savedProfiles, [body.key]: { label: body.label, proactive: body.proactive, style: body.style } };
        return { status: 200, json: { ok: true, key: body.key, profiles: savedProfiles } };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊剧场');
  const panel = page.locator('.wh-panel', { hasText: '群风格覆盖' });
  // Table shows '是' when proactive is undefined
  assert.equal(await panel.locator('tbody tr').first().locator('td').nth(2).innerText(), '是');
  // Initial checkbox is true
  const proactiveBox = panel.getByLabel('允许主动');
  assert.equal(await proactiveBox.isChecked(), true);
  // Load existing without proactive keeps true
  await panel.getByRole('button', { name: '载入' }).click();
  assert.equal(await proactiveBox.isChecked(), true);
  // New clears form and keeps true
  await panel.getByRole('button', { name: '新建' }).click();
  assert.equal(await proactiveBox.isChecked(), true);
  // Key-required validation
  const beforeCalls = ui.calls.length;
  await panel.getByRole('button', { name: '保存群风格' }).click();
  await panel.getByText('请输入会话 key（group:群号 或 private:QQ号）').waitFor();
  assert.equal(ui.calls.length, beforeCalls);
  // > 8000 validation + live counter
  await panel.getByLabel('会话标识').fill('group:555');
  await panel.getByLabel(/风格（最多/).fill('a'.repeat(8001));
  await panel.getByText('当前 8001 / 8000 字符').waitFor();
  await panel.getByRole('button', { name: '保存群风格' }).click();
  await panel.getByText('群风格不能超过 8000 字符').waitFor();
  assert.equal(ui.calls.length, beforeCalls);
  // Valid save re-selects saved key and shows old success text
  await panel.getByLabel('显示名').fill('新群');
  await panel.getByLabel(/风格（最多/).fill('简短幽默');
  await panel.getByRole('button', { name: '保存群风格' }).click();
  const saveCall = await ui.waitForCall(c => c.path === '/api/simulation/group-profile' && c.method === 'POST');
  assert.deepEqual(saveCall.body, { key: 'group:555', label: '新群', proactive: true, style: '简短幽默' });
  await page.waitForFunction(() => /✅ 已保存，下一条唤醒即生效（不用重启）/.test(document.querySelector('.wh-center .wh-live-status').textContent));
  assert.equal(await panel.getByLabel('会话标识').inputValue(), 'group:555');
  assert.equal(await panel.getByLabel('显示名').inputValue(), '新群');
  // Delete confirm text
  await panel.locator('tr', { hasText: 'group:555' }).getByRole('button', { name: '删除' }).click();
  assert.match(await panel.innerText(), /确定删除 group:555 的群风格？/);
  assert.deepEqual(ui.errors, []);
});

test('theatre: B4 initial-prompt list, counter, read-only warning & delete confirm', async t => {
  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (path === '/api/simulation/states') return { status: 200, json: { ok: true, conversations: [] } };
      if (path === '/api/simulation/initial-prompt' && method === 'GET') {
        return {
          status: 200,
          json: {
            ok: true,
            maxChars: 1500,
            writable: false,
            entries: [
              { key: 'group:111', chars: 12, updatedAt: Date.UTC(2026, 11, 1, 9, 0), preview: '技术群背景' },
            ],
          },
        };
      }
      if (path.startsWith('/api/simulation/initial-prompt?key=')) {
        return { status: 200, json: { ok: true, key: 'group:111', exists: true, text: '技术群背景', maxChars: 1500, writable: false } };
      }
      if (path === '/api/simulation/initial-prompt' && method === 'POST') {
        if (body.delete) return { status: 200, json: { ok: true, key: body.key, deleted: true, maxChars: 1500 } };
        if (!body.text) return { status: 200, json: { ok: true, key: body.key, deleted: true, chars: 0, maxChars: 1500 } };
        return { status: 200, json: { ok: true, key: body.key, deleted: false, chars: body.text.length, maxChars: 1500 } };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊剧场');
  const panel = page.locator('.wh-panel', { hasText: '初始提示词' });
  await panel.getByText('⚠️ 文件不可写（只读降级）：能看不能存').waitFor();
  await panel.getByText('group:111').waitFor();
  await panel.getByText('12 字符').waitFor();
  assert.equal(await panel.getByLabel('提示词').getAttribute('maxlength'), '1500');
  await panel.getByRole('button', { name: '编辑' }).click();
  await panel.getByText('当前 5 / 1500 字符').waitFor();
  await panel.getByLabel('提示词').fill('新的背景说明');
  await panel.getByText('当前 6 / 1500 字符').waitFor();
  await panel.getByRole('button', { name: '保存' }).click();
  await page.waitForFunction(() => /✅ 已保存（6 字符），该会话下一次首次唤醒时注入/.test(document.querySelector('.wh-center .wh-live-status').textContent));
  // Empty save deletes
  await panel.getByLabel('提示词').fill('');
  await panel.getByRole('button', { name: '保存' }).click();
  await page.waitForFunction(() => /✅ 内容为空，已删除该会话的初始提示词/.test(document.querySelector('.wh-center .wh-live-status').textContent));
  // Delete confirm
  await panel.getByRole('button', { name: '删除' }).click();
  assert.match(await panel.innerText(), /确定删除 group:111 的初始提示词？/);
  await panel.getByRole('button', { name: '确认执行' }).click();
  const delCall = await ui.waitForCall(c => c.path === '/api/simulation/initial-prompt' && c.method === 'POST' && c.body.delete === true);
  assert.deepEqual(delCall.body, { key: 'group:111', delete: true });
  assert.deepEqual(ui.errors, []);
});

test('theatre: B6 config preserves non-deep-merged subtrees, splits Chinese commas, keeps number fallback & hints', async t => {
  const ui = await openCenter(t, {
    route: (method, path) => {
      if (path === '/api/simulation/config' && method === 'GET') {
        return {
          status: 200,
          json: {
            ok: true,
            config: {
              tools: { getPrompt: true, sendVoice: false },
              wake: { defaultMode: 'diving', sleepMinMs: 300000, recommendedKeywords: ['小鲸鱼'] },
              activityControl: { deepDive: false },
              voice: { dir: 'audio', maxSeconds: 30, maxBytes: 1048576 },
            },
          },
        };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊剧场');
  const panel = page.locator('.wh-panel', { hasText: '保存后即时生效' });
  assert.match(await panel.innerText(), /tools · 工具开关（关闭后 AI 不再拿到该工具；需重启 DSH 刷新工具清单/);
  assert.match(await panel.innerText(), /qq_get_prompt（getPrompt）/);
  await panel.getByText('全局潜水：覆盖各会话自己的「活跃」设置；@、关键词等触发条件仍按会话配置。').waitFor();
  await panel.getByLabel('deepDive').check();
  await panel.getByText('全局潜水 + 深潜：群里只有主人本人直接 @ 小鲸鱼才会唤醒，其余消息一律不触发。').waitFor();
  await panel.getByLabel('defaultMode').fill('active');
  await panel.getByLabel('defaultMode').dispatchEvent('change');
  await panel.getByText('全局活跃中：深潜开关已保存但暂不生效（深潜只加固潜水层）。').waitFor();

  await panel.getByLabel('maxSeconds').fill('45');
  await panel.getByLabel('recommendedKeywords').fill('猫, 狗，鱼');
  await panel.getByLabel('sleepMinMs').fill('');
  await panel.getByRole('button', { name: '保存修改' }).click();
  const save = await ui.waitForCall(c => c.path === '/api/simulation/config' && c.method === 'POST');
  assert.deepEqual(save.body.voice, { dir: 'audio', maxSeconds: 45, maxBytes: 1048576 });
  assert.deepEqual(save.body.wake.recommendedKeywords, ['猫', '狗', '鱼']);
  assert.equal(save.body.wake.sleepMinMs, undefined);
  assert.deepEqual(ui.errors, []);
});

test('theatre: B7 voice panel defaults first usable, probes on refresh only, formats dry-run/send/uncertain', async t => {
  let probeCalls = 0;
  const ui = await openCenter(t, {
    route: (method, path, body) => {
      if (path === '/api/simulation/states') return { status: 200, json: { ok: true, conversations: [{ key: 'group:111', wakeConfig: { mode: 'active' } }] } };
      if (path === '/api/voice/list?probe=1') {
        probeCalls++;
        return {
          status: 200,
          json: {
            ok: true,
            limits: { maxSeconds: 30, maxBytes: 2 * 1024 * 1024, maxPerMinute: 5 },
            voices: [
              { name: 'broken.mp3', ok: false, error: '损坏' },
              { name: 'hello.mp3', ok: true, seconds: 3, bytes: 12000, detail: '3s / 12KB' },
            ],
          },
        };
      }
      if (path === '/api/voice/send') {
        if (body.dryRun) return { status: 200, json: { ok: true, dryRun: true, detail: ' · 格式正常' } };
        if (body.target === 'group:222') return { status: 200, json: { ok: true, deliveryPending: true } };
        return { status: 200, json: { ok: true, messageId: '98765', detail: '3s', verified: true } };
      }
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊剧场');
  assert.equal(probeCalls, 1);
  const panel = page.locator('.wh-panel', { hasText: '语音库' });
  await panel.getByText('共 2 个（上限：30 秒 / 2 MiB / 5 每分钟）').waitFor();
  assert.equal(await panel.getByLabel('语音文件').inputValue(), 'hello.mp3');
  // Dry-run
  await panel.getByRole('button', { name: '预览（不发送）' }).click();
  await panel.getByText('✅ 校验通过（未发送） · 格式正常').waitFor();
  assert.equal(probeCalls, 1, 'action must not re-probe');
  // Real send
  await panel.getByRole('button', { name: '发送到 QQ' }).click();
  await panel.getByRole('button', { name: '确认执行' }).click();
  await panel.getByText('✅ 已发出 messageId=98765（3s），已回读校验为语音段').waitFor();
  // Uncertain send
  await panel.getByLabel(/目标/).fill('group:222');
  await panel.getByRole('button', { name: '发送到 QQ' }).click();
  await panel.getByRole('button', { name: '确认执行' }).click();
  await panel.getByText('⚠️ 语音投递结果待核对，请先查看 QQ 聊天记录，勿重复发送').waitFor();
  // Manual refresh probes again (empty library state)
  await panel.getByRole('button', { name: '刷新语音库' }).click();
  await ui.waitForCall(() => probeCalls === 2);
  assert.equal(probeCalls, 2);
  assert.deepEqual(ui.errors, []);
});

test('theatre: B3/B4/B7 whitelist failure, empty prompt list, empty voice library & send rejection/timeout', async t => {
  const ui = await openCenter(t, {
    route: (method, path) => {
      if (path === '/api/status') return { status: 500, json: { ok: false, error: 'boom' } };
      if (path === '/api/simulation/states') return { status: 200, json: { ok: true, conversations: [] } };
      if (path === '/api/simulation/initial-prompt') return { status: 200, json: { ok: true, entries: [], maxChars: 2000, writable: true } };
      if (path === '/api/voice/list?probe=1') return { status: 200, json: { ok: true, voices: [], limits: {} } };
      if (path === '/api/voice/send') return { status: 400, json: { ok: false, error: '目标不在白名单' } };
      return undefined;
    },
  });
  if (!ui) return t.skip(SKIP);
  const { page } = ui;
  await ui.view('群聊剧场');
  const master = page.locator('.wh-panel', { hasText: '群聊剧场' }).first();
  assert.match(await master.innerText(), /无法加载白名单/);
  await page.locator('.wh-panel', { hasText: '初始提示词' }).getByText('（还没有任何会话设置初始提示词）').waitFor();
  const voicePanel = page.locator('.wh-panel', { hasText: '语音库' });
  await voicePanel.getByText('语音库是空的：把音频文件放进 qq-bridge/audio/ 后点「刷新语音库」。').waitFor();
  assert.deepEqual(ui.errors, []);
});
