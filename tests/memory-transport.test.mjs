import test from 'node:test';
import assert from 'node:assert/strict';
import { validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { receiveMemory, memoryAccess, answerMemory } from '../integrations/dsh/whale-workspace/lib/memory-transport.js';

test('a local-only mobile answer is an exact host-only envelope, never a renderer capability', () => {
  const request = { ...ask, mobile: 'd'.repeat(32), localOnly: true };
  assert.equal(validRequest(request), false);
  assert.equal(validRequest(request, true), true);
  assert.equal(validRequest(request, 1), false);
  for (const localOnly of [false, 1, null, undefined, 'true']) {
    assert.equal(validRequest({ ...request, localOnly }, true), false);
  }
  assert.equal(validRequest({ ...ask, localOnly: true }, true), false);
  assert.equal(validRequest({ ...request, mobile: '' }, true), false);
  assert.equal(validRequest({ ...request, op: 'memoryReply', ask: 'f'.repeat(32) }, true), false);
});

const now = Date.UTC(2026, 11, 5);
const id = 'a'.repeat(32), revision = 'c'.repeat(32), turn = 'b'.repeat(32);
const item = { id, kind: 'fact', sensitivity: 'private', text: '演示条目', createdAt: now - 90000000,
  updatedAt: now - 86400000 + 5000, expiresAt: now + 5000 };
const ask = { op: 'memoryAsk', id, revision, turn, text: '可以怎么做？' };
const view = { state: 'ready', revision, items: [item], until: now + 60000, outcome: 'current' };
const read = { op: 'memoryRead' };
const exportOne = { op: 'memoryExport', id, revision, turn };
const exported = { state: 'export', revision, until: view.until, item };
const kinds = ['identity', 'preference', 'relationship', 'project', 'event', 'task', 'fact'];
const reference = { state: 'reference', id, revision, text: item.text, expiresAt: item.expiresAt, until: view.until };

test('private memory requests have bounded, exact fields on both sides of the encrypted mailbox', () => {
  const save = { ...ask, id: '', op: 'memorySave', days: 7, kind: 'preference', sensitivity: 'private' };
  const { sensitivity, ...missing } = save;
  for (const local of [true, false]) {
    for (const op of [save, ask, read, exportOne, { op: 'memoryForget', id, revision, turn }]) {
      assert.equal(validRequest(op, local), true);
      assert.equal(validRequest({ ...op, model: true }, local), false);
    }
    for (const kind of kinds) for (const level of ['private', 'local']) {
      assert.equal(validRequest({ ...save, kind, sensitivity: level }, local), true);
    }
    for (const bad of [missing, { ...save, sensitivity: 'public' }, { ...exportOne, id: '' }, { ...exportOne, text: 'extra' },
      { ...exportOne, sensitivity }, { ...save, days: '7' }, { ...ask, id: '' }, { ...ask, text: 'a\nb' },
      { ...save, text: 'a'.repeat(241) }, { ...ask, text: 'b'.repeat(161) }, { ...ask, turn: [] },
      { ...ask, revision: null }, { ...save, kind: 'unknown' }]) assert.equal(validRequest(bad, local), false);
  }
});

test('private memory rejects mixed responses, altered references and expired views', () => {
  const link = {};
  assert.equal(memoryAccess(ask, link, now), false);
  for (const bad of [{ ...view, code: '' }, { ...view, items: [item, item] },
    { ...view, items: [{ ...item, source: 'test' }] }, { ...view, items: [{ ...item, updatedAt: now }] },
    { ...view, items: [{ ...item, text: 'ab\u202ecd' }] }, { ...view, items: Array(9).fill(item) }]) {
    assert.throws(() => receiveMemory(bad, read, link, now));
  }
  assert.equal(receiveMemory(view, read, link, now).remainingMs, 5000);
  assert.equal(memoryAccess(ask, link, now), true);
  assert.equal(memoryAccess(ask, link, now + 5000), false);
  assert.ok(!JSON.stringify([...link.rows]).includes(item.text));
  assert.throws(() => receiveMemory(reference, read, link, now));
  for (const bad of [{ ...reference, text: '替换' }, { ...reference, id: turn }, { ...reference, items: [] },
    { ...reference, expiresAt: now + 5010 }, { ...reference, until: view.until - 1 }]) {
    assert.throws(() => receiveMemory(bad, ask, link, now));
  }
  assert.equal(receiveMemory(reference, ask, link, now).text, item.text);
  const update = { ...view, revision: turn, outcome: 'forgotten' };
  assert.throws(() => receiveMemory(update, { ...ask, op: 'memoryForget' }, link, now));
  assert.throws(() => receiveMemory({ ...update, outcome: 'saved' }, { ...ask, op: 'memorySave' }, link, now));
});

test('private memory: an export contains exactly the displayed private item with its original deadline', () => {
  for (const kind of kinds) {
    const link = {};
    const row = { ...item, kind };
    receiveMemory({ ...view, items: [row] }, read, link, now);
    const before = structuredClone(link);
    assert.equal(memoryAccess(exportOne, link, now + 4999), true);
    assert.deepEqual(receiveMemory({ ...exported, item: row }, exportOne, link, now + 4999),
      { ...exported, item: row, remainingMs: 1 });
    assert.deepEqual(link, before);
    for (const at of [now - 1, now + 5000]) {
      assert.equal(memoryAccess(exportOne, link, at), false);
      assert.throws(() => receiveMemory({ ...exported, item: row }, exportOne, link, at));
    }
  }
});

test('private memory: reject changed fields, identities and mixed export replies without replacing the list', () => {
  const link = {};
  receiveMemory(view, read, link, now);
  const before = structuredClone(link);
  const { sensitivity, ...legacy } = item;
  for (const changed of [legacy, { ...item, sensitivity: 'local' }, { ...item, sensitivity: 'public' },
    { ...item, kind: 'identity' }, { ...item, text: '不同内容' }, { ...item, id: turn }, { ...item, extra: '' },
    { ...item, createdAt: item.createdAt - 1 }, { ...item, updatedAt: item.updatedAt + 1, expiresAt: item.expiresAt + 1 },
    { ...item, expiresAt: item.expiresAt + 6 * 86400000 }]) {
    assert.throws(() => receiveMemory({ ...exported, item: changed }, exportOne, link, now));
  }
  for (const bad of [view, { ...view, revision: turn, outcome: 'stale' }, reference,
    { ...exported, items: [item] }, { ...exported, until: view.until - 1 }, { ...exported, revision: turn },
    { ...exported, remainingMs: 30000 }, { state: 'invalid', item }]) {
    assert.throws(() => receiveMemory(bad, exportOne, link, now));
  }
  for (const request of [read, ask, { ...exportOne, revision: turn }, { ...exportOne, id: turn },
    { ...exportOne, sensitivity }]) assert.throws(() => receiveMemory(exported, request, link, now));
  for (const state of ['invalid', 'denied', 'busy', 'unavailable']) {
    assert.deepEqual(receiveMemory({ state }, exportOne, link, now), { state });
  }
  assert.deepEqual(link, before);
  assert.throws(() => receiveMemory({ ...view, items: [legacy] }, read, {}, now));
  assert.throws(() => receiveMemory({ ...view, items: [{ ...item, sensitivity: 'unknown' }] }, read, {}, now));
  assert.throws(() => receiveMemory(exported, exportOne, { ...link, authorized: false }, now));
  assert.throws(() => receiveMemory(exported, exportOne, { ...link, asking: true }, now));
});

test('private memory: local rows never supply an answer or export, even with a forged private reply', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const link = {}, local = { ...item, sensitivity: 'local' };
  const other = { ...item, id: turn };
  receiveMemory({ ...view, items: [local, other] }, read, link, now);
  assert.equal(memoryAccess(ask, link, now), false);
  assert.equal(memoryAccess(exportOne, link, now), false);
  assert.equal(memoryAccess({ ...exportOne, id: turn }, link, now), true);
  assert.equal(memoryAccess({ ...exportOne, op: 'memoryForget' }, link, now), true);
  assert.throws(() => receiveMemory(exported, exportOne, link, now));
  assert.throws(() => receiveMemory({ ...exported, item: local }, exportOne, link, now));
  assert.throws(() => receiveMemory(reference, ask, link, now));
  assert.throws(() => receiveMemory({ ...view, items: [item, other] }, read, link, now));
  const answer = await answerMemory({ ready: () => assert.fail('local item reached adapter') },
    reference, ask, link, new AbortController().signal, () => true, () => assert.fail('unexpected refresh'));
  assert.deepEqual(answer.value, { state: 'denied' });
  const substituted = await answerMemory({ ready: () => assert.fail('unverified text reached adapter') },
    { state: 'reference', text: '替换内容' }, { ...ask, id: turn }, link,
    new AbortController().signal, () => true, () => assert.fail('unexpected refresh'));
  assert.deepEqual(substituted.value, { state: 'denied' });
});

