import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { readingPage } from '../runtime/kernel/owner-reading.js';

const base = new Date(2026, 11, 15, 9, 30).getTime();
const pick = '第二篇放进文献库';
const weekend = pick + '，周末提醒我复现';
const approval = /确认复现 [0-9a-f]{12}/;
const snapshot = at => ({ revision: 'source-v1', at, projectConfigured: true, items: [
  { title: 'Unrelated', arxivId: '2611.01000', projectMatch: false, githubMention: true },
  { title: 'Chosen', doi: '10.1111/Abc', projectMatch: true, githubMention: false, authors: ['PRIVATE'] },
  { title: 'Repository', arxivId: '2611.01001v2', projectMatch: true, githubMention: true, url: 'https://example.invalid' },
  { title: 'Duplicate', arxivId: '2611.01001', projectMatch: true },
  { title: '[CQ:at,qq=all]', arxivId: '2611.01005', projectMatch: true },
  { title: 'Unsupported', arxivId: 'not-a-link', projectMatch: true },
] });

function fixture(t, at = base) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const f = { db, time: at, feed: snapshot(at), ready: true, writable: true, toggle: { enabled: true },
    online: true, sent: [], receipt: '90001', reads: 0 };
  f.cfg = { ownerQQ: '10001', simulation: { commitments: f.toggle } };
  const now = () => f.time;
  let seq = 0;
  f.restart = () => {
    f.jobs = new JobQueue({ db, now });
    f.outbox = new Outbox({ db, now, isReady: () => f.online, async deliver(payload, item) {
      f.sent.push(guardDelegationDelivery(f.service, item) ?? payload.text);
      return { message_id: f.receipt };
    } });
    f.service = bindOwnerCommitments({ cfg: f.cfg, db, jobs: f.jobs, outbox: f.outbox, now,
      available: () => f.ready, workspaceWritable: () => f.writable, quietHours: { enabled: false }, quietDelay: () => 0,
      papers: () => { f.reads++; return f.feed; } });
  };
  f.restart();
  f.send = (text, extra = {}, event = {}) => f.service.handle({
    kind: 'private', key: 'private:10001', messageId: String(++seq),
    event: { user_id: '10001', time: Math.floor(f.time / 1000), message: [{ type: 'text', data: { text } }], ...event },
    ...extra,
  });
  f.last = () => f.sent.at(-1);
  f.page = () => readingPage(db, 'owner:10001');
  f.assertEmpty = () => {
    assert.equal(f.page().total, 0);
    assert.equal(f.service.tasks.list().length, 0);
  };
  f.list = async (text = '项目论文') => {
    assert.equal(await f.send(text), true);
    assert.match(f.last(), /2\. Chosen/);
    f.time += 2000;
  };
  f.offer = async () => {
    await f.send(weekend);
    assert.match(f.last(), /复现待确认 · p_[a-f0-9]{16}\nChosen\nhttps:\/\/doi.org\/10.1111\/abc/);
    assert.match(f.last(), /计划在周六 .*10:00.*静默时段顺延/);
    assert.match(f.last(), /取消复现.*查询复现/);
    const command = f.last().match(approval)[0];
    assert.ok(!JSON.stringify(db.all('SELECT payload_json FROM outbox')).includes(command.slice(-12)));
    f.time += 2000;
    return command;
  };
  return f;
}

test('owner papers: explicit project matches and bounded link hints, original order for recent papers', async t => {
  const f = fixture(t);
  for (const extra of [{ kind: 'group' }, { key: 'private:20002' }, { messageId: null }]) {
    assert.equal(await f.send('项目论文', extra), false);
  }
  for (const event of [{ user_id: '20002' }, { message: [{ type: 'reply' }, { type: 'text', data: { text: '项目论文' } }] }]) {
    assert.equal(await f.send('项目论文', {}, event), false);
  }
  for (const text of ['项目论文怎么写', '第二篇是什么', '确认复现的含义', '今天的论文应该怎么读？']) {
    assert.equal(await f.send(text), false);
  }
  assert.equal(f.reads, 0);
  await f.list();
  assert.match(f.last(), /列出 2 篇/);
  assert.match(f.last(), /1\. Repository\nhttps:\/\/arxiv.org\/abs\/2611.01001\n摘要提及 GitHub 链接，未核实代码或许可/);
  assert.doesNotMatch(f.last(), /Unrelated|Duplicate|PRIVATE|invalid|CQ:|Unsupported|开源/);
  await f.list('今日论文');
  assert.match(f.last(), /1\. Unrelated/);
  assert.match(f.last(), /3\. Repository/);
  f.feed.projectConfigured = false;
  await f.send('项目论文');
  assert.match(f.last(), /配置项目关键词/);
  f.feed.projectConfigured = true;
  f.feed.items = [f.feed.items[0]];
  await f.send('项目论文');
  assert.match(f.last(), /0 篇/);
  f.assertEmpty();
});

