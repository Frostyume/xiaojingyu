import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDatabase } from '../runtime/kernel/db.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { createProjectPaperPolicy } from '../runtime/kernel/project-paper-policy.js';

const scheduled = Date.parse('2026-03-10T15:59:00Z'); // Shanghai, 23:59
const day = 86400000;
const key = 'private:10001';
const paper = 'p_' + '01'.repeat(8);
const placeholder = '待核对项目论文 ' + 'ab'.repeat(16);
const standard = { mode: 'standard' };
const blocked = { ok: false, state: 'blocked' };
const event = id => 'commitment-reply:' + createHash('sha256').update(String(id)).digest('hex');

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const toggle = { enabled: true };
  const cfg = { ownerQQ: '10001', simulation: { commitments: toggle } };
  const settings = {
    enabled: true, notify: { channel: 'owner-private' }, digest: { timezone: 'Asia/Shanghai' },
    modules: { paper: { enabled: true, frequency: 'daily', time: '23:59', keywords: ['synthetic-keyword'] } }
  };
  const f = { db, cfg, settings, toggle, time: scheduled - 60000, online: true, available: true, revision: 'sample-v1',
    commands: [], calls: [], claims: [], list: [paper], receipt: '91234', noticeReceipt: '95555' };
  const now = () => f.time;
  let seq = 0;
  f.restart = () => {
    f.life = { started: true, ownerKey: cfg.ownerQQ, config: structuredClone(settings),
      adapters: [{ id: 'paper', enabled: true }], pipeline: { paperSelection: () => ({ revision: f.revision }) } };
    f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(payload, item) {
      if (item.kind === 'notice') {
        const claimed = f.policy.claim(item);
        f.claims.push({ item, claimed });
        if (!claimed) throw Object.assign(new Error('not permitted'), { permanent: true });
        f.afterClaim?.();
        return { message_id: f.noticeReceipt };
      }
      const text = f.policy.isReply(payload) ? f.policy.delivery(item) : payload.text;
      f.commands.push({ item, text });
      return { message_id: f.receipt };
    } });
    f.policy = createProjectPaperPolicy({ cfg, db, outbox: f.outbox, now, settings: () => settings,
      instance: () => f.life, available: target => f.available && target === 'private:' + cfg.ownerQQ });
  };
  f.restart();
  f.send = (text, { target = key, reference = f.time, messageId = String(++seq) } = {}) =>
    f.policy.handle(text, target, event(messageId), reference, messageId);
  f.offer = async () => {
    assert.equal(await f.send('开启每日项目论文'), true);
    const { text, item } = f.commands.at(-1);
    assert.match(text, /替代普通论文推送/);
    assert.ok(text.includes(settings.modules.paper.time + '（' + settings.digest.timezone + '）'));
    assert.match(text, /静默/);
    const command = text.match(/确认每日项目论文 [a-f0-9]{12}/)?.[0];
    assert.ok(command);
    return { command, id: item.id, at: f.time };
  };
  f.enable = async () => {
    const { command } = await f.offer();
    f.time += 2000;
    await f.send(command);
    assert.equal(f.policy.route().mode, 'project');
    return f.policy.route();
  };
  f.input = (index = 0) => {
    const scheduledAt = scheduled + index * day;
    return { revision: f.revision, grant: f.policy.route().grant, scheduledAt, noticeId: 'life:push:paper:' + scheduledAt,
      slot: new Date(scheduledAt + 8 * 3600000).toISOString().slice(0, 10) };
  };
  f.session = { prepare(input) {
    f.calls.push(input);
    return f.list ? { text: placeholder, ids: f.list } : null;
  } };
  f.notify = async (text, { kind, noticeId }) => {
    const batch = Outbox.lifeNoticeBatch(kind, noticeId);
    assert.equal(f.policy.permitsNotice(batch, text), true);
    const queued = f.outbox.prepareBatch({ key, kind: 'notice', dedupeKey: batch,
      parts: [{ text, transport: 'ws', lifeNotice: kind, guardId: 'b'.repeat(64) }] });
    try { await queued.send(0); } finally { queued.close(); }
    const state = f.outbox.findByDedupe(batch + '#0').state;
    return { ok: state === 'sent', state };
  };
  f.publish = (input = f.input()) => f.policy.publish(input, f.session, f.notify);
  return f;
}