test('private memory: saved result must attest to the requested sensitivity', () => {
  const link = {};
  receiveMemory({ ...view, items: [] }, read, link, now);
  const request = { ...ask, op: 'memorySave', id: '', text: item.text, kind: item.kind, sensitivity: 'local', days: 1 };
  const result = { ...view, revision: turn, outcome: 'saved' };
  assert.throws(() => receiveMemory(result, request, link, now));
  const local = { ...item, sensitivity: 'local' };
  assert.equal(receiveMemory({ ...result, items: [local] }, request, link, now).outcome, 'saved');
  assert.equal(memoryAccess({ ...ask, revision: turn }, link, now), false);
});

test('private answer is suppressed after revocation, expiry, edit, peer loss or a busy mailbox', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  for (const scenario of ['revoked', 'edited', 'local', 'busy', 'peer', 'timeout', 'canceled', 'ok']) {
    const link = {}, controller = new AbortController();
    receiveMemory(view, read, link, now);
    let connected = true, reads = 0;
    const model = { ready: () => true, ask: async input => {
      assert.deepEqual(input.history, []);
      assert.ok(!input.persona.includes(item.text));
      assert.equal(input.text, ask.text);
      assert.equal(memoryAccess(ask, link, now), false);
      assert.equal(await input.readSelectedMemory(), item.text);
      if (scenario === 'peer') connected = false;
      if (scenario === 'canceled') controller.abort();
      if (scenario === 'timeout') t.mock.timers.tick(5000);
      return '合成答复';
    } };
    const reread = async () => ({
      ok: true, value: ++reads === 1 ? view : scenario === 'edited' ? { ...view, revision: turn } :
        scenario === 'local' ? { ...view, items: [{ ...item, sensitivity: 'local' }] } :
        scenario === 'ok' ? view : { state: scenario === 'revoked' ? 'denied' : 'busy' }
    });
    const verified = receiveMemory(reference, ask, link, now);
    const answer = await answerMemory(model, verified, ask, link, controller.signal, () => connected, reread);
    assert.equal(answer.value.state, scenario === 'ok' ? 'answer' : scenario === 'busy' ? 'busy' : 'denied');
    assert.equal(answer.value.text, scenario === 'ok' ? '合成答复' : undefined);
    assert.equal(reads, ['canceled', 'timeout', 'peer'].includes(scenario) ? 1 : 2);
    assert.equal(link.asking, false);
    t.mock.timers.setTime(now);
  }
});

