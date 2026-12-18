import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises';
import { mounted } from './whale-dialog-fixture.mjs';
import { createIdentity, validRequest, liveDialogTurn, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { dialogTransport } from '../integrations/dsh/whale-workspace/lib/dialog-transport.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { createTrialOwner } from '../tools/whale-trial-owner.mjs';

const denied = { state: 'denied' };
const read = { op: 'dialogRead' }, pulse = { op: 'dialogPulse' };
const tag = n => String(n).padStart(32, '0');
const key = 'private:10001';

function fakeHost(requests, replyText) {
  const provider = 'deepseek-account';
  const entry = { options: { id: 'account', name: '@deepseek-ai/dsh-llm-deepseek-account' },
    fiber: { state: 2, ctx: { fiber: {} } } };
  const services = {
    loader: { entries: () => [entry] },
    agentDefaultModel: { currentSelection: () => ({ provider, model: 'deepseek-flash' }) },
    llm: {
      listProviders: () => [{ id: provider }],
      listConfigurableProviders: () => [{ provider, settingsNs: 'account', settingsPath: [] }],
      prepareCall(config) {
        return { config, async *stream(input) {
          requests.push(input);
          const stats = input.tools[0]?.name === 'whale_tasks';
          if (stats || input.messages.at(-1).content[0].text === '请核对本机时间和星期') {
            yield { type: 'block-start', blockType: 'tool-call', index: 0 };
            yield { type: 'block-end', index: 0, block: {
              type: 'tool-call', id: 'clock-turn', name: stats ? 'whale_tasks' : 'whale_time', arguments: '{}'
            } };
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }
          const text = replyText ?? '合成回答' + requests.length;
          yield { type: 'block-start', blockType: 'text', index: 0 };
          yield { type: 'block-end', index: 0, block: { type: 'text', text } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        } };
      },
    },
  };
  return dialogTransport({ get: name => services[name] });
}

function fixture(t, replyText, requireAuthorization = true) {
  const db = openDatabase({ file: ':memory:' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sync-'));
  const request = path.join(dir, requestFile), answer = path.join(dir, answerFile);
  const f = { at: Date.now() - 8000, role: '小鲸鱼，先说结论', writable: true, connected: true,
    replies: [], calls: [], cfg: { ownerQQ: '10001', simulation: { commitments: { enabled: true } } } };
  const now = () => f.at;
  const outbox = new Outbox({ db, now, isReady: () => f.connected, async deliver(p, item) {
    f.replies.push(guardDelegationDelivery(f.service, item) ?? p.text);
    return f.gateway ? f.gateway(item, f) : { message_id: item.id + 1000 };
  } });
  f.scheduler = new JobQueue({ db, now });
  const service = f.service = bindOwnerCommitments({ cfg: f.cfg, db, quietHours: { enabled: false },
    now, jobs: f.scheduler, outbox, available: () => true, quietDelay: () => 0,
    workspaceWritable: () => f.writable, persona: () => f.role, requireAuthorization });
  const { workspace } = service;
  const peer = createIdentity(), link = f.link = {};
  const host = fakeHost(f.calls, replyText);
  t.after(() => {
    host.forget(link);
    workspace.dialogEndSync();
    db.close();
    for (const file of [request, answer, path.join(dir, 'workspace-dialog-live.json')]) {
      fs.rmSync(file, { force: true });
    }
    fs.rmdirSync(dir);
  });
  let serial = 0;
  f.turn = () => tag(++serial);
  f.raw = (body, identity = peer) => {
    assert.equal(validRequest(body, true), true);
    const nonce = f.turn();
    const packet = identity.seal(workspace.publicKey(), { nonce, at: now(), body });
    fs.writeFileSync(request, JSON.stringify(packet), { flag: 'wx' });
    workspace.poll(dir, () => true);
    const response = identity.open(JSON.parse(fs.readFileSync(answer, 'utf8')));
    assert.equal(response.nonce, nonce);
    if (f.requireLive && response.reply.inference) {
      const { turn, until } = response.reply.inference;
      f.live = liveDialogTurn(dir, identity, workspace.publicKey(), nonce, turn, until, now());
    }
    return response.reply;
  };
  f.rpc = (value, configured = true) => {
    assert.equal(validRequest(value), true);
    const body = host.request(link, value, configured);
    const result = f.raw(body);
    return host.receive(result, body, link, now(), configured, f.requireLive && result.inference ? f.live : () => true);
  };
  f.incoming = text => ({
    kind: 'private', key, messageId: String(++serial), scope: workspace.dialogSyncScope(),
    event: { message_type: 'private', user_id: '10001', time: Math.floor(now() / 1000),
      message: [{ type: 'text', data: { text } }] },
  });
  f.mobile = text => service.dialogInput(f.incoming(text));
  f.command = async text => { assert.equal(await service.handle(f.incoming(text)), true); return f.replies.at(-1); };
  f.view = () => f.rpc(read).dialog;
  f.action = (op, extra = {}) => f.rpc({ op, turn: f.turn(), revision: f.view().revision, ...extra });
  f.connect = async () => {
    const request = f.rpc({ op: 'dialogConnect' });
    await f.command('授权对话 ' + request.code);
    assert.ok(!f.view().sync);
    f.at += 1200;
  };
  f.start = async () => {
    const { sync } = f.action('dialogSync').dialog;
    assert.equal(sync.state, 'pending');
    assert.match(sync.code, /^[a-f0-9]{12}$/);
    assert.equal(sync.remainingMs, 120000);
    assert.match(await f.command('授权双端对话 ' + sync.code), /^已开启双端对话/);
    const ready = f.view().sync;
    assert.equal(ready.state, 'active');
    assert.equal(ready.remaining, 8);
    assert.equal(ready.remainingMs, 600000);
    f.at += 1200;
    return sync;
  };
  f.flushed = async () => { await tick(); await outbox.chain; };
  f.drain = () => outbox.drain();
  f.storage = () => JSON.stringify(db.all('SELECT * FROM outbox'));
  f.jobs = id => db.all('SELECT id, state, run_after FROM jobs WHERE job_key=? ORDER BY id', id);
  f.last = () => outbox.get(db.get('SELECT max(id) AS id FROM outbox').id);
  return f;
}

async function wholePage(t) {
  const f = fixture(t);
  t.mock.method(Date, 'now', () => f.at);
  f.requireLive = true;
  f.link.dualRequested = true;
  const request = { op: 'dialogConnect', dual: true, duration: 'page-v1' };
  const pending = f.rpc(request);
  assert.equal(pending.duration, request.duration);
  assert.equal(pending.state, 'pending');
  const command = '授权对话双端整段 ' + pending.code;
  for (const text of [command.replace(' ', '　'), command.replace('整段', ''), command + '。']) {
    await f.command(text);
    assert.equal(f.service.workspace.dialogSyncScope(), null);
    assert.equal(f.raw(read).code, pending.code);
  }
  f.at += 2000;
  assert.match(await f.command(command), /基础双端对话，覆盖本页整段授权。.*15 分钟.*16 轮/u);
  const view = f.rpc(read);
  assert.deepEqual(view.dialog.sync, { state: 'active', duration: request.duration, until: f.at + 900000,
    remaining: 16, remainingMs: 900000 });
  assert.equal(view.until, view.dialog.sync.until);
  assert.equal(f.storage().includes(pending.code), false);
  return { f, start: f.at, grant: f.last() };
}

test('whole page sync: 16 shared turns without a tool upgrade, live clock and private QQ after minute ten', async t => {
  const { f, start, grant } = await wholePage(t);
  assert.equal(grant.state, 'sent');
  const window = start + 900000;
  const before = f.replies.length;
  for (let i = 1; i <= 16; i++) {
    if (i === 9) f.at = start + 610000;
    else if (i === 16) f.at = start + 850000;
    else f.at += 1500;
    const mobile = i % 2 === 0;
    const text = i === 16 ? '请核对本机时间和星期' : '合成纸船第' + i + '问';
    if (mobile) {
      const packet = f.incoming(text);
      assert.equal(await f.service.handle(packet), false);
      f.service.dialogInput(packet);
      f.service.dialogInput(packet);
    }
    const busy = (mobile ? f.rpc(pulse) : f.action('dialogSend', { text })).dialog;
    assert.equal(busy.model, 'busy');
    assert.equal(busy.sync.remaining, 16 - i);
    const proof = f.live;
    assert.equal(proof(), true);
    await tick();
    const page = f.rpc(pulse).dialog;
    await f.flushed();
    assert.equal(proof(), false);
    assert.equal(page.model, 'ready');
    assert.equal(page.sync.duration, 'page-v1');
    assert.equal(page.sync.until, window);
    assert.equal(page.sync.remaining, 16 - i);
    assert.equal(page.messages.at(-1).text, '合成回答' + f.calls.length);
    assert.equal(f.replies.length, before + Math.floor(i / 2));
    if (mobile) assert.equal(f.replies.at(-1), page.messages.at(-1).text);
    assert.deepEqual(f.calls[i - 1].tools.map(tool => tool.name), ['whale_time']);
  }
  assert.equal(f.calls.length, 17);
  assert.deepEqual(f.calls.at(-1).tools, []);
  assert.ok(JSON.parse(f.calls.at(-1).messages.at(-1).content[0].text).timezone);
  const last = f.last();
  f.mobile('不应越过整段次数限制');
  await f.flushed();
  assert.match(f.replies.at(-1), /轮数已用完/u);
  assert.equal(f.calls.length, 17);
  f.at = window;
  assert.deepEqual(f.raw(read), denied);
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  assert.throws(() => guardDelegationDelivery(f.service, last), { permanent: true });
  assert.doesNotMatch(f.storage(), /合成纸船|合成回答|whale_time|clock-turn|utcOffset|本机时间和星期/u);
});

test('whole page sync: revocation ends the sealed permit even after the ordinary 10 minute window', async t => {
  const { f, start } = await wholePage(t);
  f.at = start + 720000;
  f.mobile('仅限本次核对的纸船');
  const { inference } = f.raw({ ...pulse, model: true });
  assert.deepEqual(Object.keys(inference).sort(), ['history', 'persona', 'text', 'turn', 'until']);
  const proof = f.live;
  assert.equal(proof(), true);
  f.at += 2400;
  assert.equal(f.raw(read).dialog.sync.remaining, 15);
  assert.equal(proof(), true);
  assert.match(await f.command('撤销双端对话'), /已结束双端对话/u);
  assert.equal(proof(), false);
  const late = f.raw({ op: 'dialogFinish', turn: inference.turn, text: '迟到的整段回答' });
  await f.flushed();
  assert.equal(late.dialog.sync, undefined);
  assert.deepEqual(late.dialog.messages, []);
  assert.doesNotMatch(JSON.stringify(f.replies) + f.storage(), /仅限本次核对|迟到的整段回答/u);
});

test('paired sync: visible busy page collects one QQ answer on the next pulse without another prompt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  const ui = mounted(t);
  const bridgeSession = tag(91);
  await ui.answer({ ok: true, value: { state: 'snapshot', at: Date.now(), taskAccess: true,
    remainingMs: 30000, bridgeSession } });
  const respond = async op => {
    const { request, bridgeSession: observed } = ui.requests.at(-1).body;
    assert.equal(observed, bridgeSession);
    assert.equal(request.op, op);
    const value = f.rpc(request);
    await ui.answer({ ok: true, value });
    return value;
  };
  ui.press('连接对话');
  const connect = await respond('dialogConnect');
  await f.command('授权对话 ' + connect.code);
  ui.press('检查授权');
  await respond('dialogRead');
  f.at += 1200;
  ui.press('申请双端对话');
  const request = await respond('dialogSync');
  await f.command('授权双端对话 ' + request.dialog.sync.code);
  ui.press('检查双端授权');
  await respond('dialogRead');
  f.at += 1200;
  const question = '我把读书会起名叫「杉树茶馆」。请用这个名字写一句简短邀请。';
  f.mobile(question);
  const before = f.replies.length;
  t.mock.timers.tick(2200);
  const busy = await respond('dialogPulse');
  assert.equal(busy.dialog.model, 'busy');
  assert.equal(busy.dialog.sync.remaining, 7);
  assert.ok(ui.find('来自 QQ · ' + question));
  assert.equal(f.calls.length, 1);
  assert.equal(f.replies.length, before);
  assert.equal(ui.root.querySelector('textarea'), undefined);
  const received = ui.requests.length;
  t.mock.timers.tick(2200);
  assert.equal(ui.requests.length, received + 1);
  const finished = await respond('dialogPulse');
  await f.flushed();
  assert.equal(finished.dialog.model, 'ready');
  assert.equal(finished.dialog.sync.remaining, 7);
  assert.equal(f.calls.length, 1);
  assert.equal(f.replies.length, before + 1);
  assert.equal(f.replies.at(-1), '合成回答1');
  assert.ok(ui.find('合成回答1'));
  ui.press('我的日程');
  const left = ui.requests.length;
  t.mock.timers.tick(2200);
  assert.equal(ui.requests.filter((item, i) => i >= left && item.body?.request?.op === 'dialogPulse').length, 0);
});

test('paired sync: explicit mobile clock question receives one text reply, tool records never cross the link', async t => {
  const f = fixture(t);
  await f.connect();
  await f.start();
  const before = f.replies.length;
  const text = '请核对本机时间和星期';
  f.mobile(text);
  assert.equal(f.rpc(pulse).dialog.sync.remaining, 7);
  await tick();
  const page = f.rpc(pulse).dialog;
  await f.flushed();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[0].tools.map(tool => tool.name), ['whale_time']);
  assert.deepEqual(f.calls[1].tools, []);
  assert.ok(JSON.parse(f.calls[1].messages.at(-1).content[0].text).timezone);
  assert.equal(page.sync.remaining, 7);
  assert.equal(f.replies.length, before + 1);
  assert.equal(f.replies.at(-1), '合成回答2');
  assert.doesNotMatch(JSON.stringify(page) + f.storage(), /clock-turn|whale_time|utcOffset/);
  f.action('dialogSend', { text: '那今天呢' });
  await tick();
  assert.deepEqual(f.calls.at(-1).messages.map(row => row.content[0].text), [text, '合成回答2', '那今天呢']);
});

test('paired sync: authorized QQ and DSH share only new plain pairs and the same local clock capability', async t => {
  const f = fixture(t);
  await f.connect();
  f.action('dialogSend', { text: '旧的私密讨论' });
  await tick();
  assert.equal(f.view().messages.length, 2);
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  await f.start();
  assert.deepEqual(f.view().messages, []);
  const message = f.incoming('蓝色样品有几份');
  f.service.dialogInput(message);
  f.service.dialogInput(message);
  const pending = f.view();
  assert.equal(pending.model, 'busy');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.raw({ op: 'dialogPulse', model: true }, createIdentity()), denied);
  assert.deepEqual(f.rpc({ op: 'dialogSend', turn: f.turn(), text: '不能抢答',
    revision: pending.revision }), { state: 'stale' });
  const busy = f.rpc(pulse).dialog;
  assert.equal(busy.sync.remaining, 7);
  assert.equal(f.raw({ op: 'dialogPulse', model: true }).inference, undefined);
  await tick();
  assert.equal(f.rpc(pulse).dialog.messages.at(-1).text, '合成回答2');
  await f.flushed();
  assert.equal(f.replies.at(-1), '合成回答2');
  assert.deepEqual(f.calls[1].messages.map(r => r.content[0].text), ['蓝色样品有几份']);
  const stored = f.last();
  assert.equal(guardDelegationDelivery(f.service, stored), '合成回答2');
  assert.throws(() => guardDelegationDelivery(f.service, { ...stored, key: 'private:10002' }), { permanent: true });
  assert.throws(() => guardDelegationDelivery(f.service, { ...stored, dedupeKey: 'commitment-reply:' + 'a'.repeat(64) }), { permanent: true });
  assert.doesNotMatch(f.storage(), /旧的私密讨论|蓝色样品|合成回答/);
  const count = f.replies.length;
  f.action('dialogSend', { text: '再补一份' });
  await tick();
  assert.equal(f.view().sync.remaining, 6);
  assert.equal(f.replies.length, count);
  f.mobile('一共多少');
  f.rpc(pulse);
  await tick();
  f.rpc(pulse);
  await f.flushed();
  assert.deepEqual(f.calls.at(-1).messages.map(r => r.content[0].text),
    ['蓝色样品有几份', '合成回答2', '再补一份', '合成回答3', '一共多少']);
  for (const call of f.calls) {
    assert.equal(call.model, 'deepseek-flash');
    assert.deepEqual(call.tools.map(tool => tool.name), ['whale_time']);
    assert.match(call.system, /小鲸鱼，先说结论/);
  }
  assert.match(await f.command('撤销双端对话'), /^已结束双端对话/);
  assert.equal(f.view().sync, undefined);
  assert.deepEqual(f.view().messages, []);
  assert.throws(() => guardDelegationDelivery(f.service, stored), { permanent: true });
  f.service.dialogInput(message);
  assert.deepEqual(f.view().messages, []);
});

test('paired sync: city weather needs its original page, an exact private grant and a distinct signed receipt', async t => {
  const f = fixture(t);
  await f.connect();
  const plan = { op: 'dialogSync', revision: f.view().revision, turn: f.turn(), weather: 'city-v1' };
  for (const invalid of [{ ...plan, weather: true }, { ...plan, weather: 'all' },
    { ...plan, weatherGrant: plan.turn }, { ...plan, op: 'dialogSyncOff' },
    { ...plan, op: 'dialogSend', text: '上海天气' }, { ...pulse, weather: plan.weather }]) {
    assert.equal(validRequest(invalid), false);
    assert.equal(validRequest(invalid, true), false);
  }
  assert.deepEqual(f.raw(plan, createIdentity()), denied);
  const { sync } = f.raw(plan).dialog;
  assert.equal(sync.state, 'pending');
  assert.equal(sync.weather, plan.weather);
  assert.equal(sync.weatherGrant, plan.turn);
  assert.equal(sync.until, f.at + 120000);
  assert.deepEqual(f.raw({ ...plan, revision: f.raw(read).dialog.revision }), { state: 'stale' });
  const send = text => f.raw({ op: 'dialogSend', model: true, turn: f.turn(), revision: f.raw(read).dialog.revision, text });
  assert.deepEqual(send('上海天气'), { state: 'stale' });
  const command = '授权双端对话天气 ' + sync.code;
  for (const text of ['授权双端对话 ' + sync.code, ' ' + command, command + '。', command.replace('天气', '天\u200b气')]) {
    assert.doesNotMatch(await f.command(text), /^已开启/);
  }
  const split = f.incoming(command);
  split.event.message = ['授权双端对话天气 ', sync.code].map(text => ({ type: 'text', data: { text } }));
  await f.service.handle(split);
  const foreign = f.incoming(command);
  foreign.event.sender = { user_id: '99999' };
  await f.service.handle(foreign);
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  assert.deepEqual(f.raw(read).dialog.sync, sync);
  const notice = await f.command(command);
  assert.match(notice, /^已开启双端对话。.*本轮问题中明确指定的城市.*Open-Meteo/u);
  const receipt = f.last();
  assert.equal(guardDelegationDelivery(f.service, receipt), notice);
  assert.throws(() => guardDelegationDelivery(f.service, { ...receipt, payload: {
    ...receipt.payload, text: notice.split('本次另允许')[0] } }), { permanent: true });
  const { dialogSync, ...stripped } = receipt.payload;
  assert.throws(() => guardDelegationDelivery(f.service, { ...receipt, payload: stripped }), { permanent: true });
  assert.doesNotMatch(JSON.stringify(dialogSync), new RegExp(plan.turn));
  const active = f.raw(read).dialog.sync;
  assert.deepEqual(active, { state: 'active', until: f.at + 600000, remaining: 8,
    weather: plan.weather, weatherGrant: plan.turn });
  f.at += 1200;
  assert.doesNotMatch(await f.command(command), /^已开启/);
  assert.deepEqual(f.raw(read).dialog.sync, active);
  const mismatched = f.incoming('北京天气');
  mismatched.event.sender = { user_id: '99999' };
  f.service.dialogInput(mismatched);
  assert.equal(f.raw({ ...pulse, model: true }).inference, undefined);
  f.mobile('北京天气');
  const ask = f.raw({ ...pulse, model: true });
  assert.equal(ask.inference.weather, 'city-v1');
  assert.equal(Object.hasOwn(ask.inference, 'weatherGrant'), false);
  assert.deepEqual(ask.inference.history, []);
  assert.equal(ask.dialog.sync.weatherGrant, plan.turn);
  assert.equal(ask.dialog.sync.remaining, 7);
  f.raw({ op: 'dialogFinish', turn: ask.inference.turn, text: '模拟天气答复' });
  await f.flushed();
  assert.equal(f.replies.at(-1), '模拟天气答复');
  const next = send('上海天气');
  assert.equal(next.inference.weather, 'city-v1');
  assert.equal(Object.hasOwn(next.inference, 'weatherGrant'), false);
  assert.equal(next.dialog.sync.until, active.until);
  assert.equal(next.dialog.sync.remaining, 6);
  assert.match(await f.command('撤销双端对话'), /^已结束双端对话/);
  const late = f.raw({ op: 'dialogFinish', turn: next.inference.turn, text: '迟到气象信息' });
  assert.equal(late.dialog.sync, undefined);
  assert.deepEqual(late.dialog.messages, []);
  assert.throws(() => guardDelegationDelivery(f.service, receipt), { permanent: true });
  assert.doesNotMatch(await f.command(command), /^已开启/);
  assert.doesNotMatch(f.storage(), /北京天气|上海天气|迟到气象信息|模拟天气答复/u);
  const normal = f.raw({ op: 'dialogSync', turn: f.turn(), revision: f.raw(read).dialog.revision }).dialog.sync;
  assert.equal(Object.hasOwn(normal, 'weather'), false);
  assert.equal(Object.hasOwn(normal, 'weatherGrant'), false);
  assert.doesNotMatch(await f.command('授权双端对话天气 ' + normal.code), /^已开启/);
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  assert.doesNotMatch(await f.command('授权双端对话 ' + normal.code), /Open-Meteo/);
  const ordinary = send('北京天气');
  assert.deepEqual(ordinary.inference.history, []);
  assert.equal(Object.hasOwn(ordinary.inference, 'weather'), false);
  assert.equal(Object.hasOwn(ordinary.dialog.sync, 'weatherGrant'), false);
});

test('paired sync: weather is stripped at expiry and old permissions cannot cross pending or active boundaries', async t => {
  const f = fixture(t);
  await f.connect();
  const apply = () => f.raw({ op: 'dialogSync', turn: f.turn(), weather: 'city-v1',
    revision: f.raw(read).dialog.revision }).dialog.sync;
  const prior = apply();
  f.at = prior.until;
  assert.doesNotMatch(await f.command('授权双端对话天气 ' + prior.code), /^已开启/);
  assert.equal(f.raw(read).dialog.sync, undefined);
  const grant = apply();
  assert.notEqual(grant.weatherGrant, prior.weatherGrant);
  assert.match(await f.command('授权双端对话天气 ' + grant.code), /Open-Meteo/);
  const scope = f.service.workspace.dialogSyncScope();
  f.at += 1200;
  f.mobile('明天杭州天气');
  f.at = scope.until;
  assert.equal(f.raw({ ...pulse, model: true }).inference, undefined);
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  assert.deepEqual(f.raw(read).dialog.messages, []);
  assert.doesNotMatch(await f.command('授权双端对话天气 ' + grant.code), /^已开启/);
  assert.equal(f.calls.length, 0);
});

test('paired sync: weather permission reaches the paired model but never exposes its binding to the page', async t => {
  const f = fixture(t);
  await f.connect();
  const request = f.action('dialogSync', { weather: 'city-v1' }).dialog.sync;
  assert.equal(request.weather, 'city-v1');
  assert.equal(Object.hasOwn(request, 'weatherGrant'), false);
  assert.match(await f.command('授权双端对话天气 ' + request.code), /Open-Meteo/);
  f.at += 1200;
  const active = f.view().sync;
  assert.equal(active.weather, 'city-v1');
  assert.equal(Object.hasOwn(active, 'weatherGrant'), false);
  f.action('dialogSend', { text: '读书会的名字叫云茶。' });
  await tick();
  assert.equal(f.view().model, 'ready');
  assert.deepEqual(f.calls[0].tools.map(tool => tool.name), ['whale_time']);
  f.mobile('今天北京天气怎么样');
  f.rpc(pulse);
  await tick();
  f.rpc(pulse);
  await f.flushed();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1].tools.map(tool => tool.name), ['whale_weather']);
  assert.deepEqual(f.calls[1].messages.map(row => row.content[0].text), ['今天北京天气怎么样']);
  assert.match(await f.command('撤销双端对话'), /^已结束双端对话/);
  assert.equal(f.view().sync, undefined);
});

