import test from 'node:test';
import assert from 'node:assert/strict';
import { validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { receiveQuiet } from '../integrations/dsh/whale-workspace/lib/quiet-transport.js';

const t = 1800000000000;
const pending = { state: 'pending', code: 'a'.repeat(12), until: t + 120000 };
const until = t + 900000, revision = 'b'.repeat(32);
const current = { state: 'ready', until, revision, rule: null, updatedAt: 0, outcome: 'current' };
const save = { op: 'quietSave', rule: { start: '22:05', end: '09:45' }, revision, turn: 'c'.repeat(32) };
const saved = { ...current, updatedAt: t, outcome: 'saved', revision: 'd'.repeat(32), rule: save.rule };
const read = { op: 'quietRead' };
const connect = { op: 'quietConnect' };
const link = () => {
  const session = {};
  receiveQuiet(pending, connect, session, t, t);
  receiveQuiet(current, read, session, t, t);
  return session;
};

test('quiet transport: exact requests, including overnight, all-day and clearing', () => {
  for (const internal of [false, true]) {
    for (const op of ['quietConnect', 'quietRead', 'quietClose']) {
      assert.ok(validRequest({ op }, internal));
      assert.equal(validRequest({ op, code: pending.code }, internal), false);
    }
    for (const rule of [null, save.rule, { start: '00:00', end: '00:00' }, { start: '00:01', end: '23:59' }]) {
      assert.ok(validRequest({ ...save, rule }, internal));
    }
    for (const delta of [{ op: 'quietSet' }, { revision: '' }, { turn: 'abcd' }, { grant: true },
      ...[false, undefined, [], {}, { start: '12:00', end: '23:60' }, { ...save.rule, start: '7:10' },
        { ...save.rule, end: '24:00' }, { ...save.rule, end: ['12:00'] }, { ...save.rule, all: true }].map(rule => ({ rule }))]) {
      assert.equal(validRequest({ ...save, ...delta }, internal), false);
    }
  }
});

test('quiet transport: challenge, read and receipt bind the exact action and start of the edit window', () => {
  const scope = {};
  assert.throws(() => receiveQuiet(current, read, scope, t, t));
  assert.equal(receiveQuiet(pending, connect, scope, t, t).remainingMs, 120000);
  assert.throws(() => receiveQuiet({ ...pending, until: t + 119000 }, read, scope, t, t));
  assert.equal(receiveQuiet(current, read, scope, t + 900, t).remainingMs, 29100);
  assert.equal(scope.visibleUntil, t + 30000);
  assert.deepEqual(receiveQuiet(saved, save, scope, t + 1250, t + 1000).rule, save.rule);
  assert.equal(scope.revision, saved.revision);
  assert.throws(() => receiveQuiet(saved, save, scope, t + 1250, t + 1000));
  const clear = { ...save, rule: null, revision: saved.revision, turn: '3'.repeat(32) };
  assert.equal(receiveQuiet({ ...current, outcome: 'deleted' }, clear, scope, t + 11000, t + 10000).rule, null);
  assert.equal(receiveQuiet({ ...saved, outcome: 'stale' }, save, link(), t, t).outcome, 'stale');
  assert.equal(receiveQuiet({ ...current, until: t + 1000 }, read, { challengeUntil: t + 900 }, t, t).remainingMs, 1000);
});

test('quiet transport: malformed, extended, substituted and extra fields cannot update the grant', () => {
  for (const delta of [{ until: t }, { until: t + 899000 }, { outcome: 'current' },
    { state: 'busy' }, { revision }, { updatedAt: 0 }, { owner: 'private' },
    { rule: null }, { rule: { ...save.rule, end: '07:30' } }, { rule: { ...save.rule, source: 'other' } }]) {
    const scope = link();
    assert.throws(() => receiveQuiet({ ...saved, ...delta }, save, scope, t + 10, t));
    assert.equal(scope.revision, revision);
    assert.equal(scope.until, until);
  }
  assert.throws(() => receiveQuiet(pending, read, link(), t, t));
  assert.throws(() => receiveQuiet(current, read, link(), t + 30000, t));
  assert.throws(() => receiveQuiet({ state: 'denied', rule: null }, read, link(), t, t));
  assert.throws(() => receiveQuiet({ state: 'closed' }, read, link(), t, t));
  assert.deepEqual(receiveQuiet({ state: 'closed' }, { op: 'quietClose' }, link(), t, t), { state: 'closed' });
});