test('selected memory: first turn contains the question only, one fresh tool read and a second check without extending display', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const link = { session: {}, identity: {} }, signal = new AbortController().signal;
  const row = { ...item, updatedAt: now, expiresAt: now + 86400000 };
  const other = { ...row, id: turn, text: '另一条不可见内容' };
  const current = { ...view, items: [other, row] };
  receiveMemory(current, read, link, now);
  const verified = receiveMemory({ ...reference, expiresAt: row.expiresAt }, ask, link, now);
  const expiry = link.visibleUntil;
  const checks = [];
  let captured, release;
  const wait = new Promise(resolve => { release = resolve; });
  const reread = async () => {
    checks.push(memoryAccess(read, link, Date.now()));
    await wait;
    t.mock.timers.tick(1000);
    return { ok: true, value: receiveMemory(current, read, link, Date.now()) };
  };
  const model = { ready: () => true, async ask(input) {
    captured = input;
    const text = await input.readSelectedMemory();
    assert.equal(link.asking, true);
    assert.equal(input.current(), true);
    assert.equal(link.visibleUntil, expiry);
    assert.equal(text, row.text);
    return '仅使用选中项作答';
  } };
  const result = answerMemory(model, verified, ask, link, signal, () => true, reread);
  await Promise.resolve();
  assert.deepEqual(Object.keys(captured).sort(), ['current', 'history', 'persona', 'readSelectedMemory', 'signal', 'text', 'verifySelectedMemory']);
  assert.deepEqual(captured.history, []);
  assert.equal(captured.text, ask.text);
  assert.equal(captured.signal, signal);
  assert.doesNotMatch(JSON.stringify(captured), /演示条目|另一条不可见内容|[a-f0-9]{32}/);
  assert.deepEqual(checks, [true]);
  assert.equal(memoryAccess(read, link, now), false);
  assert.equal(memoryAccess(exportOne, link, now), false);
  assert.equal(memoryAccess({ op: 'memoryClose' }, link, now), true);
  assert.equal((await answerMemory(model, verified, ask, link, signal, () => true, reread)).value.state, 'denied');
  release();
  assert.deepEqual(await result, { ok: true, value: { state: 'answer', text: '仅使用选中项作答', remainingMs: 28000 } });
  assert.deepEqual(checks, [true, true]);
  assert.equal(link.asking, false);
  assert.equal(link.visibleUntil, expiry);
  assert.equal(captured.current(), false);
  await assert.rejects(captured.readSelectedMemory(), { message: '无法核实所选记忆。' });
  assert.equal(checks.length, 2);
});

