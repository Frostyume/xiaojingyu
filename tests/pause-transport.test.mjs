import test from 'node:test';
import assert from 'node:assert/strict';
import { validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { receivePause } from '../integrations/dsh/whale-workspace/lib/quiet-transport.js';

const t = 1800000000000;
const pending = { state: 'pending', code: 'a'.repeat(12), until: t + 120000 };
const until = t + 900000, revision = 'b'.repeat(32);
const current = { state: 'ready', until, revision, paused: null, updatedAt: 0, outcome: 'current' };
const save = { op: 'pauseSave', paused: true, revision, turn: 'c'.repeat(32) };
const saved = { ...current, updatedAt: t, outcome: 'saved', revision: 'd'.repeat(32), paused: true };
const read = { op: 'pauseRead' };
const connect = { op: 'pauseConnect' };

test('pause transport: cannot substitute a single task grant, another setting or a false value', () => {
  const task = { op: 'pause', id: 'c_' + 'e'.repeat(16), page: 0, revision: 'c'.repeat(64) };
  for (const internal of [false, true]) {
    for (const body of [task, save, { ...save, paused: null }, read, connect, { op: 'pauseClose' }]) {
      assert.ok(validRequest(body, internal));
    }
    for (const body of [{ op: 'pause' }, { op: ['pauseRead'] }, { ...task, op: 'pauseSave' },
      { ...save, op: 'pause' }, { ...save, limit: 1 }, { ...save, turn: undefined }, { ...save, revision: '' },
      ...[false, 'true', 1, 0, [], {}, undefined].map(paused => ({ ...save, paused }))]) {
      assert.equal(validRequest(body, internal), false);
    }
  }
});

test('pause transport: distinct approval, exact operation, fresh snapshot, no extra fields', () => {
  const link = {};
  assert.throws(() => receivePause(current, read, link, t, t));
  assert.throws(() => receivePause(pending, { op: 'pause' }, link, t, t));
  assert.equal(receivePause(pending, connect, link, t, t).remainingMs, 120000);
  assert.equal(receivePause(current, read, link, t + 300, t).remainingMs, 29700);
  for (const delta of [{ paused: false }, { paused: null }, { rule: null }, { usage: null }, { updatedAt: 0 },
    { revision, outcome: 'stale' }, { outcome: 'deleted' }, { resumedAt: 0 }, { until: until - 1 }]) {
    assert.throws(() => receivePause({ ...saved, ...delta }, save, link, t + 400, t));
    assert.equal(link.revision, revision);
  }
  assert.equal(receivePause(saved, save, link, t + 400, t).paused, true);
  const clear = { ...save, revision: saved.revision, paused: null };
  assert.throws(() => receivePause({ ...current, outcome: 'deleted' }, clear, link, t + 30000, t));
  assert.equal(receivePause({ ...current, outcome: 'deleted' }, clear, link, t + 500, t).paused, null);
});
