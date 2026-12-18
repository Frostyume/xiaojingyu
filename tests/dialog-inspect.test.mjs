import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceDialog } from '../runtime/kernel/workspace-dialog.js';
import { validRequest } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { dialogTransport } from '../integrations/dsh/whale-workspace/lib/dialog-transport.js';
import { previewDialogInput } from '../integrations/dsh/whale-workspace/lib/workspace-dialog-model.js';

const privateField = name => [name, 'synthetic-example'].join('=');
const denied = { state: 'denied' };
const stale = { state: 'stale' };
const context = (revision, draftBytes = 0) => ({ op: 'dialogContext', revision, draftBytes });
const read = { op: 'dialogRead' };

function fixture(start = true) {
  let seq = 0;
  const f = {
    at: Date.now() - 1000, owner: 'owner:12345', target: 'private:12345', allowed: true, calls: 0, reads: 0,
    style: ['说话简洁。', privateField('api_key'), '工作目录 C:\\Users\\sample\\work'].join('\n'),
  };
  const unexpected = () => { ++f.calls; throw Error('unexpected service call'); };
  f.transport = dialogTransport({ get: unexpected });
  f.chat = createWorkspaceDialog({
    owner: () => f.owner, target: () => f.target, now: () => f.at, allowed: () => f.allowed,
    persona: () => { ++f.reads; f.onPersona?.(); return f.style; },
    mine: () => true, tasks: { list: () => [], _scheduleNotice: effective => ({ effective }) },
    parseTime: () => f.at + 60000, formatTime: () => '2026-05-04 10:31',
    db: { transaction: unexpected },
  });
  f.turn = () => (++seq).toString(16).padStart(32, '0');
  f.rpc = (body, peer = 'a') => f.chat.execute(peer, body, f.at + 8000, () => true);
  f.send = (text, model = true) => f.rpc({ op: 'dialogSend', turn: f.turn(), text, model });
  f.finish = (sent, text) => f.rpc({ op: 'dialogFinish', turn: sent.inference.turn, text });
  f.inspect = (draftBytes = 0) => f.rpc(context(f.rpc(read).dialog.revision, draftBytes));
  f.show = (payload, body, link = f.link) => f.transport.receive(payload, body, link, f.at, true, unexpected);
  if (start) {
    const p = f.rpc({ op: 'dialogConnect' });
    f.chat.consent('授权对话 ' + p.code, f.at).committed();
    f.link = { authorized: true, until: f.rpc(read).until };
  }
  return f;
}

test('draft length and revision only, validated at both hops and in the core', () => {
  const f = fixture();
  const revision = f.rpc(read).dialog.revision;
  for (const bytes of [0, 1, 1440]) {
    const body = context(revision, bytes);
    assert.ok(validRequest(body) && validRequest(body, true));
    assert.deepEqual(f.transport.request(f.link, body, true), body);
    assert.equal(f.rpc(body).state, 'context');
  }
  for (const invalid of [
    context(revision, -1), context(revision, 1441), context(revision, 0.1), context(revision, NaN),
    context(revision, '1'), context(revision, null), context('A'.repeat(32)), context('a'.repeat(31)),
    { op: 'dialogContext', revision }, { ...context(revision), text: 'never send a draft' },
    { ...context(revision), model: true }, { ...context(revision), turn: f.turn() },
  ]) {
    assert.equal(validRequest(invalid), false);
    assert.equal(validRequest(invalid, true), false);
    assert.throws(() => f.transport.request(f.link, invalid, false));
    assert.deepEqual(f.rpc(invalid), denied);
  }
  assert.equal(f.calls, 0);
});

test('pending, wrong peer, lost lock, deadline, owner and authority fail before persona lookup', () => {
  const pending = fixture(false);
  pending.rpc({ op: 'dialogConnect' });
  assert.deepEqual(pending.rpc(context('a'.repeat(32))), denied);
  for (const invalidate of [
    f => { f.allowed = false; }, f => { f.owner = 'owner:54321'; }, f => { f.target = 'private:54321'; },
    f => { f.at = f.link.until; }, f => { f.at--; }, f => f.chat.reset(),
  ]) {
    const f = fixture();
    const body = context(f.rpc(read).dialog.revision);
    assert.deepEqual(f.rpc(body, 'other'), denied);
    assert.deepEqual(f.chat.execute('a', body, f.at, () => true), denied);
    assert.deepEqual(f.chat.execute('a', body, f.at + 1, () => false), denied);
    invalidate(f);
    assert.deepEqual(f.rpc(body), denied);
    assert.equal(f.reads, 0);
  }
  const f = fixture();
  f.onPersona = () => { f.allowed = false; };
  assert.deepEqual(f.inspect(), denied);
});