test('owner papers: no fallback to an older, unsent, ambiguous, tampered or replaced list', async t => {
  for (const mode of ['receipt', 'zero', 'pending', 'invalid-json', 'lost-tags', 'body', 'timestamp', 'revision',
    'reorder', 'automatic', 'later', 'missing-time', 'future', 'same-second', 'stale', 'restart', 'switch', 'disabled']) {
    const f = fixture(t);
    await f.list();
    if (mode === 'receipt') f.db.run('UPDATE outbox SET result_json=NULL');
    if (mode === 'zero') f.db.run('UPDATE outbox SET result_json=?', JSON.stringify({ message_id: 0 }));
    if (mode === 'timestamp') f.db.run('UPDATE outbox SET sent_at=sent_at+1');
    if (mode === 'body') f.db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.text','changed')");
    if (mode === 'revision') f.feed.revision = 'source-v2';
    if (mode === 'reorder') f.feed.items[1].githubMention = true;
    if (mode === 'automatic') f.outbox.enqueue({ key: 'private:10001', kind: 'notice', dedupeKey: 'synthetic',
      payload: { lifeNotice: 'life-push-paper', text: 'another list' } });
    if (['pending', 'invalid-json', 'lost-tags'].includes(mode)) {
      f.online = false;
      await f.send('今日论文');
      if (mode === 'invalid-json') f.db.run("UPDATE outbox SET payload_json='{' WHERE id=2");
      if (mode === 'lost-tags') f.db.run("UPDATE outbox SET payload_json='{}' WHERE id=2");
    }
    if (mode === 'later') { await f.send('今日论文'); f.time += 2000; f.db.run('UPDATE outbox SET sent_at=?,updated_at=? WHERE id=1', f.time, f.time); }
    const event = {};
    if (mode === 'missing-time') event.time = null;
    if (mode === 'future') event.time = f.time / 1000 + 1;
    if (mode === 'same-second') event.time = base / 1000;
    if (mode === 'stale') f.time = base + 1800000;
    if (mode === 'restart') f.restart();
    if (mode === 'switch') f.cfg.ownerQQ = '20002';
    if (mode === 'disabled') f.toggle.enabled = false;
    await f.send(pick, {}, event);
    assert.equal(f.page().total, 0, mode);
  }
});

test('owner papers: a week-end request is previewed first, consumed once and survives as a regular reminder', async t => {
  const f = fixture(t);
  await f.list();
  const confirm = await f.offer();
  assert.match(f.last(), /周六 2026-12-19 10:00/);
  f.assertEmpty();
  await f.send('查询复现');
  assert.ok(f.last().includes(confirm));
  await f.send('确认复现 wrong');
  f.assertEmpty();
  await f.send(confirm, { messageId: 'approved' });
  assert.match(f.last(), /已收藏 p_[a-f0-9]{16} · Chosen\n已安排提醒 c_[a-f0-9]{16}/);
  await f.send(confirm, { messageId: 'approved' });
  await f.send(confirm);
  assert.equal(f.page().total, 1);
  const [row] = f.page().rows;
  assert.equal(row.link, 'https://doi.org/10.1111/abc');
  const [task] = f.service.tasks.list();
  assert.equal(f.service.tasks.list().length, 1);
  assert.equal(task.goal, '复现文献 ' + row.id);
  assert.equal(task.next_check_at, new Date(2026, 11, 19, 10).getTime());
  f.feed = null;
  f.restart();
  await f.send('我的文献库');
  assert.ok(f.last().includes(row.link));
  await f.send('查询委托 ' + task.id);
  assert.ok(f.last().includes(row.id));
  f.time = task.next_check_at;
  await f.jobs.runDue();
  assert.ok(f.last().includes(row.id));
  assert.equal(f.service.tasks.get(task.id).status, 'waiting_user');
});

test('owner papers: next Saturday means the next strictly future 10:00 in local time; concrete requests still save immediately', async t => {
  for (const hour of [9, 10]) {
    const f = fixture(t, new Date(2026, 11, 19, hour).getTime());
    await f.list();
    await f.offer();
    assert.ok(f.last().includes(hour === 9 ? '2026-12-19 10:00' : '2026-12-26 10:00'));
    await f.send('取消复现');
    await f.send(pick + '，明天 18:00 提醒我复现');
    assert.equal(f.page().total, 1);
    assert.equal(f.service.tasks.list()[0].next_check_at, new Date(2026, 11, 20, 18).getTime());
  }
});