test('selected memory: edits, replacement, cancellation and expiry during a tool call never disclose the row', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  for (const scenario of ['denied','edited','local','changedKind','changedUntil','replaced','removed','duplicate',
    'error','busy','canceled','timeout','peer','session','identity','revoked','rollback','halfValid','wrongRevision']) {
    const link = { identity: {}, session: {} }, controller = new AbortController();
    receiveMemory(view, read, link, now);
    const selected = receiveMemory(reference, ask, link, now);
    let owner = true, readCount = 0, exception, disclosed;
    const model = { ready: () => true, async ask(input) {
      try { disclosed = await input.readSelectedMemory(); } catch (error) { exception = error; }
      return '在工具拒绝后编造答案';
    } };
    const reread = async () => {
      readCount++;
      if (scenario === 'peer') owner = false;
      if (scenario === 'identity') link.identity = {};
      if (scenario === 'session') link.session = {};
      if (scenario === 'revoked') link.authorized = false;
      if (scenario === 'canceled') controller.abort();
      if (scenario === 'timeout') t.mock.timers.tick(5000);
      if (scenario === 'rollback') t.mock.timers.setTime(now - 1);
      if (scenario === 'error') throw Error('SECRET ' + item.text);
      if (scenario === 'busy') return { ok: false, error: { code: 'busy' } };
      const result = structuredClone(view);
      if (scenario === 'denied') result.state = 'denied';
      if (scenario === 'changedUntil') result.until--;
      if (scenario === 'wrongRevision') result.revision = turn;
      if (scenario === 'changedKind') result.items[0].kind = 'event';
      if (scenario === 'edited') result.items[0].text = '改写内容';
      if (scenario === 'local') result.items[0].sensitivity = 'local';
      if (scenario === 'replaced') result.items[0].id = turn;
      if (scenario === 'removed') result.items = [];
      if (scenario === 'duplicate') result.items.push({ ...item });
      return { ok: scenario !== 'halfValid', value: result };
    };
    const result = await answerMemory(model, selected, ask, link, controller.signal, () => owner, reread);
    assert.equal(disclosed, undefined, scenario);
    assert.equal(exception?.message, '无法核实所选记忆。', scenario);
    assert.equal(readCount, 1, scenario);
    assert.deepEqual(result.value, { state: scenario === 'busy' ? 'busy' : 'denied' }, scenario);
    assert.equal(link.asking, false);
    t.mock.timers.setTime(now);
  }
});

