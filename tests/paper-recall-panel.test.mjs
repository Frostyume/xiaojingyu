import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openWorkspace } from './whale-browser.mjs';

const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const native = process.env.WHALE_TEST_REACT_DIR ? test : test.skip;
const ok = value => ({ ok: true, value });

native('paper recall requires a separate grant, rejects swapped metadata and never sends a desktop message', async t => {
  const { page, button, errors } = await openWorkspace(t, client);
  const session = 'a'.repeat(32), code = '012345abcdef', ticket = 'b'.repeat(32);
  const rows = [{ id: 'p_' + '3'.repeat(16), title: '第二组实验', at: Date.now(), link: 'https://doi.org/10.1010/test' }];
  const requests = [], desktop = [];
  await page.setViewportSize({ width: 320, height: 740 });
  const editor = page.locator('.wh-desktop-form textarea');
  await editor.waitFor();
  await page.exposeFunction('runDesktop', q => {
    desktop.push(q.op);
    return ok({ state: 'ready', messages: [], turn: '', epoch: '7'.repeat(32) });
  });
  await page.exposeFunction('runTask', body => {
    requests.push(body);
    const q = body.request, until = 2123456789999;
    if (q.op === 'readingConnect') return ok({ state: 'pending', code, until: Date.now() + 120000, remainingMs: 119000 });
    const pick = q.op === 'readingPick';
    return ok({ state: 'ready', until, remainingMs: 29500, paper: {
      mode: pick ? 'chosen' : 'candidates', page: 0, total: 1, ticket,
      rows: pick ? [{ ...rows[0], title: '被替换的题录' }] : rows,
    } });
  });
  await page.evaluate(() => { delete window.reply.value.bridgeSession; });
  await button('刷新').click();
  await editor.fill('帮我找一下上次看的那篇论文。');
  await editor.press('Enter');
  const panel = page.locator('.wh-paper-recall');
  await panel.waitFor();
  await page.evaluate(bridgeSession => { Object.assign(window.reply.value, { bridgeSession, taskReady: true }); }, session);
  await panel.getByRole('button', { name: '刷新连接' }).click();
  await button('连接阅读清单').waitFor();
  assert.deepEqual(requests, []);
  await button('连接阅读清单').click();
  await button('检查阅读授权').waitFor();
  assert.equal(await panel.locator('code').innerText(), '授权阅读清单 ' + code);
  await button('检查阅读授权').click();
  const row = panel.locator('.wh-recall-pick');
  await row.waitFor();
  assert.ok((await row.innerText()).includes(rows[0].title));
  assert.equal(await panel.locator('a').count(), 0);
  assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth));
  await row.evaluate(node => { node.click(); node.click(); });
  await panel.getByText(/没有拿到可核对/).waitFor();
  assert.doesNotMatch(await panel.innerText(), /第二组实验|被替换的题录|012345abcdef/);
  assert.deepEqual(requests.map(q => q.request), [
    { op: 'readingConnect' }, { op: 'readingRecall' }, { op: 'readingPick', ticket, id: rows[0].id },
  ]);
  assert.ok(requests.every(q => q.bridgeSession === session && q.view === requests[0].view));
  assert.equal(desktop.includes('send'), false);
  assert.deepEqual(errors, []);
});