test('paired sync: all four original grants are mutually exclusive and bound to the requesting turn and receipt', async t => {
  const f = fixture(t);
  await f.connect();
  const options = new Map([
    ['', {}], ['天气', { weather: 'city-v1' }], ['联网', { web: 'query-v1' }],
    ['天气联网', { weather: 'city-v1', web: 'query-v1' }]
  ]);
  for (const [name, fields] of options) {
    const turn = f.turn();
    const request = { op: 'dialogSync', turn, revision: f.raw(read).dialog.revision, ...fields };
    const pending = f.raw(request).dialog.sync;
    const refs = { ...fields, ...(fields.weather && { weatherGrant: turn }), ...(fields.web && { webGrant: turn }) };
    assert.deepEqual(pending, { state: 'pending', code: pending.code, until: f.at + 120000, ...refs });
    const command = suffix => '授权双端对话' + suffix + ' ' + pending.code;
    for (const wrong of [...options.keys(), '联网天气', '联\u200b网', '联网 ']) {
      if (wrong === name) continue;
      assert.doesNotMatch(await f.command(command(wrong)), /^已开启/);
      assert.equal(f.service.workspace.dialogSyncScope(), null);
    }
    assert.deepEqual(f.raw(read).dialog.sync, pending);
    const notice = await f.command(command(name));
    assert.match(notice, /^已开启双端对话/);
    assert.equal(notice.includes('Open-Meteo'), !!fields.weather);
    assert.equal(notice.includes('Bing'), !!fields.web);
    if (fields.web) assert.match(notice, /本轮.*搜索.*查一下.*公开主题.*检索词.*Bing.*Hacker News.*一页.*不发送对话历史/u);
    const receipt = f.last();
    assert.equal(guardDelegationDelivery(f.service, receipt), notice);
    assert.doesNotMatch(JSON.stringify(receipt), new RegExp(turn + '|' + pending.code));
    const active = f.raw(read).dialog.sync;
    assert.deepEqual(active, { state: 'active', remaining: 8, until: f.at + 600000, ...refs });
    assert.deepEqual(f.raw(read, createIdentity()), denied);
    assert.doesNotMatch(await f.command(command(name)), /^已开启/);
    assert.deepEqual(f.raw(read).dialog.sync, active);
    f.at += 1200;
    f.mobile('搜索 Node.js 最新版本');
    const ask = f.raw({ ...pulse, model: true });
    assert.deepEqual(ask.dialog.sync, { ...active, remaining: 7 });
    const { turn: topic, text, history, persona, until, ...exposed } = ask.inference;
    assert.deepEqual(exposed, fields);
    assert.deepEqual(history, []);
    assert.equal(text, '搜索 Node.js 最新版本');
    assert.ok(until <= active.until);
    f.raw({ op: 'dialogFinish', turn: topic, text: '离线测试答复' });
    await f.flushed();
    const next = f.raw({ op: 'dialogSend', turn: f.turn(), text: '查一下 Node.js 稳定版', model: true,
      revision: f.raw(read).dialog.revision });
    assert.deepEqual(next.dialog.sync, { ...active, remaining: 6 });
    for (const key of ['weather', 'web']) {
      assert.equal(Object.hasOwn(next.inference, key), !!fields[key]);
      assert.equal(next.inference[key], fields[key]);
      assert.equal(Object.hasOwn(next.inference, key + 'Grant'), false);
    }
    assert.match(await f.command('撤销双端对话'), /^已结束/);
    assert.throws(() => guardDelegationDelivery(f.service, receipt), { permanent: true });
    const late = f.raw({ op: 'dialogFinish', turn: next.inference.turn, text: '迟到的搜索答复' });
    assert.deepEqual(late.dialog.messages, []);
    assert.equal(late.dialog.sync, undefined);
    assert.deepEqual(f.raw({ ...request, revision: late.dialog.revision }), { state: 'stale' });
    f.at += 1200;
  }
});