test('stale revision, running or uncertain model returns a content-free stale result and keeps the link', () => {
  const f = fixture();
  const old = context(f.rpc(read).dialog.revision);
  const sent = f.send('写一行普通对话');
  const current = context(sent.dialog.revision);
  const running = f.link.job = { finished: true, until: f.link.until, turn: f.turn(), text: 'queued' };
  assert.deepEqual(f.transport.request(f.link, current, true), current);
  for (const body of [old, current]) {
    assert.deepEqual(f.rpc(body), stale);
    assert.deepEqual(f.show(stale, body), stale);
  }
  assert.equal(f.link.job, running);
  assert.equal(f.reads, 1);
  assert.equal(f.calls, 0);
  assert.equal(f.rpc(read).dialog.model, 'busy');
  f.finish(sent, '');
  assert.deepEqual(f.inspect(), stale);
  assert.equal(f.rpc(read).dialog.model, 'uncertain');
  assert.equal(f.reads, 1);
});

test('an unsuccessful turn stays visible on its page but never becomes context, even after a late answer', () => {
  for (const failed of ['', ' \n ', null, 'a'.repeat(741), '无效\u202e答复', undefined]) {
    const f = fixture();
    f.finish(f.send('已确认的话题'), '这是上一轮回答');
    f.chat.consent('接续对话 手机上指定的内容', f.at).committed();
    const before = f.inspect().history;
    assert.equal(before.length, 3);
    const stopped = f.send('这一句没有可核对的回答');
    if (failed === undefined) f.at = stopped.inference.until;
    else f.finish(stopped, failed);
    assert.deepEqual(f.inspect(), stale);
    assert.equal(f.rpc(read).dialog.messages.at(-1).text, stopped.inference.text);
    const next = f.send('继续已经确认的话题');
    assert.deepEqual(next.inference.history, before);
    assert.deepEqual(f.finish(stopped, '迟到的答复').dialog, next.dialog);
    f.finish(next, '可以。');
    assert.deepEqual(f.inspect().history, [...before,
      { role: 'user', text: next.inference.text }, { role: 'assistant', text: '可以。' }]);
    assert.equal(f.calls, 0);
  }
});

test('context never keeps an answer whose question was private or evicted by a standalone QQ handoff', () => {
  const f = fixture();
  f.finish(f.send('帮我解释 C:\\Users\\sample\\notes.txt'), '这是你项目中的笔记名称。');
  assert.deepEqual(f.inspect().history, []);
  for (let i = 0; i < 5; ++i) f.finish(f.send('讨论主题' + i), '话题摘要' + i);
  const before = f.inspect().history;
  assert.equal(before.length, 10);
  f.chat.consent('接续对话 显式补充', f.at).committed();
  const expected = before.slice(2).concat({ role: 'user', text: '来自 QQ · 显式补充' });
  assert.deepEqual(f.inspect().history, expected);
  assert.deepEqual(f.send('继续').inference.history, expected);
});

test('only prior conversational text, shared by inspection and actual model input, no local side effects', () => {
  const f = fixture();
  const question = '介绍 Token Classification 与 I/O 的研究';
  const answer = '可以参考 https://example.org/docs/guide 的公开说明。';
  const reply = f.finish(f.send(question), answer);
  const id = reply.dialog.messages[0].shareId;
  f.rpc({ op: 'dialogShare', revision: reply.dialog.revision, id, turn: f.turn() });
  const shared = f.chat.shared();
  assert.ok(shared);
  f.chat.consent('接续对话 手机上的补充', f.at).committed();
  f.send('离线本机输入', false);
  const original = f.send('明天 10:00 提醒我整理材料', false);
  assert.ok(original.dialog.messages.at(-1).cards[0].ticket);
  const revision = original.dialog.revision;
  const draft = '继续写两行';
  const body = context(revision, Buffer.byteLength(draft));
  const raw = f.rpc(body);
  const history = [
    { role: 'user', text: question }, { role: 'assistant', text: answer }, { role: 'user', text: '来自 QQ · 手机上的补充' },
  ];
  assert.deepEqual(raw, { state: 'context', until: original.until, revision, persona: '说话简洁。', history });
  const view = f.show(raw, body);
  assert.deepEqual(view, { state: 'context', revision, remainingMs: original.until - f.at,
    history, persona: '说话简洁。', omitted: 0 });
  raw.history[0].text = 'mutated reply';
  view.history[1].text = 'mutated view';
  assert.deepEqual(f.rpc(read), original);
  assert.deepEqual(f.chat.shared(), shared);
  const next = f.send(draft).inference;
  assert.equal(next.persona, view.persona);
  assert.deepEqual(next.history, history);
  assert.equal(f.calls, 0);
});

