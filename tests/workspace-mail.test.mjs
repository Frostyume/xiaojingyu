import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMailWorkspace } from '../runtime/kernel/workspace-mail.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const header = { id: 'm_0123456789ab', from: 'sender@example.invalid', replyTo: 'answer@example.invalid',
  subject: '项目例会', at: 1740000000000 };
const draft = { id: 'd_0123456789ab', from: header.from, replyTo: header.replyTo, subject: 'Re: 项目例会',
  body: '明天可以参加。', address: 'me@example.invalid' };
const page = (items, until = 1740086400000) => ({ items, more: false, until });
const instant = 1740000000346;
function fixture(connect = true) {
  let turn = 0;
  const f = {
    time: instant, owner: 'owner:12345', enabled: true, lock: true, reads: 0, saves: 0, deletes: 0, pulls: [],
    accounts: [{ alias: 'work', provider: 'gmail', grant: 'a'.repeat(32), until: instant + 86400000,
      credentials: 'never returned' }], files: [],
  };
  const mail = f.mail = {
    accounts() { f.reads++; return f.accounts; },
    fetch(alias, check) {
      const { promise, resolve, reject } = Promise.withResolvers();
      f.pulls.push({ alias, check, resolve, reject });
      return promise;
    },
    drafts(alias, check) {
      assert.equal(alias, 'work');
      assert.equal(check(), true);
      return page(f.files);
    },
    save(alias, id, body, check) {
      assert.equal(alias, 'work');
      assert.equal(id, header.id);
      assert.equal(check(), true);
      f.saves++;
      f.files = [{ ...draft, body }];
      return page(f.files);
    },
    delete(alias, id, check) {
      assert.equal(alias, 'work');
      assert.equal(id, draft.id);
      assert.equal(check(), true);
      f.deletes++;
      f.files = [];
      return page(f.files);
    },
  };
  const api = f.api = createMailWorkspace({ mail, allowed: () => f.enabled, now: () => f.time, owner: () => f.owner });
  f.next = () => (++turn).toString(16).padStart(32, '0');
  f.rpc = (op, extra = {}, peer = 'alpha', deadline = f.time + 8000) =>
    api.execute(peer, { op, ...extra }, deadline, () => f.lock);
  f.start = () => {
    const pending = f.rpc('mailConnect');
    assert.equal(pending.state, 'pending');
    const grant = api.consent('授权邮件 ' + pending.code, f.time, 77);
    assert.match(grant.id, /^[0-9a-f]{64}$/);
    assert.equal(api.active(grant.id), false);
    grant.committed();
    assert.equal(api.active(grant.id), true);
    f.id = grant.id;
    return grant;
  };
  f.pull = async () => {
    const result = f.rpc('mailFetch', { turn: f.next(), alias: 'work' });
    assert.equal(result.mail.status, 'loading');
    await tick();
    return f.pulls.at(-1);
  };
  f.load = async (data = page([header])) => {
    const p = await f.pull();
    p.resolve(data);
    await tick();
    return f.rpc('mailRead');
  };
  if (connect) f.start();
  return f;
}

test('no unrequested reads, separate owner approval, authenticated peer, commit and bounded lifetime', () => {
  const f = fixture(false);
  f.api.expire();
  assert.equal(f.rpc('mailRead').state, 'denied');
  assert.equal(f.reads, 0);
  const p = f.rpc('mailConnect');
  assert.match(p.code, /^[a-f0-9]{12}$/);
  assert.equal(p.until, instant + 120000);
  assert.deepEqual(f.rpc('mailRead'), p);
  assert.equal(f.rpc('mailConnect', {}, 'beta').state, 'busy');
  for (const [stamp, id] of [[null, 1], [instant - 1000, 1], [instant + 1, 1], [instant, '0'], [instant, ' ']]) {
    assert.equal(f.api.consent('授权邮件 ' + p.code, stamp, id).committed, undefined);
  }
  assert.equal(f.api.consent('授权对话 ' + p.code, instant, 1).id, undefined);
  const grant = f.api.consent('授权邮件 ' + p.code, instant - 346, 7);
  assert.equal(f.rpc('mailRead').state, 'pending');
  grant.committed();
  f.time += 3000;
  grant.committed();
  assert.equal(f.rpc('mailRead', {}, 'beta').state, 'denied');
  assert.equal(f.rpc('mailClose', {}, 'beta').state, 'closed');
  const view = f.rpc('mailRead');
  assert.deepEqual(view, { state: 'ready', until: instant + 900000,
    mail: { accounts: [{ alias: 'work', provider: 'gmail' }], status: 'idle', alias: '', items: [], more: false } });
  assert.equal(f.api.active(grant.id), true);
  f.time = view.until;
  assert.equal(f.api.active(grant.id), false);
  f.time--;
  assert.equal(f.rpc('mailRead').state, 'denied');
});