test('paired sync: web authorization admits safe public source URLs through QQ, never a local or signed URL', async t => {
  const f = fixture(t);
  await f.connect();
  const plan = { op: 'dialogSync', revision: f.view().revision, turn: f.turn(), web: 'query-v1' };
  for (const invalid of [{ ...plan, web: 'all' }, { ...plan, web: true }, { ...plan, webGrant: plan.turn },
    { ...plan, op: 'dialogSend', text: '搜索 Node.js' }, { ...plan, op: 'dialogSyncOff' }, { ...pulse, web: plan.web }]) {
    assert.equal(validRequest(invalid), false);
    assert.equal(validRequest(invalid, true), false);
  }
  const pending = f.rpc(plan).dialog.sync;
  assert.equal(pending.web, plan.web);
  assert.equal(Object.hasOwn(pending, 'webGrant'), false);
  assert.equal(Object.hasOwn(pending, 'weather'), false);
  assert.match(await f.command('授权双端对话联网 ' + pending.code), /Hacker News/);
  const active = f.view().sync;
  assert.equal(active.web, plan.web);
  assert.equal(Object.hasOwn(active, 'webGrant'), false);
  f.at += 1200;
  const ask = async text => {
    f.mobile('查一下 Node.js 发布记录');
    const { inference } = f.raw({ ...pulse, model: true });
    assert.equal(inference.web, 'query-v1');
    const { dialog } = f.raw({ op: 'dialogFinish', turn: inference.turn, text });
    await f.flushed();
    const answer = dialog.messages.at(-1);
    assert.equal(answer.text, f.replies.at(-1));
    assert.equal(answer.shareId, undefined);
    assert.equal(answer.text, guardDelegationDelivery(f.service, f.last()));
    return answer.text;
  };
  const safe = '来源 https://nodejs.org/en/blog/release/v24.0.0\n讨论 https://news.ycombinator.com/item?id=42424242';
  assert.equal(await ask(safe), safe);
  const original = f.last();
  for (const unsafe of ['https://127.0.0.1/admin', 'https://localhost/path',
    'https://user:secret@example.com/', 'https://example.com/?sig=synthetic', '[CQ:at,qq=10001]']) {
    assert.match(await ask('来源 ' + unsafe), /未能取得可用的回答/);
  }
  assert.doesNotMatch(f.storage(), /nodejs\.org|ycombinator|127\.0\.0\.1|sig=synthetic|CQ:at/);
  f.at = active.until;
  assert.equal(f.raw(read).dialog.sync, undefined);
  assert.throws(() => guardDelegationDelivery(f.service, original), { permanent: true });
});

test('paired sync: a fabricated link never becomes a cited source, even with both grants active', async t => {
  const f = fixture(t, '杉树茶社。参考 [1] https://invented.example/synthetic');
  await f.connect();
  const options = { weather: 'city-v1', web: 'query-v1' };
  const request = f.action('dialogSync', options).dialog.sync;
  for (const key of ['weatherGrant', 'webGrant']) assert.equal(Object.hasOwn(request, key), false);
  assert.match(await f.command('授权双端对话天气联网 ' + request.code), /Open-Meteo.*Hacker News/);
  f.at += 1200;
  const reply = async question => {
    const prior = f.calls.length;
    f.mobile(question);
    assert.equal(f.rpc(pulse).dialog.model, 'busy');
    await tick();
    const { dialog } = f.rpc(pulse);
    await f.flushed();
    assert.equal(f.calls.length, prior + 1);
    assert.equal(dialog.sync.weather, options.weather);
    assert.equal(dialog.sync.web, options.web);
    assert.equal(Object.hasOwn(dialog.sync, 'weatherGrant'), false);
    assert.equal(Object.hasOwn(dialog.sync, 'webGrant'), false);
    assert.equal(f.replies.at(-1), dialog.messages.at(-1).text);
    return f.calls.at(-1);
  };
  const ordinary = await reply('请给读书会想个名称');
  assert.deepEqual(ordinary.tools.map(tool => tool.name), ['whale_time']);
  assert.match(f.replies.at(-1), /杉树茶社/);
  assert.doesNotMatch(f.replies.at(-1), /invented\.example/);
  const search = await reply('搜索 AI 最新新闻');
  assert.deepEqual(search.tools.map(tool => tool.name), ['whale_search']);
  assert.deepEqual(search.tools[0].parameters.properties.query.enum, ['AI']);
  assert.deepEqual(search.messages.map(row => row.content[0].text), ['搜索 AI 最新新闻']);
  assert.match(f.replies.at(-1), /没有取得可核实的搜索结果/);
  assert.equal(JSON.stringify([f.view(), f.storage()]).includes('invented.example'), false);
});

test('paired sync: missing desktop, rejected inputs, timeout and revoked in-flight results never retry', async t => {
  const f = fixture(t);
  await f.connect();
  await f.start();
  for (const text of ['api_key=synthetic-key', '提醒我明天上午九点交表', '确认委托 123456', 'C:\\Users\\demo\\x', '帮我记住：例子']) f.mobile(text);
  await f.flushed();
  assert.deepEqual(f.view().messages, []);
  f.mobile('暂时不打开桌面');
  f.at += 7001;
  assert.equal(f.rpc(pulse).dialog.model, 'ready');
  await f.flushed();
  assert.match(f.replies.at(-1), /未及时响应/);
  assert.equal(f.calls.length, 0);
  const event = f.incoming('准备确认的时候撤回');
  f.service.dialogInput(event);
  const started = f.raw({ op: 'dialogPulse', model: true }).inference;
  assert.ok(started.turn);
  assert.deepEqual(started.history, []);
  assert.match(await f.command('撤销双端对话'), /^已结束双端对话/);
  const late = f.raw({ op: 'dialogFinish', turn: started.turn, text: '迟到结果' });
  assert.deepEqual(late.dialog.messages, []);
  assert.doesNotMatch(f.storage(), /迟到结果|准备确认的时候撤回|暂时不打开桌面/);
  await f.start();
  f.service.dialogInput(event);
  assert.deepEqual(f.view().messages, []);
});

test('paired sync: foreign, stale, expired or downgraded grants cannot restore earlier text', async t => {
  const f = fixture(t);
  await f.connect();
  const initial = f.view().revision;
  const request = f.action('dialogSync');
  const code = request.dialog.sync.code;
  const raw = f.incoming('授权双端对话 ' + code);
  raw.event.message = [{ type: 'text', data: { text: '授权双端对话 ' } }, { type: 'text', data: { text: code } }];
  await f.service.handle(raw);
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  assert.deepEqual(f.rpc({ op: 'dialogSyncOff', turn: f.turn(), revision: initial }), { state: 'stale' });
  f.action('dialogSyncOff');
  assert.doesNotMatch(await f.command('授权双端对话 ' + code), /^已开启/);
  await f.start();
  const old = f.incoming('原来的普通文字');
  for (const bad of [{ ...old, key: 'private:2' }, { ...old, kind: 'group' },
    { ...old, event: { ...old.event, user_id: '2' } }, { ...old, event: { ...old.event, message: [{ type: 'image' }] } }]) {
    f.service.dialogInput(bad);
  }
  assert.deepEqual(f.view().messages, []);
  f.role = '新角色';
  assert.equal(f.view().sync, undefined);
  await f.start();
  f.service.dialogInput(old);
  assert.deepEqual(f.view().messages, []);
  f.at = f.view().sync.until;
  assert.equal(f.raw(read).dialog.sync, undefined);
  f.writable = false;
  assert.equal(f.service.workspace.dialogSyncScope(), null);
});

test('paired sync: shared cap, request schema, offline/model timeout recovery and no queued resurrection', async t => {
  const f = fixture(t);
  await f.connect();
  const token = await f.start();
  const grant = f.last();
  const window = f.view().sync.until;
  for (const invalid of [{ op: 'dialogSync', turn: tag(1) }, { ...pulse, model: true }, { ...pulse, text: 'test' },
    { op: 'dialogSyncOff', revision: tag(9), turn: tag(1), role: 'user' }]) assert.equal(validRequest(invalid), false);
  assert.equal(validRequest(pulse, true), false);
  assert.equal(validRequest({ ...pulse, model: true }, true), true);
  f.mobile('暂时离线');
  assert.equal(f.rpc(pulse, false).dialog.sync.remaining, 8);
  await f.flushed();
  assert.match(f.replies.at(-1), /暂不可用/);
  f.mobile('逾时的第一次');
  const expired = f.raw({ ...pulse, model: true }).inference;
  f.at += 35001;
  const after = f.raw({ op: 'dialogFinish', turn: expired.turn, text: '已逾时的回答' });
  assert.equal(after.dialog.sync.remaining, 7);
  assert.equal(after.dialog.model, 'idle');
  assert.match(after.dialog.messages.at(-1).text, /未自动重试/);
  await f.flushed();
  for (let i = 0; i < 7; i++) {
    const fromQQ = i % 2 === 0;
    const text = '样本第' + i + '问';
    if (fromQQ) f.mobile(text);
    const started = f.raw(fromQQ ? { ...pulse, model: true } :
      { op: 'dialogSend', model: true, turn: f.turn(), revision: f.raw(read).dialog.revision, text });
    assert.equal(started.inference.text, text);
    assert.equal(started.inference.history.length, Math.min(i * 2, 10));
    assert.ok(!JSON.stringify(started.inference).includes('逾时'));
    assert.equal(started.dialog.sync.until, window);
    assert.equal(started.dialog.sync.remaining, 6 - i);
    f.raw({ op: 'dialogFinish', turn: started.inference.turn, text: '回答第' + i + '问' });
    await f.flushed();
  }
  f.mobile('超出上限的问题');
  await f.flushed();
  assert.match(f.replies.at(-1), /轮数已用完/);
  const over = f.raw({ op: 'dialogSend', model: true, turn: f.turn(), revision: f.raw(read).dialog.revision, text: '超出上限' });
  assert.equal(over.inference, undefined);
  assert.equal(over.dialog.sync.remaining, 0);
  f.action('dialogSyncOff');
  assert.throws(() => guardDelegationDelivery(f.service, grant), { permanent: true });
  assert.doesNotMatch(await f.command('授权双端对话 ' + token.code), /^已开启/);
  assert.equal(f.raw(read).dialog.sync, undefined);
});

