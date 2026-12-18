import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, pruneDatabase } from '../runtime/kernel/db.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { createMailVault } from '../runtime/kernel/mail-vault.js';
import { createOwnerMail } from '../runtime/kernel/owner-mail.js';
import { createMailWorkspace } from '../runtime/kernel/workspace-mail.js';

const start = new Date(2026, 11, 16, 11).getTime();
const hour = 3600000, day = 24 * hour;
const principal = 'owner:10001', target = 'private:10001';
const ok = () => true;
const sample = { from: 'author@example.invalid', replyTo: 'editor@example.invalid', subject: '核对蓝色样本', at: start };
const body = '请帮忙核对第一版。';
const safeError = { message: /未能核对邮箱/ };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-fixture-desktop-mail-'));
  const stateDir = path.join(root, 'test', 'state'), keyFile = path.join(root, 'fixture.key');
  const db = openDatabase({ file: ':memory:' });
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const f = { time: start, owner: principal, target, allowed: true, ready: true, db, received: [], calls: [],
    result: async () => ({ items: [{ ...sample, html: 'PRIVATE-HTML', body: 'REMOTE-BODY', token: 'UNEXPECTED' }], more: false }),
    tokens: () => ({ access: 'fixture-rotated', refresh: 'fixture-rotated-refresh', expires: start + hour }) };
  const now = () => f.time, owner = () => f.owner, allowed = () => f.allowed;
  const vault = f.vault = createMailVault({ stateDir, keyFile, now, checkKey: ok });
  f.link = (alias = 'work', provider = 'gmail', expires = start + hour) =>
    vault.link(principal, alias, provider === 'qq' ?
      { provider, address: 'fixture' + alias + '@qq.com', authorizationCode: 'FixtureTestOnly123' } :
      { provider, address: alias + '@example.invalid', clientId: 'fixture-client', access: 'fixture-access',
        refresh: 'fixture-refresh', expires });
  let sequence = 0;
  f.turn = () => (++sequence).toString(16).padStart(32, '0');
  const outbox = new Outbox({ db, now, isReady: ok, async deliver(payload, item) {
    f.received.push(payload.mail ? f.service.delivery(item) : payload.text);
    return { message_id: String(5000 + item.id) };
  } });
  f.service = createOwnerMail({
    db, vault, outbox, now, owner, target: () => f.target, allowed, formatTime: x => String(x), calendar: () => null,
    qqAvailable: () => f.ready, qqReader: { async list(row, check) {
      f.calls.push('qq');
      return f.result(row, check);
    } },
    api: {
      async refresh(row, check) { f.calls.push('refresh:' + row.provider); return f.tokens(row, check); },
      async list(row, check) { f.calls.push('list:' + row.provider); return f.result(row, check); },
    },
  });
  f.mail = f.service.desktop;
  f.workspace = createMailWorkspace({ mail: f.mail, owner, allowed, now });
  f.exec = (op, fields = {}) => f.workspace.execute('desktop-view', { op, ...fields }, now() + 4000, ok);
  f.connect = () => {
    const pending = f.exec('mailConnect');
    assert.equal(pending.state, 'pending');
    f.time += 1500;
    f.workspace.consent('授权邮件 ' + pending.code, f.time, 'fixture-grant').committed();
    return f.exec('mailRead').mail;
  };
  f.qq = async text => {
    await f.service.handle(text, target, 'commitment-reply:' + f.turn().repeat(2));
    return f.received.at(-1);
  };
  f.count = prefix => db.get('SELECT COUNT(*) AS n FROM meta WHERE key GLOB ?', 'whale-mail:' + prefix + '_*').n;
  f.rows = () => JSON.stringify([db.all("SELECT * FROM meta WHERE key GLOB 'whale-mail:*'"), db.all('SELECT * FROM outbox')]);
  return f;
}

