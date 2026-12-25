import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery, paperDetailCommand } from '../runtime/kernel/owner-commitments.js';
import { shareableDialogText } from '../runtime/kernel/workspace-dialog.js';

const detail = '把刚才第二篇展开讲讲。', share = '共享论文列表到对话', revoke = '撤回论文共享';
const last = result => result.dialog.messages.at(-1).text;

const read = { op: 'dialogRead' };

function fixture(t, { requireAuthorization = false } = {}) {
  const db = openDatabase({ file: ':memory:' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-paper-continuation-'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const toggle = { enabled: true };
  const cfg = { ownerQQ: '10001', simulation: { commitments: toggle } };
  const f = { cfg, toggle, db, ready: true, allowed: true, replies: [],
    time: new Date(2026, 11, 16, 10, 0, 0, 490).getTime() };
  f.feed = { revision: 'alpha', at: f.time, projectConfigured: true, items: [
    { title: 'Chosen', doi: '10.1111/Abc', projectMatch: true, abstract: 'HIDDEN_ABSTRACT' },
    { title: 'First', arxivId: '2611.01001v3', projectMatch: true, githubMention: true, authors: ['HIDDEN_AUTHOR'] },
    { title: 'Outside', arxivId: '2611.00010', projectMatch: false },
  ] };
  let sequence = 0;
  const next = () => (++sequence).toString(16).padStart(32, '0');
  const now = () => f.time;
  const clients = [createIdentity(), createIdentity()];
  f.worker = () => new Outbox({ db, now, isReady: () => f.ready, async deliver(payload, item) {
      const body = guardDelegationDelivery(f.service, item) ?? payload.text;
      f.replies.push(body);
      return { message_id: f.receipt ?? String(40000 + item.id) };
    } });
  f.restart = () => {
    f.outbox = f.worker();
    f.jobs = new JobQueue({ db, now });
    f.service = bindOwnerCommitments({ cfg, db, jobs: f.jobs, outbox: f.outbox, now,
      papers: () => f.feed, available: () => f.allowed, workspaceWritable: () => true, requireAuthorization });
    f.workspace = f.service.workspace;
  };
  f.restart();
  f.call = (page, body = read, stamp = now()) => {
    const key = f.workspace.publicKey(), peer = clients[page], nonce = next();
    const request = peer.seal(key, { body, at: stamp, nonce });
    fs.writeFileSync(path.join(dir, requestFile), JSON.stringify(request));
    f.workspace.poll(dir, () => true);
    const envelope = JSON.parse(fs.readFileSync(path.join(dir, answerFile), 'utf8'));
    assert.equal(envelope.from, key);
    const response = peer.open(envelope);
    assert.equal(response.nonce, nonce);
    return response.reply;
  };
  f.send = (text, changes = {}, event = {}) => f.service.handle({
    kind: 'private', key: 'private:10001', messageId: 'event-' + next(),
    event: { user_id: '10001', message_type: 'private', time: Math.floor(f.time / 1000),
      message: [{ type: 'text', data: { text } }], ...event }, ...changes,
  });
  f.row = () => f.outbox.get(db.get('SELECT MAX(id) AS id FROM outbox').id);
  f.open = async () => {
    const { code } = f.call(0, { op: 'dialogConnect' });
    assert.equal(await f.send('授权对话 ' + code), true);
    assert.equal(f.call(0).state, 'ready');
    f.time += 2000;
  };
  f.context = () => f.call(0, { op: 'dialogContext', revision: f.call(0).dialog.revision, draftBytes: 0 });
  f.ask = text => f.call(0, { op: 'dialogSend', text, model: true, turn: next() });
  f.run = async text => {
    assert.equal(await f.send(text), true);
    f.time += 2000;
    return f.replies.at(-1);
  };
  f.setup = async () => {
    await f.open();
    assert.match(await f.run('项目论文'), /1\. First[\s\S]*2\. Chosen/);
    assert.match(await f.run(share), /仅本次列表/);
  };
  f.changePage = async () => {
    const { code } = f.call(1, { op: 'dialogConnect', resume: true });
    await f.run('授权对话接回 ' + code);
    assert.equal(f.call(0).state, 'denied');
    assert.equal(f.call(1).state, 'ready');
  };
  f.turn = next;
  return f;
}

test('paper continuation: resolve exact delivered project and recent ordinals with canonical links only', async t => {
  const f = fixture(t);
  for (const text of ['第二篇是什么', '第二项是什么', '论文格式怎么写', '把今天的论文加入收藏']) {
    assert.equal(paperDetailCommand(text), false);
  }
  assert.match(await f.run(detail), /无法核对/);
  await f.run('项目论文');
  const answer = await f.run(detail);
  assert.match(answer, /项目论文第 2 篇\nChosen\nDOI · https:\/\/doi.org\/10.1111\/abc/);
  assert.doesNotMatch(answer, /Outside|First|HIDDEN/);
  assert.equal(shareableDialogText(answer), false);
  assert.doesNotMatch(JSON.stringify(f.row().payload), /Chosen|doi\.org|HIDDEN/);
  assert.match(await f.run('刚刚的第1篇是什么？'), /First[\s\S]*arxiv\.org\/abs\/2611\.01001\n[\s\S]*许可尚未核实/);
  for (const index of ['三', '一二', '二三', '01', '000']) {
    assert.match(await f.run('刚才第' + index + '篇'), /没有这一篇/);
  }
  assert.match(await f.run(share), /请先连接/);
  await f.run('今日论文');
  assert.match(await f.run(detail), /今日论文第 2 篇\nFirst/);
  assert.equal(f.service.tasks.list().length, 0);
});

test('paper continuation: QQ opt-in gates one desktop page and no paper text can become model or share input', async t => {
  const f = fixture(t);
  await f.open();
  await f.run('项目论文');
  assert.match(last(f.ask(detail)), /没有可核对/);
  for (const text of [share, revoke, '论文接续 · 项目论文第 1 篇', '共\u200b享论文列表到对话']) {
    const response = f.ask(text);
    assert.ok(!response.inference);
    assert.match(last(response), /未更改共享/);
    assert.equal(shareableDialogText(text), false);
  }
  const stale = f.time - 200;
  await f.run(share);
  const late = f.call(0, { op: 'dialogSend', model: true, text: detail, turn: f.turn() }, stale);
  assert.doesNotMatch(JSON.stringify(late), /Chosen/);
  const answer = f.ask(detail);
  assert.match(last(answer), /Chosen/);
  assert.equal(answer.inference, undefined);
  assert.equal(answer.dialog.messages.at(-1).shareId, undefined);
  assert.equal(f.call(1).state, 'denied');
  assert.deepEqual(f.context().history, []);
  assert.doesNotMatch(JSON.stringify(answer), /HIDDEN|Outside|First/);
  assert.match(await f.run(revoke), /已撤回/);
  assert.doesNotMatch(JSON.stringify(f.call(0)), /Chosen/);
  assert.match(last(f.ask(detail)), /没有可核对/);
  await f.run(share);
  assert.doesNotMatch(JSON.stringify(f.call(0)), /Chosen/);
  assert.match(last(f.ask(detail)), /Chosen/);
  await f.changePage();
  const result = f.call(1, { op: 'dialogSend', model: true, text: detail, turn: f.turn() });
  assert.doesNotMatch(JSON.stringify(result), /Chosen/);
  assert.match(last(result), /没有可核对/);
});

test('paper continuation: a new list cannot silently replace a shared ordinal, even after refresh or re-share', async t => {
  const f = fixture(t);
  await f.setup();
  assert.match(last(f.ask(detail)), /Chosen/);
  await f.run('今日论文');
  assert.doesNotMatch(JSON.stringify(f.call(0)), /Chosen|First/);
  assert.match(last(f.ask(detail)), /没有可核对/);
  assert.match(await f.run(detail), /第 2 篇\nFirst/);
  await f.run(share);
  assert.match(last(f.ask(detail)), /第 2 篇\nFirst/);
  f.feed.revision = 'beta';
  assert.doesNotMatch(JSON.stringify(f.call(0)), /Chosen|First/);
  f.feed.revision = 'alpha';
  assert.match(last(f.ask(detail)), /没有可核对/);
  f.ready = false;
  await f.send('项目论文');
  f.ready = true;
  assert.match(await f.run(detail), /无法核对/);
});

test('paper continuation: raw owner event and strictly later receipt are mandatory', async t => {
  const f = fixture(t);
  await f.open();
  await f.send('项目论文');
  await f.send(share);
  assert.match(f.replies.at(-1), /无法核对/);
  f.time += 2000;
  for (const event of [{ message_type: 'group' }, { user_id: '20002' }, { time: 0 },
    { time: Math.floor(f.time / 1000) + 1 }, { message: [{ type: 'reply' }, { type: 'text', data: { text: share } }] }]) {
    await f.send(share, {}, event);
  }
  await f.send(share, { kind: 'group' });
  await f.send(' ' + share);
  await f.send('接续对话 ' + share);
  assert.match(last(f.ask(detail)), /没有可核对/);
  f.receipt = '0';
  await f.run('项目论文');
  f.receipt = undefined;
  assert.match(await f.run(detail), /无法核对/);
  assert.match(await f.run(share), /无法核对/);
});

test('paper continuation: after clear and page transfer a delayed share cannot grant the next page access', async t => {
  const f = fixture(t);
  await f.setup();
  const revision = f.call(0).dialog.revision;
  f.call(0, { op: 'dialogClear', turn: f.turn(), revision });
  f.time += 2000;
  const before = Math.floor(f.time / 1000);
  f.time += 2000;
  await f.changePage();
  await f.send(share, {}, { time: before });
  const ask = () => f.call(1, { op: 'dialogSend', model: true, text: detail, turn: f.turn() });
  assert.match(last(ask()), /没有可核对/);
  await f.run(share);
  assert.match(last(ask()), /Chosen/);
});

test('paper continuation: a failed enqueue cannot grant and cannot prevent withdrawal', async t => {
  const f = fixture(t);
  await f.open();
  await f.run('项目论文');
  const enqueue = f.outbox.enqueue;
  f.outbox.enqueue = () => { throw new Error('synthetic outage'); };
  await assert.rejects(f.send(share), /synthetic outage/);
  assert.match(last(f.ask(detail)), /没有可核对/);
  f.outbox.enqueue = enqueue;
  await f.run(share);
  assert.match(last(f.ask(detail)), /Chosen/);
  f.outbox.enqueue = () => { throw new Error('synthetic outage'); };
  await assert.rejects(f.send(revoke), /synthetic outage/);
  assert.doesNotMatch(JSON.stringify(f.call(0)), /Chosen/);
});

test('paper continuation: outbox proof cannot be transplanted or revived after restart', async t => {
  const f = fixture(t);
  await f.setup();
  f.ready = false;
  await f.send(detail);
  const row = f.row();
  const verify = (item = row) => guardDelegationDelivery(f.service, item);
  assert.match(verify(), /Chosen/);
  assert.throws(() => guardDelegationDelivery(null, row));
  assert.throws(() => verify({ ...row, dedupeKey: row.dedupeKey.replace(/.$/, 'x') }));
  assert.throws(() => verify({ ...row, payload: { ...row.payload, paperDetail: { ...row.payload.paperDetail, action: 1 } } }));
  const stripped = { ...row.payload };
  delete stripped.paperDetail;
  assert.throws(() => verify({ ...row, payload: stripped }));
  f.allowed = false;
  assert.throws(() => verify());
  f.allowed = true;
  f.restart();
  assert.throws(() => verify());
  f.ready = true;
  assert.match(await f.run(detail), /无法核对/);
});

test('paper continuation: clear, grant timeout, owner change and expired receipts do not leak prior content', async t => {
  const f = fixture(t);
  await f.setup();
  assert.match(last(f.ask(detail)), /Chosen/);
  const revision = f.call(0).dialog.revision;
  f.call(0, { op: 'dialogClear', turn: f.turn(), revision });
  assert.match(last(f.ask(detail)), /没有可核对/);
  f.time += 2000;
  await f.run(share);
  f.time += 900000;
  // 默认免授权（requireAuthorization: false）下透明续期且零论文内容泄漏。
  const renewed = f.call(0);
  assert.equal(renewed.state, 'ready');
  assert.doesNotMatch(JSON.stringify(renewed), /Chosen|First|Outside|HIDDEN_ABSTRACT|HIDDEN_AUTHOR/);
  assert.match(last(f.ask(detail)), /没有可核对/);
  await f.open();
  assert.match(last(f.ask(detail)), /没有可核对/);
  await f.run(share);
  assert.match(last(f.ask(detail)), /Chosen/);
  f.cfg.ownerQQ = '20002';
  assert.equal(f.call(0).state, 'denied');
  f.cfg.ownerQQ = '10001';
  assert.match(await f.run(detail), /无法核对/);
  await f.run('项目论文');
  f.time += 1800000;
  assert.match(await f.run(detail), /无法核对/);
});

test('paper continuation: requireAuthorization=true strictly returns denied after 900s grant timeout', async t => {
  const f = fixture(t, { requireAuthorization: true });
  await f.setup();
  assert.match(last(f.ask(detail)), /Chosen/);
  f.time += 900000;
  assert.equal(f.call(0).state, 'denied');
});