test('paired sync: a queued QQ answer and the previous model context die with their original window', async t => {
  const f = fixture(t);
  await f.connect();
  await f.start();
  f.connected = false;
  f.mobile('仅限这一个窗口');
  const dispatch = f.raw({ ...pulse, model: true }).inference;
  f.raw({ op: 'dialogFinish', turn: dispatch.turn, text: '不可回放的回答' });
  await f.flushed();
  const queued = f.last();
  assert.equal(queued.state, 'pending');
  assert.doesNotMatch(f.storage(), /仅限这一个窗口|不可回放的回答/);
  f.connected = true;
  const cleared = f.action('dialogClear');
  assert.deepEqual(cleared.dialog.messages, []);
  assert.equal(cleared.dialog.sync, undefined);
  const context = f.raw({ op: 'dialogContext', revision: cleared.dialog.revision, draftBytes: 4 });
  assert.deepEqual(context.history, []);
  await f.start();
  assert.throws(() => guardDelegationDelivery(f.service, queued), { permanent: true });
  const original = f.incoming('旧账号');
  f.cfg.ownerQQ = '20002';
  f.service.summary();
  f.cfg.ownerQQ = '10001';
  f.service.dialogInput(original);
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  assert.deepEqual(f.raw(read), denied);
});

test('trial owner: isolated mailbox delivers exactly the matching synthetic answer and drops a revoked turn', async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'whale-sync-trial-'));
  const dir = path.join(root, 'state');
  fs.mkdirSync(dir);
  const owner = createTrialOwner({ root });
  t.after(() => { owner.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const peer = createIdentity();
  const remote = JSON.parse(fs.readFileSync(path.join(dir, 'runtime-health.json'), 'utf8')).workspacePublic;
  let serial = 0;
  async function call(body) {
    const nonce = tag(++serial);
    const packet = peer.seal(remote, { at: Date.now(), body, nonce });
    fs.writeFileSync(path.join(dir, requestFile), JSON.stringify(packet), { flag: 'wx' });
    for (let i = 0; i < 120; i++) {
      await sleep(20);
      const file = path.join(dir, answerFile);
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const response = peer.open(raw);
      if (response.nonce === nonce) return response.reply;
    }
    assert.fail('no trial mailbox reply');
  }
  const pending = await call({ op: 'dialogConnect' });
  assert.match(await owner.submit('授权对话 ' + pending.code), /^已授权/);
  const { revision } = (await call(read)).dialog;
  const sync = await call({ op: 'dialogSync', revision, turn: tag(++serial) });
  assert.match(await owner.submit('授权双端对话 ' + sync.dialog.sync.code), /^已开启/);
  await sleep(1050);
  const ask = async text => {
    const answer = owner.submit(text);
    await tick();
    const { inference } = await call({ op: 'dialogPulse', model: true });
    assert.equal(inference.text, text);
    return { answer, turn: inference.turn };
  };
  const prep = await call({ op: 'dialogSend', model: true, revision: (await call(read)).dialog.revision,
    turn: tag(++serial), text: '明天下午三点提醒我交报告。' });
  const created = await call({ op: 'dialogDecide', turn: tag(++serial), accept: true,
    ticket: prep.dialog.messages.at(-1).cards[0].ticket });
  const id = created.dialog.messages.at(-1).cards[0].id;
  await sleep(1100);
  const preview = await owner.submit('改成四点吧。');
  const accept = preview.match(/确认更改 [a-f0-9]{12}/u)?.[0];
  assert.ok(accept);
  await sleep(1100);
  assert.match(await owner.submit(accept), /已改期/);
  const updated = (await call(read)).dialog.messages.flatMap(m => m.cards).filter(c => c.id === id);
  assert.equal(updated.length, 2);
  for (const c of updated) assert.match(c.detail, /16:00/);
  assert.doesNotMatch(await owner.submit(accept), /已改期/);
  const first = await ask('来自模拟端的第一问');
  await call({ op: 'dialogFinish', turn: first.turn, text: '模拟回答' });
  assert.equal(await first.answer, '模拟回答');
  const next = await ask('撤回前的第二问');
  assert.match(await owner.submit('撤销双端对话'), /^已结束/);
  assert.match(await next.answer, /已结束/);
  assert.deepEqual((await call({ op: 'dialogFinish', turn: next.turn, text: '旧答复' })).dialog.messages, []);
});

test('paired tasks: one scoped encrypted request exposes only counts at tool return and never enters a later prompt', async t => {
  const f = fixture(t);
  await f.connect();
  const before = f.replies.length;
  const text = '根据目前的任务和提醒数量，帮我安排一下今天的工作节奏？';
  const revision = f.view().revision;
  const pending = f.rpc({ op: 'dialogSend', revision, text, turn: f.turn(), taskAccess: true });
  assert.equal(pending.dialog.model, 'busy');
  assert.doesNotMatch(JSON.stringify(pending), /taskStats|openTasks|sampledAt/);
  await tick();
  const page = f.view();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[0].tools.map(tool => tool.name), ['whale_tasks']);
  assert.equal(f.calls[0].messages.length, 1);
  assert.deepEqual(f.calls[1].tools, []);
  const summary = JSON.parse(f.calls[1].messages.at(-1).content[0].text);
  assert.deepEqual(summary, { openTasks: 0, scheduledReminders: 0, sampledAt: f.at });
  assert.equal(page.messages.at(-1).text, '合成回答2');
  assert.ok(page.messages.every(row => !row.shareId));
  assert.equal(page.messages.at(-1).cards[0].detail, '未结束委托 0 项，其中排程中的一次性提醒 0 项');
  assert.equal(f.replies.length, before);
  assert.equal(f.rpc({ op: 'dialogSend', revision, text, turn: f.turn(), taskAccess: true }).state, 'stale');
  f.action('dialogSend', { text: '晚上好' });
  await tick();
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls[2].messages.map(row => row.content[0].text), ['晚上好']);
  assert.deepEqual(f.calls[2].tools.map(tool => tool.name), ['whale_time']);
});

const countsOnPhone = '根据我的任务和提醒数量，帮我安排一下今天的工作节奏？';
const countsOnDesktop = '根据我的任务概况，给我一些安排建议。';

async function pairedCounts(t) {
  const f = fixture(t);
  const tasks = f.service.tasks;
  const add = (account, goal) => {
    const result = tasks.create({ owner: 'owner:' + account, target_session: 'private:' + account,
      goal, next_check_at: f.at + 3600000,
      authorization: { explicit: true, granted_by: 'user', source: 'qq', scope: 'this_item' } });
    assert.equal(result.created, true);
    return result.commitment.id;
  };
  const scheduled = add('10001', '独立保密事项甲');
  const paused = add('10001', '独立保密事项乙');
  tasks.pause(paused);
  assert.equal(tasks.get(paused).status, 'paused');
  add('10002', '异主诱饵提醒');
  await f.connect();
  const turn = f.turn();
  const pending = f.rpc({ op: 'dialogSync', revision: f.view().revision, turn, tasks: 'counts-v1' }).dialog.sync;
  assert.equal(pending.state, 'pending');
  assert.equal(pending.tasks, 'counts-v1');
  assert.ok(!Object.hasOwn(pending, 'tasksGrant'));
  assert.equal(f.raw(read).dialog.sync.tasksGrant, turn);
  assert.match(await f.command('授权双端对话任务 ' + pending.code), /^已开启双端对话.*任务/su);
  const sync = f.view().sync;
  assert.equal(sync.state, 'active');
  assert.equal(sync.tasks, 'counts-v1');
  assert.ok(!Object.hasOwn(sync, 'tasksGrant'));
  assert.equal(sync.remaining, 8);
  f.at += 1200;
  return { f, scheduled, sync };
}

test('paired task counts: QQ and desktop use the tool once each, ordinary history and the outbox stay separate', async t => {
  const { f, sync } = await pairedCounts(t);
  f.mobile('我有几项未完成的任务？');
  await f.flushed();
  assert.match(f.replies.at(-1), /未结束的委托 2 条/u);
  const local = f.action('dialogSend', { text: '我还有几个提醒？' }).dialog;
  assert.match(local.messages.at(-1).text, /仍在排程的一次性提醒 1 条/u);
  assert.equal(local.sync.remaining, 8);
  assert.equal(f.calls.length, 0);
  const greeting = '今天想聊聊折纸。';
  f.action('dialogSend', { text: greeting });
  await tick();
  assert.equal(f.view().messages.at(-1).text, '合成回答1');
  assert.deepEqual(f.calls[0].tools.map(tool => tool.name), ['whale_time']);
  const stats = { openTasks: 2, scheduledReminders: 1, sampledAt: f.at };
  const summary = '未结束委托 2 项，其中排程中的一次性提醒 1 项';
  const verify = (offset, text, page) => {
    assert.equal(f.calls.length, offset + 2);
    const [ask, finish] = f.calls.slice(offset);
    assert.deepEqual(ask.tools.map(tool => tool.name), ['whale_tasks']);
    assert.deepEqual(ask.messages.map(m => m.content[0].text), [text]);
    assert.doesNotMatch(JSON.stringify(ask), /openTasks|sampledAt|scheduledReminders|折纸/u);
    assert.deepEqual(finish.tools, []);
    assert.deepEqual(JSON.parse(finish.messages.at(-1).content[0].text), stats);
    const answer = page.messages.at(-1);
    assert.equal(answer.text, '合成回答' + (offset + 2));
    assert.equal(answer.cards.length, 1);
    assert.match(answer.cards[0].title, /^任务概况 · \d\d:\d\d$/u);
    assert.deepEqual(answer.cards[0], { kind: 'task', title: answer.cards[0].title, detail: summary });
    assert.ok(page.messages.every(m => !m.shareId));
    assert.equal(page.sync.until, sync.until);
    assert.doesNotMatch(JSON.stringify(page), /whale_tasks|openTasks|sampledAt|scheduledReminders|tasksGrant|clock-turn/u);
  };
  const before = f.replies.length;
  const inbound = f.incoming(countsOnPhone);
  assert.equal(await f.service.handle(inbound), false);
  f.service.dialogInput(inbound);
  f.service.dialogInput(inbound);
  assert.equal(f.rpc(pulse).dialog.model, 'busy');
  await tick();
  const mobile = f.rpc(pulse).dialog;
  await f.flushed();
  verify(1, countsOnPhone, mobile);
  assert.equal(mobile.sync.remaining, 6);
  assert.equal(f.replies.length, before + 1);
  assert.match(f.replies.at(-1), /合成回答3/u);
  assert.ok(f.replies.at(-1).includes(summary));
  assert.equal(f.last().state, 'sent');
  const received = f.last();
  assert.equal(guardDelegationDelivery(f.service, received), f.replies.at(-1));

  const next = f.action('dialogSend', { text: countsOnDesktop });
  assert.equal(next.dialog.model, 'busy');
  await tick();
  const desktop = f.view();
  await f.flushed();
  verify(3, countsOnDesktop, desktop);
  assert.equal(desktop.sync.remaining, 5);
  assert.equal(f.replies.length, before + 1);
  const context = f.raw({ op: 'dialogContext', revision: desktop.revision, draftBytes: 0 });
  assert.deepEqual(context.history.map(m => m.text), [greeting, '合成回答1']);
  const followup = '继续说说纸鹤吧。';
  f.action('dialogSend', { text: followup });
  await tick();
  assert.equal(f.view().messages.at(-1).text, '合成回答6');
  assert.deepEqual(f.calls[5].tools.map(tool => tool.name), ['whale_time']);
  assert.deepEqual(f.calls[5].messages.map(m => m.content[0].text), [greeting, '合成回答1', followup]);
  assert.doesNotMatch(f.storage(), /合成回答|工作节奏|安排建议|未结束委托 2 项|whale_tasks|sampledAt/u);
  assert.doesNotMatch(JSON.stringify(f.calls) + JSON.stringify(f.replies) + f.storage(), /独立保密事项|异主诱饵|c_[a-f0-9]{16}/u);
  assert.match(await f.command('撤销双端对话'), /^已结束双端对话/);
  assert.throws(() => guardDelegationDelivery(f.service, received), { permanent: true });
  assert.deepEqual(f.view().messages, []);
});

