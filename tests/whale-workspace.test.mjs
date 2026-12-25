import { openWorkspace } from './whale-browser.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { apply, readWorkspace } from '../integrations/dsh/whale-workspace/lib/index.js';

const plugin = new URL('../integrations/dsh/whale-workspace/', import.meta.url);
const client = fs.readFileSync(new URL('lib/client.js', plugin), 'utf8');
const legacy = fs.readFileSync(new URL('../web/deck.html', import.meta.url), 'utf8');

function fixture(t) {
  const bridgeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-workspace-'));
  t.after(() => fs.rmSync(bridgeRoot, { recursive: true, force: true }));
  const dir = path.join(bridgeRoot, 'state');
  fs.mkdirSync(dir);
  const write = (name, body) => fs.writeFileSync(path.join(dir, name), body);
  const now = Date.now();
  const receipt = {
    protocol: 2, at: now, startedAt: now - 40000, pid: 1234, instance: randomUUID(),
    stateWritable: true, console: true, consolePort: 18080, receive: 'ok', qq: true,
    dsh: false, storage: true, backupError: false, volatileJobResult: true,
    privateStateUnverified: false, unknown: 'PRIVATE',
  };
  const config = { bridgeRoot, consolePort: 18080 };
  const publish = (extra = {}) => write('runtime-health.json', JSON.stringify({ ...receipt, ...extra }));
  const lock = value => write('bridge.lock', value);
  lock('1234');
  publish();
  return { now, receipt, config, publish, lock, write };
}

test('read only the matching fresh protocol 2 heartbeat and strictly project its fields', t => {
  const { now, receipt, config, publish, lock, write } = fixture(t);
  const read = () => readWorkspace(config, now);
  assert.deepEqual(read(), {
    state: 'snapshot', delegations: null, at: now, remainingMs: 30000, receive: 'ok', qq: true, dsh: false,
    storage: true, writable: true, backupError: false, volatileResult: true,
    privateUnverified: false, consolePort: 18080,
  });
  assert.equal(readWorkspace({ ...config, consolePort: 18081 }, now).consolePort, null);
  assert.equal(readWorkspace({ bridgeRoot: config.bridgeRoot }, now).consolePort, null);
  assert.deepEqual(readWorkspace({}, now), { state: 'unconfigured' });
  assert.equal(readWorkspace({ bridgeRoot: 'relative' }, now).state, 'invalid');
  assert.equal(readWorkspace(config, now + 30000).state, 'stale');
  assert.equal(readWorkspace(config, now - 1).state, 'invalid');
  const counts = { enabled: true, active: 1, awaiting: 2, blocked: 0, paused: 0, completedToday: 3 };
  publish({ delegations: { ...counts, raw: 'PRIVATE' } });
  assert.deepEqual(read().delegations, counts);
  const example = '02' + 'a'.repeat(64);
  publish({ delegations: counts, workspacePublic: example });
  assert.equal(read().taskAccess, true);
  assert.ok(!JSON.stringify(read()).includes(example));
  publish({ delegations: counts, workspacePublic: example, stateWritable: false });
  assert.equal(read().taskAccess, undefined);
  const day = { events: 2, reminders: 1, overlaps: 1 };
  const agenda = { at: now - 5000, until: now + 2000, today: { ...day, title: 'PRIVATE' }, tomorrow: day };
  publish({ delegations: { ...counts, agenda } });
  assert.deepEqual(read().delegations.agenda, { at: now - 5000, today: day, tomorrow: day });
  assert.equal(read().remainingMs, 2000);
  for (const bad of [{ today: { ...day, overlaps: 2 } }, { tomorrow: null }, { at: now + 1 }, { until: now }]) {
    publish({ delegations: { ...counts, agenda: { ...agenda, ...bad } } });
    assert.deepEqual(read().delegations, counts);
  }
  publish({ delegations: { ...counts, active: -1 } });
  assert.equal(read().delegations, null);
  publish({ dsh: 'PRIVATE', receive: 'PRIVATE', consolePort: '18080' });
  assert.equal(read().dsh, null);
  assert.equal(read().receive, 'unknown');
  assert.equal(read().consolePort, null);
  for (const extra of [{ instance: '' }, { pid: '1234' }, { protocol: 1 }, { startedAt: receipt.at + 2 }]) {
    publish(extra);
    assert.deepEqual(read(), { state: 'invalid' });
  }
  publish();
  lock('2000');
  assert.equal(read().state, 'invalid');
  lock('1234');
  write('runtime-health.json', 'x'.repeat(16385));
  assert.equal(read().state, 'invalid');
  write('runtime-health.json', '{"unfinished":');
  assert.equal(read().state, 'invalid');
  fs.unlinkSync(path.join(config.bridgeRoot, 'state', 'bridge.lock'));
  assert.deepEqual(read(), { state: 'offline' });
});