test('desktop mail: all three providers return a sealed, headers-only page, QQ never uses OAuth', async t => {
  const f = fixture(t);
  for (const alias of ['gmail', 'outlook', 'qq']) f.link(alias, alias, start + 1000);
  const accounts = f.mail.accounts();
  assert.equal(accounts.length, 3);
  for (const account of accounts) {
    const { alias, grant, until } = account;
    assert.deepEqual(Object.keys(account).sort(), ['alias', 'grant', 'provider', 'until']);
    const result = await f.mail.fetch(alias, ok);
    assert.equal(result.until, start + hour / 2);
    const [item] = result.items;
    assert.match(item.id, /^m_[0-9a-f]{12}$/);
    assert.deepEqual(item, { id: item.id, ...sample });
    const current = f.vault.get(principal, alias);
    assert.equal(current.grant, grant);
    assert.equal(current.until, until);
    assert.equal(current.version, alias === 'qq' ? 1 : 2);
    const raw = f.db.get('SELECT value FROM meta WHERE key=?', 'whale-mail:' + item.id);
    const unsealed = f.vault.unbox(current, item.id, JSON.parse(raw.value).sealed);
    assert.deepEqual(unsealed, { ...item, atSaved: start, until: result.until });
  }
  assert.deepEqual(f.calls, ['refresh:gmail', 'list:gmail', 'refresh:outlook', 'list:outlook', 'qq']);
  assert.deepEqual(f.received, []);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM outbox').n, 0);
  assert.doesNotMatch(f.rows(), /example\.invalid|核对蓝色|fixture-|FixtureTest|PRIVATE-HTML|REMOTE-BODY/);
});

test('desktop mail: desktop and QQ share encrypted drafts and preserve the distinct Reply-To', async t => {
  const f = fixture(t);
  f.link('work', 'qq');
  const [header] = (await f.mail.fetch('work', ok)).items;
  const saved = f.mail.save('work', header.id, body, ok);
  const [draft] = saved.items;
  assert.match(draft.id, /^d_[0-9a-f]{12}$/);
  assert.deepEqual(draft, { id: draft.id, from: sample.from, replyTo: sample.replyTo, subject: 'Re: ' + sample.subject,
    body, address: 'fixturework@qq.com' });
  assert.equal(saved.until, start + 7 * day);
  assert.deepEqual(f.received, []);
  assert.match(await f.qq('查看草稿 ' + draft.id), /editor@example\.invalid（与发件人不同.*\n.*\n.*请帮忙核对/);
  assert.match(await f.qq('删除草稿 ' + draft.id), /已删除/);
  assert.deepEqual(f.mail.drafts('work', ok).items, []);
  const qqDraft = await f.qq('草拟回复 ' + header.id + ' 核对后的第二版');
  const id = qqDraft.match(/d_[a-f0-9]{12}/)[0];
  assert.equal(f.mail.drafts('work', ok).items[0].body, '核对后的第二版');
  assert.deepEqual(f.mail.delete('work', id, ok).items, []);
  assert.throws(() => f.mail.delete('work', id, ok), safeError);
  assert.match(await f.qq('查看草稿 ' + id), /已过期/);
  assert.equal(f.calls.length, 1);
  assert.doesNotMatch(f.rows(), /核对蓝色样本|核对第一版|核对后的第二版|example\.invalid|FixtureTest|fixturework/);
});