test('selected memory: unused, malformed, concurrent and repeated callbacks cannot authorize a reply', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  for (const scenario of ['unused', 'arguments', 'concurrent', 'repeated', 'late']) {
    const link = {};
    receiveMemory(view, read, link, now);
    let executions = 0, selected, settled, release;
    const gate = new Promise(resolve => { release = resolve; });
    const model = { ready: () => true, async ask({ readSelectedMemory }) {
      selected = readSelectedMemory;
      if (scenario === 'arguments') settled = await Promise.allSettled([selected({ id: turn })]);
      if (scenario === 'concurrent') settled = await Promise.allSettled([selected(), selected()]);
      if (scenario === 'repeated') settled = await Promise.allSettled([await selected(), selected()]);
      if (scenario === 'late') settled = Promise.allSettled([selected()]);
      return '不能展示';
    } };
    const result = await answerMemory(model, receiveMemory(reference, ask, link, now), ask, link,
      new AbortController().signal, () => true, async () => {
        executions++;
        if (scenario === 'late') await gate;
        return { ok: true, value: view };
      });
    release();
    assert.deepEqual(result.value, { state: 'denied' }, scenario);
    if (settled) {
      const calls = await settled;
      assert.equal(calls.filter(r => r.status === 'fulfilled').length, scenario === 'repeated' ? 1 : 0, scenario);
    }
    await assert.rejects(selected(), { message: '无法核实所选记忆。' });
    assert.equal(executions, ['unused', 'arguments'].includes(scenario) ? 0 : 1);
    assert.equal(link.asking, false);
    assert.equal(memoryAccess(ask, link, now), true);
  }
});

test('QQ draft is only a short, explicit owner read, never a question, export or automatic save', () => {
  const request = { op: 'memoryDraftInbox' };
  const draft = { text: '我喜欢在清晨散步', until: now + 40000 };
  for (const internal of [false, true]) {
    assert.equal(validRequest(request, internal), true);
    assert.equal(validRequest({ ...request, revision }, internal), false);
    assert.equal(validRequest({ ...request, text: draft.text }, internal), false);
  }
  const link = {};
  assert.equal(memoryAccess(request, link, now), false);
  assert.throws(() => receiveMemory({ ...view, draft }, request, link, now));
  receiveMemory(view, read, link, now);
  assert.equal(memoryAccess(request, link, now), true);
  assert.equal(memoryAccess(request, { ...link, asking: true }, now), false);
  assert.equal(memoryAccess(request, link, view.until), false);
  assert.throws(() => receiveMemory({ ...view, draft }, read, link, now));
  assert.throws(() => receiveMemory({ ...view, draft }, { op: 'memoryInbox' }, link, now));
  assert.throws(() => receiveMemory({ ...view, mobile: { ...draft, id } }, request, link, now));
  assert.throws(() => receiveMemory({ ...view, draft, mobile: { ...draft, id } }, request, link, now));
  for (const change of [{ id }, { text: ' ' }, { text: 'a'.repeat(241) }, { text: 'a\u200bb' },
    { text: '[CQ:at,qq=123]' }, { until: now }, { until: view.until + 1 }, { until: now + 0.5 }]) {
    assert.throws(() => receiveMemory({ ...view, draft: { ...draft, ...change } }, request, link, now));
  }
  const shown = receiveMemory({ ...view, draft }, request, link, now);
  assert.equal(shown.remainingMs, 5000);
  assert.deepEqual(shown.draft, { text: draft.text, remainingMs: 5000 });
  assert.equal(memoryAccess({ ...ask, mobile: id, text: draft.text }, link, now), false);
  assert.ok(!JSON.stringify(link).includes(draft.text));
  assert.ok(!Object.hasOwn(receiveMemory(view, request, link, now), 'draft'));
  const short = receiveMemory({ ...view, draft: { ...draft, until: now + 1200 } }, request, link, now);
  assert.equal(short.remainingMs, 1200);
  assert.equal(short.draft.remainingMs, 1200);
  assert.equal(memoryAccess({ op: 'memorySave', text: draft.text, revision, turn, id: '',
    kind: 'preference', sensitivity: 'local', days: 7 }, link, now + 1200), false);
});