test('workspace queue: separate expired and processing requests without exposing people or messages', t => {
  const { now, config, publish } = fixture(t);
  const read = () => readWorkspace(config, now);
  const legacy = read();
  assert.ok(!Object.hasOwn(legacy, 'promptQueue'));
  const row = { queued: 7, flushing: 3, backlog: {
    held: 2, ownerPrivate: 5, otherPrivate: 1, group: 1, wakes: 1, id: 'PRIVATE', body: 'PRIVATE',
  } };
  publish(row);
  assert.deepEqual(read(), { ...legacy, promptQueue: { waiting: 5, held: 2, flushing: 3 } });
  assert.deepEqual(readWorkspace(config, now + 30000), { state: 'stale' });
  publish({ queued: 1, backlog: { held: 1 }, flushing: 0 });
  assert.deepEqual(read().promptQueue, { waiting: 0, held: 1, flushing: 0 });
  publish({ queued: 0, backlog: { held: 0 }, flushing: 2 });
  assert.deepEqual(read().promptQueue, { waiting: 0, held: 0, flushing: 2 });
  publish({ ...row, backlog: { held: 8 } });
  assert.deepEqual(read().promptQueue, { flushing: 3 });
  for (const invalid of [undefined, null, '1', -1, 1.5, true, Number.MAX_SAFE_INTEGER + 1, { text: 'PRIVATE' }]) {
    publish({ ...row, queued: invalid });
    assert.deepEqual(read().promptQueue, { flushing: 3 });
    publish({ ...row, backlog: { held: invalid }, flushing: invalid });
    assert.deepEqual(read(), legacy);
    publish({ ...row, flushing: invalid });
    assert.deepEqual(read().promptQueue, { waiting: 5, held: 2 });
  }
});

test('workspace diagnosis: only coarse DSH reasons and strict policy booleans leave a fresh matching heartbeat', t => {
  const { now, config, publish, lock } = fixture(t);
  const read = () => readWorkspace(config, now);
  const legacy = read();
  for (const dshIssue of ['refused', 'timeout', 'auth', 'settings', 'mode', 'presets', 'missing', 'unknown']) {
    for (const policyReady of [false, true]) {
      publish({ dshIssue, policyReady, dshError: 'PRIVATE', dshAddress: 'PRIVATE', policy: { detail: 'PRIVATE' } });
      assert.deepEqual(read(), { ...legacy, dshIssue, policyReady });
    }
  }
  for (const bad of [null, 0, 1, '', 'false', 'AUTH', 'auth ', 'constructor', '__proto__', ['auth'], { reason: 'auth' }]) {
    publish({ dshIssue: bad, policyReady: bad });
    assert.deepEqual(read(), legacy);
  }
  for (const dsh of [true, undefined, null, 'false', 0]) {
    publish({ dsh, dshIssue: 'auth', policyReady: false });
    assert.deepEqual(read(), { ...legacy, dsh: dsh === true ? true : null, policyReady: false });
  }
  publish({ dshIssue: 'mode', policyReady: true });
  assert.deepEqual(readWorkspace(config, now + 30000), { state: 'stale' });
  lock('1235');
  assert.deepEqual(read(), { state: 'invalid' });
});