test('expired, replaced and revoked approvals cannot be revived by a delayed commit', () => {
  for (const change of [
    f => { f.time += 120000; },
    f => { f.enabled = false; },
    f => { f.accounts[0].grant = 'b'.repeat(32); },
    f => { f.accounts.push({ alias: 'home', provider: 'qq', grant: 'b'.repeat(32), until: instant + 900000 }); },
    f => { f.api.observeOwner('owner:98765'); f.api.observeOwner(f.owner); },
    f => { f.rpc('mailClose'); },
    f => { f.api.consent('撤销邮件', f.time, 9); },
  ]) {
    const f = fixture(false);
    const p = f.rpc('mailConnect');
    const grant = f.api.consent('授权邮件 ' + p.code, f.time, 7);
    change(f);
    grant.committed();
    assert.equal(f.api.active(grant.id), false);
    assert.equal(f.rpc('mailRead').state, 'denied');
  }
});

test('catalog binding rejects malformed rows, duplicate aliases and overflow as denied', () => {
  for (const change of [
    f => { f.accounts[0].grant = 'bad'; },
    f => { f.accounts[0].provider = 'other'; },
    f => { f.accounts[0].alias = 'me@example.invalid'; },
    f => { f.accounts[0].until = f.time; },
    f => { f.accounts.push({ ...f.accounts[0], grant: 'b'.repeat(32) }); },
    f => { f.accounts = Array.from({ length: 33 }, (_, n) => ({ ...f.accounts[0], alias: 'a' + n, grant: f.next() })); },
    f => { f.mail.accounts = () => { throw new Error('sensitive'); }; },
    f => { f.mail.accounts = () => { throw Object.assign(new Error('sensitive'), { code: 'other-code' }); }; },
  ]) {
    const f = fixture(false);
    change(f);
    const result = f.rpc('mailConnect');
    assert.deepEqual(result, { state: 'denied' });
    assert.doesNotMatch(JSON.stringify(result), /sensitive/);
  }
  const f = fixture(false);
  f.accounts[0].until = instant + 60000;
  assert.equal(f.rpc('mailConnect').until, instant + 60000);
  f.start();
  assert.equal(f.rpc('mailRead').until, instant + 60000);
});

test('mailConnect distinguishes vault setup, empty unpaired accounts and real denials', () => {
  const empty = fixture(false);
  empty.accounts = [];
  assert.deepEqual(empty.rpc('mailConnect'), { state: 'unpaired', code: 'mail-account-unpaired' });
  assert.equal(empty.rpc('mailRead').state, 'denied');
  assert.deepEqual(empty.rpc('mailConnect'), { state: 'unpaired', code: 'mail-account-unpaired' });

  const unconfigured = fixture(false);
  unconfigured.mail.accounts = () => {
    throw Object.assign(new Error('no vault'), { code: 'mail-vault-unconfigured' });
  };
  assert.deepEqual(unconfigured.rpc('mailConnect'), { state: 'setup', code: 'mail-vault-unconfigured' });
  assert.equal(unconfigured.rpc('mailRead').state, 'denied');

  const unpairedCode = fixture(false);
  unpairedCode.mail.accounts = () => {
    throw Object.assign(new Error('no account'), { code: 'mail-account-unpaired' });
  };
  assert.deepEqual(unpairedCode.rpc('mailConnect'), { state: 'unpaired', code: 'mail-account-unpaired' });

  const conflict = fixture(false);
  assert.equal(conflict.rpc('mailConnect', {}, 'alpha').state, 'pending');
  assert.equal(conflict.rpc('mailConnect', {}, 'beta').state, 'busy');
});

