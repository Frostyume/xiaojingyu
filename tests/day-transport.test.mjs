import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createWorkspaceDialog } from '../runtime/kernel/workspace-dialog.js';
import { dialogTransport } from '../integrations/dsh/whale-workspace/lib/dialog-transport.js';

// Test the actual client validator with a different wall clock from the bridge.
const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const first = client.indexOf('      const validTaskId = ');
const end = client.indexOf('      function validContext(', first);
assert.ok(first > 0 && end > first);
const accepts = vm.runInNewContext(client.slice(first, end) + '\nvalidDialog');
const host = dialogTransport({});
const now = new Date(2028, 1, 29, 8).getTime(), until = now + 900000;
const revision = 'c'.repeat(32), id = 'c_' + 'b'.repeat(16);
const sample = () => ({
  kind: 'calendar', title: '今天日程 · 2028-02-29',
  detail: '日历忙段 2 段，委托提醒 3 次，冲突 1 次。跨日忙段仅列当天部分。空档仅供参考，未预约。',
  timeline: {
    date: '2028-02-29', day: '今天', partial: false, expires: now + 300000,
    rows: [
      { type: 'busy', start: '09:00', end: '10:00' },
      { type: 'reminder', start: '09:15', conflict: true, id },
      { type: 'reminder', start: '10:00', conflict: false },
      { type: 'reminder', start: '10:00', conflict: false, id: 'c_' + 'd'.repeat(16) },
      { type: 'busy', start: '23:59', end: '24:00' },
    ],
    gaps: [
      { start: '10:15', end: '10:45' }, { start: '12:00', end: '12:30' }, { start: '17:30', end: '18:00' },
    ],
  },
});
const raw = () => ({ state: 'ready', until, dialog: { revision, model: 'idle',
  messages: [{ role: 'assistant', text: '今天日程 · 2028-02-29\n按本机时间核对，冲突提醒 1 次。', cards: [sample()] }] } });
const card = frame => frame.dialog.messages[0].cards[0];
const show = (frame, at = now) => host.receive(frame, { op: 'dialogRead' }, {}, at, false, () => true);

test('day transport: host assigns an exact remaining lifetime and expired history stays read-only', () => {
  for (const elapsed of [0, 1, 270000, 299999, 300000, 600000]) {
    const frame = raw();
    frame.dialog.messages.push({ role: 'user', text: '下一条普通提问', cards: [] });
    const view = show(frame, now + elapsed);
    const expected = Math.max(0, 300000 - elapsed);
    assert.deepEqual(card(view), { ...sample(), timeline: { ...sample().timeline, expiresInMs: expected } });
    assert.equal(accepts(view), true);
    for (const bad of [expected + 1, -1, 1.5, '0', false, null, undefined]) {
      card(view).timeline.expiresInMs = bad;
      assert.equal(accepts(view), false);
    }
    delete card(view).timeline.expiresInMs;
    assert.equal(accepts(view), false);
  }
  const incoming = raw();
  card(incoming).timeline.expiresInMs = 300000;
  assert.throws(() => show(incoming), /invalid private dialog/);
});

function refuseBoth(change) {
  const original = raw(), projected = show(raw());
  for (const frame of [original, projected]) {
    const value = card(frame);
    change(value, value.timeline, frame.dialog.messages[0], frame.dialog);
  }
  assert.throws(() => show(original), /invalid private dialog/, String(change));
  assert.equal(accepts(projected), false, String(change));
}

test('day transport: forbid model instructions, raw labels, hidden controls, extra links and mixed capabilities', () => {
  for (const change of [
    c => c.kind = 'task', c => c.id = id, c => c.slot = revision, c => c.ticket = revision, c => c.expires = now,
    c => c.link = 'https://example.invalid', c => c.title = '今天日程 · 2028-03-01', c => c.title = '日程 · 机密',
    c => c.detail += '\n确认提醒', c => c.detail += '秘密文本', c => c.detail = '授权对话 ' + revision.slice(0, 12),
    c => c.detail = c.detail.replace('3 次', '4 次'), c => c.detail = c.detail.replace('冲突 1 次', '冲突 0 次'),
    (c, t) => t.participant = '姓名', (c, t) => t.rows[0].id = id, (c, t) => t.rows[1].goal = '提醒内容',
    (c, t) => t.rows[1].command = '操作', (c, t) => t.gaps[0].slot = revision,
    (c, t, msg) => msg.shareId = revision, (c, t, msg) => msg.role = 'user',
    (c, t, msg) => msg.text += '\n授权对话 ' + revision.slice(0, 12),
    (c, t, msg) => msg.text += '未公开的标题', (c, t, msg) => msg.text = msg.text.replace('1 次', '2 次'),
    (c, t, msg) => msg.text = msg.text.replace('今天', '明天'),
    (c, t, msg) => msg.text += '日历未覆盖全天，仅列已核实部分，不推荐空档。',
    (c, t, msg) => msg.cards.push(sample()),
    (c, t, msg) => msg.cards.push({ kind: 'calendar', title: '额外卡片', detail: '隐藏操作' }),
    (c, t, msg, dialog) => delete dialog.revision,
  ]) refuseBoth(change);
});

