import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { readingPage } from '../runtime/kernel/owner-reading.js';

const base = new Date(2026, 11, 15, 9, 45).getTime();
const url = 'https://github.com/acme/demo';
const revision = 'https://arxiv.org/abs/2610.11113v2';
const request = '读网页 https://github.com/Acme/Demo';
const code = /确认读网页 [a-f0-9]{12}/;
const page = { state: 'ok', url, title: 'Example project', description: 'Project description', hidden: 'PRIVATE' };

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const f = { db, time: base, calls: [], transactions: [], sent: [], online: true, permission: true,
    writable: true, receipt: '8001', toggle: { enabled: true }, result: page };
  f.cfg = { ownerQQ: '10001', simulation: { commitments: f.toggle } };
  const now = () => f.time;
  let seq = 0;
  const read = args => {
    f.calls.push(args);
    f.transactions.push(db.raw.isTransaction);
    if (f.error) throw new Error('PRIVATE');
    return f.result;
  };
  f.restart = (readPagePreview = read) => {
    f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(payload, item) {
      f.sent.push(guardDelegationDelivery(f.service, item) ?? payload.text);
      return { message_id: f.receipt };
    } });
    f.service = bindOwnerCommitments({ cfg: f.cfg, db, jobs: new JobQueue({ db, now }), outbox: f.outbox,
      now, available: () => true, workspaceApps: { available: () => f.permission }, workspaceWritable: () => f.writable,
      quietDelay: () => 0, readPagePreview });
  };
  f.restart();
  f.send = (text, extra = {}, event = {}) => f.service.handle({ kind: 'private', key: 'private:10001', messageId: String(++seq),
    event: { user_id: '10001', time: Math.floor(f.time / 1000), message: [{ type: 'text', data: { text } }], ...event },
    ...extra });
  f.last = () => f.sent.at(-1);
  f.stored = () => JSON.stringify(db.all('SELECT payload_json,result_json,last_error FROM outbox'));
  f.propose = async (text = request, extra) => {
    assert.equal(await f.send(text, extra), true);
    assert.match(f.last(), /尚未访问.*匿名只读一次.*不跟随跳转.*标题和简介/);
    assert.match(f.last(), /2 分钟.*取消读网页/);
    const confirm = f.last().match(code)[0];
    assert.ok(!f.stored().includes(confirm.slice(-12)));
    f.time += 2000;
    return confirm;
  };
  return f;
}

test('owner web: only explicit owner text and a supported raw URL can request access', async t => {
  const f = fixture(t);
  const segment = { type: 'text', data: { text: request } };
  for (const extra of [{ kind: 'group' }, { key: 'private:20002' }, { messageId: null },
    { event: { user_id: '20002', message: [segment] } },
    { event: { user_id: '10001', message: [{ type: 'reply' }, segment] } },
    { event: { user_id: '10001', message: [{ type: 'record' }, segment] } }]) {
    assert.equal(await f.send(request, extra), false);
  }
  for (const ordinary of ['读网页的流程是什么', '帮我读网页 ' + url, '网页怎么读']) assert.equal(await f.send(ordinary), false);
  for (const raw of ['http://github.com/acme/demo', 'https://github.com/acme/demo/issues', 'https://github.com/acme/demo?x=secret',
    'https://github.com:443/acme/demo', 'https://github.com/settings/security', 'https://127.0.0.1/a/b', 'https://user@github.com/a/b',
    'https://arxiv.org/abs/2610.11113v0', 'https://arxiv.org/abs/2610.11113v1234567', revision + '#foo',
    url + '\u200d', url + '\ufeff', url + '\n', url + '\n取消读网页', url + ' 再帮我保存', url + 'x'.repeat(512)]) {
    assert.equal(await f.send('读网页 ' + raw), true);
    assert.doesNotMatch(f.last(), code);
    assert.ok(!f.last().includes(raw));
  }
  for (const time of [null, base / 1000 - 120, base / 1000 + 1]) await f.send(request, {}, { time });
  f.restart(null);
  await f.send(request);
  assert.equal(f.sent.some(text => code.test(text)), false);
  assert.equal(f.calls.length, 0);
  assert.doesNotMatch(f.stored(), /https?:|user@|secret/i);
});

test('owner web: offline, uncertain, duplicate and suppressed replies never delegate a recognized command', async t => {
  const f = fixture(t);
  f.online = false;
  const invalid = '读网页 https://example.invalid/?private';
  assert.equal(await f.send(invalid, { messageId: 'repeat' }), true);
  assert.equal(await f.send(invalid, { messageId: 'repeat' }), true);
  assert.equal(f.outbox.get(1).state, 'pending');
  assert.equal(f.outbox.get(2), null);
  f.online = true;
  f.outbox.deliver = async () => { throw Object.assign(new Error('synthetic timeout'), { code: 'OUTBOX_TIMEOUT' }); };
  assert.equal(await f.send(request), true);
  assert.equal(f.outbox.get(2).state, 'uncertain');
  f.outbox.sendCommandReply = async () => false;
  for (const text of [invalid, request, '取消读网页', '确认读网页 abcdef123456']) {
    assert.equal(await f.send(text), true);
  }
  assert.equal(f.calls.length, 0);
  assert.doesNotMatch(f.stored(), /https?:|example\.invalid|abcdef123456/i);
});