test('an async fetch is single-flight, header-only, copied on read and never extended by later data', async () => {
  const f = fixture();
  const turn = f.next(), second = f.next();
  for (const id of [turn, turn, second]) {
    const { mail } = f.rpc('mailFetch', { turn: id, alias: 'work' });
    assert.deepEqual(mail.items, []);
    assert.equal(mail.status, 'loading');
  }
  await tick();
  assert.equal(f.pulls.length, 1);
  const pull = f.pulls[0];
  assert.equal(pull.check(), true);
  const until = f.time + 12000;
  pull.resolve({ ...page([{ ...header, address: 'private', body: 'private', raw: 'private' }], until), more: true });
  await tick();
  assert.equal(pull.check(), false);
  const view = f.rpc('mailRead');
  assert.equal(view.until, until);
  assert.equal(view.mail.status, 'headers');
  assert.equal(view.mail.more, true);
  assert.deepEqual(view.mail.items, [header]);
  view.mail.items[0].subject = 'changed';
  view.mail.accounts[0].alias = 'changed';
  const replay = f.rpc('mailFetch', { alias: 'work', turn: second });
  assert.deepEqual(replay.mail.items, [header]);
  assert.equal(replay.mail.accounts[0].alias, 'work');
  assert.equal(f.pulls.length, 1);
  assert.equal(f.rpc('mailDrafts', { alias: 'work', turn: f.next() }).until, until);
  f.time = until;
  assert.equal(f.rpc('mailRead').state, 'denied');
});

test('timeout, loss of owner or permission, account replacement, close and revoke drop late replies', async () => {
  for (const lose of [
    f => { f.enabled = false; },
    f => { f.owner = 'owner:54321'; },
    f => { f.api.observeOwner('owner:54321'); f.api.observeOwner(f.owner); },
    f => { f.accounts[0].grant = 'b'.repeat(32); },
    f => { f.time--; },
    f => { f.rpc('mailClose'); },
    f => { f.api.consent('撤销邮件', instant - 346, 9); },
  ]) {
    const f = fixture();
    const pull = await f.pull();
    lose(f);
    assert.equal(pull.check(), false);
    Object.assign(f, { enabled: true, owner: 'owner:12345', time: instant });
    f.accounts[0].grant = 'a'.repeat(32);
    assert.equal(f.api.active(f.id), false);
    f.start();
    pull.resolve(page([header]));
    await tick();
    assert.equal(f.rpc('mailRead').mail.status, 'idle');
  }
  const f = fixture();
  const old = await f.pull();
  f.time += 30000;
  assert.equal(f.rpc('mailRead').mail.status, 'error');
  const next = await f.pull();
  old.resolve(page([header]));
  await tick();
  assert.equal(f.rpc('mailRead').mail.status, 'loading');
  next.resolve(page([]));
  await tick();
  assert.deepEqual(f.rpc('mailRead').mail.items, []);
  assert.equal(f.rpc('mailRead').mail.status, 'headers');
});

test('only the latest visible rows allow saving or deleting. Turn replay and removed QQ drafts cannot write', async () => {
  const f = fixture();
  const save = { turn: f.next(), id: header.id, body: draft.body };
  const remove = { turn: f.next(), id: draft.id };
  assert.equal(f.rpc('mailSave', save).mail.status, 'error');
  await f.load();
  assert.equal(f.rpc('mailSave', save).mail.status, 'headers');
  assert.equal(f.saves, 0);
  save.turn = f.next();
  const saved = f.rpc('mailSave', save);
  assert.equal(saved.mail.status, 'saved');
  assert.deepEqual(saved.mail.items, [draft]);
  assert.equal(f.saves, 1);
  assert.equal(f.rpc('mailSave', { ...save, body: '重试改写' }).mail.status, 'drafts');
  assert.equal(f.saves, 1);
  assert.equal(f.rpc('mailDelete', remove).mail.status, 'deleted');
  assert.equal(f.rpc('mailDelete', remove).mail.status, 'drafts');
  assert.equal(f.deletes, 1);
  f.files = [draft];
  assert.equal(f.rpc('mailDrafts', { turn: f.next(), alias: 'work' }).mail.status, 'drafts');
  f.files = [];
  assert.deepEqual(f.rpc('mailRead').mail.items, []);
  assert.equal(f.rpc('mailDelete', { ...remove, turn: f.next() }).mail.status, 'error');
  assert.equal(f.deletes, 1);
  await f.load(page([{ ...header, replyTo: null }]));
  assert.equal(f.rpc('mailSave', { ...save, turn: f.next() }).mail.status, 'error');
  assert.equal(f.saves, 1);
});