test('owner papers: no silent consent, missing receipts or stale approval after cancellation and changes', async t => {
  for (const mode of ['cancel', 'refuse', 'missing', 'changed', 'list-receipt', 'same-second', 'same-message', 'late',
    'list-expiry', 'new-list', 'new-offer', 'restart', 'source', 'reorder', 'denied', 'owner', 'permission', 'disabled', 'group', 'quote']) {
    const f = fixture(t);
    await f.list();
    if (mode === 'list-expiry') f.time = base + 1797000;
    const confirm = await f.offer();
    if (mode === 'cancel') await f.send('取消复现');
    if (mode === 'refuse') await f.send('拒绝复现');
    if (mode === 'missing') f.db.run('UPDATE outbox SET result_json=NULL WHERE id=2');
    if (mode === 'changed') f.db.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.paperApproval','broken') WHERE id=2");
    if (mode === 'list-receipt') f.db.run('UPDATE outbox SET result_json=? WHERE id=1', JSON.stringify({ message_id: '90099' }));
    const extra = {}, event = {};
    if (mode === 'same-second') event.time = base / 1000 + 2;
    if (mode === 'same-message') extra.messageId = '2';
    if (mode === 'late') f.time = base + 602000;
    if (mode === 'list-expiry') f.time = base + 1800000;
    if (mode === 'new-list') await f.list('今日论文');
    if (mode === 'new-offer') await f.offer();
    if (mode === 'restart') f.restart();
    if (mode === 'source') f.feed.revision = 'next';
    if (mode === 'reorder') f.feed.items[1].githubMention = true;
    if (mode === 'denied') f.writable = false;
    if (mode === 'owner') f.cfg.ownerQQ = '20002';
    if (mode === 'permission') f.ready = false;
    if (mode === 'disabled') f.toggle.enabled = false;
    if (mode === 'group') extra.kind = 'group';
    if (mode === 'quote') event.message = [{ type: 'reply' }, { type: 'text', data: { text: confirm } }];
    await f.send(confirm, extra, event);
    f.assertEmpty();
  }
});

test('owner papers: observed account changes, receipt replacement and add/remove cannot revive an old approval', async t => {
  for (const mode of ['account', 'add-remove', 'receipt', 'other']) {
    const f = fixture(t);
    await f.list();
    const confirm = await f.offer();
    if (mode === 'account') {
      f.cfg.ownerQQ = '20002';
      f.service.summary();
      f.cfg.ownerQQ = '10001';
    }
    if (mode === 'add-remove' || mode === 'other') {
      await f.send(mode === 'other' ? '第一篇放进文献库' : pick);
      await f.send('移除文献 ' + f.page().rows[0].id);
    }
    if (mode === 'receipt') f.db.run('UPDATE outbox SET result_json=? WHERE id=2', JSON.stringify({ message_id: '90100' }));
    f.assertEmpty();
    await f.send(confirm);
    if (mode === 'other') assert.equal(f.service.tasks.list().length, 1);
    else f.assertEmpty();
  }
});

test('owner papers: rollback does not consume the approval; queued confirmations recheck both saved records', async t => {
  for (const mode of ['fresh', 'remove', 'cancel', 'reschedule', 'owner', 'denied', 'replace', 'rollback']) {
    const f = fixture(t);
    await f.list();
    const confirm = await f.offer();
    f.online = false;
    if (mode === 'rollback') {
      const enqueue = f.outbox.enqueue.bind(f.outbox);
      f.outbox.enqueue = () => { throw new Error('synthetic rollback'); };
      await assert.rejects(f.send(confirm, { messageId: 'accept' }), /synthetic rollback/);
      f.assertEmpty();
      f.outbox.enqueue = enqueue;
    }
    await f.send(confirm, { messageId: 'accept' });
    const [task] = f.service.tasks.list();
    const [paper] = f.page().rows;
    assert.ok(task && paper);
    if (mode === 'remove' || mode === 'replace') await f.send('移除文献 ' + paper.id);
    if (mode === 'replace') await f.send(pick);
    if (mode === 'cancel') await f.send('取消委托 ' + task.id);
    if (mode === 'reschedule') await f.send('改期委托 ' + task.id + ' 明天 11:00');
    if (mode === 'owner') f.cfg.ownerQQ = '20002';
    if (mode === 'denied') f.writable = false;
    f.restart();
    f.online = true;
    await f.outbox.drain(20);
    assert.equal(f.sent.filter(text => text.includes('已安排提醒')).length, Number(['fresh', 'rollback'].includes(mode)), mode);
  }
});
