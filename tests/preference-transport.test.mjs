import test from 'node:test';
import assert from 'node:assert/strict';
import { validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { receivePreference } from '../integrations/dsh/whale-workspace/lib/preference-transport.js';

const now = 1800000000000;
const until = now + 900000;
const revision = 'a'.repeat(32);
const active = { state: 'ready', until, revision, style: 'default', outcome: 'current', updatedAt: 0 };
const read = { op: 'preferenceRead' };
const save = { op: 'preferenceSave', style: 'steps', revision, turn: 'b'.repeat(32) };
const saved = { ...active, style: 'steps', outcome: 'saved', updatedAt: now, revision: 'c'.repeat(32) };
const challenge = { state: 'pending', until: now + 120000, code: 'a'.repeat(12) };

test('preference transport: only enumerated styles with an exact revision and turn can be saved', () => {
  for (const mode of [true, false]) {
    for (const op of ['preferenceConnect', 'preferenceClose', 'preferenceRead']) {
      assert.ok(validRequest({ op }, mode));
      assert.equal(validRequest({ op, style: 'steps' }, mode), false);
    }
    for (const style of ['brief', 'default', 'conclusion', 'steps']) {
      assert.ok(validRequest({ ...save, style }, mode));
    }
    for (const extra of [{ style: 'free-form' }, { style: ['steps'] }, { owner: 'owner:1' },
      { prompt: 'override' }, { turn: 'turn' }, { revision: null }, { style: 'steps ' }]) {
      assert.equal(validRequest({ ...save, ...extra }, mode), false);
    }
  }
});

test('preference transport: verify response type, origin, timing, update receipt and closed view', () => {
  const link = {};
  const receive = (value, request = read, time = now) => receivePreference(value, request, link, time);
  assert.deepEqual(receive(challenge, { op: 'preferenceConnect' }), { ...challenge, remainingMs: 120000 });
  for (const value of [{ ...challenge, code: 'incorrect' }, { ...challenge, style: 'steps' },
    { ...challenge, until: challenge.until + 1 }, { ...active, owner: 'owner:2' }, { ...active, until: now },
    { ...active, revision: {} }, { ...active, style: 'brief' }, { ...active, until: until + 1 },
    { ...active, style: 'not valid', updatedAt: now }, { ...active, updatedAt: now },
    saved, { state: 'denied', style: 'steps' }]) assert.throws(() => receive(value));
  assert.throws(() => receive(saved, save));
  assert.throws(() => receive(saved, { op: 'preferenceConnect' }));
  assert.deepEqual(link, {});
  const directLink = {};
  assert.deepEqual(receivePreference(active, { op: 'preferenceConnect' }, directLink, now), { ...active, remainingMs: 30000 });
  assert.equal(directLink.authorized, true);
  assert.deepEqual(receive(active), { ...active, remainingMs: 30000 });
  assert.throws(() => receive(challenge));
  assert.throws(() => receive({ ...saved, until: until - 1 }, save));
  assert.throws(() => receive({ ...saved, style: 'brief' }, save));
  assert.throws(() => receive({ ...saved, revision }, save));
  assert.throws(() => receive({ ...saved, outcome: 'deleted' }, save));
  assert.throws(() => receive(saved, { ...save, revision: saved.revision }));
  assert.deepEqual(receive(saved, save), { ...saved, remainingMs: 30000 });
  assert.equal(link.revision, saved.revision);
  const change = { ...save, revision: saved.revision, style: 'default' };
  const stale = { ...active, outcome: 'stale' };
  assert.throws(() => receive({ ...stale, revision: change.revision }, change));
  assert.equal(link.revision, saved.revision);
  assert.deepEqual(receive(stale, change), { ...stale, remainingMs: 30000 });
  assert.equal(link.revision, revision);
  assert.equal(link.visibleUntil, now + 30000);
  const deleted = { ...active, outcome: 'deleted', revision: 'd'.repeat(32) };
  assert.deepEqual(receive(deleted, { ...change, revision }), { ...deleted, remainingMs: 30000 });
  assert.equal(receive({ ...deleted, outcome: 'current' }, read, until - 5).remainingMs, 5);
  assert.throws(() => receive(active, read, until));
  assert.deepEqual(receive({ state: 'closed' }, { op: 'preferenceClose' }), { state: 'closed' });
});
