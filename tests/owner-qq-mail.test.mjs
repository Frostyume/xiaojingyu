import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMailVault } from '../runtime/kernel/mail-vault.js';
import { createOwnerMail } from '../runtime/kernel/owner-mail.js';
import { privateMailInput } from '../runtime/kernel/mail-input.js';
import { createWorkspaceDialog, shareableDialogText } from '../runtime/kernel/workspace-dialog.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';

const owner = 'owner:10001';
const start = new Date(2026, 10, 5, 12).getTime();
const credentials = { provider: 'qq', address: 'whalefixture@qq.com', authorizationCode: 'SampleAppCode123' };
const gmail = { provider: 'gmail', clientId: 'fixture', address: 'me@example.invalid',
  access: 'test-access', refresh: 'test-refresh', expires: start + 10 };
const sample = { subject: '项目会 今天 14:00-15:00', from: 'team@example.invalid', replyTo: 'rsvp@example.invalid', at: start };

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-synthetic-qq-mail-'));
  const stateDir = path.join(dir, 'repo', 'state'), keyFile = path.join(dir, 'test-key');
  let time = start, sequence = 0, service, db, outbox;
  t.after(() => {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const now = () => time;
  const vault = createMailVault({ stateDir, keyFile, now, checkKey: () => true });
  vault.link(owner, 'work', credentials);
  const cfg = { ownerQQ: '10001', simulation: { commitments: { enabled: true } } };
  const agenda = { revision: 'one', at: start, intervals: [{ start: start + 7500000, end: start + 9000000 }] };
  const sent = [];
  const f = {
    vault, cfg, sent, agenda, ready: true, allowed: true, compatible: true, calls: 0, oauth: [],
    read: async () => ({ items: [sample], more: true }),
    get db() { return db; },
    get outbox() { return outbox; },
    last: () => sent.at(-1),
    advance(ms) { time += ms; },
    send(text, messageId = String(++sequence), changes = {}) {
      return service.handle({
        kind: 'private', key: 'private:10001', messageId,
        event: { user_id: '10001', time: Math.floor(now() / 1000), message: [{ type: 'text', data: { text } }] },
        ...changes,
      });
    },
    restart() {
      db?.close();
      db = openDatabase({ file: path.join(stateDir, 'isolated.db') });
      const jobs = new JobQueue({ db, now });
      outbox = new Outbox({ db, now, isReady: () => f.ready,
        deliver: async (payload, item) => {
          const body = guardDelegationDelivery(service, item);
          sent.push(body ?? payload.text);
          return { message_id: String(sent.length) };
        },
      });
      service = bindOwnerCommitments({ cfg, db, jobs, outbox, now, available: () => f.allowed,
        quietHours: { enabled: false }, quietDelay: () => 0, calendar: () => agenda, mailOptions });
    },
  };
  const mailOptions = { vault, qqAvailable: () => f.compatible,
    qqReader: { list(row, check) {
      f.calls++;
      f.observed = [row.provider, row.authorizationCode === credentials.authorizationCode, check()];
      return f.read(row, check);
    } },
    api: {
      async refresh(row) {
        f.oauth.push('refresh:' + row.provider);
        return { access: 'new-access', expires: now() + 600000 };
      },
      async list(row) {
        f.oauth.push('list:' + row.provider);
        return { items: [{ ...sample, subject: 'Gmail fixture' }], more: false };
      },
    },
  };
  f.inventory = (overrides = {}) => createOwnerMail({ ...mailOptions, now,
    allowed: () => f.allowed, owner: () => owner, ...overrides }).inventory();
  f.mail = () => createOwnerMail({ ...mailOptions, now, db, outbox,
    allowed: () => f.allowed, owner: () => owner, target: () => 'private:10001' });
  f.restart();
  return f;
}

test('owner QQ mail: original owner private messages, exact alias, one read, safe headers and encrypted local drafts', async t => {
  const f = setup(t);
  const text = '查邮件 work';
  for (const changes of [{ kind: 'group' }, { key: 'private:10002' }, { messageId: '' },
    { event: { user_id: '10002', message: [{ type: 'text', data: { text } }] } },
    { event: { user_id: '10001', message: [{ type: 'reply' }, { type: 'text', data: { text } }] } }]) {
    assert.equal(await f.send(text, 'other', changes), false);
  }
  await f.send('我的邮箱');
  assert.match(f.last(), /work · qq/);
  await f.send('查邮件 other');
  assert.equal(f.calls, 0);
  f.read = async () => ({ items: [{ ...sample, body: 'PRIVATE_BODY' },
    { ...sample, replyTo: null, subject: '无法核对收件人' },
    { ...sample, replyTo: null, subject: '额外\n[CQ:at,qq=all]\u202e' }], more: true });
  await Promise.all([f.send(text, 'same'), f.send(text, 'same')]);
  await f.send(text, 'same');
  assert.deepEqual(f.observed, ['qq', true, true]);
  assert.match(f.last(), /只读抽样.*最近 100 封.*最多 5 封未读.*还有/);
  assert.match(f.last(), /指定回复地址不同/);
  assert.equal(f.last().match(/m_[0-9a-f]{12}/g).length, 2);
  assert.match(f.last(), /标题已隐藏/);
  assert.doesNotMatch(f.last(), /PRIVATE_BODY|\[CQ:|\u202e/);
  const [id, unsafe] = f.last().match(/m_[0-9a-f]{12}/g);
  await f.send('草拟回复 ' + unsafe + ' 无法确认');
  assert.match(f.last(), /无法确认唯一回复地址/);
  await f.send('草拟回复 ' + id + ' 本机草稿示例');
  assert.match(f.last(), /尚未发送/);
  assert.match(f.last(), /rsvp@example.invalid（与发件人不同/);
  const draft = f.last().match(/d_[0-9a-f]{12}/)[0];
  f.restart();
  f.compatible = false;
  await f.send('我的草稿 work');
  assert.ok(f.last().includes(draft));
  await f.send('查看草稿 ' + draft);
  assert.match(f.last(), /本机草稿示例/);
  assert.doesNotMatch(JSON.stringify(f.sent), /SampleAppCode123/);
  const stored = JSON.stringify([f.db.all('SELECT * FROM outbox'), f.db.all("SELECT * FROM meta WHERE key GLOB 'whale-mail:*'")]);
  assert.doesNotMatch(stored, /SampleAppCode123|example.invalid|whalefixture|本机草稿示例|项目会|PRIVATE_BODY/);
  await f.send('删除草稿 ' + draft);
  await f.send('查看草稿 ' + draft);
  assert.match(f.last(), /已过期/);
  assert.equal(f.calls, 1);
  assert.deepEqual(f.oauth, []);
});

test('owner QQ mail: optional component and account inventory do not run a reader or change OAuth refresh', async t => {
  const f = setup(t), until = f.vault.get(owner, 'work').until;
  const qq = { state: 'paired', gmail: 0, outlook: 0, qq: 1, qqAvailable: true, until };
  assert.deepEqual(f.inventory(), qq);
  assert.deepEqual(f.inventory({ qqAvailable() { throw new Error('local failure'); } }), { ...qq, qqAvailable: false });
  for (const flag of [false, 1, 'true']) {
    f.compatible = flag;
    assert.deepEqual(f.inventory(), { ...qq, qqAvailable: false });
    await f.send('未读邮件');
    assert.match(f.last(), /本机.*组件/);
    assert.doesNotMatch(f.last(), /无匹配/);
  }
  f.allowed = false;
  assert.deepEqual(f.inventory(), { state: 'disabled' });
  await f.send('查邮件 work');
  f.allowed = true;
  f.vault.link(owner, 'personal', gmail);
  assert.deepEqual(f.inventory(), { ...qq, gmail: 1, qqAvailable: false });
  await f.send('查邮件');
  assert.match(f.last(), /指定一个账户/);
  await f.send('查邮件 personal');
  assert.match(f.last(), /Gmail fixture/);
  assert.deepEqual(f.oauth, ['refresh:gmail', 'list:gmail']);
  assert.equal(f.calls, 0);
  f.compatible = true;
  await f.send('查邮件 work 和日程冲突吗？');
  assert.match(f.last(), /与日程重叠/);
  assert.equal(f.calls, 1);
  f.vault.unlink(owner, 'work');
  assert.deepEqual(f.inventory(), { state: 'paired', gmail: 1, outlook: 0, until });
  f.vault.unlink(owner, 'personal');
  assert.deepEqual(f.inventory(), { state: 'setup' });
});

test('owner QQ mail: timeouts, invalid responses and concurrent reads never become an empty inbox', async t => {
  const f = setup(t);
  for (const result of [undefined, {}, { items: [], more: 0 }, { items: [null], more: true },
    { items: [{ ...sample, at: NaN }], more: false }, { items: Array(6).fill(sample), more: false }]) {
    f.read = async () => {
      if (result === undefined) throw new Error('timeout ' + credentials.authorizationCode);
      return result;
    };
    await f.send('查看邮件 work');
    assert.match(f.last(), /未能核对/);
    assert.doesNotMatch(f.last(), /无匹配|SampleAppCode123|项目会/);
  }
  const blocked = Promise.withResolvers();
  f.read = () => blocked.promise;
  const pending = f.send('未读邮件 work');
  await f.send('查邮件 work');
  assert.match(f.last(), /正在核对/);
  blocked.resolve({ items: [], more: false });
  assert.equal(await pending, true);
  assert.match(f.last(), /本次抽样无匹配记录/);
  assert.deepEqual(f.oauth, []);
});

test('owner QQ mail: stale in-flight authorization and alias replacement exclude previous headers and references', async t => {
  const f = setup(t);
  await f.send('查邮件');
  const ref = f.last().match(/m_[a-f0-9]{12}/)[0];
  let stopped = false;
  f.read = async (row, check) => {
    f.vault.unlink(owner, row.alias);
    f.vault.link(owner, row.alias, credentials);
    try { check(); } catch { stopped = true; }
    return { items: [sample], more: false };
  };
  await f.send('查邮件');
  assert.equal(stopped, true);
  assert.doesNotMatch(f.last(), /项目会|无匹配/);
  await f.send('草拟回复 ' + ref + ' 不可复用');
  assert.match(f.last(), /已过期/);
  f.read = async () => {
    f.cfg.ownerQQ = '10002';
    return { items: [sample], more: false };
  };
  const before = f.sent.length;
  assert.equal(await f.send('查邮件'), true);
  assert.equal(f.sent.length, before);
});

test('owner QQ mail: revalidate account, availability, agenda, owner and freshness before delayed delivery', async t => {
  for (const reason of ['unlink', 'replace', 'inbox', 'component', 'calendar', 'owner', 'disable', 'expire', 'midnight']) {
    const f = setup(t);
    if (reason === 'midnight') f.advance(12 * 3600000 - 1000);
    f.ready = false;
    await f.send('今天哪些邮件需要我处理，和日程冲突吗？');
    assert.equal(f.calls, 1);
    assert.equal(f.db.get("SELECT COUNT(*) AS n FROM outbox WHERE state='pending'").n, 1);
    if (reason === 'unlink' || reason === 'replace') f.vault.unlink(owner, 'work');
    if (reason === 'replace') f.vault.link(owner, 'work', credentials);
    if (reason === 'inbox') f.allowed = false;
    if (reason === 'component') f.compatible = false;
    if (reason === 'calendar') f.agenda.revision = 'two';
    if (reason === 'owner') f.cfg.ownerQQ = '10002';
    if (reason === 'disable') f.cfg.simulation.commitments.enabled = false;
    if (reason === 'expire') f.advance(5 * 60000);
    if (reason === 'midnight') f.advance(1000);
    f.ready = true;
    await f.outbox.drain(5);
    assert.equal(f.sent.length, 0, reason);
    assert.equal(f.calls, 1);
  }
});

const focus = '查邮件 work 今日重点';
const naturalQuestions = ['帮我整理一下今天的重要邮件。', '查看今天重要邮件？！', '今天有哪些重要邮件？',
  '请帮我梳理一下 今天\u0600的 重要邮件。', '给我汇总今天的重要邮件', '今天的重要邮件有哪些'];

test('owner QQ mail: natural requests only explain explicit selection, never fetch or open a credential', async t => {
  const f = setup(t);
  const list = f.vault.list;
  let lookups = 0;
  f.vault.list = (...args) => { lookups++; return list(...args); };
  for (const text of naturalQuestions) {
    assert.equal(await f.send(text), true);
    assert.match(f.last(), /本次没有查信.*查邮件 账户别名 今日重点.*不代表完整收件箱/);
    assert.doesNotMatch(f.last(), /work|项目会|@/);
  }
  assert.equal(lookups, 0);
  for (const text of [focus, ...naturalQuestions]) {
    for (const changes of [{ kind: 'group' }, { key: 'private:10002' },
      { event: { user_id: '10002', message: [{ type: 'text', data: { text } }] } },
      { event: { user_id: '10001', message: [{ type: 'reply' }, { type: 'text', data: { text } }] } }]) {
      assert.equal(await f.send(text, 'foreign', changes), false);
    }
  }
  for (const text of [' ' + focus, focus + ' ', focus + '？', '查邮件 Work 今日重点', '查邮件 work  今日重点',
    '查邮件 work\n今日重点', '查邮件 work 今\u200b日重点', '查邮件 other 今日重点', '查看邮件 work 今日重点']) {
    await f.send(text);
  }
  for (const seconds of [-300, 1]) {
    await f.send(focus, String(seconds), { event: { user_id: '10001', time: start / 1000 + seconds,
      message: [{ type: 'text', data: { text: focus } }] } });
  }
  await f.send(focus, 'split', { event: { user_id: '10001', time: start / 1000,
    message: ['查邮件 work ', '今日重点'].map(text => ({ type: 'text', data: { text } })) } });
  assert.equal(f.calls, 0);
  assert.deepEqual(f.oauth, []);
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'whale-mail:*'").n, 0);
});

test('owner QQ mail: the selected unread sample is grouped by receipt day, sealed and linked to independent local drafts', async t => {
  const f = setup(t);
  f.vault.link(owner, 'personal', gmail);
  const midnight = new Date(start).setHours(0, 0, 0, 0);
  f.read = async () => ({ more: true, items: [
    { ...sample, subject: '上周阅读简报', at: midnight, replyTo: sample.from },
    { ...sample, subject: '昨日的紧急截止时间', at: midnight - 1 },
    { ...sample, subject: '明天会议已取消', at: start + 1 },
    { ...sample, subject: '报名表今天截止，请确认', at: start - 60000, replyTo: sample.from },
    { ...sample, subject: '会议变更', body: 'UNREAD_BODY' },
  ] });
  await Promise.all([f.send(focus, 'same'), f.send(focus, 'same')]);
  await f.send(focus, 'same');
  assert.equal(f.calls, 1);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.oauth, []);
  const text = f.last();
  assert.match(text, /^今日邮件重点 · 2026-11-05（桥接本机时间）/);
  assert.match(text, /QQ 邮箱只读抽样.*还有其他邮件/);
  assert.match(text, /不代表完整收件箱.*抽样 5 封，非今天 1 封，时间待核对 1 封/);
  assert.match(text, /优先核对 · 2 封[\s\S]+会议变更[\s\S]+回复地址与发件人不同[\s\S]+报名表今天截止[\s\S]+其余标题 · 1 封[\s\S]+00:00[\s\S]+上周阅读简报/);
  assert.match(text, /核对截止时间/);
  assert.doesNotMatch(text, /昨日的紧急|明天会议|UNREAD_BODY|团队私人|team@|rsvp@|你好，|与日程重叠/);
  const ids = text.match(/m_[a-f0-9]{12}/g);
  assert.equal(ids.length, 3);
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'whale-mail:m_*'").n, 3);
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'whale-mail:d_*'").n, 0);
  const stored = JSON.stringify([f.db.all('SELECT * FROM outbox'), f.db.all("SELECT * FROM meta WHERE key GLOB 'whale-mail:*'")]);
  assert.doesNotMatch(stored, /报名表|会议变更|上周阅读|UNREAD_BODY|example\.invalid|个人资料/);
  await f.send('草拟回复 ' + ids[0] + ' 我会核对');
  assert.match(f.last(), /尚未发送[\s\S]+rsvp@example.invalid（与发件人不同[\s\S]+会议变更/);
  assert.equal(f.calls, 1);
  await f.send('查邮件 personal 今日重点');
  assert.match(f.last(), /收件箱未读抽样[\s\S]+Gmail fixture/);
  assert.deepEqual(f.oauth, ['refresh:gmail', 'list:gmail']);
  assert.equal(f.calls, 1);
});

test('owner QQ mail: no calendar dependency, no carry-over at midnight and no delivery after replacement', async t => {
  for (const scenario of ['calendar', 'midnight', 'in-flight', 'replace', 'owner', 'rollback']) {
    const f = setup(t);
    f.advance(12 * 3600000 - 1000);
    f.ready = false;
    if (scenario === 'in-flight') f.read = async () => { f.advance(1000); return { items: [sample], more: false }; };
    await f.send(focus);
    assert.equal(f.calls, 1);
    if (scenario === 'calendar') f.agenda.revision = 'changed';
    if (scenario === 'midnight') f.advance(1000);
    if (scenario === 'rollback') f.advance(-1);
    if (scenario === 'replace') {
      assert.equal(f.vault.unlink(owner, 'work'), true);
      f.vault.link(owner, 'work', credentials);
    }
    if (scenario === 'owner') f.cfg.ownerQQ = '10002';
    f.ready = true;
    await f.outbox.drain(5);
    if (scenario === 'calendar') assert.match(f.last(), /今日邮件重点[\s\S]+项目会/);
    else assert.doesNotMatch(JSON.stringify(f.sent), /项目会|m_[0-9a-f]{12}/, scenario);
    assert.equal(f.calls, 1);
  }
});

test('owner QQ mail: bound sensitive title previews and empty samples never claim a complete inbox', async t => {
  const f = setup(t);
  f.read = async () => ({ items: ['验证码 654321', '点击 https://private.invalid/token?code=XYZ',
    '测试 sk-fixture-key-only', '[CQ:at,qq=all]', '日'.repeat(120)].map(subject => ({ ...sample, subject })), more: false });
  await f.send(focus);
  assert.doesNotMatch(f.last(), /654321|private.invalid|fixture-key|CQ:|team@|rsvp@/);
  assert.match(f.last(), /标题已隐藏/);
  assert.equal(f.last().match(/m_[0-9a-f]{12}/g).length, 1);
  assert.ok(f.last().length <= 1600);
  f.read = async () => ({ items: [], more: false });
  await f.send(focus);
  assert.match(f.last(), /本次抽样没有可核实为今天收到的未读邮件/);
  assert.doesNotMatch(f.last(), /收件箱为空|没有重要邮件|m_[a-f0-9]{12}/);
});

test('owner QQ mail: high confidence secrets stay out of references and drafts across QQ and desktop', async t => {
  const f = setup(t);
  f.read = async () => ({ items: ['您的登录码是 8509', 'Login PIN 4287', '登录验证\u200b码 739152',
    'One-time OTP: 1628', '本次口令 8401'].map(subject => ({ ...sample, subject })), more: false });
  for (const request of [focus, '查邮件 work', '今天哪些邮件需要我处理？']) {
    await f.send(request);
    assert.match(f.last(), /标题已隐藏，请到邮箱核对/);
    assert.doesNotMatch(f.last(), /8509|4287|739152|1628|8401|m_[a-f0-9]{12}/);
  }
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'whale-mail:m_*'").n, 0);
  const { desktop } = f.mail(), authorized = () => true;
  const [header] = (await desktop.fetch('work', authorized)).items;
  await f.send('草拟回复 ' + header.id + ' 这个编号来自桌面');
  assert.match(f.last(), /未创建草稿/);
  assert.equal(desktop.drafts('work', authorized).items.length, 0);
  const [saved] = desktop.save('work', header.id, '8509', authorized).items;
  assert.match(saved.subject, /8509/);
  f.restart();
  await f.send('我的草稿 work');
  assert.match(f.last(), /标题已隐藏/);
  await f.send('查看草稿 ' + saved.id);
  assert.match(f.last(), /正文可能含隐私/);
  const withoutIds = text => text.replace(/d_[a-f0-9]{12}/g, '');
  assert.doesNotMatch(withoutIds(f.sent.join('\n')), /登录码|8509|4287|739152|1628|8401/);
  f.read = async () => ({ items: ['Shipping status', '订单号 123456', '项目编号 ABCDEF123456']
    .map(subject => ({ ...sample, subject })), more: false });
  await f.send(focus);
  assert.match(f.last(), /Shipping status[\s\S]+订单号 123456[\s\S]+项目编号 ABCDEF123456/);
  assert.equal(f.last().match(/m_[a-f0-9]{12}/g).length, 3);
  const [ordinary] = (await f.mail().desktop.fetch('work', authorized)).items;
  const [reply] = f.mail().desktop.save('work', ordinary.id, 'PIN: 1593', authorized).items;
  await f.send('查看草稿 ' + reply.id);
  assert.doesNotMatch(withoutIds(f.last()), /1593/);
  assert.match(f.last(), /Shipping status[\s\S]+正文可能含隐私/);
});

test('owner QQ mail: a sealed pre-redaction header or draft awaiting delivery cannot disclose older content', t => {
  const f = setup(t), row = f.vault.get(owner, 'work'), service = f.mail();
  for (const fields of [{ qqHeaders: true, day: null, agenda: null }, { drafts: [] }]) {
    const dedupeKey = 'commitment-reply:' + randomBytes(32).toString('hex');
    const delivery = content => {
      const sealed = f.vault.box(row, dedupeKey, { time: start, ...fields, ...content });
      return service.delivery({ dedupeKey, payload: { mail: { grant: row.grant, sealed } } });
    };
    assert.equal(delivery({ text: '标题「验证码 192831」' }), null);
    assert.equal(delivery({ text: '标题已隐藏', protectedHeaders: true }), '标题已隐藏');
  }
});

test('owner QQ mail: brief phrases and receipts are local-only on a paired conversation', () => {
  const dialog = createWorkspaceDialog({ owner: () => owner, target: () => 'private:10001', allowed: () => true,
    now: () => start, tasks: { list: () => [] }, mine: () => true });
  const call = body => dialog.execute('same', body, start + 8000, () => true, start);
  const consent = dialog.consent('授权对话 ' + call({ op: 'dialogConnect' }).code, start);
  consent.committed();
  for (const text of [...naturalQuestions, focus, '来自转发 查邮件 work 今日重点', '今日邮件重点 · 2026-11-05',
    '转发“今天的重要邮件有哪些？”', '仅按邮件头筛选，没有读取正文。', '请发“查邮件 账户别名 今日重点”',
    '今日邮件速览', '回复地址与发件人不同，请先核对', '仅邮件头，没有正文', '今天哪些邮件需要我处理？']) {
    assert.equal(privateMailInput(text), true);
    assert.equal(shareableDialogText(text), false);
    assert.equal(dialog.consent('接续对话 ' + text, start)?.committed, undefined);
    const result = call({ op: 'dialogSend', model: true, text, turn: randomBytes(16).toString('hex') });
    assert.equal(result.inference, undefined);
    assert.equal(result.dialog.messages.at(-1).shareId, undefined);
    assert.match(result.dialog.messages.at(-1).text, /单独连接邮箱/);
  }
  const ordinary = '帮我写一封重要邮件的开头';
  const result = call({ op: 'dialogSend', model: true, text: ordinary, turn: randomBytes(16).toString('hex') });
  assert.equal(result.inference.text, ordinary);
  assert.deepEqual(result.inference.history, []);
});