test('desktop mail: alias, grant, owner, target and strict caller authority bind access and saving', async t => {
  const f = fixture(t);
  f.link();
  f.link('personal', 'outlook');
  const [header] = (await f.mail.fetch('work', ok)).items;
  for (const check of [() => 1, () => false, () => Promise.resolve(true), undefined]) {
    await assert.rejects(f.mail.fetch('work', check), safeError);
    assert.throws(() => f.mail.drafts('work', check), safeError);
    assert.throws(() => f.mail.save('work', header.id, body, check), safeError);
  }
  for (const text of ['', '  ', '多  空格', '换\n行', '[CQ:at,qq=all]', '甲'.repeat(401), '隐藏\u200b控制']) {
    assert.throws(() => f.mail.save('work', header.id, text, ok), safeError);
  }
  assert.throws(() => f.mail.save('personal', header.id, body, ok), safeError);
  assert.equal(f.count('d'), 0);
  const [draft] = f.mail.save('work', header.id, body, ok).items;
  assert.throws(() => f.mail.delete('personal', draft.id, ok), safeError);
  f.owner = 'owner:10002';
  assert.throws(() => f.mail.accounts(), safeError);
  f.owner = principal;
  f.target = 'group:10001';
  assert.throws(() => f.mail.drafts('work', ok), safeError);
  f.target = target;
  f.allowed = false;
  await assert.rejects(f.mail.fetch('work', ok), safeError);
  f.allowed = true;
  f.link();
  assert.throws(() => f.mail.save('work', header.id, body, ok), safeError);
  assert.throws(() => f.mail.delete('work', draft.id, ok), safeError);
  assert.deepEqual(f.mail.drafts('work', ok).items, []);
  assert.deepEqual(f.calls, ['list:gmail']);
});

test('desktop mail: unsafe or ambiguous addresses prevent drafting, provider failures are not empty pages', async t => {
  const f = fixture(t);
  f.link('work', 'qq');
  f.ready = false;
  await assert.rejects(f.mail.fetch('work', ok), safeError);
  f.ready = true;
  for (const data of [null, {}, { items: [], more: 0 }, { items: [null], more: true },
    { items: [{ ...sample, at: 0 }], more: false }, { items: Array(6).fill(sample), more: true }]) {
    f.result = async () => data;
    await assert.rejects(f.mail.fetch('work', ok), safeError);
  }
  f.result = async () => { throw new Error('PRIVATE-READER-ERROR'); };
  await assert.rejects(f.mail.fetch('work', ok), safeError);
  assert.equal(f.count('m'), 0);
  f.result = async () => ({ items: [], more: false });
  assert.deepEqual((await f.mail.fetch('work', ok)).items, []);
  f.result = async () => ({ items: [{ ...sample, from: 'invalid' },
    { ...sample, subject: '[CQ:at,qq=all]', replyTo: 'a@b.com,b@b.com' }], more: true });
  const { items, more } = await f.mail.fetch('work', ok);
  assert.equal(more, true);
  assert.equal(items[0].from, null);
  assert.equal(items[0].replyTo, null);
  assert.equal(items[1].replyTo, null);
  assert.match(items[1].subject, /［CQ:/);
  for (const item of items) assert.throws(() => f.mail.save('work', item.id, body, ok), safeError);
});

test('desktop mail: desktop and QQ reads use the same grant lock and revalidate a slow response', async t => {
  const f = fixture(t);
  f.link('work', 'qq');
  for (const origin of ['desktop', 'qq']) {
    const slow = Promise.withResolvers();
    f.result = () => slow.promise;
    const first = origin === 'desktop' ? f.mail.fetch('work', ok) : f.qq('查邮件 work');
    await assert.rejects(f.mail.fetch('work', ok), safeError);
    assert.match(await f.qq('查邮件 work'), /正在核对/);
    f.ready = false;
    slow.resolve({ items: [sample], more: false });
    if (origin === 'desktop') await assert.rejects(first, safeError);
    else assert.match(await first, /未能核对/);
    f.ready = true;
  }
  assert.deepEqual(f.calls, ['qq', 'qq']);
  assert.equal(f.count('m'), 0);
});

test('desktop mail: stale owner, relink and revoked OAuth refresh cannot commit any headers', async t => {
  for (const mode of ['owner', 'relink', 'lock']) {
    const f = fixture(t);
    f.link('work', 'gmail', start + 20);
    let live = true;
    f.tokens = () => {
      if (mode === 'owner') f.owner = 'owner:20002';
      if (mode === 'relink') f.link();
      if (mode === 'lock') live = false;
      return { access: 'PRIVATE-LATE', expires: start + hour };
    };
    await assert.rejects(f.mail.fetch('work', () => live), safeError);
    assert.deepEqual(f.calls, ['refresh:gmail']);
    assert.equal(f.vault.get(principal, 'work').version, 1);
    assert.equal(f.count('m'), 0);
  }
});