test('save/delete success is specific to the write and a relinked alias never revives earlier content', async () => {
  const f = fixture();
  const save = () => f.rpc('mailSave', { id: header.id, body: draft.body, turn: f.next() });
  await f.load();
  assert.equal(save().mail.status, 'saved');
  assert.equal(f.rpc('mailRead').mail.status, 'drafts');
  f.mail.delete = () => page([draft]);
  const result = f.rpc('mailDelete', { id: draft.id, turn: f.next() });
  assert.equal(result.mail.status, 'error');
  assert.deepEqual(result.mail.items, []);
  await f.load();
  f.mail.save = () => page([{ ...draft, body: 'old contents' }]);
  assert.equal(save().mail.status, 'error');
  await f.load();
  const before = f.accounts[0].grant;
  f.accounts[0].grant = 'b'.repeat(32);
  assert.equal(f.rpc('mailRead').state, 'denied');
  f.accounts[0].grant = before;
  assert.equal(f.rpc('mailRead').state, 'denied');
  f.start();
  assert.equal(f.rpc('mailRead').mail.status, 'idle');
  assert.equal(save().mail.status, 'error');
});

test('strict requests, scoped deadlines, failed writes and stale revocation never widen authority', async () => {
  const f = fixture();
  f.api.consent('撤销邮件', instant - 347, 8);
  assert.equal(f.api.active(f.id), true);
  const save = { turn: f.next(), id: header.id, body: draft.body };
  for (const extra of [{ until: instant }, { id: draft.id }, { turn: 'bad' }, { body: '' }, { body: 'x'.repeat(401) },
    { body: '下周\n再见' }, { body: '[CQ:text]' }, { body: ' 正文' }]) {
    assert.equal(f.rpc('mailSave', { ...save, ...extra }).state, 'denied');
  }
  assert.equal(f.rpc('mailRead', {}, 'alpha', instant).state, 'denied');
  f.lock = false;
  assert.equal(f.rpc('mailRead').state, 'denied');
  f.lock = true;
  await f.load();
  f.mail.save = () => { f.saves++; throw new Error('private details'); };
  for (let i = 0; i < 2; i++) {
    const value = f.rpc('mailSave', save);
    assert.equal(value.mail.status, 'error');
    assert.deepEqual(value.mail.items, []);
    assert.equal(value.mail.more, false);
    assert.doesNotMatch(JSON.stringify(value), /private details/);
  }
  assert.equal(f.saves, 1);
});

test('provider failures, expired pages and malformed response fields expose no raw result', async () => {
  const f = fixture();
  for (const data of [
    page([{ ...header, subject: 'raw\nerror' }]), page([header, header]), page([header], instant),
    page([{ ...header, id: draft.id }]), page([{ ...header, from: null }]), page([{ ...header, at: 0 }]),
    page([{ ...header, replyTo: 'not an address' }]), page(Array(6).fill(header)), { ...page([]), more: 1 },
  ]) {
    const { mail } = await f.load(data);
    assert.equal(mail.status, 'error');
    assert.deepEqual(mail.items, []);
    assert.equal(mail.more, false);
  }
  const failed = await f.pull();
  failed.reject(new Error('sensitive'));
  await tick();
  const response = f.rpc('mailRead');
  assert.equal(response.mail.status, 'error');
  assert.doesNotMatch(JSON.stringify(response), /sensitive/);
});
