import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const native = process.env.WHALE_TEST_REACT_DIR ? test : test.skip;
const receipt = value => ({ ok: true, value });
const tool = (name, state, returned) => ({ name, state, returned });
const record = (changes = {}) => receipt({
  state: 'ready', path: 'native', model: 'deepseek-flash', at: Date.now(), calls: 3,
  tools: [tool('clock', 'done', true), tool('weather', 'done', true)], ...changes,
});

async function setup(t, initial) {
  const { page, button, calls, errors } = await openWorkspace(t, client, null, 'personal');
  const requests = [];
  let next = initial;
  await page.exposeFunction('runDesktop', body => {
    requests.push(body);
    if (body.op === 'read') return receipt({ state: 'ready', epoch: 'e'.repeat(32), turn: '',
      messages: [{ role: 'user', text: '不应出现在诊断中的问题' }, { role: 'assistant', text: '合成回答' }] });
    if (body.op === 'diagnostics') return next;
    throw Error('unexpected RPC');
  });
  // Desktop evidence is independent of the QQ gateway and its status snapshot.
  await page.evaluate(() => { window.reply = { ok: true, value: { state: 'offline' } }; });
  const tap = control => control.evaluate(node => node.click());
  await tap(button('打开个人空间'));
  const draft = page.locator('.wh-desktop-form textarea:enabled');
  await draft.waitFor();
  await draft.evaluate(el => { el.value = '这份草稿不提交'; el.dispatchEvent(new Event('input')); });
  const [{ view }] = requests;
  assert.match(view, /^[a-f0-9]{32}$/);
  assert.deepEqual(requests, [{ op: 'read', view }]);
  assert.equal(await page.locator('.wh-diagnostics').count(), 0);
  const menu = page.locator('.wh-options > summary');
  const box = page.getByRole('dialog', { name: '诊断中心', exact: true });
  const open = async () => { await tap(menu); await tap(button('诊断中心')); await box.waitFor(); };
  const refresh = async value => { next = value; await tap(button('刷新诊断')); };
  const phase = label => box.getByText(label, { exact: true }).waitFor();
  const check = async count => {
    assert.deepEqual(requests.slice(1), Array.from({ length: count }, () => ({ op: 'diagnostics', view })));
    assert.deepEqual(errors, []);
    assert.deepEqual(calls, []);
  };
  return { page, box, menu, draft, open, refresh, phase, check, requests, tap, button, set: value => { next = value; } };
}

native('diagnostics panel: verify current view only, no QQ, replay, private text or additional chat status at 320px', async t => {
  const { page, box, menu, draft, open, phase, check } = await setup(t, record());
  await page.setViewportSize({ width: 320, height: 540 });
  await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''));
  await open();
  await phase('原生 DSH AgentLoop 已完成本轮调用。');
  const text = await box.innerText();
  assert.match(text, /原生 DSH AgentLoop/);
  assert.match(text, /DeepSeek Flash/);
  assert.match(text, /3 次（含工具请求）/);
  assert.match(text, /不保证最终回答采用/);
  assert.doesNotMatch(text, /不应出现在诊断中的问题|合成回答|这份草稿不提交|[a-f0-9]{32}/);
  const rows = await box.locator('.wh-diagnostic-tools li').allTextContents();
  assert.deepEqual(rows, ['本机时间调用成功已回传模型', '查询天气调用成功已回传模型']);
  assert.ok(await box.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= innerHeight));
  await box.evaluate(el => el.dispatchEvent(new Event('cancel', { cancelable: true })));
  await box.waitFor({ state: 'detached' });
  assert.ok(await menu.evaluate(el => el === document.activeElement));
  assert.equal(await draft.inputValue(), '这份草稿不提交');
  assert.doesNotMatch(await page.locator('.wh-workspace').innerText(), /AgentLoop|已回传模型/);
  await check(1);
});