test('Project policy: owner confirmation is private, survives a restart and can be switched off', async t => {
  const f = fixture(t);
  assert.deepEqual(f.policy.route(), standard);
  assert.equal(f.policy.status().state, 'available');
  assert.equal(await f.send('开启每日项目论文', { target: 'private:20002' }), false);
  const { command } = await f.offer();
  assert.deepEqual(f.policy.route(), standard);
  assert.equal(await f.send(command, { target: 'group:10001' }), false);
  f.time += 2000;
  await f.send(command);
  const route = f.policy.route();
  assert.match(route.grant, /^[a-f0-9]{32}$/);
  assert.equal(route.since, f.time);
  assert.equal(f.policy.status().state, 'active');
  assert.equal(f.policy.permitsStandard(), false);
  const persisted = JSON.stringify([f.db.all('SELECT payload_json FROM outbox'), f.db.all('SELECT value FROM meta')]);
  assert.equal(persisted.includes(command.slice(-12)), false);
  assert.doesNotMatch(persisted, /synthetic-keyword/);
  f.restart();
  assert.deepEqual(f.policy.route(), route);
  f.time += 2000;
  await f.send('关闭每日项目论文', { reference: route.since - 1 });
  assert.deepEqual(f.policy.route(), route);
  await f.send('关闭每日项目论文');
  f.restart();
  assert.deepEqual(f.policy.route(), { mode: 'standard', since: f.time });
  assert.equal(f.policy.permitsStandard({ createdAt: f.time }), false);
  f.time++;
  assert.equal(f.policy.permitsStandard({ createdAt: f.time }), true);
  await f.send(command);
  assert.equal(f.policy.route().mode, 'standard');
});

test('Project policy: no confirmation from a cancelled, older, expired, replaced or restarted application', async t => {
  for (const scenario of ['cancel', 'close', 'replace', 'restart', 'expired', 'rebuild', 'settings', 'permission']) {
    const f = fixture(t);
    const { command } = await f.offer();
    f.time += 2000;
    if (scenario === 'cancel') await f.send('取消每日项目论文申请');
    if (scenario === 'close') await f.send('关闭每日项目论文');
    if (scenario === 'replace') await f.offer();
    if (scenario === 'restart') f.restart();
    if (scenario === 'expired') f.time += 118000;
    if (scenario === 'rebuild') f.life = { ...f.life };
    if (scenario === 'settings') f.settings.modules.paper.keywords = ['other'];
    if (scenario === 'permission') f.available = false;
    await f.send(command);
    assert.equal(f.policy.route().mode, 'standard', scenario);
  }
});

test('Project policy: require a verified original receipt, a distinct message and strictly later confirmation', async t => {
  for (const scenario of ['zero', 'missing', 'timestamp', 'wrong-target', 'wrong-body', 'same-second', 'same-receipt', 'late']) {
    const f = fixture(t);
    if (scenario === 'zero') f.receipt = '0';
    const { command, id, at } = await f.offer();
    f.time += 2000;
    if (scenario === 'missing') f.db.run('UPDATE outbox SET result_json=NULL WHERE id=?', id);
    if (scenario === 'timestamp') f.db.run('UPDATE outbox SET sent_at=sent_at+1 WHERE id=?', id);
    if (scenario === 'wrong-target') f.db.run("UPDATE outbox SET key='private:20002' WHERE id=?", id);
    if (scenario === 'wrong-body') f.db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.text','other') WHERE id=?", id);
    const opts = scenario === 'same-second' ? { reference: at } : scenario === 'same-receipt' ?
      { messageId: f.receipt } : scenario === 'late' ? { reference: f.time + 1 } : {};
    await f.send(command, opts);
    assert.equal(f.policy.route().mode, 'standard', scenario);
  }
});

test('Project policy: source, timezone, account and scope changes retire the grant even if restored', async t => {
  for (const scenario of ['source', 'time', 'frequency', 'keyword', 'timezone', 'invalid-zone', 'unsafe-zone', 'owner', 'enabled', 'commitments']) {
    const f = fixture(t);
    await f.enable();
    const original = structuredClone(f.settings);
    if (scenario === 'source') f.settings.modules.paper.source = 'arxiv';
    if (scenario === 'time') f.settings.modules.paper.time = '08:00';
    if (scenario === 'frequency') f.settings.modules.paper.frequency = 'weekly';
    if (scenario === 'keyword') f.settings.modules.paper.keywords = [];
    if (scenario === 'timezone') f.settings.digest.timezone = 'UTC';
    if (scenario === 'invalid-zone') f.settings.digest.timezone = 'Invalid/Zone';
    if (scenario === 'unsafe-zone') f.settings.digest.timezone = 'UTC\n';
    if (scenario === 'owner') f.cfg.ownerQQ = '20002';
    if (scenario === 'enabled') f.settings.enabled = false;
    if (scenario === 'commitments') f.toggle.enabled = false;
    assert.notEqual(f.policy.route().mode, 'project', scenario);
    Object.assign(f.settings, original);
    f.cfg.ownerQQ = '10001';
    f.toggle.enabled = true;
    f.restart();
    assert.equal(f.policy.route().mode, 'blocked', scenario);
  }
});

