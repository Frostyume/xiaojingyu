import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const native = process.env.WHALE_TEST_REACT_DIR ? test : test.skip;
const marker = '3'.repeat(32);
const prompt = '周末留一点时间去海边。';

async function prepare(t) {
  const ui = await openWorkspace(t, client, null, true);
  const { page } = ui;
  await page.setViewportSize({ width: 1280, height: 800 });
  const nav = page.locator('.wh-native-nav');
  const field = page.locator('.wh-desktop-form textarea');
  const ready = () => page.waitForFunction(() => document.querySelector('.wh-desktop-form textarea')?.disabled === false);
  await ready();
  await nav.waitFor();
  const current = () => nav.locator('button[aria-current=page]').innerText();
  const back = () => page.evaluate(() => window.showPanel('whale-workspace'));
  return { ...ui, nav, field, current, back, ready };
}

native('native navigation: one route per section, compact rail fallback and independent development space', async t => {
  const { page, button, field, nav, current, back, ready, calls, errors } = await prepare(t);
  await field.fill(prompt);
  assert.equal(await nav.locator('.wh-native-items button').count(), 9);
  assert.equal(await current(), '与我对话');
  for (const label of ['今日概览', '任务中心', '邮件中心', '记忆管理', '应用中心', '社交陪伴', '系统设置', '我的日程']) {
    assert.equal(await button(label).count(), 1);
    await button(label).click();
    assert.equal(await current(), label);
  }
  assert.ok(await nav.locator('.wh-native-items').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await button('切回开发空间').click();
  await nav.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.wh-workspace').count(), 0);
  assert.ok(!(await page.locator('body').innerText()).includes(prompt));
  await back();
  await nav.locator('[aria-current=page]').getByText('我的日程', { exact: true }).waitFor();
  await button('展开或收起小鲸鱼导航').click();
  await button('与我对话').click();
  await ready();
  assert.equal(await field.inputValue(), prompt);
  await button('展开或收起小鲸鱼导航').click();
  await page.evaluate(() => window.showPanel('whale-workspace', false));
  await nav.waitFor({ state: 'detached' });
  assert.equal(await button('今日概览').count(), 1);
  await button('今日概览').click();
  await page.evaluate(() => window.showPanel('whale-workspace'));
  await nav.waitFor();
  assert.equal(await current(), '今日概览');
  await page.setViewportSize({ width: 360, height: 740 });
  await nav.waitFor({ state: 'hidden' });
  await button('与我对话').click();
  await ready();
  assert.equal(await field.inputValue(), prompt);
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('native navigation: personal main slot covers coding panels, respects caption and restores each draft', async t => {
  const { page, button, errors, calls } = await openWorkspace(t, client, null, 'personal');
  const developer = page.getByLabel('开发草稿');
  const entry = button('打开个人空间');
  const shell = page.locator('.wh-workspace[data-layout=personal]');
  const field = shell.locator('.wh-desktop-form textarea:enabled');
  const nav = shell.locator('.wh-personal-side .wh-native-nav');
  await page.setViewportSize({ width: 1280, height: 800 });
  await developer.fill('开发中的草稿，不应出现在个人空间');
  await entry.click();
  await field.waitFor();
  assert.equal(await nav.locator('.wh-native-items button').count(), 9);
  assert.equal(await page.locator('.wh-native-slot').count(), 0);
  assert.equal(await field.inputValue(), '');
  await field.fill(prompt);
  const checkLayout = async (width, dark) => {
    await page.setViewportSize({ width, height: 760 });
    await page.evaluate(dark => document.body.toggleAttribute('data-ds-dark-theme', dark), dark);
    assert.deepEqual(await shell.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const owned = (x, y) => el.contains(document.elementFromPoint(x, y));
      return [rect.left, rect.top, rect.right, rect.bottom, owned(20, 16), owned(20, 70),
        owned(innerWidth - 30, 420), el.scrollWidth <= el.clientWidth];
    }), [0, 32, width, 760, false, true, true, true]);
    assert.equal(await nav.isVisible(), width >= 860);
    assert.equal(await button('今日概览').count(), 1);
  };
  await checkLayout(1280, false);
  await button('展开或收起小鲸鱼导航').click();
  assert.ok((await nav.boundingBox()).width < 100);
  await checkLayout(920, true);
  await checkLayout(320, false);
  assert.equal(await field.inputValue(), prompt);
  await checkLayout(1280, true);
  await button('展开或收起小鲸鱼导航').click();
  await button('新建个人对话').press('Enter');
  await page.waitForFunction(() => document.querySelector('.wh-desktop-form textarea:enabled')?.value === '');
  await button('个人对话历史').click();
  await page.locator('dialog .wh-history-pick').filter({ hasText: prompt }).click();
  await page.waitForFunction(text => document.querySelector('.wh-desktop-form textarea:enabled')?.value === text, prompt);
  await button('任务中心').click();
  await button('切回开发空间').click();
  await shell.waitFor({ state: 'detached' });
  assert.equal(await developer.inputValue(), '开发中的草稿，不应出现在个人空间');
  await entry.click();
  await shell.locator('.wh-body[data-page=tasks]').waitFor();
  await button('与我对话').click();
  await field.waitFor();
  assert.equal(await field.inputValue(), prompt);
  await button('切回开发空间').click();
  await shell.waitFor({ state: 'detached' });
  assert.ok(await developer.evaluate(el => el === document.elementFromPoint(25, el.getBoundingClientRect().top + 8)));
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
});

native('native navigation: changed bridge or owner cannot restore the previous section', async t => {
  const { page, button, nav, current, back, ready, errors } = await prepare(t);
  for (const scope of ['bridge', 'owner']) {
    await button('记忆管理').click();
    await button('切回开发空间').click();
    await nav.waitFor({ state: 'detached' });
    await page.evaluate(({ scope, marker }) => {
      if (scope === 'bridge') window.reply.value.bridgeSession = marker;
      else window.runDesktop = () => ({ ok: true, value: { epoch: marker, state: 'ready', turn: '', messages: [] } });
    }, { scope, marker });
    await back();
    await ready();
    assert.equal(await current(), '与我对话');
  }
  assert.deepEqual(errors, []);
});
