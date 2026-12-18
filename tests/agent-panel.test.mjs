import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const native = process.env.WHALE_TEST_REACT_DIR ? test : test.skip;

async function setup(t, host, assets) {
  const source = assets ? client.replace('const portraitAssets = {};', 'const portraitAssets = ' + JSON.stringify(assets) + ';') : client;
  const ui = await openWorkspace(t, source, null, 'personal');
  const { page, button } = ui;
  const sent = [];
  await page.exposeFunction('runDesktop', body => {
    if (body.op === 'send') sent.push(body);
    return { ok: true, value: { state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32), ...host(body) } };
  });
  await button('打开个人空间').click();
  const field = page.locator('.wh-desktop-form textarea:enabled');
  await field.waitFor();
  const ask = async text => { await field.fill(text); await field.press('Enter'); };
  const label = page.locator('.wh-agent-toggle');
  const log = page.locator('.wh-agent-progress');
  return { ...ui, field, sent, label, ask, log };
}

native('agent panel: model and network confirmation is per ordinary turn, independent of the paired channel', async t => {
  const { page, button, errors, calls, sent, field, label, ask } = await setup(t, body => body.op === 'read' ? {} : {
    messages: [{ role: 'user', text: body.text }, { role: 'assistant', text: '本轮已返回。' }],
  });
  await page.setViewportSize({ width: 320, height: 710 });
  await page.evaluate(() => document.body.toggleAttribute('data-ds-dark-theme', true));
  assert.equal(await label.innerText(), '自动');
  await button('模型与联网').press('Enter');
  const popup = page.locator('.wh-agent-review[open]');
  assert.equal(await popup.evaluate(e => e.scrollWidth <= e.clientWidth), true);
  await button('DeepSeek Pro').click();
  await button('本轮联网').click();
  assert.equal(await button('本轮联网').getAttribute('aria-pressed'), 'true');
  await button('应用到本轮').click();
  await button('添加附件').click();
  await page.locator('.wh-desk-notice').getByText(/使用附件前/).waitFor();
  assert.equal(sent.length, 0);
  const prompt = '帮我找一下今天的科技新闻。';
  await ask(prompt);
  assert.match(await popup.innerText(), /Bing/);
  assert.match(await popup.innerText(), /费用/);
  assert.match(await popup.innerText(), /本轮最多 4 次模型请求/);
  await page.keyboard.press('Escape');
  await popup.waitFor({ state: 'detached' });
  assert.equal(await field.inputValue(), prompt);
  assert.equal(sent.length, 0);
  await field.press('Enter');
  await button('确认本轮发送').click();
  await page.waitForFunction(() => document.querySelector('.wh-desktop-form textarea:enabled')?.value === '');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].model, 'deepseek-pro');
  assert.equal(sent[0].network, 'public-v2');
  assert.equal(sent[0].text, prompt);
  assert.equal(await label.innerText(), '自动');
  await ask('概括成一句话。');
  await page.waitForFunction(() => document.querySelector('.wh-desktop-form textarea:enabled')?.value === '');
  assert.equal(sent.length, 2);
  assert.ok(!('model' in sent[1]) && !('network' in sent[1]));
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

