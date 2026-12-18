import test from 'node:test';
import assert from 'node:assert/strict';
import { isQuietNow } from '../services/persona/quiet-hours.js';
import { notificationPolicy, describeNotifications } from '../runtime/kernel/notification-policy.js';

const local = (hour, minute, sec = 0, ms = 0) => new Date(2026, 4, 4, hour, minute, sec, ms).getTime();
const night = Object.freeze({ enabled: true, start: '23:30', end: '8:30' });
const morning = Object.freeze({ enabled: true, start: '9:00', end: '09:45' });
const rules = Object.freeze({ commitments: night, life: morning });
const report = (at, source = rules) => notificationPolicy(source, at);
const title = '通知与静默（本机时间）';

test('two independent channels use the real half-open quiet rule and canonical HH:mm', () => {
  const at = local(9, 0);
  const expected = {
    at, until: at + 30000,
    commitments: { enabled: true, start: '23:30', end: '08:30', active: false, allDay: false },
    life: { enabled: true, start: '09:00', end: '09:45', active: true, allDay: false },
  };
  assert.deepEqual(report(at), expected);
  for (let minute = 0; minute < 1440; ++minute) {
    const time = local(0, minute);
    const result = report(time);
    assert.equal(result.commitments.active, isQuietNow(night, new Date(time)));
    assert.equal(result.life.active, isQuietNow(morning, new Date(time)));
  }
});

test('half-open transitions, midnight and unchanged minutes have distinct lifetimes', () => {
  for (const [h, m] of [[8, 30], [9, 0], [9, 45], [23, 30], [24, 0]]) {
    const edge = local(h, m);
    assert.equal(report(edge - 1).until, edge);
    assert.equal(report(edge - 29123).until, edge);
    assert.equal(report(edge - 30001).until, edge - 1);
    assert.equal(report(edge).until, edge + 30000);
  }
  const inner = local(9, 8, 59, 999);
  assert.equal(report(inner).until, inner + 30000);
  const disabled = { life: { enabled: false } };
  assert.equal(report(local(24, 0) - 12, disabled).until, local(24, 0));
});

test('equal start and end means all-day quiet even when one hour uses a single digit', () => {
  const source = { commitments: { enabled: true, start: '9:00', end: '09:00' } };
  for (const time of [local(0, 0), local(9, 0) - 1, local(9, 0), local(21, 4)]) {
    const policy = report(time, source);
    assert.deepEqual(policy.commitments, {
      enabled: true, start: '09:00', end: '09:00', active: true, allDay: true,
    });
    assert.equal(policy.life, null);
    assert.match(describeNotifications(policy), /全天静默，起止均为 09:00/);
  }
});

test('disabled projects only enabled:false and does not mean the channel is unavailable', () => {
  const at = local(23, 40);
  assert.deepEqual(report(at, {
    commitments: { enabled: false },
    life: { ...night, enabled: false, privateData: 'secret' },
  }), { at, until: at + 30000, commitments: { enabled: false }, life: { enabled: false } });
  const policy = report(at, { commitments: null, life: { enabled: false } });
  assert.deepEqual(report(at, { life: { enabled: false, start: undefined, end: undefined } }), policy);
  assert.deepEqual(policy, { at, until: at + 30000, commitments: null, life: { enabled: false } });
  const message = describeNotifications(policy);
  assert.match(message, /委托提醒与每日待办订阅 · 暂时无法核对静默时段/);
  assert.match(message, /生活管家推送 · 静默时段已关闭/);
});

test('bad times, incompatible types and invalid epochs never degrade to disabled', () => {
  const badRules = [null, undefined, false, [], {}, { start: '09:00', end: '11:30' },
    { ...night, enabled: 1 }, { ...night, enabled: 'false' }, { enabled: true },
    { ...night, start: '24:00' }, { ...night, end: '23:60' }, { ...night, start: '９:００' },
    { ...night, start: '7:5' }, { ...night, end: '08:30:00' }, { ...night, end: '08:30\nsecret' },
    { ...night, start: ['23:30'] }, Object.create(night), { enabled: false, start: 'bad' }];
  for (const bad of badRules) {
    assert.equal(report(local(12, 0), { commitments: bad, life: null }), null);
    const policy = report(local(12, 0), { commitments: night, life: bad });
    assert.equal(policy.life, null);
    assert.equal(policy.commitments.enabled, true);
  }
  for (const bad of [null, -1, 0, 1.5, Infinity, 253402300800000, Number.MAX_SAFE_INTEGER, '10000']) {
    assert.equal(report(bad), null);
  }
  for (const source of [null, {}, [], true]) assert.equal(report(local(8, 5), source), null);
});

test('a throwing source cannot leak its details, and unrelated metadata is never read', () => {
  const source = {
    get commitments() { throw new Error('secret-1'); },
    life: { ...morning, url: 'secret-2', get token() { throw new Error('secret-3'); } },
  };
  const policy = report(local(9, 5), source);
  assert.equal(policy.commitments, null);
  assert.equal(policy.life.active, true);
  assert.doesNotMatch(JSON.stringify(policy) + describeNotifications(policy), /secret|url|token/);
  assert.equal(report(local(9, 5), { life: { enabled: true, get start() { throw Error(); }, end: '1:00' } }), null);
});

test('plain-language summary identifies both scopes and distinguishes queries from subscriptions', () => {
  const text = describeNotifications(report(local(23, 35)));
  assert.equal(text.split('\n')[0], title);
  assert.match(text, /委托提醒与每日待办订阅 · 23:30 至 次日 08:30，当前静默/);
  assert.match(text, /生活管家推送 · 09:00 至 09:45，当前不在静默时段/);
  assert.match(text, /每日待办过日不补发/);
  assert.match(text, /项目论文跳过当次推送/);
  assert.match(text, /手动查询.*不会开启订阅/);
  assert.doesNotMatch(text, /全部顺延|都会顺延/);
});

test('unavailable, malformed and invalid-lifetime input cannot claim quiet hours were turned off', () => {
  const valid = report(local(23, 33), { commitments: { enabled: false } });
  for (const data of [null, undefined, {}, { ...valid, until: valid.at }, { ...valid, until: valid.until + 1 },
    { ...valid, commitments: { enabled: true, start: 'secret' } }]) {
    const text = describeNotifications(data);
    assert.equal(text.split('\n')[0], title);
    assert.match(text, /暂时无法核对/);
    assert.doesNotMatch(text, /secret|关闭|未开启|停用|当前静默/);
  }
});