test('desktop mail: final authorization checks roll back header, draft and deletion transactions', async t => {
  const f = fixture(t);
  f.link();
  await assert.rejects(f.mail.fetch('work', () => f.count('m') === 0), safeError);
  assert.equal(f.count('m'), 0);
  const [header] = (await f.mail.fetch('work', ok)).items;
  assert.throws(() => f.mail.save('work', header.id, body, () => f.count('d') === 0), safeError);
  assert.equal(f.count('d'), 0);
  const [draft] = f.mail.save('work', header.id, body, ok).items;
  assert.throws(() => f.mail.delete('work', draft.id, () => f.count('d') !== 0), safeError);
  assert.equal(f.mail.drafts('work', ok).items[0].id, draft.id);
});

test('desktop mail: latest five local drafts, reference expiry, pruning and mailbox expiry', async t => {
  const f = fixture(t);
  const account = f.link();
  const [header] = (await f.mail.fetch('work', ok)).items;
  for (let i = 1; i <= 6; i++) f.mail.save('work', header.id, '本地版本' + i, ok);
  const drafts = f.mail.drafts('work', ok);
  assert.equal(drafts.more, true);
  assert.equal(drafts.items.length, 5);
  assert.equal(drafts.items[0].body, '本地版本6');
  f.time += hour / 2;
  assert.throws(() => f.mail.save('work', header.id, body, ok), safeError);
  pruneDatabase(f.db, { now: f.time });
  assert.equal(f.count('m'), 0);
  f.time = start + 7 * day;
  assert.equal(f.mail.drafts('work', ok).items.length, 0);
  pruneDatabase(f.db, { now: f.time });
  assert.equal(f.count('d'), 0);
  f.time = account.until - 5000;
  f.tokens = () => ({ access: 'new-test-access', expires: f.time + hour });
  const last = await f.mail.fetch('work', ok);
  assert.equal(last.until, account.until);
  assert.equal(f.mail.save('work', last.items[0].id, body, ok).until, account.until);
  f.time = account.until;
  assert.throws(() => f.mail.drafts('work', ok), safeError);
  assert.deepEqual(f.mail.accounts(), []);
});

test('desktop mail: the independent page consumes each turn and re-reads after a QQ deletion', async t => {
  const f = fixture(t);
  f.link();
  const first = f.connect();
  assert.deepEqual(first.accounts, [{ alias: 'work', provider: 'gmail' }]);
  assert.equal(f.exec('mailFetch', { alias: 'work', turn: f.turn() }).mail.status, 'loading');
  await new Promise(setImmediate);
  const [header] = f.exec('mailRead').mail.items;
  const operation = { turn: f.turn(), id: header.id, body };
  const saved = f.exec('mailSave', operation).mail;
  assert.equal(saved.status, 'saved');
  assert.deepEqual(f.exec('mailSave', operation).mail.items, saved.items);
  assert.equal(f.count('d'), 1);
  assert.equal(f.received.length, 0);
  await f.qq('删除草稿 ' + saved.items[0].id);
  assert.deepEqual(f.exec('mailRead').mail.items, []);
  assert.equal(f.count('d'), 0);
});

test('desktop mail: a timed-out operation never commits its delayed result', async t => {
  const f = fixture(t);
  f.link();
  const slow = Promise.withResolvers();
  f.result = () => slow.promise;
  f.connect();
  f.exec('mailFetch', { alias: 'work', turn: f.turn() });
  await new Promise(setImmediate);
  assert.deepEqual(f.calls, ['list:gmail']);
  f.time += 30000;
  slow.resolve({ items: [sample], more: false });
  await new Promise(setImmediate);
  assert.equal(f.exec('mailRead').mail.status, 'error');
  assert.equal(f.count('m'), 0);
});