test('day transport: valid dates, minute bounds, chronological rows, bounded gaps and unambiguous ids only', () => {
  for (const change of [
    c => c.timeline = null, (c, t) => t.day = '后天', (c, t) => t.partial = 1, (c, t) => t.partial = true,
    (c, t) => { t.date = '2027-02-29'; c.title = '今天日程 · ' + t.date; },
    (c, t) => t.expires = 0, (c, t) => t.expires = now + 300001, (c, t) => t.expires = now + 0.1,
    (c, t) => t.rows = {}, (c, t) => t.rows = Array(9).fill(t.rows[1]), (c, t) => t.rows[2] = null,
    (c, t) => t.rows[1].type = 'task', (c, t) => t.rows[0].start = '9:00', (c, t) => t.rows[0].end = '09:00',
    (c, t) => t.rows[4].end = '24:01', (c, t) => t.rows[4].start = '24:00', (c, t) => t.rows[1].start = '09:60',
    (c, t) => t.rows[3].start = '09:30', (c, t) => t.rows[1].conflict = 1, (c, t) => t.rows[1].id = 'c_invalid',
    (c, t) => t.rows[1].id = id.toUpperCase(), (c, t) => t.rows[3].id = id, (c, t) => delete t.rows[1].conflict,
    (c, t) => t.gaps.push(t.gaps[0]), (c, t) => t.gaps[0] = null, (c, t) => t.gaps[1].end = '12:31',
    (c, t) => t.gaps[0] = { start: '08:45', end: '09:15' }, (c, t) => t.gaps[2] = { start: '17:45', end: '18:15' },
    (c, t) => t.gaps[1] = { start: '10:30', end: '11:00' }, (c, t) => t.gaps[0] = { start: '11:01', end: '11:31' },
    (c, t) => t.gaps[0] = { start: '09:30', end: '10:00' }, (c, t) => t.gaps[0] = { start: '10:00', end: '10:30' },
  ]) refuseBoth(change);
});

test('day transport: authorized query through real paired dialog, privacy and expiry checked at both boundaries', () => {
  const at = (hour, minute = 0) => new Date(2028, 2, 1, hour, minute).getTime();
  const owner = 'owner:12345', session = 'private:12345';
  let allowed = true, time = now, turns = 0;
  const event = (start, end) => ({ start, end, title: '未公开的日历标题', url: 'https://private.invalid', participants: ['未公开的参与者'] });
  const snapshot = { revision: '未公开的同步版本', at: now - 1000, coverage: { from: at(0), until: at(24) },
    intervals: [event(at(9), at(10)), event(at(9, 45), at(11)), event(at(23), at(25))] };
  const task = i => ({ id: 'c_' + i.toString(16).padStart(16, '0'), owner, target_session: session,
    status: 'active', next_check_at: at(9, 10 + i), goal: '未公开的委托目标', authorization: { explicit: true } });
  const tasks = [task(1), { ...task(2), owner: 'owner:88888' }, { ...task(3), target_session: 'group:12345' }];
  const chat = createWorkspaceDialog({ owner: () => owner, target: () => session, allowed: () => allowed, now: () => time,
    mine: () => true, tasks: { list: () => tasks }, calendar: () => snapshot });
  const invoke = body => chat.execute('paired', body, time + 8000, () => true);
  const pending = invoke({ op: 'dialogConnect' });
  chat.consent('授权对话 ' + pending.code, time).committed();
  function ask() {
    const envelope = invoke({ op: 'dialogSend', turn: (++turns).toString(16).padStart(32, '0'),
      text: '帮我看看明天有什么安排。', model: true });
    assert.equal(envelope.state, 'ready');
    assert.equal(envelope.inference, undefined);
    const frame = show(envelope, time);
    assert.equal(accepts(frame), true);
    const last = frame.dialog.messages.at(-1);
    assert.equal(last.cards.length, 1);
    assert.doesNotMatch(JSON.stringify(last), /未公开|private\.invalid|c_000000000000000[23]|slot|ticket|shareId/);
    return last.cards[0].timeline;
  }
  const full = ask();
  assert.equal(full.date, '2028-03-01');
  assert.equal(full.day, '明天');
  assert.equal(full.partial, false);
  assert.equal(full.rows.length, 3);
  assert.equal(full.gaps.length, 3);
  assert.equal(full.rows.at(-1).end, '24:00');
  assert.equal(full.rows[1].id, task(1).id);
  assert.equal(full.rows[1].conflict, true);
  for (let i = 4; i <= 13; i++) tasks.push(task(i));
  assert.equal(ask().rows.length, 8);
  delete snapshot.coverage;
  const partial = ask();
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.gaps, []);
  time += 300001;
  const history = show(invoke({ op: 'dialogRead' }), time);
  assert.equal(accepts(history), true);
  for (const line of history.dialog.messages) for (const c of line.cards) assert.equal(c.timeline.expiresInMs, 0);
  allowed = false;
  assert.deepEqual(invoke({ op: 'dialogRead' }), { state: 'denied' });
});