native('agent panel: weather is scoped to one city in the current question and uses verified tool receipts', async t => {
  const text = '杭州明天天气怎么样？';
  let turn, phase = 'running';
  const { page, button, field, sent, label, log, errors, calls } = await setup(t, body => {
    if (body.op === 'send') turn = body.turn;
    if (!turn) return {};
    const messages = [{ role: 'user', text }];
    if (phase === 'invalid') return {
      messages, tools: [{ name: 'weather', state: 'done', source: 1 }],
    };
    const tools = [{ name: 'clock', state: 'done' }, { name: 'weather', state: phase }];
    return phase === 'running' ? { state: 'streaming', turn, messages, tools } :
      { messages: [...messages, { role: 'assistant', text: '离线演练。' }], tools };
  });
  const tap = name => button(name).evaluate(node => node.click());
  const popup = page.locator('.wh-agent-review[open]');
  const inspect = async () => {
    await popup.waitFor();
    assert.match(await popup.innerText(), /本轮写明的一个城市名发给 Open-Meteo/);
    assert.match(await popup.innerText(), /不自动定位，不从历史推测城市，也不改用网页搜索/);
    const fits = await popup.evaluate(box => {
      const body = box.querySelector('.wh-agent-body');
      const controls = box.querySelector('.wh-task-tools').getBoundingClientRect();
      return box.scrollWidth <= box.clientWidth && body.scrollWidth <= body.clientWidth &&
        box.getBoundingClientRect().top >= 0 && controls.bottom <= window.innerHeight &&
        controls.top >= body.getBoundingClientRect().bottom - 1;
    });
    assert.ok(fits);
  };
  const consent = async () => {
    await tap('模型与联网');
    await tap('本轮联网');
    await tap('应用到本轮');
    await field.evaluate((node, value) => {
      node.value = value;
      node.dispatchEvent(new Event('input'));
      node.form.requestSubmit();
    }, text);
    await popup.waitFor();
  };
  await page.setViewportSize({ width: 320, height: 610 });
  await tap('模型与联网');
  await inspect();
  assert.equal(await popup.locator('.wh-agent-models button').evaluateAll(nodes =>
    new Set(nodes.map(node => node.offsetTop)).size), 1);
  await tap('取消');
  await consent();
  await inspect();
  await page.setViewportSize({ width: 320, height: 390 });
  await page.evaluate(() => document.body.toggleAttribute('data-ds-dark-theme', true));
  await inspect();
  await tap('取消');
  assert.equal(await field.inputValue(), text);
  assert.equal(sent.length, 0);
  await field.evaluate(node => node.form.requestSubmit());
  await tap('确认本轮发送');
  await log.getByText('查询天气 · 进行中', { exact: true }).waitFor();
  assert.equal(sent[0].network, 'public-v2');
  assert.equal(sent[0].text, text);
  assert.ok(!Object.hasOwn(sent[0], 'city'));
  assert.equal(await log.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  phase = 'done';
  await log.getByText('查询天气 · 已完成', { exact: true }).waitFor();
  assert.equal(await label.innerText(), '自动');
  assert.doesNotMatch(await log.innerText(), /杭州|联网搜索|读取网页/);
  phase = 'error';
  await consent();
  await tap('确认本轮发送');
  await log.getByText('查询天气 · 未成功', { exact: true }).waitFor();
  phase = 'invalid';
  await consent();
  await tap('确认本轮发送');
  await page.locator('.wh-desk-notice').getByText(/无法确认操作结果/).waitFor();
  assert.equal(await log.isVisible(), false);
  assert.equal(sent.length, 3);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

native('agent panel: an older desktop cannot silently downgrade or repeat a confirmed online turn', async t => {
  const { page, button, errors, calls } = await openWorkspace(t, client, null, 'personal');
  const sent = [];
  const prompt = '福州明天会下雨吗？';
  await page.exposeFunction('runDesktop', body => {
    const messages = [];
    if (body.op === 'send') {
      sent.push(body);
      if (Object.hasOwn(body, 'network') && body.network !== true) {
        return { ok: false, error: { code: 'bad-request', message: 'bad-request', details: {} } };
      }
      messages.push({ role: 'user', text: body.text }, { role: 'assistant', text: '普通对话已返回。' });
    }
    return { ok: true, value: { state: 'ready', messages, turn: '', epoch: '5'.repeat(32) } };
  });
  const tap = name => button(name).evaluate(node => node.click());
  const field = page.locator('.wh-desktop-form textarea:enabled');
  const ask = text => field.evaluate((node, value) => {
    node.value = value;
    node.dispatchEvent(new Event('input'));
    node.form.requestSubmit();
  }, text);
  await tap('打开个人空间');
  await field.waitFor();
  await tap('模型与联网');
  await tap('本轮联网');
  await tap('应用到本轮');
  await ask(prompt);
  assert.equal(sent.length, 0);
  await button('确认本轮发送').evaluate(node => { node.click(); node.click(); });
  await page.locator('.wh-desk-notice').getByText(/请核对 DSH 插件版本/).waitFor();
  assert.equal(await field.inputValue(), prompt);
  assert.equal(await button('模型与联网').innerText(), '自动');
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), ['epoch', 'network', 'op', 'text', 'turn', 'view']);
  assert.equal(sent[0].network, 'public-v2');
  assert.equal(sent[0].text, prompt);
  await ask('写一句春日问候。');
  await page.getByText('普通对话已返回。', { exact: true }).waitFor();
  assert.equal(sent.length, 2);
  assert.ok(!Object.hasOwn(sent[1], 'network'));
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('agent panel: only verified tool status appears and the next ordinary question removes it', async t => {
  let phase = 0;
  const prompt = '今天星期几？';
  const messages = [{ role: 'user', text: prompt }];
  const { page, ask, log, button, errors, sent } = await setup(t, body => {
    if (body.op === 'send') phase++;
    if (!phase) return {};
    if (phase === 1 && body.op === 'send') return {
      state: 'streaming', turn: body.turn, messages, tools: [{ name: 'clock', state: 'running' }],
    };
    if (phase === 1) return {
      messages: [...messages, { role: 'assistant', text: '演练回复。' }],
      tools: [{ name: 'clock', state: 'done' }],
    };
    if (phase === 2) return { messages: [{ role: 'user', text: body.text }] };
    return { messages, tools: [{ name: 'read', state: 'done', result: '不应显示的数据' }] };
  });
  assert.equal(await log.isVisible(), false);
  await button('模型与联网').click();
  await button('DeepSeek Flash').click();
  await button('应用到本轮').click();
  await ask(prompt);
  await log.getByText('本机时间 · 已完成').waitFor();
  assert.equal(sent[0].model, 'deepseek-flash');
  assert.ok(!('network' in sent[0]));
  await ask('写一首短诗。');
  await log.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('.wh-desktop-form textarea:enabled')?.value === '');
  await ask('整理成一段话。');
  await page.locator('.wh-desk-notice').getByText(/无法确认操作结果/).waitFor();
  assert.equal(await log.isVisible(), false);
  assert.ok(!(await page.locator('body').innerText()).includes('不应显示的数据'));
  assert.deepEqual(errors, []);
});

// Two one-pixel PNGs stand in for private installer assets. No character
// artwork, model calls or external requests are needed for this lifecycle.
const face = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const thinking = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

native('agent panel: waiting, tools and text progress stay stable during polling and leave the next draft intact', async t => {
  let step = 0, turn;
  const { page, field, ask, log, errors, sent } = await setup(t, body => {
    if (body.op === 'send') turn = body.turn;
    if (!turn) return {};
    const messages = [{ role: 'user', text: '现在几点？' }];
    if (step >= 2) messages.push({ role: 'assistant', text: step === 2 ? '现在' : '现在是上午。' });
    return { state: step < 4 ? 'streaming' : 'ready', turn: step < 4 ? turn : '', messages,
      ...(step && { tools: [{ name: 'clock', state: step === 1 ? 'running' : 'done' }] }) };
  }, { face, thinking });
  await page.setViewportSize({ width: 320, height: 650 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const stage = page.locator('.wh-turn-state');
  const avatar = stage.locator('img');
  const article = page.locator('.wh-desk-log .wh-byline');
  await ask('现在几点？');
  await avatar.waitFor();
  await avatar.evaluate(el => el.decode());
  assert.equal(await avatar.getAttribute('src'), thinking);
  assert.equal(await stage.locator('i').first().evaluate(e => getComputedStyle(e).animationName), 'none');
  const waitingImage = await avatar.elementHandle();
  assert.equal(await log.isVisible(), false);
  step = 1;
  await log.getByText('本机时间 · 进行中').waitFor();
  assert.equal(await waitingImage.evaluate(el => el.isConnected), true);
  await field.fill('这是待发送的下一条。');
  step = 2;
  await stage.getByText('正在回复').waitFor();
  assert.equal(await avatar.count(), 0);
  assert.equal(await article.locator('img').getAttribute('src'), face);
  const firstByline = await article.elementHandle();
  step = 3;
  await page.locator('.wh-desk-log').getByText('现在是上午。').waitFor();
  assert.equal(await firstByline.evaluate(el => el.isConnected), true);
  assert.equal(await field.evaluate(el => el === document.activeElement), true);
  step = 4;
  await stage.waitFor({ state: 'hidden' });
  await log.getByText('本机时间 · 已完成').waitFor();
  assert.equal(await page.locator('.wh-desktop-form textarea').count(), 1);
  assert.equal(await field.inputValue(), '这是待发送的下一条。');
  assert.equal(sent.length, 1);
  assert.deepEqual(errors, []);
});

native('agent panel: broken thinking art falls back to face and stop clears active status at narrow width', async t => {
  let turn, stopped = false;
  const { page, button, ask, log, errors } = await setup(t, body => {
    if (body.op === 'send') turn = body.turn;
    if (body.op === 'stop') stopped = true;
    if (!turn) return {};
    return { state: stopped ? 'stopped' : 'streaming', turn: stopped ? '' : turn,
      messages: [{ role: 'user', text: '查一下今天的科技要闻。' }], tools: [
        { name: 'clock', state: 'done' }, { name: 'search', state: 'done' },
        { name: 'read', source: 2, state: stopped ? 'error' : 'running' },
      ] };
  }, { face, thinking: 'data:image/png;base64,AAAA' });
  await page.setViewportSize({ width: 320, height: 650 });
  await page.evaluate(() => document.body.toggleAttribute('data-ds-dark-theme', true));
  await button('模型与联网').click();
  await button('本轮联网').click();
  await button('应用到本轮').click();
  await ask('查一下今天的科技要闻。');
  await button('确认本轮发送').click();
  await log.getByText('读取第 2 条结果 · 进行中').waitFor();
  await page.waitForFunction(src => document.querySelector('.wh-turn-state img')?.src === src, face);
  assert.equal(await page.locator('.wh-turn-lane').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await button('停止生成').click();
  await log.getByText('读取第 2 条结果 · 未成功').waitFor();
  assert.equal(await page.locator('.wh-turn-state').isVisible(), false);
  assert.equal(await page.locator('.wh-agent-running').count(), 0);
  await button('切回开发空间').click();
  await page.locator('.wh-workspace').waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});

native('agent panel: leaving while confirming a billed turn invalidates the old control and resets options', async t => {
  const { page, ask, label, button, sent, errors } = await setup(t, () => ({}));
  await label.click();
  await button('本轮联网').click();
  await button('应用到本轮').click();
  await ask('今天的科技新闻。');
  assert.match(await page.locator('.wh-agent-review[open]').innerText(), /本轮最多 5 次模型请求/);
  await button('确认本轮发送').evaluate(node => {
    window.dispatchEvent(new Event('pagehide'));
    node.click();
    window.dispatchEvent(new Event('pageshow'));
  });
  await page.locator('.wh-desktop-form textarea:enabled').waitFor();
  assert.equal(await page.locator('.wh-agent-review').count(), 0);
  assert.equal(await label.innerText(), '自动');
  assert.deepEqual(sent, []);
  assert.deepEqual(errors, []);
});