test('paired task counts: both clients keep simple counts local and plain sync cannot request analysis', async t => {
  const f = fixture(t);
  await f.connect();
  const plan = { op: 'dialogSync', turn: f.turn(), revision: f.view().revision, tasks: 'counts-v1' };
  for (const invalid of [{ ...plan, tasks: true }, { ...plan, tasks: 'all' }, { ...plan, weather: 'city-v1' },
    { ...plan, web: 'query-v1' }, { ...plan, tasksGrant: plan.turn }, { ...pulse, tasks: plan.tasks },
    { ...plan, op: 'dialogSend', text: countsOnDesktop }]) {
    assert.equal(validRequest(invalid), false);
    assert.equal(validRequest(invalid, true), false);
  }
  assert.deepEqual(f.raw(plan, createIdentity()), denied);
  await f.start();
  const start = f.view();
  const send = async text => {
    const event = f.incoming(text);
    if (!await f.service.handle(event)) f.service.dialogInput(event);
    await f.flushed();
  };
  await send('我还有几个提醒？');
  assert.match(f.replies.at(-1), /仍在排程的一次性提醒 0 条/u);
  assert.deepEqual(f.view(), start);
  const local = f.action('dialogSend', { text: '我有几项未完成的任务？' }).dialog;
  assert.match(local.messages.at(-1).text, /未结束的委托 0 条/u);
  await send(countsOnPhone);
  assert.match(f.replies.at(-1), /双端任务概况权限/u);
  const result = f.action('dialogSend', { text: countsOnDesktop }).dialog;
  assert.match(result.messages.at(-1).text, /双端任务概况权限/u);
  assert.equal(result.sync.remaining, 8);
  assert.deepEqual(f.raw({ op: 'dialogSend', model: true, taskAccess: true, text: countsOnDesktop,
    turn: f.turn(), revision: result.revision }), denied);
  assert.deepEqual(f.raw({ op: 'dialogContext', revision: result.revision, draftBytes: 0 }).history, []);
  assert.equal(f.calls.length, 0);
});

test('paired task counts: encrypted inference is minimal and changes or revocation invalidate late answers', async t => {
  const { f, scheduled } = await pairedCounts(t);
  const start = f.raw(read).dialog;
  const owner = f.incoming(countsOnPhone);
  for (const fake of [{ ...owner, kind: 'group' }, { ...owner, event: { ...owner.event, user_id: '10002' } },
    { ...owner, scope: null }]) f.service.dialogInput(fake);
  assert.deepEqual(f.raw(read).dialog, start);
  const invoke = () => f.raw({ ...pulse, model: true });
  f.service.dialogInput(owner);
  const ask = invoke().inference;
  assert.deepEqual(Object.keys(ask).sort(), ['history', 'persona', 'taskStats', 'text', 'turn', 'until']);
  assert.deepEqual(ask.taskStats, { openTasks: 2, scheduledReminders: 1, sampledAt: f.at });
  assert.deepEqual(ask.history, []);
  assert.equal(ask.text, countsOnPhone);
  assert.ok(ask.until > f.at && ask.until <= f.at + 30000);
  assert.equal(invoke().inference, undefined);
  f.service.tasks.cancel(scheduled);
  const changed = f.raw({ op: 'dialogFinish', turn: ask.turn, text: '过时的安排建议' }).dialog;
  await f.flushed();
  assert.match(changed.messages.at(-1).text, /统计已变化|已过期/u);
  assert.deepEqual(changed.messages.at(-1).cards, []);
  const next = f.raw({ op: 'dialogSend', turn: f.turn(), revision: changed.revision, model: true,
    text: countsOnDesktop }).inference;
  assert.deepEqual(next.taskStats, { openTasks: 1, scheduledReminders: 0, sampledAt: f.at });
  assert.deepEqual(next.history, []);
  assert.match(await f.command('撤销双端对话'), /^已结束双端对话/);
  const late = f.raw({ op: 'dialogFinish', turn: next.turn, text: '已撤权的建议' });
  await f.flushed();
  assert.deepEqual(late.dialog.messages, []);
  assert.equal(late.dialog.sync, undefined);
  assert.doesNotMatch(JSON.stringify(f.replies) + f.storage(), /过时的安排建议|已撤权的建议/u);
});

test('paired sync: original owner text previews on encrypted desktop transport and the button can still change the job', async t => {
  const f = fixture(t);
  await f.connect();
  await f.start();
  const decide = ticket => f.rpc({ op: 'dialogDecide', turn: f.turn(), ticket, accept: true }).dialog.messages.at(-1);
  const preview = f.action('dialogSend', { text: '明天下午三点提醒我交报告。' }).dialog.messages.at(-1);
  const id = decide(preview.cards[0].ticket).cards[0].id;
  const current = () => f.service.tasks.get(id);
  for (const [text, action] of [['改成四点吧。', 'reschedule'], ['提前十分钟提醒我。', 'reschedule'], ['刚才那个取消掉。', 'cancel']]) {
    f.at += 1200;
    const original = f.incoming(text), before = current(), revision = f.view().revision;
    f.service.dialogInput({ ...original, event: { ...original.event, group_id: 777 } });
    f.service.dialogInput({ ...original, event: { ...original.event, user_id: '10002' } });
    assert.equal(f.view().revision, revision);
    assert.equal(await f.service.handle(original), false);
    f.service.dialogInput(original);
    await f.flushed();
    assert.match(f.replies.at(-1), /预览并点击确认/);
    assert.doesNotMatch(f.replies.at(-1), /交报告|c_[a-f0-9]{16}/);
    const page = f.rpc(pulse).dialog;
    const card = page.messages.at(-1).cards[0];
    assert.equal(card.action, action);
    assert.ok(card.expiresInMs > 0);
    assert.deepEqual(current(), before);
    decide(card.ticket);
    const after = current();
    if (action === 'cancel') assert.equal(after.status, 'cancelled');
    else {
      const date = new Date(after.next_check_at);
      assert.equal(date.getHours() * 60 + date.getMinutes(), text.startsWith('改') ? 960 : 950);
    }
    f.service.dialogInput(original);
    await f.flushed();
    assert.deepEqual(current(), after);
  }
  assert.equal(f.calls.length, 0);
  assert.doesNotMatch(f.storage(), /交报告|改成四点|提前十分钟|刚才那个取消掉/);
});

test('paired sync: a confirmed QQ style changes the next model call without consuming or resetting the shared grant', async t => {
  const f = fixture(t);
  await f.connect();
  await f.start();
  const scope = f.service.workspace.dialogSyncScope();
  const mobile = async text => {
    f.mobile(text);
    f.rpc(pulse);
    await tick();
    const page = f.rpc(pulse).dialog;
    await f.flushed();
    return page;
  };
  const first = await mobile('这周准备做蓝色的纸船');
  assert.equal(first.sync.remaining, 7);
  const confirm = async (text, before) => {
    f.at += 1100;
    const approval = await f.command(text);
    const code = approval.match(/确认偏好 ([a-f0-9]{12})/u)?.[1];
    assert.ok(code);
    assert.equal(f.view().revision, before.revision);
    f.at += 1100;
    assert.match(await f.command('确认偏好 ' + code), /^已保存回答偏好|^已恢复默认回答风格/u);
    const page = f.view();
    assert.equal(f.service.workspace.dialogSyncScope(), scope);
    assert.deepEqual(page.messages, before.messages);
    assert.equal(page.sync.remaining, before.sync.remaining);
    assert.equal(page.sync.until, before.sync.until);
    assert.notEqual(page.revision, before.revision);
    assert.equal(f.rpc({ op: 'dialogSend', turn: f.turn(), text: '旧页面的提交',
      revision: before.revision }).state, 'stale');
  };
  await confirm('记住我喜欢简短回答', first);
  f.action('dialogSend', { text: '继续刚才的事' });
  await tick();
  const second = f.view();
  assert.equal(second.sync.remaining, 6);
  assert.match(f.calls[1].system, /回答偏好：简短回答/);
  assert.deepEqual(f.calls[1].messages.map(m => m.content[0].text),
    ['这周准备做蓝色的纸船', '合成回答1', '继续刚才的事']);
  const third = await mobile('再做一只吧');
  assert.equal(third.sync.remaining, 5);
  assert.match(f.calls[2].system, /回答偏好：简短回答/);
  await confirm('恢复默认回答风格', third);
  const last = await mobile('颜色还记得吗');
  assert.equal(last.sync.remaining, 4);
  assert.doesNotMatch(f.calls[3].system, /回答偏好：/);
  assert.equal(f.calls[3].messages[0].content[0].text, '这周准备做蓝色的纸船');
  assert.doesNotMatch(JSON.stringify(f.calls) + JSON.stringify(last), /确认偏好|记住我喜欢|恢复默认回答风格/);
  f.role = '变更角色后必须重新确认';
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  assert.deepEqual(f.view().messages, []);
});

test('paired sync: private style confirmation, encrypted preference editor and QQ lookup share one unchanged dialog grant', async t => {
  const f = fixture(t);
  f.role = '蓝鳍，日常用中文聊天。';
  await f.connect();
  await f.start();
  const initial = f.raw(read);
  const scope = f.service.workspace.dialogSyncScope();
  const query = '我现在的回答偏好是什么？';
  const editor = createIdentity();
  const readStyle = { op: 'preferenceRead' };
  const ensureScope = remaining => {
    const response = f.raw(read);
    assert.equal(f.service.workspace.dialogSyncScope(), scope);
    assert.equal(response.until, initial.until);
    assert.equal(response.dialog.sync.until, initial.dialog.sync.until);
    assert.equal(response.dialog.sync.remaining, remaining);
    return response.dialog;
  };
  const choose = '记住我以后更喜欢简短一点的回答';
  const preview = await f.command(choose);
  assert.match(preview, /^核对回答偏好.*简短回答/su);
  const code = preview.match(/确认偏好 ([a-f0-9]{12})/u)[1];
  assert.deepEqual(ensureScope(8), initial.dialog);
  f.at += 1100;
  assert.match(await f.command('确认偏好 ' + code), /^已保存回答偏好.*简短回答/u);
  assert.deepEqual(ensureScope(8).messages, []);
  assert.equal(f.calls.length, 0);

  const desktopQuestion = '上周说的纸船，今天想试蓝色。你觉得怎么样？';
  f.action('dialogSend', { text: desktopQuestion });
  await tick();
  assert.equal(f.view().messages.at(-1).text, '合成回答1');
  assert.match(f.calls[0].system, /回答偏好：简短回答/u);
  assert.deepEqual(f.calls[0].messages.map(m => m.content[0].text), [desktopQuestion]);
  ensureScope(7);

  // Pairing a chat grants no editor access, and the editor cannot see the chat.
  assert.deepEqual(f.raw(readStyle, editor), denied);
  const pending = f.raw({ op: 'preferenceConnect' }, editor);
  assert.equal(pending.state, 'pending');
  f.at += 1100;
  assert.match(await f.command('授权偏好 ' + pending.code), /^已授权/u);
  const original = f.raw(readStyle, editor);
  assert.equal(original.style, 'brief');
  assert.deepEqual(f.raw(readStyle), denied);
  assert.deepEqual(f.raw(read, editor), denied);
  const save = (style, previous) => {
    const action = { op: 'preferenceSave', style, revision: previous.revision, turn: f.turn() };
    assert.deepEqual(f.raw(action), denied);
    const result = f.raw(action, editor);
    assert.equal(result.style, style);
    assert.equal(result.outcome, style === 'default' ? 'deleted' : 'saved');
    assert.equal(result.until, original.until);
    return result;
  };
  const localLookup = async (expected, remaining) => {
    const before = ensureScope(remaining);
    const replies = f.replies.length, calls = f.calls.length;
    const foreign = f.incoming(query);
    foreign.event.user_id = '20002';
    assert.equal(await f.service.handle(foreign), false);
    assert.equal(f.replies.length, replies);
    const text = await f.command(query);
    assert.match(text, /^当前回答偏好/u);
    assert.match(text, expected);
    assert.equal(f.replies.length, replies + 1);
    assert.equal(f.calls.length, calls);
    assert.deepEqual(ensureScope(remaining), before);
    return f.last();
  };
  const mobileQuestion = async (text, remaining) => {
    f.at += 1100;
    const incoming = f.incoming(text);
    assert.equal(await f.service.handle(incoming), false);
    f.service.dialogInput(incoming);
    assert.equal(f.rpc(pulse).dialog.model, 'busy');
    await tick();
    const view = f.rpc(pulse).dialog;
    await f.flushed();
    assert.equal(view.model, 'ready');
    assert.equal(f.replies.at(-1), '合成回答' + f.calls.length);
    assert.equal(view.messages.at(-1).text, f.replies.at(-1));
    ensureScope(remaining);
  };

  const updated = save('conclusion', original);
  const result = await localLookup(/先说结论/u, 7);
  const second = '纸船要不要再折一只？';
  await mobileQuestion(second, 6);
  assert.match(f.calls[1].system, /回答偏好：先说结论/u);
  assert.doesNotMatch(f.calls[1].system, /回答偏好：简短回答/u);
  save('default', updated);
  assert.throws(() => guardDelegationDelivery(f.service, result), { permanent: true });
  await localLookup(/跟随角色/u, 6);
  const third = '那第二只也用蓝色好吗？';
  await mobileQuestion(third, 5);
  assert.equal(f.calls.length, 3);
  assert.match(f.calls[2].system, /蓝鳍/u);
  assert.doesNotMatch(f.calls[2].system, /回答偏好：/u);
  assert.deepEqual(f.calls[2].messages.map(m => m.content[0].text),
    [desktopQuestion, '合成回答1', second, '合成回答2', third]);
  const transcript = JSON.stringify(ensureScope(5).messages);
  const history = JSON.stringify(f.calls.map(call => call.messages));
  const storage = f.storage();
  assert.doesNotMatch(transcript + history + storage, /我现在的回答偏好|当前回答偏好|简短回答|先说结论|跟随角色|确认偏好|记住我以后/u);
  for (const secret of [code, pending.code]) {
    assert.ok(!(transcript + storage + JSON.stringify(f.calls)).includes(secret));
  }
  f.at = initial.dialog.sync.until;
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  assert.deepEqual(f.raw(read).dialog.messages, []);
  assert.equal(f.raw(readStyle, editor).style, 'default');
  f.at = original.until;
  assert.deepEqual(f.raw(readStyle, editor), denied);
  assert.deepEqual(f.raw(read), denied);
});