test('Project policy: reject wrong slots, generation, config or input and never authorize a stale delivery', async t => {
  const f = fixture(t);
  await f.enable();
  f.time = scheduled;
  const input = f.input();
  const proof = { ...input, batch: Outbox.lifeNoticeBatch('life-push-paper', input.noticeId) };
  assert.equal(f.policy.accepts(proof), true);
  for (const changes of [{ scheduledAt: scheduled - 60000 }, { scheduledAt: scheduled + 1 },
    { slot: '2026-03-11' }, { revision: 'other' }, { grant: '0'.repeat(32) }, { batch: 'invalid' }]) {
    assert.equal(f.policy.accepts({ ...proof, ...changes }), false);
  }
  assert.deepEqual(await f.publish({ ...input, noticeId: 'other' }), blocked);
  f.revision = 'later';
  assert.deepEqual(await f.publish(input), blocked);
  assert.equal(f.calls.length, 0);
  f.list = null;
  assert.deepEqual(await f.publish(), { ok: false, state: 'empty' });
  for (const ids of [[paper, paper], ['bad-id'], [], [paper, paper, paper, paper]]) {
    f.list = ids;
    assert.deepEqual(await f.publish(), blocked);
  }
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM outbox WHERE kind='notice'").n, 0);
});

test('Project policy: reserve once, retain only confirmed identities across restarts, age them out after 30 days', async t => {
  const f = fixture(t);
  await f.enable();
  f.time = scheduled;
  const input = f.input();
  assert.deepEqual(await f.publish(input), { ok: true, state: 'sent' });
  assert.equal(f.claims.length, 1);
  assert.equal(f.claims[0].claimed, true);
  assert.equal(f.policy.claim(f.claims[0].item), false);
  assert.deepEqual(f.calls[0].exclude, []);
  assert.equal(f.claims[0].item.payload.text, placeholder);
  f.restart();
  assert.deepEqual(await f.publish(input), blocked);
  assert.equal(f.claims.length, 1);
  f.time += day;
  assert.deepEqual(await f.publish(f.input(1)), blocked);
  assert.deepEqual(f.calls.at(-1).exclude, [paper]);
  f.time = scheduled + 30 * day;
  assert.deepEqual(await f.publish(f.input(30)), { ok: true, state: 'sent' });
  assert.deepEqual(f.calls.at(-1).exclude, []);
  assert.equal(f.claims.length, 2);
});

test('Project policy: absence of a verified send receipt consumes the day without adding a confirmed exclusion', async t => {
  const f = fixture(t);
  await f.enable();
  f.time = scheduled;
  f.noticeReceipt = 0;
  assert.deepEqual(await f.publish(), { ok: false, state: 'uncertain' });
  f.restart();
  assert.deepEqual(await f.publish(), blocked);
  f.time += 1000;
  await f.send('关闭每日项目论文');
  assert.equal(f.policy.permitsStandard(), false);
  await f.enable();
  f.time = scheduled + day;
  f.noticeReceipt = '12345';
  assert.deepEqual(await f.publish(f.input(1)), { ok: true, state: 'sent' });
  assert.deepEqual(f.calls.at(-1).exclude, []);
});

test('Project policy: a pending placeholder cannot be sent after expiry, revocation, refresh or restart', async t => {
  for (const scenario of ['expired', 'restart', 'revoked', 'refresh']) {
    const f = fixture(t);
    f.settings.modules.paper.time = '22:59';
    f.time -= 3600000;
    f.restart();
    await f.enable();
    f.time = scheduled - 3600000;
    const input = { ...f.input(), scheduledAt: f.time, noticeId: 'life:push:paper:' + f.time };
    f.online = false;
    assert.deepEqual(await f.publish(input), { ok: false, state: 'pending' });
    if (scenario === 'expired') f.time += 300000;
    if (scenario === 'restart') f.restart();
    if (scenario === 'revoked') f.settings.modules.paper.enabled = false;
    if (scenario === 'refresh') f.revision = 'new';
    f.online = true;
    await f.outbox.drainOnce();
    assert.deepEqual(f.claims.map(c => c.claimed), [false], scenario);
    assert.equal(f.db.get("SELECT COUNT(*) AS n FROM outbox WHERE kind='notice' AND state='sent'").n, 0);
  }
});

test('Project policy: later overnight receipt also blocks ordinary notifications after turning project mode off', async t => {
  for (const deferred of [false, true]) {
    const f = fixture(t);
    await f.enable();
    f.time = scheduled;
    f.afterClaim = () => { f.time += 62000; };
    f.online = !deferred;
    const result = await f.publish();
    assert.equal(result.state, deferred ? 'pending' : 'sent');
    if (deferred) {
      f.online = true;
      await f.outbox.drainOnce();
    }
    assert.equal(f.claims[0].claimed, true);
    const sent = f.outbox.get(f.claims[0].item.id);
    assert.equal(sent.state, 'sent');
    assert.equal(sent.sentAt, scheduled + 62000);
    f.restart();
    await f.send('关闭每日项目论文');
    f.time += 1000;
    assert.equal(f.policy.route().mode, 'standard');
    assert.equal(f.policy.permitsStandard({ createdAt: f.time }), false, 'deferred=' + deferred);
    assert.equal(f.policy.permitsNotice('ordinary', 'ordinary'), false);
    f.time += day;
    assert.equal(f.policy.permitsStandard({ createdAt: f.time }), true);
  }
});
