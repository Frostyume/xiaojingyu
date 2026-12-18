import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createSupervisorPoll } from '../runtime/kernel/supervisor.js';
import { readWorkspace } from '../integrations/dsh/whale-workspace/lib/index.js';

const now = +new Date(2026, 5, 8, 9, 15);
const counts = { enabled: true, active: 4, awaiting: 2, paused: 0, blocked: 0, completedToday: 1 };
const brief = { at: now, date: '2026-06-08', until: now + 7000, total: 5, waiting: 1,
  overdue: 1, scheduled: 3, events: 2, reminders: 4, overlaps: 1 };
const identity = { pid: 1267, instance: randomUUID(), protocol: 2, startedAt: now - 5000, at: now };
const access = { workspacePublic: '02' + '1'.repeat(64), workspaceTasks: true, storage: true, stateWritable: true };
function fixture(t) {
  const bridgeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-brief-host-'));
  const dir = path.join(bridgeRoot, 'state');
  t.after(() => fs.rmSync(bridgeRoot, { recursive: true, force: true }));
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'bridge.lock'), String(identity.pid));
  const read = (at = now) => readWorkspace({ bridgeRoot }, at);
  const publish = (value, extra) => fs.writeFileSync(path.join(dir, 'runtime-health.json'),
    JSON.stringify({ ...identity, ...access, delegations: { ...counts, brief: value }, ...extra }));
  return { dir, publish, read };
}

test('today brief host: stamp after polling the mailbox, without accepting a future restart', t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const { dir, read } = fixture(t);
  const request = { id: randomUUID(), instance: identity.instance, pid: identity.pid, at: now + 7 };
  fs.writeFileSync(path.join(dir, 'restart-request.json'), JSON.stringify(request));
  let prepared = 0;
  const poll = createSupervisorPoll({ dir, pid: identity.pid, guarded: true, instance: identity.instance,
    status() {
      t.mock.timers.tick(11);
      return { ...access, delegations: { ...counts, brief: { ...brief, at: Date.now() } } };
    },
    log: () => {}, prepareRestart() { prepared++; return false; }, shutdown() { assert.fail('unexpected restart'); },
  });
  poll();
  const first = read(Date.now());
  assert.equal(first.at, now + 11);
  assert.equal(first.delegations.brief.at, first.at);
  assert.equal(prepared, 0);
  poll();
  assert.equal(prepared, 1);
  poll();
  assert.equal(prepared, 1);
});

test('today brief host: exact counts only, distinguish unknown from zero and cap the snapshot', t => {
  const { read, publish } = fixture(t);
  publish(brief);
  const view = read();
  assert.deepEqual(view.delegations.brief, brief);
  assert.equal(view.remainingMs, 7000);
  assert.deepEqual(read(brief.until).delegations, counts);
  for (const pair of [{ events: null, overlaps: null }, { events: 0, overlaps: 0 }]) {
    publish({ ...brief, ...pair });
    assert.deepEqual(read().delegations.brief, { ...brief, ...pair });
  }
  for (const invalid of [
    { title: 'do-not-project' }, { at: now + 1 }, { date: '2026-06-09' }, { date: '2026-02-30' },
    { until: now }, { until: now + 300001 }, { total: 7 }, { total: '5' }, { scheduled: -1 },
    { waiting: 1.5 }, { reminders: -1 }, { events: null }, { overlaps: null }, { events: 0 },
    { overlaps: 5 }, { overdue: -1, waiting: 3 }, { reminders: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    publish({ ...brief, ...invalid });
    assert.deepEqual(read().delegations, counts);
  }
  const beforeMidnight = +new Date(2026, 5, 8, 23, 59, 59);
  publish({ ...brief, at: beforeMidnight, until: beforeMidnight + 2000 }, { at: beforeMidnight });
  assert.deepEqual(read(beforeMidnight).delegations, counts);
});

test('today brief host: lost access, old bridges and history-only views omit the brief', t => {
  const { publish, read } = fixture(t);
  for (const extra of [
    { workspaceTasks: false }, { workspaceTasks: undefined }, { workspacePublic: null }, { storage: false },
    { stateWritable: false }, { workspaceTaskHistory: true, delegations: { ...counts, enabled: false, brief } }
  ]) {
    publish(brief, extra);
    assert.equal(read().delegations.brief, undefined);
  }
});
