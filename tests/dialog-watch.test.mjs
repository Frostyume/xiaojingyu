import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceDialog } from '../runtime/kernel/workspace-dialog.js';

const denied = { state: 'denied' };
const stale = { state: 'stale' };
const watch = revision => ({ op: 'dialogWatch', revision });
const status = (until, changed) => ({ state: 'watch', until, changed });
const other = 'f'.repeat(32);

function fixture(start = true) {
  let serial = 0;
  const f = { at: new Date(2026, 11, 9, 9).getTime(), allowed: true, principal: 'owner:12345',
    target: 'private:12345', effects: [] };
  const touch = (name, value) => () => { f.effects.push(name); return value; };
  f.dialog = createWorkspaceDialog({
    owner: () => f.principal, target: () => f.target, now: () => f.at, allowed: () => f.allowed,
    persona: touch('persona', '小鲸鱼'), preference: touch('preference', 'default'),
    calendar: touch('calendar', null), notificationSource: touch('settings', null),
    tasks: { list: touch('tasks', []), _scheduleNotice: effective => ({ effective }) },
    db: { transaction: touch('transaction') }, mine: () => true,
    parseTime: () => f.at + 600000, formatTime: () => '2026-12-09 09:10',
    paperDetail: { desktop: touch('paper', {
      question: '刚才第二篇', text: '已撤回', resolve: touch('resolve', '仅用于显示的原件'),
    }) },
  });
  f.turn = () => (++serial).toString(16).padStart(32, '0');
  f.call = (body, peer = 'first') => f.dialog.execute(peer, body, f.at + 8000, () => true, f.at);
  f.read = peer => f.call({ op: 'dialogRead' }, peer);
  f.send = (text, revision, model = false, turn = f.turn()) =>
    f.call({ op: 'dialogSend', turn, text, model, ...(revision === undefined ? {} : { revision }) });
  f.agree = text => f.dialog.consent(text, f.at);
  const p = f.call({ op: 'dialogConnect' });
  if (start) {
    f.approval = f.agree('授权对话 ' + p.code);
    f.approval.committed();
    f.first = f.read();
  }
  return f;
}

test('only the exact request from a paired peer returns a boolean and the original deadline', () => {
  assert.deepEqual(fixture(false).call(watch(other)), denied);
  const f = fixture();
  const { until, dialog: { revision } } = f.first;
  const body = watch(revision);
  for (const invalid of [{ op: 'dialogWatch' }, watch(null), watch('x'), watch('A'.repeat(32)),
    watch([revision]), { ...body, model: false }, { ...body, text: '' }, { ...body, turn: f.turn() }]) {
    assert.deepEqual(f.call(invalid), denied);
  }
  assert.deepEqual(f.call(body, 'other'), denied);
  assert.deepEqual(f.dialog.execute('first', body, f.at, () => true), denied);
  assert.deepEqual(f.dialog.execute('first', body, f.at + 1000, () => false), denied);
  const changed = revision === other ? '0'.repeat(32) : other;
  assert.deepEqual(f.call(watch(changed)), status(until, true));
  f.at = until - 1;
  assert.deepEqual(f.call(body), status(until, false));
  assert.deepEqual(f.read(), f.first);
  f.at++;
  assert.deepEqual(f.call(body), denied);
  f.at--;
  assert.deepEqual(f.call(body), denied);
  assert.deepEqual(f.effects, []);
});

test('revoke, owner/session changes, lost authority and clock rollback retire the watch', () => {
  for (const drop of [
    f => f.agree('撤销对话'), f => { f.principal = 'owner:22222'; }, f => { f.target = 'private:22222'; },
    f => { f.allowed = false; }, f => f.dialog.observeOwner('owner:99999'), f => f.at--, f => f.dialog.reset(),
  ]) {
    const f = fixture();
    const version = f.first.dialog.revision;
    drop(f);
    assert.deepEqual(f.call(watch(version)), denied);
    f.principal = 'owner:12345'; f.target = 'private:12345'; f.allowed = true; f.at += 1000;
    assert.deepEqual(f.call(watch(version)), denied);
    assert.deepEqual(f.send('不能再发送', version, true), denied);
    assert.deepEqual(f.effects, []);
  }
});

