import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspaceApps } from '../runtime/kernel/workspace-apps.js';

const settings = { state: 'available', hasKeywords: true, daily: true, time: '09:00', timezone: 'Asia/Shanghai' };
const denied = { state: 'denied' };
const unavailable = { state: 'unavailable' };

function fixture(legacy = false) {
  const paper = { enabled: true, keywords: ['private keyword'], frequency: 'daily', time: settings.time };
  const lifeButler = { enabled: true, modules: { paper } };
  const cfg = { ownerQQ: '7', simulation: { lifeButler } };
  const state = { at: Date.now(), allowed: true, calls: 0, read: () => settings };
  const apps = createWorkspaceApps({
    cfg, now: () => state.at, allowed: () => state.allowed, life: () => null,
    // Deliberately give this fixture no path, file, database or running service.
    writer: { get configFile() { throw new Error('no settings file'); } },
    paperStatus: legacy ? undefined : () => { state.calls++; return state.read(); },
  });
  const request = (op = 'appRead', peer = 'one') => apps.execute(peer, { op }, state.at + 5000, () => true);
  function approve() {
    const pending = request('appConnect');
    assert.equal(pending.state, 'pending');
    apps.consent('授权应用台 ' + pending.code, state.at, 'grant').committed();
  }
  return { cfg, state, paper, lifeButler, request, approve, apps };
}

test('only a granted inventory read or reconnect can inspect the owner paper policy', () => {
  const { request, approve, state, apps } = fixture();
  assert.deepEqual(request(), denied);
  const pending = request('appConnect');
  assert.deepEqual(request(), pending);
  approve();
  assert.deepEqual(request('appRead', 'other'), denied);
  assert.equal(state.calls, 0);
  state.read = () => ({ ...settings, keywords: ['private keyword'], title: 'private title',
    code: 'private code', link: 'https://private.invalid/', approval: 'private approval' });
  for (const op of ['appRead', 'appConnect']) {
    const reply = request(op);
    assert.deepEqual(reply.apps.projectPapers, settings);
    assert.doesNotMatch(JSON.stringify(reply), /private/i);
  }
  for (const op of ['appApply', 'appCancel', 'appPrepare']) {
    assert.equal(request(op).apps.projectPapers, undefined);
  }
  apps.consent('撤销应用台');
  assert.deepEqual(request(), denied);
  assert.equal(state.calls, 2);
});

test('paper mode stays separate from the ordinary switch and can use a different schedule timezone', () => {
  const { request, approve, state, paper, lifeButler } = fixture();
  approve();
  for (const value of [
    { ...settings, state: 'setup', daily: false, hasKeywords: false },
    settings, { ...settings, state: 'active', time: '19:45', timezone: 'America/New_York' },
    { ...settings, state: 'paused', hasKeywords: false, timezone: 'UTC' },
  ]) {
    state.read = () => value;
    assert.deepEqual(request().apps.projectPapers, value);
  }
  state.read = () => ({ ...settings, state: 'active' });
  paper.enabled = false;
  assert.deepEqual(request().apps.projectPapers, unavailable);
  paper.enabled = true;
  lifeButler.enabled = false;
  assert.deepEqual(request().apps.projectPapers, unavailable);
  state.read = () => ({ ...settings, state: 'paused' });
  assert.equal(request().apps.projectPapers.state, 'paused');
});

test('invalid modes, dates and callback failures cannot expose settings or break other controls', () => {
  const { request, approve, state } = fixture();
  approve();
  for (const invalid of [null, {}, unavailable, { ...settings, state: 'private mode' },
    { ...settings, state: 'active', daily: false }, { ...settings, hasKeywords: false },
    { ...settings, state: 'paused', daily: 1 }, { ...settings, state: 'setup', hasKeywords: 'yes' },
    { ...settings, time: '24:00' }, { ...settings, time: ['09:00'] }, { ...settings, time: '10:60' },
    { ...settings, timezone: 'Not/ARealTimezone' }, { ...settings, timezone: '../private' },
    { ...settings, timezone: 'UTC\nprivate' }, { ...settings, timezone: ['Asia/Shanghai'] }]) {
    state.read = () => invalid;
    assert.deepEqual(request().apps.projectPapers, unavailable);
  }
  state.read = () => { throw new Error('private keyword'); };
  const reply = request();
  assert.deepEqual(reply.apps.projectPapers, unavailable);
  assert.equal(reply.apps.rows.find(row => row.id === 'paper').enabled, true);
  assert.doesNotMatch(JSON.stringify(reply), /private/i);
  const legacy = fixture(true);
  legacy.approve();
  assert.equal(Object.hasOwn(legacy.request().apps, 'projectPapers'), false);
});

test('a changed owner, expired grant or revoked permission cannot receive a stale status', () => {
  for (const revoke of [
    ({ state }) => { state.at += 15 * 60000; },
    ({ cfg }) => { cfg.ownerQQ = '8'; },
    ({ state }) => { state.allowed = false; },
  ]) {
    const context = fixture();
    context.approve();
    context.state.read = () => { revoke(context); return settings; };
    assert.deepEqual(context.request(), denied);
    assert.deepEqual(context.request(), denied);
    assert.equal(context.state.calls, 1);
  }
});