test('paired sync: preference edits preserve an in-flight reply but cannot extend a role or resurrect a pending grant', async t => {
  const f = fixture(t);
  f.role = '蓝'.repeat(1195) + '不可追加的尾部';
  await f.connect();
  async function setStyle(text) {
    f.at += 1200;
    const code = (await f.command(text)).match(/确认偏好 ([a-f0-9]{12})/u)?.[1];
    assert.ok(code);
    f.at += 1200;
    assert.match(await f.command('确认偏好 ' + code), /^已保存回答偏好|^已恢复默认回答风格/u);
  }
  const old = f.action('dialogSync').dialog.sync.code;
  await setStyle('记住我喜欢分步说明');
  assert.doesNotMatch(await f.command('授权双端对话 ' + old), /^已开启/);
  await f.start();
  const scope = f.service.workspace.dialogSyncScope();
  const start = () => f.raw({ op: 'dialogSend', turn: f.turn(), text: '说说蓝色',
    revision: f.raw(read).dialog.revision, model: true }).inference;
  const first = start();
  assert.match(first.persona, /回答偏好：分步说明$/);
  await setStyle('恢复默认回答风格');
  assert.equal(f.service.workspace.dialogSyncScope(), scope);
  const page = f.raw({ op: 'dialogFinish', turn: first.turn, text: '蓝色的天空' }).dialog;
  assert.equal(page.messages.at(-1).text, '蓝色的天空');
  assert.equal(page.sync.remaining, 7);
  const next = start();
  assert.equal(next.persona, first.persona.split('\n回答偏好：')[0]);
  assert.deepEqual(next.history.map(m => m.text), ['说说蓝色', '蓝色的天空']);
  f.role = '蓝'.repeat(1195) + '变更后的尾部';
  assert.equal(f.service.workspace.dialogSyncScope(), null);
  assert.deepEqual(f.raw({ op: 'dialogFinish', turn: next.turn, text: '迟到的答案' }).dialog.messages, []);
});

test('paired sync: QQ reschedule, pause and cancellation refresh every prior task card without changing history', async t => {
  const { f, before, snapshot } = await phoneReminder(t);
  const id = before.task.id;
  const first = f.action('dialogSend', { text: '查询委托 ' + id }).dialog;
  const cards = page => page.messages.flatMap(line => line.cards.filter(card => card.kind === 'task'));
  assert.equal(cards(first).length, 2);
  assert.ok(cards(first).every(card => card.id === id && /当前状态 · 进行中.*15:00/.test(card.detail)));
  const check = (page, expected) => {
    assert.deepEqual(page.messages.map(row => row.text), first.messages.map(row => row.text));
    assert.equal(page.revision, first.revision);
    assert.deepEqual(page.sync, first.sync);
    assert.equal(cards(page).length, 2);
    for (const current of cards(page)) {
      assert.equal(current.id, id);
      assert.equal(current.title, cards(first)[0].title);
      assert.match(current.detail, expected);
      assert.doesNotMatch(current.detail, /15:00/);
    }
  };
  await f.command('改期 ' + id + ' 明天 17:30');
  assert.equal(new Date(snapshot().task.next_check_at).getHours(), 17);
  const after = snapshot();
  check(f.rpc(pulse).dialog, /^当前状态 · 进行中.*计划提醒 .*17:30/u);
  assert.deepEqual(snapshot(), after);
  await f.command('暂停委托 ' + id);
  check(f.view(), /^当前状态 · 已暂停$/u);
  await f.command('恢复委托 ' + id);
  check(f.view(), /^当前状态 · 进行中.*17:30/u);
  await f.command('取消委托 ' + id);
  check(f.rpc(pulse).dialog, /^当前状态 · 已取消 · 历史记录，已停止后续提醒$/u);
  assert.equal(snapshot().task.status, 'cancelled');
  const context = f.raw({ op: 'dialogContext', revision: first.revision, draftBytes: 0 });
  assert.deepEqual(context.history, []);
});

test('paired sync: an original card cannot reveal a replacement or revive after lookup failure', async t => {
  const { f, before } = await phoneReminder(t);
  const tasks = f.service.tasks;
  const original = tasks.get.bind(tasks);
  const id = before.task.id;
  const discarded = { kind: 'task', title: '委托不可用', detail: '当前状态 · 无法核对，请重新查询委托' };
  const readCards = () => f.rpc(pulse).dialog.messages.flatMap(row => row.cards.filter(card => card.kind === 'task'));
  assert.equal(readCards()[0].id, id);
  tasks.get = name => ({ ...original(name), source_event_id: 'another-source', next_check_at: f.at + 1000 });
  assert.deepEqual(readCards(), [discarded]);
  tasks.get = original;
  assert.deepEqual(readCards(), [discarded]);
  f.action('dialogSend', { text: '查询委托 ' + id });
  assert.equal(readCards()[1].id, id);
  tasks.get = () => { throw new Error('private task data'); };
  assert.deepEqual(readCards(), [discarded, discarded]);
  tasks.get = original;
  assert.deepEqual(readCards(), [discarded, discarded]);
});

test('paired tasks: a check at or after expiry is not a scheduled reminder', async t => {
  const f = fixture(t);
  await f.connect();
  const due = f.at + 3600000;
  for (const offset of [-1, 0, 1]) {
    const saved = f.service.tasks.create({
      owner: 'owner:10001', target_session: key, goal: '到期边界 ' + offset,
      next_check_at: due, expires_at: due + offset,
      authorization: { explicit: true, granted_by: 'user', source: 'qq', scope: 'this_item' }
    });
    assert.equal(saved.created, true);
    assert.equal(saved.commitment.next_check_at, due);
  }
  const text = '我还有几条提醒？';
  const answer = f.action('dialogSend', { text }).dialog.messages.at(-1);
  assert.match(answer.text, /仍在排程的一次性提醒 1 条/u);
  const { inference } = f.raw({ op: 'dialogSend', model: true, taskAccess: true, text,
    turn: f.turn(), revision: f.view().revision });
  assert.deepEqual(inference.taskStats, { openTasks: 3, scheduledReminders: 1, sampledAt: f.at });
  assert.deepEqual(inference.history, []);
  assert.doesNotMatch(JSON.stringify(inference), /到期边界/u);
});

// The desktop creates the reminder, but all subsequent QQ traffic must go
// through the same private owner route and receipt checks as a real event.
async function phoneReminder(t) {
  const f = fixture(t);
  await f.connect();
  await f.start();
  const decide = ticket => f.rpc({ op: 'dialogDecide', turn: f.turn(), ticket, accept: true });
  const preview = f.action('dialogSend', { text: '明天下午三点提醒我交报告。' }).dialog.messages.at(-1);
  const id = decide(preview.cards[0].ticket).dialog.messages.at(-1).cards[0].id;
  const snapshot = () => ({ task: f.service.tasks.get(id), jobs: f.jobs(id) });
  const before = snapshot();
  assert.deepEqual(before.jobs.map(j => j.state), ['pending']);
  const send = async event => {
    if (!await f.service.handle(event)) f.service.dialogInput(event);
    await f.flushed();
  };
  f.at += 1200;
  t.after(() => assert.equal(f.calls.length, 0));
  return { f, send, snapshot, before, decide };
}

async function phoneChange(t, { cancel = false, complete = '', gateway } = {}) {
  const { f, send, snapshot, before, decide } = await phoneReminder(t);
  f.gateway = gateway;
  const request = f.incoming(complete || (cancel ? '刚才那个取消掉。' : '改成四点吧。'));
  await send(request);
  f.gateway = null;
  const receipt = f.last();
  assert.equal(receipt.state, 'sent');
  assert.equal(receipt.key, key);
  const reply = f.replies.at(-1);
  const code = reply.match(/确认更改 ([a-f0-9]{12})(?![a-f0-9])/u)?.[1];
  assert.ok(code);
  assert.ok(reply.includes('放弃更改 ' + code));
  assert.match(reply, /15:00/u);
  if (!cancel && !complete) assert.match(reply, /16:00/u);
  assert.doesNotMatch(reply, /交报告|c_[a-f0-9]{16}/u);
  const card = f.view().messages.at(-1).cards[0];
  assert.equal(card.action, complete ? 'complete' : cancel ? 'cancel' : 'reschedule');
  assert.ok(card.ticket && card.expiresInMs > 0);
  assert.deepEqual(snapshot(), before);
  const command = (verb = '确认更改') => {
    f.at += 1200;
    return f.incoming(verb + ' ' + code);
  };
  return { f, send, snapshot, before, command, request, receipt, code, card, decide: () => decide(card.ticket) };
}

function checkCompletion(f, before, after, messageId) {
  const { task, jobs } = after;
  assert.equal(task.id, before.task.id);
  assert.equal(task.status, 'done');
  assert.equal(task.last_outcome, 'done');
  assert.equal(task.completed_by, 'user');
  assert.equal(task.next_check_at, null);
  assert.equal(task.schedule_version, before.task.schedule_version + 1);
  assert.deepEqual(jobs.map(job => ({ ...job })), before.jobs.map(job => ({ ...job, state: 'cancelled' })));
  assert.equal(task.history.filter(event => event.type === 'done').length, 1);
  assert.equal(task.evidence.length, before.task.evidence.length + 1);
  const proof = task.evidence.at(-1);
  assert.equal(proof.type, 'user_confirmation');
  assert.equal(proof.at, task.completed_at);
  assert.equal(proof.confirmed_by, 'owner:10001');
  assert.equal(proof.message_id, messageId);
  const view = f.view();
  const cards = view.messages.flatMap(line => line.cards).filter(card => card.id === task.id);
  assert.equal(cards.length, 2);
  for (const card of cards) {
    assert.match(card.detail, /^当前状态 · 已完成/u);
    assert.doesNotMatch(card.detail, /计划提醒|已取消/u);
  }
  assert.deepEqual(f.raw({ op: 'dialogContext', revision: view.revision, draftBytes: 0 }).history, []);
  assert.doesNotMatch(f.storage(), /交报告|确认更改|放弃更改|我已经办完了|标记为完成/u);
}