test('pre-arrival draft requires its own original challenge and cannot mix approvals or renew the window', () => {
  const connect = { op: 'memoryConnect', collect: 'draft-v1' };
  const plain = { op: 'memoryConnect' };
  const pending = { state: 'pending', until: now + 120000, code: 'abcdef012345' };
  const receipt = { ...pending, collect: 'draft-v1' };
  for (const internal of [false, true]) {
    assert.equal(validRequest(connect, internal), true);
    for (const wrong of [{ ...connect, collect: true }, { ...connect, text: '提前' },
      { ...connect, turn }, { ...connect, op: 'memoryRead' }, { ...connect, op: 'memoryDraftInbox' }]) {
      assert.equal(validRequest(wrong, internal), false);
    }
  }
  assert.equal(memoryAccess(connect, undefined, now), true);
  assert.equal(memoryAccess(connect, {}, now), false);
  const host = { collectDraft: true, created: now, identity: {}, session: {} };
  assert.throws(() => receiveMemory(receipt, plain, {}, now));
  assert.throws(() => receiveMemory(receipt, read, host, now));
  assert.throws(() => receiveMemory(pending, connect, host, now));
  assert.throws(() => receiveMemory(view, read, host, now));
  assert.throws(() => receiveMemory({ ...receipt, draft: {} }, connect, host, now));
  assert.deepEqual(receiveMemory(receipt, connect, host, now), { ...receipt, remainingMs: 120000 });
  assert.throws(() => receiveMemory(pending, read, host, now + 1));
  assert.throws(() => receiveMemory({ ...receipt, code: '111111111111' }, read, host, now + 1));
  assert.throws(() => receiveMemory({ ...receipt, until: receipt.until + 1 }, read, host, now + 1));
  assert.throws(() => receiveMemory(receipt, read, { ...host }, now + 1));
  for (const key of ['identity', 'session']) {
    const old = host[key];
    host[key] = {};
    assert.throws(() => receiveMemory(receipt, read, host, now + 1));
    host[key] = old;
  }
  assert.throws(() => receiveMemory({ ...view, until: now + 899999 }, read, host, now + 1));
  assert.equal(receiveMemory(receipt, read, host, now + 1).remainingMs, 119999);
  const approved = { ...view, until: now + 901000, items: [] };
  assert.throws(() => receiveMemory({ ...approved, collect: 'draft-v1' }, read, host, now + 1000));
  assert.throws(() => receiveMemory({ ...approved, until: now + 1020001 }, read, host, now + 120001));
  assert.equal(receiveMemory(approved, read, host, now + 1000).state, 'ready');
  assert.equal(receiveMemory(approved, read, host, now + 2000).state, 'ready');
  assert.throws(() => receiveMemory(receipt, read, host, now + 2000));
});