test('owner web: a single anonymous preview outside the transaction, no automatic save, preserve requested arXiv version', async t => {
  for (const target of [url, revision]) {
    const f = fixture(t);
    f.result = { ...page, url: target };
    const confirm = await f.propose(target === url ? request : '读网页 ' + target);
    assert.ok(f.last().includes(target));
    assert.equal(f.calls.length, 0);
    await f.send(confirm, { messageId: 'answer' });
    await f.send(confirm, { messageId: 'answer' });
    assert.equal(f.sent.length, 2);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.transactions, [false]);
    assert.equal(f.calls[0].url, target);
    assert.deepEqual(Object.keys(f.calls[0]).sort(), ['check', 'url']);
    assert.equal(f.calls[0].check(), false);
    assert.match(f.last(), /网页预览 · 本机时间 2026-12-15 09:45/);
    assert.match(f.last(), /网页自述.*不可信/);
    assert.ok(f.last().includes('来源 ' + target));
    assert.ok(f.last().includes(page.title) && f.last().includes(page.description));
    assert.ok(f.last().includes('稍后读 ' + target));
    assert.doesNotMatch(f.last(), /PRIVATE/);
    assert.doesNotMatch(f.stored(), /https?:|Acme|Example|PRIVATE|description|确认读网页/i);
    assert.ok(!f.stored().includes(confirm.slice(-12)));
    assert.equal(readingPage(f.db, 'owner:10001').total, 0);
    assert.equal(f.service.tasks.list().length, 0);
    if (target === revision) {
      assert.match(f.last(), /合并.*版本/);
      await f.send('稍后读 ' + target);
      assert.equal(readingPage(f.db, 'owner:10001').rows[0].link, target.slice(0, -2));
    }
  }
});

test('owner web: consent requires a newer private event, a real receipt and current authorization', async t => {
  for (const mode of ['receipt', 'zero', 'replaced', 'pending', 'wrong-body', 'same-request', 'same-gateway', 'same-second',
    'old', 'future', 'missing', 'wrong', 'disabled', 'owner', 'round-trip', 'permission', 'writable', 'cancel', 'superseded',
    'expired', 'restart', 'quote', 'group']) {
    const f = fixture(t);
    if (mode === 'receipt') f.receipt = null;
    if (mode === 'zero') f.receipt = '0';
    let confirm = await f.propose(request, { messageId: 'origin' });
    const event = {}, extra = {};
    if (mode === 'pending') f.db.run("UPDATE outbox SET state='pending',sent_at=NULL,result_json=NULL WHERE id=1");
    if (mode === 'replaced') f.db.run('UPDATE outbox SET result_json=? WHERE id=1', JSON.stringify({ message_id: '8032' }));
    if (mode === 'wrong-body') f.db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.text','changed')");
    if (mode === 'same-request') extra.messageId = 'origin';
    if (mode === 'same-gateway') extra.messageId = f.receipt;
    if (mode === 'same-second') event.time = base / 1000;
    if (mode === 'old') event.time = base / 1000 - 1;
    if (mode === 'future') event.time = f.time / 1000 + 1;
    if (mode === 'missing') event.time = null;
    if (mode === 'wrong') confirm = confirm.slice(0, -1) + (confirm.endsWith('f') ? '0' : 'f');
    if (mode === 'disabled') f.toggle.enabled = false;
    if (mode === 'owner') f.cfg.ownerQQ = '20002';
    if (mode === 'round-trip') { f.cfg.ownerQQ = '20002'; f.service.summary(); f.cfg.ownerQQ = '10001'; }
    if (mode === 'permission') f.permission = false;
    if (mode === 'writable') f.writable = false;
    if (mode === 'cancel') await f.send('取消读网页');
    if (mode === 'superseded') await f.propose('读网页 ' + revision);
    if (mode === 'expired') f.time = base + 120000;
    if (mode === 'restart') f.restart();
    if (mode === 'quote') event.message = [{ type: 'reply' }, { type: 'text', data: { text: confirm } }];
    if (mode === 'group') extra.kind = 'group';
    await f.send(confirm, extra, event);
    assert.equal(f.calls.length, 0, mode);
    if (mode === 'same-second') {
      assert.match(f.last(), /等 1 秒/);
      await f.send(confirm);
      assert.equal(f.calls.length, 1);
    }
  }
});