test('workspace diagnosis: task readiness requires explicit support without changing legacy or history access', t => {
  const { now, config, publish } = fixture(t);
  const counts = { enabled: true, active: 1, awaiting: 0, blocked: 0, paused: 0, completedToday: 0 };
  const base = { delegations: counts, workspacePublic: '02' + 'a'.repeat(64), policyReady: true, dshIssue: 'timeout' };
  const read = extra => {
    publish({ ...base, ...extra });
    const view = readWorkspace(config, now);
    assert.doesNotMatch(JSON.stringify(view), /PRIVATE|workspacePublic|workspaceTasks|instance|pid/);
    return view;
  };
  const legacy = read({});
  assert.equal(legacy.taskAccess, true);
  assert.ok(!Object.hasOwn(legacy, 'taskReady'));
  assert.deepEqual(read({ workspaceTasks: true }), { ...legacy, taskReady: true });
  for (const bad of [false, null, 'true', 1, {}, ['true']]) {
    assert.ok(!Object.hasOwn(read({ workspaceTasks: bad }), 'taskReady'));
  }
  for (const missing of [{ workspacePublic: 'PRIVATE' }, { stateWritable: false }, { storage: false }, { delegations: null }]) {
    const view = read({ workspaceTasks: true, ...missing });
    assert.ok(!Object.hasOwn(view, 'taskReady'));
    assert.ok(!Object.hasOwn(view, 'taskAccess'));
  }
  const history = read({ workspaceTasks: true, workspaceTaskHistory: true, delegations: { ...counts, enabled: false } });
  assert.equal(history.taskAccess, true);
  assert.equal(history.historyAccess, true);
  assert.ok(!Object.hasOwn(history, 'taskReady'));
});

test('snapshot RPC requires an authenticated owner and rejects caller paths and commands', async t => {
  const { config } = fixture(t);
  let invoke;
  apply({ connection: { rpc: { handle(channel, handler) {
    assert.equal(channel, '/whale-workspace');
    invoke = handler;
  } } } }, config);
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const controller = new AbortController();
  const call = (peer, body = {}, endpoint = 'snapshot') => invoke(endpoint, body, controller.signal, peer);
  for (const peer of [null, {}, { principal: { kind: 'agent' } }, { ...owner, signal: AbortSignal.abort() }]) {
    assert.equal((await call(peer)).error.code, 'forbidden');
  }
  for (const invalid of [null, [], { bridgeRoot: 'PRIVATE' }, { role: 'owner' }]) {
    assert.equal((await call(owner, invalid)).error.code, 'bad-request');
  }
  assert.equal((await call(owner, {}, 'restart')).ok, false);
  const result = await call(owner);
  assert.equal(result.value.state, 'snapshot');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|instance|bridgeRoot|pid/);
  controller.abort();
  assert.equal((await call(owner)).ok, false);
});

test('client registers matching DSH panel and navigation, loads the initial snapshot and disposes cleanly', async () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('package.json', plugin), 'utf8'));
  assert.equal(manifest.dsh.client.platform, 'web');
  let bundle;
  vm.runInNewContext(client, { window: { __ModuleLoader__: { load: value => { bundle = value; } } } });
  assert.equal(bundle.id, manifest.name);
  const entry = bundle.factory(id => { assert.equal(id, 'react'); return {}; });
  const active = new Map(), cleanups = [];
  let selection, target;
  entry.apply({
    layout: { selectPanel: key => { selection = key; } },
    connection: { isLoopback: false, rpc: { call: (...args) => { target = args; } } },
    slots: {
      inject(slot, bind) { cleanups.push(bind()); },
      register(def, component) {
        assert.equal(typeof component, 'function');
        active.set(def.name, def);
        return () => active.delete(def.name);
      },
    },
  });
  assert.equal(active.get('sidebar.panellist').id, active.get('main').key);
  const { workspace } = active.get('main').inject();
  assert.equal(workspace.local, false);
  const signal = new AbortController().signal;
  await workspace.read(signal);
  assert.equal(target[0], '/whale-workspace');
  assert.equal(target[1], 'snapshot');
  assert.equal(Object.keys(target[2]).length, 0);
  assert.equal(target[3], signal);
  workspace.back();
  assert.equal(selection, null);
  cleanups.reverse().forEach(fn => fn());
  assert.equal(active.size, 0);
  for (const [, page] of legacy.matchAll(/data-page="([\w-]+)"/g)) {
    assert.ok(client.includes("'" + page + "'"), 'unmapped console page ' + page);
  }
  assert.doesNotMatch(client, /innerHTML|localStorage|sessionStorage|document\.cookie|\bfetch\(/);
});

