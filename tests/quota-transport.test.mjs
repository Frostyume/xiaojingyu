import test from 'node:test';
import assert from 'node:assert/strict';
import { validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { receiveQuota } from '../integrations/dsh/whale-workspace/lib/quota-transport.js';

const t = new Date(2026, 10, 2, 23, 59, 51).getTime();
const until = t + 900000, revision = 'b'.repeat(32);
const usage = { day: '2026-11-02', at: t, until: t + 9000, used: 1, reserved: 2 };
const current = { state: 'ready', until, revision, limit: null, updatedAt: 0, outcome: 'current', usage };
const save = { op: 'quotaSave', limit: 0, revision, turn: 'c'.repeat(32) };
const saved = { ...current, updatedAt: t, outcome: 'saved', revision: 'd'.repeat(32), limit: 0 };
const read = { op: 'quotaRead' };
const connect = { op: 'quotaConnect' };
const pending = { state: 'pending', code: 'a'.repeat(12), until: t + 120000 };
const link = () => {
  const session = {};
  receiveQuota(pending, connect, session, t, t);
  receiveQuota(current, read, session, t, t);
  return session;
};

test('quota transport: zero pauses, null clears, cross-scope flags and coerced numbers fail closed', () => {
  for (const internal of [false, true]) {
    for (const op of ['quotaConnect', 'quotaRead', 'quotaClose']) {
      assert.ok(validRequest({ op }, internal));
      assert.equal(validRequest({ op, code: pending.code }, internal), false);
    }
    for (const limit of [null, 0, 1, 99]) assert.ok(validRequest({ ...save, limit }, internal));
    for (const delta of [{ op: 'quietSave' }, { rule: null }, { revision: 1 }, { turn: '' }, { usage },
      ...['0', true, false, 100, -1, 1.1, undefined, NaN, [], {}].map(limit => ({ limit }))]) {
      assert.equal(validRequest({ ...save, ...delta }, internal), false);
    }
  }
});

test('quota transport: local date, observation time, amount and midnight bound the snapshot', () => {
  const scope = link();
  assert.equal(scope.visibleUntil, usage.until);
  assert.equal(receiveQuota(current, read, scope, t + 200, t).remainingMs, 8800);
  assert.equal(receiveQuota({ ...current, usage: null }, read, scope, t, t).remainingMs, 9000);
  for (const delta of [{ at: t - 1 }, { at: t + 2 }, { until: usage.until + 1 }, { day: '2026-11-03' },
    { used: -1 }, { reserved: false }, { used: Number.MAX_SAFE_INTEGER }, { target: 'other' }]) {
    assert.throws(() => receiveQuota({ ...current, usage: { ...usage, ...delta } }, read, scope, t, t));
  }
  assert.throws(() => receiveQuota(current, read, scope, usage.until, t));
  assert.throws(() => receiveQuota(pending, { op: 'quietConnect' }, {}, t, t));
});

test('quota transport: exact save and clear receipts; stale or unreadable counters never fabricate a zero', () => {
  const scope = link();
  for (const delta of [{ limit: 1 }, { limit: null }, { usage: undefined }, { updatedAt: 0 },
    { rule: null }, { revision }, { revision, outcome: 'stale' }, { until: t + 800000 }]) {
    assert.throws(() => receiveQuota({ ...saved, ...delta }, save, scope, t, t));
    assert.equal(scope.revision, revision);
  }
  assert.equal(receiveQuota(saved, save, scope, t, t).limit, 0);
  const clear = { ...save, revision: saved.revision, limit: null };
  assert.equal(receiveQuota({ ...current, outcome: 'deleted' }, clear, scope, t, t).limit, null);
  assert.equal(receiveQuota({ ...saved, outcome: 'stale', usage: null }, save, link(), t, t).usage, null);
});