native('diagnostics panel: a manual refresh differentiates pending, compatibility, stop, tool failure and missing evidence', async t => {
  const { box, phase, open, refresh, check, tap, button } = await setup(t, receipt({ state: 'empty' }));
  await open();
  await phase('还没有可核对的执行记录。');
  await refresh(record({ state: 'busy', path: 'pending', model: 'unknown', calls: 0, tools: [] }));
  await phase('执行中，尚未核实执行路径。');
  assert.match(await box.innerText(), /尚未核实/);
  assert.doesNotMatch(await box.innerText(), /AgentLoop|兼容循环|DeepSeek/);
  await refresh(record({ state: 'busy', path: 'embedded', model: 'deepseek-v4-pro', calls: 1,
    tools: [tool('search', 'running', false)] }));
  await phase('已进入插件内部兼容循环，本轮执行中。');
  assert.match(await box.innerText(), /DeepSeek V4 Pro/);
  assert.match(await box.locator('li').textContent(), /联网搜索正在调用尚未核实回传/);
  await refresh(record({ state: 'stopped', tools: [tool('read', 'error', false)] }));
  await phase('已进入原生 DSH AgentLoop，本轮已停止。');
  assert.match(await box.locator('li').textContent(), /读取网页调用未成功尚未核实回传/);
  await refresh(record({ state: 'error', tools: [] }));
  await phase('已进入原生 DSH AgentLoop，本轮执行失败。');
  assert.match(await box.innerText(), /可能已计费/);
  assert.equal(await box.locator('li').count(), 0);
  await tap(button('关闭诊断'));
  await check(5);
});

native('diagnostics panel: entry, returned requests and failed tools alone are not a completed native turn', async t => {
  const { page, box, open, phase, refresh, check, draft } = await setup(t, record({ state: 'busy', calls: 0, tools: [] }));
  await open();
  await phase('已进入原生 DSH AgentLoop，本轮执行中。');
  const focused = await page.evaluateHandle(() => document.activeElement);
  assert.match(await box.innerText(), /0 次（含工具请求）/);
  await refresh(record({ state: 'error', calls: 0, tools: [] }));
  await phase('已进入原生 DSH AgentLoop，本轮执行失败。');
  assert.doesNotMatch(await box.innerText(), /已完成本轮调用/);
  await refresh(record({ state: 'stopped', calls: 2, tools: [tool('search', 'done', true)] }));
  await phase('已进入原生 DSH AgentLoop，本轮已停止。');
  assert.match(await box.innerText(), /已回传模型/);
  assert.doesNotMatch(await box.innerText(), /已完成本轮调用/);
  await refresh(record({ state: 'error', path: 'pending', model: 'unknown', calls: 0, tools: [] }));
  await phase('执行失败，尚未核实执行路径。');
  assert.doesNotMatch(await box.innerText(), /AgentLoop|兼容循环|已完成本轮调用/);
  await refresh(record({ path: 'embedded', calls: 1, tools: [] }));
  await phase('插件内部兼容循环已完成本轮调用。');
  assert.doesNotMatch(await box.innerText(), /原生|AgentLoop/);
  await refresh(record({ calls: 2, tools: [tool('read', 'error', true)] }));
  await phase('原生 DSH AgentLoop 已完成本轮调用。');
  assert.match(await box.locator('li').textContent(), /读取网页调用未成功已回传模型/);
  assert.ok(await focused.evaluate(el => el === document.activeElement));
  assert.equal(await draft.inputValue(), '这份草稿不提交');
  await check(6);
});