test('a QQ handoff becomes observable only on commit, and clear changes the version without disclosing content', () => {
  const f = fixture();
  const before = f.first.dialog.revision;
  const handoff = f.agree('接续对话 手机补充');
  assert.deepEqual(f.call(watch(before)), status(f.first.until, false));
  handoff.committed();
  assert.deepEqual(f.call(watch(before)), status(f.first.until, true));
  const frame = f.read();
  assert.match(frame.dialog.messages[0].text, /手机补充/);
  const current = frame.dialog.revision;
  assert.deepEqual(f.call(watch(current)), status(frame.until, false));
  assert.deepEqual(f.send('上个页面的草稿', before, true), stale);
  assert.deepEqual(f.read(), frame);
  f.at += 1000;
  f.agree('清空对话');
  assert.deepEqual(f.call(watch(current)), status(frame.until, true));
  assert.deepEqual(f.send('旧草稿', current, true), stale);
  assert.deepEqual(f.read().dialog.messages, []);
  assert.deepEqual(f.effects, []);
});

test('watching preserves a pending handover; the old peer cannot follow the new conversation', () => {
  const f = fixture();
  const current = f.send('普通输入', f.first.dialog.revision);
  const version = current.dialog.revision;
  const p = f.call({ op: 'dialogConnect', resume: true }, 'second');
  const approval = f.agree('授权对话接回 ' + p.code);
  assert.deepEqual(f.call(watch(version), 'second'), denied);
  assert.deepEqual(f.call(watch(version)), status(current.until, false));
  approval.committed();
  assert.deepEqual(f.call(watch(version)), denied);
  assert.deepEqual(f.call(watch(version), 'second'), status(current.until, true));
  const fresh = f.read('second');
  assert.deepEqual(f.call(watch(fresh.dialog.revision), 'second'), status(current.until, false));
  assert.deepEqual(f.call(watch(fresh.dialog.revision)), denied);
});

test('watch and stale writes never resolve private lines, consume a ticket, or modify shared content', () => {
  const f = fixture();
  const paper = f.send('把刚才第二篇展开讲讲');
  assert.equal(paper.dialog.messages.at(-1).text, '仅用于显示的原件');
  const input = f.send('一条普通文字');
  const id = input.dialog.messages.find(line => line.shareId).shareId;
  const shared = f.call({ op: 'dialogShare', revision: input.dialog.revision, id, turn: f.turn() });
  const choice = f.dialog.shared();
  const preview = f.send('明天 10:00 提醒我整理材料', shared.dialog.revision);
  const ticket = preview.dialog.messages.at(-1).cards[0].ticket;
  assert.match(ticket, /^[0-9a-f]{32}$/);
  f.effects.length = 0;
  for (let i = 0; i < 120; i++) {
    assert.deepEqual(f.call(watch(input.dialog.revision)), status(input.until, true));
    assert.deepEqual(f.call(watch(preview.dialog.revision)), status(input.until, false));
    assert.deepEqual(f.send('我的委托', input.dialog.revision), stale);
  }
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.dialog.shared(), choice);
  assert.deepEqual(f.read(), preview);
  const result = f.call({ op: 'dialogDecide', turn: f.turn(), ticket, accept: false });
  assert.match(result.dialog.messages.at(-1).text, /已取消这次预览/);
  assert.ok(!f.effects.includes('transaction'));
});

test('watch and guarded send respect a running turn and do not disturb legacy sends or the 100-turn limit', () => {
  const f = fixture();
  const initial = f.first.dialog.revision;
  for (const invalid of [null, 'A'.repeat(32), 42]) assert.deepEqual(f.send('普通', invalid, true), denied);
  const pending = f.send('一次问题', initial, true);
  const current = pending.dialog.revision;
  assert.equal(pending.dialog.model, 'busy');
  const seen = [...f.effects];
  const turn = f.turn();
  for (let i = 0; i < 120; i++) {
    assert.deepEqual(f.call(watch(current)), status(pending.until, false));
    assert.deepEqual(f.send('过时草稿', initial, true, turn), stale);
  }
  assert.deepEqual(f.effects, seen);
  const done = f.call({ op: 'dialogFinish', turn: pending.inference.turn, text: '一次回答' });
  assert.deepEqual(f.call(watch(current)), status(done.until, true));
  assert.equal(f.send('一次提问', done.dialog.revision, false, turn).state, 'ready');
  for (let i = 2; i < 100; i++) assert.equal(f.send('兼容旧页面').state, 'ready');
  assert.deepEqual(f.send('已到上限'), denied);
  const latest = f.read();
  assert.deepEqual(f.call(watch(latest.dialog.revision)), status(done.until, false));
});