test('explicit current paths remain intact but local addresses and credentials cannot reenter later context', () => {
  const f = fixture();
  const path = '解释 C:\\Users\\sample\\notes.txt 如何命名';
  const first = f.send(path);
  assert.equal(first.inference.text, path);
  f.finish(first, privateField('api_key'));
  f.chat.consent('接续对话 打开 /home/sample/private.txt', f.at).committed();
  f.finish(f.send('普通的第二句'), '请访问 http://127.0.0.1:8000/admin');
  f.send(privateField('password'));
  const history = [{ role: 'user', text: '普通的第二句' }];
  const preview = f.inspect();
  assert.deepEqual(preview.history, history);
  assert.doesNotMatch(JSON.stringify(preview), /sample|synthetic|127\.0\.0\.1/);
  assert.deepEqual(f.send('继续').inference.history, history);
});

test('preview truncates the same UTF-8 suffix as model input without forwarding draft text', () => {
  const f = fixture();
  f.style = '轻'.repeat(480);
  for (let i = 0; i < 6; i++) f.finish(f.send('问'.repeat(479) + i), '答'.repeat(739) + i);
  const draft = '想'.repeat(480);
  const body = context(f.rpc(read).dialog.revision, Buffer.byteLength(draft));
  const raw = f.rpc(body);
  assert.equal(raw.history.length, 10);
  const view = f.show(raw, body);
  assert.ok(view.omitted > 0 && view.history.length + view.omitted === 10);
  assert.deepEqual(view.history, raw.history.slice(view.omitted));
  const { persona, history } = f.send(draft).inference;
  const actual = previewDialogInput({ persona, history, draftBytes: Buffer.byteLength(draft) });
  assert.deepEqual(actual, { persona: view.persona, history: view.history, omitted: view.omitted });
  assert.doesNotMatch(JSON.stringify(view), /想/);
  assert.equal(f.calls, 0);
});

test('only a matching authorized link can receive exact context or stale shapes', () => {
  const f = fixture();
  const body = context(f.rpc(read).dialog.revision);
  const raw = f.rpc(body);
  for (const link of [{}, { ...f.link, authorized: 1 }, { ...f.link, until: f.at }, { ...f.link, until: Infinity }]) {
    assert.throws(() => f.transport.request(link, body, false));
    assert.throws(() => f.show(raw, body, link));
    assert.throws(() => f.show(stale, body, link));
  }
  for (const invalid of [
    { ...raw, until: raw.until - 1 }, { ...raw, revision: f.turn() }, { ...raw, persona: '' },
    { ...raw, persona: 'x'.repeat(1201) }, { ...raw, owner: 'private' }, { ...raw, inference: {} },
    { ...raw, history: new Array(11).fill({ role: 'user', text: 'x' }) },
    { ...raw, history: [{ role: 'user', text: 'x', cards: [] }] },
    { ...raw, history: [{ role: 'system', text: 'x' }] },
    { ...raw, history: [{ role: 'assistant', text: '\u0000' }] },
    { ...raw, history: [{ role: 'assistant', text: 'x'.repeat(1201) }] },
    { ...stale, history: [] }, f.rpc(read), { state: 'closed' },
  ]) assert.throws(() => f.show(invalid, body));
  assert.throws(() => f.show(raw, read));
  assert.throws(() => f.show(stale, read));
  assert.deepEqual(f.show(denied, body), denied);
  assert.equal(f.calls, 0);
});

test('inspection neither spends dispatches nor invalidates a pending resume or an ordinary clear', () => {
  const f = fixture();
  const p = f.rpc({ op: 'dialogConnect', resume: true }, 'b');
  const body = context(f.rpc(read).dialog.revision);
  f.onPersona = () => { throw Error('synthetic failure'); };
  for (let i = 0; i < 101; i++) assert.equal(f.rpc(body).persona, '小鲸鱼');
  assert.deepEqual(f.rpc(read, 'b'), p);
  assert.equal(f.send('可以继续').state, 'ready');
  assert.deepEqual(f.rpc(read, 'b'), denied);
  f.rpc({ op: 'dialogClear', revision: f.rpc(read).dialog.revision, turn: f.turn() });
  assert.deepEqual(f.rpc(body), stale);
  assert.deepEqual(f.inspect().history, []);
  assert.equal(f.calls, 0);
});
