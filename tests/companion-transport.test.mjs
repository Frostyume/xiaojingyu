import test from 'node:test';
import assert from 'node:assert/strict';
import { validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { receiveCompanion } from '../integrations/dsh/whale-workspace/lib/quiet-transport.js';

const at = 1800000000000, until = at + 900000;
const read = { op: 'companionRead' }, connect = { op: 'companionConnect' };
const pending = { state: 'pending', code: 'b'.repeat(12), until: at + 120000 };
const revision = 'c'.repeat(32), turn = 'd'.repeat(32);
const current = { state: 'ready', until, blocked: null, revision, updatedAt: 0, outcome: 'current' };
const save = { op: 'companionSave', blocked: 'topic', revision, turn };
const saved = { ...current, revision: 'e'.repeat(32), blocked: 'topic', updatedAt: at + 500, outcome: 'saved' };

test('companion transport accepts only the four choices and an exact operation envelope', () => {
  for (const internal of [false, true]) {
    for (const body of [read, connect, { op: 'companionClose' },
      ...[null, 'topic', 'followup', 'both'].map(blocked => ({ ...save, blocked }))]) {
      assert.equal(validRequest(body, internal), true);
    }
    for (const body of [{ ...read, code: pending.code }, { ...save, op: 'pauseSave' }, { ...save, paused: true },
      { ...save, turn: '' }, { ...save, revision: turn.toUpperCase() }, { op: ['companionRead'] },
      ...[false, true, 1, 'none', 'TOPIC', 'followUp', [], {}, undefined].map(blocked => ({ ...save, blocked }))]) {
      assert.equal(validRequest(body, internal), false);
    }
  }
});

test('companion transport checks challenge, scope, choice, snapshot and clock before updating the view', () => {
  const link = {};
  assert.throws(() => receiveCompanion(current, read, link, at, at));
  assert.throws(() => receiveCompanion(pending, { op: 'pauseConnect' }, link, at, at));
  assert.throws(() => receiveCompanion({ ...pending, until: pending.until + 1 }, connect, link, at, at));
  assert.equal(receiveCompanion(pending, connect, link, at + 100, at).remainingMs, 119900);
  assert.throws(() => receiveCompanion({ ...pending, until: pending.until - 1 }, read, link, at + 200, at));
  assert.equal(receiveCompanion(current, read, link, at + 500, at).remainingMs, 29500);
  assert.throws(() => receiveCompanion(pending, connect, link, at + 500, at));
  for (const patch of [{ blocked: 'both' }, { blocked: 'followup' }, { blocked: null }, { blocked: '' },
    { paused: true }, { code: pending.code }, { updatedAt: 0 }, { revision }, { outcome: 'deleted' }, { until: until + 1 }]) {
    assert.throws(() => receiveCompanion({ ...saved, ...patch }, save, link, at + 800, at));
    assert.equal(link.revision, revision);
  }
  assert.throws(() => receiveCompanion(saved, save, link, at + 30000, at));
  assert.throws(() => receiveCompanion(saved, { ...save, op: 'pauseSave' }, link, at + 900, at));
  assert.deepEqual(receiveCompanion(saved, save, link, at + 900, at), { ...saved, remainingMs: 29100 });
  assert.throws(() => receiveCompanion(saved, save, link, at + 1000, at));
  assert.throws(() => receiveCompanion({ state: 'denied', blocked: null }, read, link, at, at));
  assert.throws(() => receiveCompanion(current, read, link, until, until));
});

test('companion transport distinguishes clearing the rule from a stale or denied change', () => {
  const link = { authorized: true, until, revision };
  const conflict = { ...saved, outcome: 'stale', blocked: 'followup' };
  assert.equal(receiveCompanion(conflict, save, link, at + 700, at).blocked, 'followup');
  const clear = { ...save, revision: link.revision, blocked: null };
  assert.throws(() => receiveCompanion({ ...current, outcome: 'deleted', updatedAt: at }, clear, link, at + 900, at));
  assert.equal(receiveCompanion({ ...current, outcome: 'deleted' }, clear, link, at + 900, at).blocked, null);
  assert.deepEqual(receiveCompanion({ state: 'denied' }, read, link, at, at), { state: 'denied' });
  assert.deepEqual(receiveCompanion({ state: 'closed' }, { op: 'companionClose' }, link, at, at), { state: 'closed' });
});