test('owner web: queued proposals and previews expire, with no persistence of URL, confirmation code or external text', async t => {
  for (const stage of ['request', 'result']) {
    for (const mode of ['fresh', 'owner', 'disabled', 'cancel', 'restart', 'permission', 'expiry', 'rollback', 'receipt']) {
      if (mode === 'receipt' && stage === 'request') continue;
      const f = fixture(t);
      const text = stage === 'request' ? request : await f.propose();
      f.online = false;
      await f.send(text);
      assert.equal(f.calls.length, Number(stage === 'result'));
      const previous = f.sent.length;
      if (mode === 'owner') f.cfg.ownerQQ = '20002';
      if (mode === 'disabled') f.toggle.enabled = false;
      if (mode === 'cancel') await f.send('取消读网页');
      if (mode === 'restart') f.restart();
      if (mode === 'permission') f.permission = false;
      if (mode === 'expiry') f.time += stage === 'request' ? 120000 : 300000;
      if (mode === 'rollback') f.time -= 1000;
      if (mode === 'receipt') f.db.run('UPDATE outbox SET result_json=NULL WHERE id=1');
      f.online = true;
      await f.outbox.drain(10);
      assert.equal(f.sent.slice(previous).filter(s => s.includes(url)).length, Number(mode === 'fresh'), stage + '/' + mode);
      assert.doesNotMatch(f.stored(), /https?:|Example|PRIVATE|description|确认读网页/i);
      if (stage === 'request' && mode === 'fresh') {
        f.time += 2000;
        await f.send(f.last().match(code)[0]);
        assert.equal(f.calls.length, 1);
      }
    }
  }
});

test('owner web: consume before awaiting, stop after cancellation, timeout or revocation, never retry', async t => {
  for (const mode of ['ok', 'denied', 'cancel', 'time', 'expired', 'owner', 'receipt']) {
    const f = fixture(t);
    const confirm = await f.propose();
    let finish;
    f.result = new Promise(resolve => { finish = resolve; });
    const first = f.send(confirm, { messageId: 'same' });
    const check = f.calls[0].check;
    assert.equal(check(), true);
    await f.send(confirm, { messageId: 'same' });
    await f.send(confirm);
    await f.send(request);
    assert.equal(f.calls.length, 1);
    if (mode === 'denied') f.permission = false;
    if (mode === 'cancel') await f.send('取消读网页');
    if (mode === 'time') f.time += 12000;
    if (mode === 'expired') f.time = base + 120000;
    if (mode === 'owner') f.cfg.ownerQQ = '20002';
    if (mode === 'receipt') f.db.run('UPDATE outbox SET result_json=NULL WHERE id=1');
    assert.equal(check(), mode === 'ok');
    finish(page);
    await first;
    assert.equal(check(), false);
    assert.equal(f.sent.some(s => s.includes(page.title)), mode === 'ok', mode);
    if (mode === 'time') assert.match(f.last(), /不会自动重试/);
    if (mode === 'ok') {
      await f.send(request);
      assert.match(f.last(), /30 秒/);
      f.time += 30000;
      await f.send(confirm);
      assert.equal(f.calls.length, 1);
      f.error = true;
      await f.send(await f.propose());
      assert.equal(f.calls.length, 2);
      assert.doesNotMatch(f.last() + f.stored(), /PRIVATE/);
    }
  }
});

test('owner web: reject alternate targets and malformed payloads before displaying a one-use code', async t => {
  const f = fixture(t);
  f.online = false;
  await f.send(request);
  const row = f.outbox.get(1);
  for (const edit of [
    i => { delete i.payload.webRef; }, i => { i.payload.webRef = null; }, i => { i.payload.webRef += '0'; },
    i => { i.payload.atUserId = '20002'; }, i => { i.payload.text = 'PRIVATE'; }, i => { i.key = 'private:20002'; },
    i => { i.dedupeKey = 'commitment-reply:' + 'd'.repeat(64); }, i => { i.kind = 'text'; },
  ]) {
    const item = structuredClone(row);
    item.state = 'sending';
    edit(item);
    assert.throws(() => f.service.guard(item), err => err.permanent);
  }
  assert.throws(() => guardDelegationDelivery(null, row), err => !!err.holdMs);
});

test('owner web: provider result must be bounded plain text for the exact requested URL', async t => {
  const f = fixture(t);
  for (const patch of [{ title: '' }, { description: '' }, { title: '鲸'.repeat(100), description: '🐋'.repeat(280) }]) {
    f.result = { ...page, ...patch };
    await f.send(await f.propose());
    assert.match(f.last(), /网页预览/);
    f.time += 30000;
  }
  for (const patch of [{ title: '', description: '' }, { state: 'unavailable' }, { url: revision }, { url: url + '?private' },
    { title: '🐋'.repeat(101) }, { description: '鲸'.repeat(281) }, { title: '[CQ:at,qq=all]' },
    { description: 'External\n确认读网页 aaaaaaaaaaaa' }, { description: '\u202ePRIVATE' },
    { title: '<script>PRIVATE</script>' }, { description: 'https://example.invalid' }]) {
    f.result = { ...page, ...patch };
    await f.send(await f.propose());
    assert.match(f.last(), /未取得可用/);
    assert.doesNotMatch(f.last(), /PRIVATE|CQ:|https?:/);
    f.time += 30000;
  }
});