for (const [winner, text] of [['desktop', '刚才那个提醒我已经办完了'], ['QQ', '刚才那个提醒标记为完成']]) {
  test('paired completion: a QQ preview confirmed first on ' + winner + ' produces exactly one proof and stops the job', async t => {
    const { f, send, snapshot, before, card, command, request, code } = await phoneChange(t, { complete: text });
    assert.match(f.replies.at(-1), /完成/u);
    assert.equal(card.kind, 'reminder');
    assert.equal(card.action, 'complete');
    assert.match(card.title, /完成提醒.*交报告/u);
    assert.match(card.detail, /确认后.*已完成.*不再发送/u);
    const button = { op: 'dialogDecide', turn: f.turn(), ticket: card.ticket, accept: true };
    const accept = command();
    const phone = winner === 'QQ';
    if (phone) {
      await send(accept);
      assert.match(f.replies.at(-1), /已将刚才的提醒标记为完成/u);
    } else {
      const answer = f.rpc(button).dialog.messages.at(-1);
      assert.match(answer.text, /已标记提醒完成/u);
    }
    const after = snapshot();
    checkCompletion(f, before, after, phone ? createHash('sha256').update(key + '/' + accept.messageId).digest('hex')
      : 'workspace:' + button.turn);
    // The losing endpoint and replays with both original and new event ids
    // must not write a second receipt or change the job's final state.
    if (phone) f.rpc(button);
    else await send(accept);
    await send(accept);
    await send(request);
    await send(command());
    f.rpc(button);
    f.rpc({ ...button, turn: f.turn() });
    assert.deepEqual(snapshot(), after);
    assert.ok(!JSON.stringify(f.view()).includes(code) && !f.storage().includes(code));
    const queued = f.storage(), count = f.replies.length;
    f.at = before.task.next_check_at + 100;
    f.scheduler.recover();
    assert.equal(await f.scheduler.runDueOnce(), 'idle');
    await f.flushed();
    assert.deepEqual(snapshot(), after);
    assert.equal(f.storage(), queued);
    assert.equal(f.replies.length, count);
  });
}

test('paired completion: competing desktop click during the QQ success receipt leaves the first proof intact', async t => {
  const { f, send, snapshot, before, command, decide } = await phoneChange(t, { complete: '这个提醒已完成' });
  const gateway = Promise.withResolvers();
  f.gateway = () => { f.gateway = null; return gateway.promise; };
  const event = command();
  const pending = send(event);
  try {
    await tick();
    assert.equal(f.last().state, 'sending');
    const committed = snapshot();
    checkCompletion(f, before, committed, createHash('sha256').update(key + '/' + event.messageId).digest('hex'));
    decide();
    assert.deepEqual(snapshot(), committed);
  } finally {
    gateway.resolve({ message_id: 724 });
    await pending;
  }
  assert.equal(snapshot().task.evidence.length, before.task.evidence.length + 1);
});

test('paired completion: a desktop request cannot silently send a QQ code or be approved with an invented one', async t => {
  const { f, send, snapshot, before } = await phoneReminder(t);
  const messages = f.replies.length;
  const card = f.action('dialogSend', { text: '这个提醒已完成' }).dialog.messages.at(-1).cards[0];
  assert.equal(card.action, 'complete');
  assert.ok(card.ticket && card.expiresInMs > 0);
  await f.flushed();
  assert.equal(f.replies.length, messages);
  assert.deepEqual(snapshot(), before);
  f.at += 1200;
  await send(f.incoming('确认更改 123abc456def'));
  assert.deepEqual(snapshot(), before);
  const turn = f.turn();
  f.rpc({ op: 'dialogDecide', turn, ticket: card.ticket, accept: true });
  checkCompletion(f, before, snapshot(), 'workspace:' + turn);
});

test('paired completion: questions and negation never offer a completion ticket or reach a model', async t => {
  const { f, send, snapshot, before } = await phoneReminder(t);
  for (const text of ['刚才那个提醒我还没办完', '这个提醒已完成吗？', '刚才那个提醒不要标记为完成']) {
    f.at += 1200;
    await send(f.incoming(text));
    assert.doesNotMatch(f.replies.at(-1), /确认更改 [a-f0-9]{12}/u);
  }
  for (const text of ['刚才那个提醒办完了吗？', '这个提醒还没完成']) {
    const page = f.action('dialogSend', { text }).dialog;
    assert.ok(!page.messages.some(m => m.cards.some(c => c.ticket)));
  }
  assert.deepEqual(snapshot(), before);
});

for (const reason of ['expired', 'revoked', 'abandoned', 'missing receipt', 'rescheduled']) {
  test('paired completion: QQ proof cannot complete the task after ' + reason, async t => {
    const { f, send, snapshot, before, command, card, decide } = await phoneChange(t, {
      complete: '这个提醒已完成', gateway: reason === 'missing receipt' ? () => ({ message_id: 0 }) : null,
    });
    if (reason === 'expired') f.at += card.expiresInMs;
    if (reason === 'revoked') assert.match(await f.command('撤销双端对话'), /^已结束/u);
    if (reason === 'abandoned') await send(command('放弃更改'));
    if (reason === 'rescheduled') {
      await f.command('改期委托 ' + before.task.id + ' 明天 15:10');
      assert.equal(snapshot().task.next_check_at, before.task.next_check_at + 600000);
    }
    const current = snapshot();
    assert.equal(current.task.status, 'active');
    assert.deepEqual(current.task.evidence, before.task.evidence);
    await send(command());
    // Missing gateway proof blocks QQ only. The independent desktop button
    // still represents the user's own explicit confirmation.
    if (reason !== 'missing receipt') decide();
    assert.deepEqual(snapshot(), current);
  });
}

test('paired sync: a QQ change cannot consume a code while the gateway still has the preview in flight', async t => {
  const { f, send, snapshot, before } = await phoneReminder(t);
  const receipt = Promise.withResolvers();
  f.gateway = () => { f.gateway = null; return receipt.promise; };
  const preview = send(f.incoming('改成四点吧。'));
  let pending, text;
  try {
    await tick();
    assert.equal(f.last().state, 'sending');
    text = f.replies.at(-1).match(/确认更改 [a-f0-9]{12}/u)?.[0];
    assert.ok(text);
    f.at += 1200;
    pending = send(f.incoming(text));
    await tick();
    assert.deepEqual(snapshot(), before);
  } finally {
    receipt.resolve({ message_id: 601 });
    await Promise.all([preview, pending]);
  }
  assert.deepEqual(snapshot(), before);
  f.at += 1200;
  await send(f.incoming(text));
  assert.equal(snapshot().task.schedule_version, before.task.schedule_version + 1);
});

for (const cancel of [false, true]) {
  test('paired sync: delivered QQ confirmation applies one ' + (cancel ? 'cancellation' : 'reschedule') + ' across both endpoints', async t => {
    const { f, send, snapshot, before, command, request, receipt, code, card, decide } = await phoneChange(t, { cancel });
    assert.ok(receipt.result.message_id);
    const accept = command();
    await send(accept);
    const after = snapshot();
    assert.equal(after.task.schedule_version, before.task.schedule_version + 1);
    assert.equal(after.task.id, before.task.id);
    assert.equal(after.task.status, cancel ? 'cancelled' : 'active');
    assert.deepEqual(after.jobs.map(j => j.state), cancel ? ['cancelled'] : ['cancelled', 'pending']);
    const due = cancel ? null : new Date(before.task.next_check_at).setHours(16);
    assert.equal(after.task.next_check_at, due);
    if (!cancel) assert.equal(after.jobs[1].run_after, due);
    assert.ok(!f.view().messages.some(m => m.cards.some(c => c.ticket === card.ticket)));
    await send(accept);
    await send(request);
    await send(command());
    decide();
    assert.deepEqual(snapshot(), after);
    assert.ok(!f.storage().includes(code));
    assert.doesNotMatch(f.storage(), /交报告|确认更改|改成四点|刚才那个取消掉/u);
    const context = f.raw({ op: 'dialogContext', revision: f.view().revision, draftBytes: 0 });
    assert.equal(context.state, 'context');
    assert.deepEqual(context.history, []);
    assert.ok(!JSON.stringify(f.view()).includes(code));
  });
}

test('paired sync: abandoning the change consumes both the QQ code and the desktop ticket', async t => {
  const { f, send, command, snapshot, before, card, decide } = await phoneChange(t, { cancel: true });
  await send(command('放弃更改'));
  assert.ok(!f.view().messages.some(m => m.cards.some(c => c.ticket === card.ticket)));
  await send(command());
  decide();
  assert.deepEqual(snapshot(), before);
});

test('paired sync: indirect mobile input cannot preview a change or queue ordinary text for the model', async t => {
  const { f, send, snapshot, before } = await phoneReminder(t);
  const page = f.view(), stored = f.storage();
  for (const text of ['改成四点吧。', '请用一句话讲讲四季']) {
    for (const extra of [{ sub_type: 'group' }, { msg_id: 'other' }, { quote: {} }, { reply: {} },
      { forward: {} }, { raw_message: '另一段原文' }]) {
      const input = f.incoming(text);
      Object.assign(input.event, extra);
      await send(input);
      assert.deepEqual(f.view(), page);
      assert.equal(f.storage(), stored);
      assert.deepEqual(snapshot(), before);
    }
  }
  const original = f.incoming('改成四点吧。');
  Object.assign(original.event, { sub_type: 'normal', raw_message: '改成四点吧。', msg_id: original.messageId });
  await send(original);
  assert.equal(f.view().messages.at(-1).cards[0].action, 'reschedule');
  assert.deepEqual(snapshot(), before);
});

test('paired sync: an old desktop decision cannot displace a newer mobile focus, ticket or receipt', async t => {
  const { f, send, command, snapshot, before, card } = await phoneChange(t);
  await send(command());
  const moved = snapshot();
  assert.equal(moved.task.schedule_version, before.task.schedule_version + 1);
  assert.equal(moved.task.next_check_at, new Date(before.task.next_check_at).setHours(16));
  const old = accept => ({ op: 'dialogDecide', ticket: card.ticket, turn: f.turn(), accept });
  const page = f.view();
  const delayed = old(true);
  const stale = f.rpc(delayed).dialog;
  assert.equal(stale.revision, page.revision);
  assert.match(stale.messages.at(-1).cards[0].detail, /^当前状态 · .*16:00.*失效/u);
  assert.deepEqual(f.rpc(delayed).dialog, page);
  assert.deepEqual(f.view(), page);
  assert.deepEqual(snapshot(), moved);

  f.at += 1500;
  await send(f.incoming('刚才那个提醒取消掉。'));
  const code = f.replies.at(-1).match(/确认更改 [a-f0-9]{12}/u)?.[0];
  assert.ok(code);
  const current = f.rpc(pulse).dialog;
  const preview = current.messages.at(-1).cards[0];
  assert.equal(preview.action, 'cancel');
  assert.notEqual(preview.ticket, card.ticket);
  for (const accept of [true, false]) {
    const late = f.rpc(old(accept)).dialog;
    assert.equal(late.revision, current.revision);
    assert.match(late.messages.at(-1).text, /失效/u);
    assert.deepEqual(late.messages.at(-1).cards[0], preview);
    assert.deepEqual(f.rpc(pulse).dialog, current);
    assert.deepEqual(snapshot(), moved);
  }
  f.at += 1500;
  await send(f.incoming(code));
  const stopped = snapshot();
  assert.equal(stopped.task.status, 'cancelled');
  assert.equal(stopped.task.schedule_version, moved.task.schedule_version + 1);
  assert.deepEqual(stopped.jobs.map(job => job.state), ['cancelled', 'cancelled']);
  assert.match(f.replies.at(-1), /已取消/u);
  f.at += 1500;
  await send(f.incoming(code));
  f.rpc({ op: 'dialogDecide', ticket: preview.ticket, turn: f.turn(), accept: true });
  assert.deepEqual(snapshot(), stopped);
  assert.deepEqual(f.raw({ op: 'dialogContext', revision: f.view().revision, draftBytes: 0 }).history, []);
});

test('paired sync: obsolete clicks preserve the completion confirmation line, history and active ticket', async t => {
  const { f, send, command, snapshot, before, card } = await phoneChange(t, { complete: '这个提醒已完成' });
  const current = f.view();
  const ticket = (card.ticket[0] === '0' ? '1' : '0') + card.ticket.slice(1);
  const late = f.rpc({ op: 'dialogDecide', ticket, turn: f.turn(), accept: true }).dialog;
  const last = late.messages.at(-1);
  assert.equal(late.revision, current.revision);
  assert.deepEqual(last.cards, current.messages.at(-1).cards);
  assert.deepEqual(f.view(), current);
  assert.deepEqual(snapshot(), before);
  assert.match(last.text, /失效/u);
  assert.ok(last.text.endsWith(current.messages.at(-1).text));
  await send(command());
  assert.equal(snapshot().task.status, 'done');
  assert.equal(snapshot().task.evidence.length, before.task.evidence.length + 1);
  assert.doesNotMatch(last.text, /[\r\n]/u);
});

test('paired sync: a late desktop click cannot suppress the pending mobile confirmation receipt', async t => {
  const { f, send, command, snapshot, decide } = await phoneChange(t);
  const n = f.replies.length;
  f.connected = false;
  await send(command());
  assert.equal(f.last().state, 'pending');
  const current = snapshot();
  decide();
  assert.deepEqual(snapshot(), current);
  f.connected = true;
  await f.drain();
  assert.equal(f.last().state, 'sent');
  assert.equal(f.replies.length, n + 1);
  assert.match(f.replies.at(-1), /已改期/u);
});