test('Cordis strict Proxy: apply(ctx) only reads injected keys and registers panels cleanly', () => {
  let bundle;
  vm.runInNewContext(client, {
    window: {
      __ModuleLoader__: { load: value => { bundle = value; } },
      ResizeObserver: class ResizeObserver { observe() {} disconnect() {} },
    },
  });
  const entry = bundle.factory(id => { assert.equal(id, 'react'); return {}; });
  const allowed = new Set(['slots', 'connection', 'layout']);
  const registered = new Map(), cleanups = [];
  const rawCtx = {
    layout: { panelInfo: {}, selectPanel: () => {} },
    connection: { isLoopback: true, rpc: { call: () => {} } },
    slots: {
      inject(slot, bind) { cleanups.push(bind()); },
      register(def, component) {
        assert.equal(typeof component, 'function');
        registered.set(def.name, def);
        return () => registered.delete(def.name);
      },
    },
  };
  const strictCtx = new Proxy(rawCtx, {
    get(target, key, receiver) {
      if (typeof key === 'string' && !allowed.has(key)) {
        throw new Error('cannot get property "' + String(key) + '" without inject');
      }
      return Reflect.get(target, key, receiver);
    },
    getOwnPropertyDescriptor(target, key) {
      if (typeof key === 'string' && !allowed.has(key)) return undefined;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  assert.doesNotThrow(() => entry.apply(strictCtx));
  assert.ok(registered.has('main'));
  assert.equal(registered.get('sidebar.panellist')?.label, '小鲸鱼');
  assert.ok(registered.has('sidebar.footer.action'));
  const { workspace } = registered.get('main').inject();
  assert.equal(workspace.standalone, false);
  assert.equal(workspace.openSnowlumaWebui, null);
  cleanups.reverse().forEach(fn => fn());
  assert.equal(registered.size, 0);
});

if (process.env.WHALE_TEST_REACT_DIR) test('workspace queue: system settings separate counts and remove expired snapshots at 320px', async t => {
  const { page, button, calls, errors } = await openWorkspace(t, client);
  await page.setViewportSize({ width: 320, height: 740 });
  const section = page.locator('.wh-prompt-queue');
  const counts = () => section.locator('.wh-prompt-counts span').allTextContents();
  const refresh = async (promptQueue, remainingMs = 30000) => {
    await page.evaluate(data => {
      window.reply = { ok: true, value: { state: 'snapshot', at: Date.now(), dsh: true, ...data } };
    }, { promptQueue, remainingMs });
    await button('刷新').click();
  };
  await button('系统设置').click();
  await section.waitFor();
  assert.deepEqual(await counts(), ['窗口内待处理 未核验', '过期待核对 未核验', '批次处理中 未核验']);
  await refresh({ waiting: 0, held: 1, flushing: 3, ownerPrivate: 'PRIVATE' });
  await section.getByText('过期待核对 1 条').waitFor();
  assert.deepEqual(await counts(), ['窗口内待处理 0 条', '过期待核对 1 条', '批次处理中 3 条']);
  assert.match(await section.textContent(), /不会自动补投/);
  assert.match(await section.textContent(), /尚在等候/);
  assert.doesNotMatch(await section.textContent(), /PRIVATE/);
  assert.ok(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth));
  await button('今日概览').click();
  assert.equal(await section.count(), 0);
  await button('系统设置').click();
  await refresh({ waiting: 9, held: 'PRIVATE', flushing: -1 });
  await section.getByText('窗口内待处理 9 条').waitFor();
  assert.deepEqual(await counts(), ['窗口内待处理 9 条', '过期待核对 未核验', '批次处理中 未核验']);
  assert.doesNotMatch(await section.textContent(), /补投|尚在等候|PRIVATE/);
  await refresh({ waiting: 2, held: 0, flushing: 0 }, 800);
  await section.getByText('窗口内待处理 2 条').waitFor();
  await section.waitFor({ state: 'detached' });
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

// Optional UI contract run with a trusted DSH dsh-client-ui-react/lib directory.
// Exercise the client in an offline, disposable browser context.
if (process.env.WHALE_TEST_REACT_DIR) test('DSH React workspace: responsive navigation, refresh, revocation and unmount', async t => {
  const { page, visible, button, calls, errors } = await openWorkspace(t, client);
  await button('今日概览').click();
  await visible('未就绪');
  await visible('今日完成');
  await visible('等你确认');
  await visible('提醒时间重叠 1 项');
  await button('我的日程').click();
  await visible('日历 0 项 · 提醒 1 项');
  await button('今日概览').click();
  await visible('有任务结果尚未持久化，暂缓重启。');
  assert.equal(await page.locator('nav button').count(), 9);
  for (const width of [320, 1024]) {
    await page.setViewportSize({ width, height: 780 });
    for (const item of await page.locator('nav button').all()) {
      const label = await item.textContent();
      if (!(await item.isVisible())) await page.locator('.wh-more > summary').click();
      assert.ok(await item.isVisible(), label);
      await item.focus();
      await page.keyboard.press('Enter');
      assert.equal(await item.getAttribute('aria-current'), 'page');
      if (label === '与我对话') await page.locator('.wh-desktop-form textarea').waitFor();
      else assert.equal(await page.locator('h2').first().textContent(), label);
      assert.equal(await page.locator('.wh-workspace').evaluate(el => el.scrollWidth <= el.clientWidth), true);
      for (const anchor of await page.getByRole('link').all()) {
        const url = new URL(await anchor.getAttribute('href'));
        assert.equal(url.origin, 'http://127.0.0.1:18080');
        assert.equal(url.search, '');
        assert.ok(legacy.includes('data-page="' + url.hash.slice(1) + '"'));
      }
    }
  }
  await button('切回开发空间').click();
  assert.equal(await page.evaluate(() => window.panel), null);
  await page.evaluate(() => window.mount(false));
  await button('系统设置').click();
  await visible('远程工作台不提供本机控制台入口。');
  assert.equal(await page.getByRole('link').count(), 0);
  const status = async message => {
    const menu = page.locator('.wh-options');
    // An expiry re-render closes open popovers. Open the menu after the status transition.
    await menu.getByText(message, { exact: true }).waitFor({ state: 'attached' });
    if (!(await menu.evaluate(el => el.open))) await menu.locator('summary').click();
    await menu.getByText(message, { exact: true }).waitFor({ state: 'visible' });
    await menu.locator('summary').click();
  };
  const refresh = async reply => {
    await page.evaluate(value => { window.reply = value; }, reply);
    await button('刷新').click();
  };
  await refresh({ ok: true, value: { state: 'offline' } });
  await status('没有可用的运行记录。请检查桥接是否已启动。');
  await page.evaluate(() => { window.reply = new Promise(resolve => { window.old = resolve; }); });
  await button('刷新').click();
  await refresh({ ok: false, error: { code: 'forbidden', message: 'forbidden', details: {} } });
  await page.evaluate(() => window.old({ ok: true, value: { state: 'snapshot', at: 1, remainingMs: 10000 } }));
  await status('仅限 DSH 主人访问。');
  assert.equal(await page.locator('.wh-card').count(), 0);
  await refresh({ ok: true, value: { state: 'snapshot', at: 1, remainingMs: 40 } });
  await status('状态已过期，请刷新。');
  await page.evaluate(() => window.dispose());
  assert.equal(await page.locator('#root > *').count(), 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});