native('diagnostics panel: only reported text fields match the returned local clock, and a refresh clears old evidence', async t => {
  const clock = (minute, weekday) => record({ clockMatch: { minute, weekday } });
  const { page, box, draft, phase, open, refresh, check } = await setup(t, clock(true, true));
  await page.setViewportSize({ width: 320, height: 540 });
  await open();
  await phase('原生 DSH AgentLoop 已完成本轮调用。');
  const result = box.locator('.wh-diagnostic-facts dd').last();
  assert.equal(await result.textContent(), '回答中的时分、星期与本机采样相符');
  const focused = await page.evaluateHandle(() => document.activeElement);
  for (const [minute, weekday, expected] of [
    [true, false, '回答中的时分与本机采样相符，星期未核实'],
    [false, true, '回答中的星期与本机采样相符，时分未核实'],
    [false, false, '回答中的时分、星期均未核实'],
  ]) {
    await refresh(clock(minute, weekday));
    await phase('原生 DSH AgentLoop 已完成本轮调用。');
    assert.equal(await result.textContent(), expected);
    assert.ok(await box.evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await refresh(record());
  await phase('原生 DSH AgentLoop 已完成本轮调用。');
  assert.doesNotMatch(await box.innerText(), /文本核对|本机采样|星期未核实/);
  assert.ok(await focused.evaluate(el => el === document.activeElement));
  assert.equal(await draft.inputValue(), '这份草稿不提交');
  await check(5);
});

native('diagnostics panel: reject extra fields, unknown enums, untyped receipts and old hosts without stale details', async t => {
  const { box, phase, open, refresh, check } = await setup(t, record());
  await open();
  await phase('原生 DSH AgentLoop 已完成本轮调用。');
  const clockMatch = { minute: true, weekday: true };
  const malformed = [
    record({ clockMatch: null }), record({ clockMatch: { minute: true } }),
    record({ clockMatch: { minute: 1, weekday: false } }), record({ clockMatch: { minute: true, weekday: 'true' } }),
    record({ clockMatch: { ...clockMatch, answer: '私人内容' } }),
    ...['busy', 'stopped', 'error'].map(state => record({ state, clockMatch })),
    record({ clockMatch, tools: [] }), record({ clockMatch, tools: [tool('search', 'done', true)] }),
    record({ clockMatch, tools: [tool('clock', 'error', true)] }),
    record({ clockMatch, tools: [tool('clock', 'done', false), tool('weather', 'done', true)] }),
    receipt({ state: 'empty', title: '私人内容' }), record({ text: '私人内容' }), record({ path: 'constructor' }),
    record({ state: '其他' }), record({ model: '私人内容' }), record({ at: 0 }), record({ calls: 6 }),
    record({ calls: 0, tools: [] }), record({ model: 'unknown' }), record({ path: 'pending' }),
    record({ state: 'busy', path: 'pending', model: 'unknown', calls: 1, tools: [] }),
    record({ tools: [tool('search', 'running', false)] }), record({ calls: 1, tools: [tool('read', 'done', true)] }),
    record({ tools: [tool('私人内容', 'done', true)] }), record({ tools: [tool('read', 'running', true)] }),
    record({ tools: [tool('read', 'error', 'true')] }), record({ tools: [tool('clock', 'other', false)] }),
    record({ tools: Array(4).fill(tool('clock', 'done', true)) }),
    record({ tools: [{ ...tool('read', 'done', true), result: '私人内容' }] }),
  ];
  for (const frame of malformed) {
    await refresh(frame);
    await phase('无法核实本轮诊断，请检查插件版本。');
    assert.doesNotMatch(await box.textContent(), /私人内容|AgentLoop|本机时间|DeepSeek|文本核对|本机采样/);
  }
  await refresh({ ok: false, error: { code: 'bad-request', message: '私人内容', details: {} } });
  await phase('暂时无法读取诊断，请核对 DSH 连接和插件版本。');
  assert.doesNotMatch(await box.textContent(), /私人内容|AgentLoop/);
  await refresh({ ok: false, error: { code: 'forbidden', message: 'forbidden', details: {} } });
  await phase('仅限 DSH 主人查看。');
  await check(malformed.length + 3);
});

native('diagnostics panel: closing and hiding discard late replies and coalesce multiple refresh clicks', async t => {
  const first = Promise.withResolvers();
  const { page, box, draft, phase, open, refresh, check, tap, button, requests, set } = await setup(t, first.promise);
  await open();
  await phase('正在核对…');
  await tap(button('刷新诊断'));
  await tap(button('关闭诊断'));
  assert.equal(requests.length, 2);
  const second = Promise.withResolvers();
  set(second.promise);
  await open();
  await phase('正在核对…');
  first.resolve(record());
  await phase('正在核对…');
  second.resolve(receipt({ state: 'empty' }));
  await phase('还没有可核对的执行记录。');
  const third = Promise.withResolvers();
  await refresh(third.promise);
  await phase('正在核对…');
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await box.waitFor({ state: 'detached' });
  third.resolve(record());
  assert.equal(await draft.count(), 0);
  assert.doesNotMatch(await page.locator('.wh-workspace').textContent(), /原生 DSH AgentLoop/);
  await check(3);
});

native('diagnostics panel: a disconnected desktop clears the visible receipt', async t => {
  const { page, box, open, phase, check } = await setup(t, record());
  await open();
  await phase('原生 DSH AgentLoop 已完成本轮调用。');
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await box.waitFor({ state: 'detached' });
  await page.getByText('连接中断，已收起这段对话。', { exact: true }).waitFor();
  await check(1);
});