test('paired sync: desktop confirmation first consumes the matching QQ decision', async t => {
  const { send, command, snapshot, before, decide } = await phoneChange(t);
  decide();
  const after = snapshot();
  assert.equal(after.task.schedule_version, before.task.schedule_version + 1);
  assert.equal(after.task.next_check_at, new Date(before.task.next_check_at).setHours(16));
  await send(command());
  await send(command('放弃更改'));
  assert.deepEqual(snapshot(), after);
});

test('paired sync: only a later original private text in the current scope can approve the delivered code', async t => {
  const { f, send, snapshot, before, receipt, code } = await phoneChange(t, {
    gateway(item, f) {
      f.at += 2400; // A reply later than the preview but not its gateway receipt.
      return { message_id: item.id + 1000 };
    },
  });
  const text = '确认更改 ' + code;
  assert.equal(f.at, receipt.sentAt);
  assert.ok(f.incoming(text).event.time * 1000 > receipt.createdAt);
  await send(f.incoming(text));
  assert.deepEqual(snapshot(), before);
  f.at += 1200;
  for (const invalid of [' ' + text, text + ' ', text + '。', text.replace(' ', '  '),
    text.replace(' ', '\u200b'), '确认更改 ' + (code.startsWith('0') ? '1' : '0') + code.slice(1)]) {
    await send(f.incoming(invalid));
    assert.deepEqual(snapshot(), before);
  }
  for (const alter of [
    input => { input.scope = null; },
    input => { input.scope = { ...input.scope }; },
    input => { input.event.user_id = '10002'; },
    input => { input.event.group_id = 7; },
    input => { input.event.message_id = 'other'; },
    input => { input.event.msg_id = 'other'; },
    input => { input.event.sub_type = 'group'; },
    input => { input.event.quote = {}; },
    input => { input.event.reply = {}; },
    input => { input.event.forward = {}; },
    input => { input.event.raw_message = '另一段原文'; },
    input => { input.messageId = String(receipt.result.message_id); },
    input => { input.event.message = ['确认更改 ', code].map(text => ({ type: 'text', data: { text } })); },
    input => { input.event.message.push({ type: 'reply', data: { id: '1' } }); },
  ]) {
    const input = f.incoming(text);
    alter(input);
    await send(input);
    assert.deepEqual(snapshot(), before);
  }
  const owner = f.incoming(text);
  Object.assign(owner.event, { sub_type: 'friend', raw_message: text, msg_id: Number(owner.messageId) });
  await send(owner);
  assert.equal(snapshot().task.schedule_version, before.task.schedule_version + 1);
});

for (const reason of ['missing receipt', 'changed task', 'revoked', 'expired', 'different owner', 'replaced grant']) {
  test('paired sync: a QQ change is blocked after ' + reason, async t => {
    const { f, send, snapshot, before, command, card } = await phoneChange(t, {
      cancel: true, gateway: reason === 'missing receipt' ? () => ({ message_id: 0 }) : null,
    });
    if (reason === 'changed task') {
      f.at += 1200;
      await f.command('改期委托 ' + before.task.id + ' 明天 15:10');
      assert.equal(snapshot().task.next_check_at, before.task.next_check_at + 600000);
    }
    if (reason === 'revoked' || reason === 'replaced grant') {
      assert.match(await f.command('撤销双端对话'), /^已结束/);
      if (reason === 'replaced grant') await f.start();
    }
    if (reason === 'expired') f.at += card.expiresInMs;
    if (reason === 'different owner') {
      f.cfg.ownerQQ = '10002';
      f.service.summary();
      f.cfg.ownerQQ = '10001';
    }
    const current = snapshot();
    await send(command());
    assert.deepEqual(snapshot(), current);
  });
}

test('paired daily reminder: QQ checks, reschedules, checks again and cancels the same desktop job', async t => {
  const { f, send, snapshot, before } = await phoneReminder(t);
  const ask = async text => {
    f.at += 1500;
    const n = f.replies.length;
    await send(f.incoming(text));
    assert.equal(f.replies.length, n + 1, text);
    return f.replies.at(-1);
  };
  const change = async text => {
    const preview = await ask(text);
    const code = preview.match(/确认更改 [a-f0-9]{12}/u)?.[0];
    assert.ok(code, preview);
    const answer = await ask(code);
    const saved = snapshot();
    f.at += 1500;
    await send(f.incoming(code));
    assert.deepEqual(snapshot(), saved);
    return answer;
  };
  assert.match(await ask('刚才那个提醒是几点？'), /15:00/);
  assert.match(await change('改成四点吧。'), /已改期/);
  const moved = snapshot();
  assert.equal(moved.task.id, before.task.id);
  assert.deepEqual(moved.jobs.map(j => j.state), ['cancelled', 'pending']);
  assert.equal(moved.jobs[1].run_after, new Date(before.task.next_check_at).setHours(16));
  assert.match(await ask('刚才那个提醒是几点？'), /16:00/);
  assert.match(await change('刚才那个提醒取消掉。'), /已取消/);
  const final = snapshot();
  assert.equal(final.task.id, before.task.id);
  assert.equal(final.task.schedule_version, before.task.schedule_version + 2);
  assert.equal(final.task.status, 'cancelled');
  assert.equal(final.task.next_check_at, null);
  assert.deepEqual(final.jobs.map(j => j.state), ['cancelled', 'cancelled']);
  assert.match(await ask('刚才那个提醒还有效吗？'), /已取消/);
  const cards = f.view().messages.flatMap(m => m.cards).filter(card => card.id === final.task.id);
  assert.ok(cards.length);
  const stored = f.storage(), replies = f.replies.length;
  for (const due of [before.task.next_check_at, moved.task.next_check_at]) {
    f.at = due + 100;
    f.scheduler.recover();
    assert.equal(await f.scheduler.runDueOnce(), 'idle');
    await f.flushed();
    assert.equal(f.storage(), stored);
    assert.equal(f.replies.length, replies);
    assert.deepEqual(snapshot(), final);
  }
  for (const card of cards) assert.match(card.detail, /当前状态 · .*已取消/);
  assert.doesNotMatch(f.storage(), /交报告|确认更改|改成四点|刚才那个提醒/u);
});

for (const phase of ['one millisecond early', 'at the deadline', 'already sending']) {
  test('paired reminder cutoff: QQ confirmation ' + phase, async t => {
    const f = fixture(t);
    f.at = new Date(2026, 4, 14, 12, 0, 0, 600).getTime();
    t.mock.method(Date, 'now', () => f.at); // Same clock for host and bridge, away from the midnight cutoff.
    await f.connect();
    await f.start();
    const preview = f.action('dialogSend', { text: '一分钟后提醒我核对边界' }).dialog.messages.at(-1).cards[0];
    const decide = ticket => f.rpc({ op: 'dialogDecide', turn: f.turn(), ticket, accept: true }).dialog;
    const id = decide(preview.ticket).messages.at(-1).cards[0].id;
    const task = () => f.service.tasks.get(id);
    const initial = task(), due = initial.next_check_at;
    assert.equal(due, f.at + 60000);
    f.at += 2000;
    await f.mobile('刚才那个提醒取消掉。');
    await f.flushed();
    const command = f.replies.at(-1).match(/确认更改 [a-f0-9]{12}/u)?.[0];
    assert.ok(command);
    const cancel = f.view().messages.at(-1).cards[0];
    assert.equal(cancel.action, 'cancel');
    assert.equal(cancel.expires, due);
    const early = phase === 'one millisecond early';
    f.at = early ? due - 1 : due;
    if (phase === 'already sending') {
      const receipt = Promise.withResolvers();
      f.gateway = () => { f.gateway = null; return receipt.promise; };
      const sending = f.scheduler.runDueOnce();
      let confirming;
      try {
        await tick();
        assert.equal(f.last().state, 'sending');
        confirming = f.command(command);
        await tick();
        assert.equal(task().status, 'active');
        assert.equal(task().schedule_version, initial.schedule_version);
      } finally {
        receipt.resolve({ message_id: 8675 });
        await Promise.all([sending, confirming]);
      }
      assert.match(f.replies.at(-1), /未能核实/u);
    } else {
      const response = await f.command(command);
      assert.match(response, early ? /已取消/u : /未能核实/u);
      assert.equal(task().status, early ? 'cancelled' : 'active');
      f.at = due;
    }
    // A stale desktop click competes with the same code, including
    // exactly at the cutoff while the job has not yet been claimed.
    const late = decide(cancel.ticket).messages.at(-1);
    assert.match(late.text + late.cards.map(c => c.detail).join(''), /失效/u);
    await f.scheduler.runDue();
    await f.flushed();
    const settled = task();
    assert.equal(settled.status, early ? 'cancelled' : 'waiting_user');
    assert.equal(settled.schedule_version, initial.schedule_version + Number(early));
    assert.equal(settled.next_check_at, null);
    f.at += 2000;
    await f.command(command);
    f.scheduler.recover();
    assert.equal(await f.scheduler.runDue(), 0);
    await f.flushed();
    assert.deepEqual(task(), settled);
    assert.equal(f.replies.filter(text => text.includes('核对边界')).length, early ? 0 : 1);
    assert.equal(f.calls.length, 0);
  });
}

test('paired daily reminder: only the replacement time can deliver, recovery cannot send twice', async t => {
  const { f, send, before, command, snapshot } = await phoneChange(t);
  await send(command());
  const moved = snapshot();
  const stored = f.storage(), replies = f.replies.length;
  f.at = before.task.next_check_at + 100;
  assert.equal(await f.scheduler.runDueOnce(), 'idle');
  await f.flushed();
  assert.equal(f.storage(), stored);
  f.at = moved.task.next_check_at + 100;
  assert.equal(await f.scheduler.runDue(), 1);
  await f.flushed();
  assert.equal(f.replies.length, replies + 1);
  assert.match(f.replies.at(-1), /交报告/u);
  const delivered = f.storage();
  f.at += 3600000;
  f.scheduler.recover();
  assert.equal(await f.scheduler.runDue(), 0);
  await f.flushed();
  assert.equal(f.replies.length, replies + 1);
  assert.equal(f.storage(), delivered);
});

test('paired daily reminder: waiting for a decision is not proof that a reminder was sent', async t => {
  const { f, before, send } = await phoneReminder(t);
  const original = f.service.tasks.get.bind(f.service.tasks);
  const task = { ...before.task, status: 'waiting_user', last_outcome: 'explicit_budget_exhausted',
    next_check_at: null, last_notified_at: null };
  f.service.tasks.get = id => id === task.id ? structuredClone(task) : original(id);
  const detail = () => f.view().messages.flatMap(m => m.cards).find(c => c.id === task.id).detail;
  const status = async () => {
    f.at += 1500;
    await send(f.incoming('刚才那个提醒还有效吗？'));
    return f.replies.at(-1);
  };
  for (const answer of [detail(), await status()]) {
    assert.match(answer, /提醒次数已用完/);
    assert.doesNotMatch(answer, /已提醒/);
  }
  task.last_outcome = 'notified';
  task.last_notified_at = f.at;
  for (const answer of [detail(), await status()]) assert.doesNotMatch(answer, /已提醒/);
  task.evidence = [{ type: 'notification', kind: task.notification_kind, at: task.last_notified_at, delivered: true }];
  for (const answer of [detail(), await status()]) assert.match(answer, /已提醒/);
});

test('双端共享到 QQ 默认免口令：同步请求直接生效，不再停在待确认', async t => {
  for (const tools of [{}, { tasks: 'counts-v1' }, { weather: 'city-v1' }, { web: 'query-v1' }]) {
    const f = fixture(t, undefined, false);
    const opened = f.rpc({ op: 'dialogConnect' });
    assert.equal(opened.state, 'ready', JSON.stringify(tools));
    assert.equal(opened.dialog.sync, undefined);
    const request = f.action('dialogSync', tools);
    assert.equal(request.state, 'ready', JSON.stringify(tools));
    assert.equal(request.dialog.sync.state, 'active', JSON.stringify(tools));
    assert.equal(request.dialog.sync.code, undefined);
    assert.equal(request.dialog.sync.remaining, 8);
    assert.ok(f.service.workspace.dialogSyncScope(), JSON.stringify(tools));
    const view = f.view();
    assert.equal(view.sync.state, 'active');
    for (const key of ['tasks', 'weather', 'web']) assert.equal(view.sync[key], tools[key], key + ' ' + JSON.stringify(tools));
    f.service.workspace.dialogEndSync();
    assert.equal(f.service.workspace.dialogSyncScope(), null);
  }
});
