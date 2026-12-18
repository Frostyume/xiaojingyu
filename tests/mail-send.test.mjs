import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createMailSend, previewMailDraft, sendApprovedMail, reconcileMailSend, acknowledgeMailUncertain,
  DEFAULT_MAIL_SEND, MAIL_SEND_CODES,
} from '../runtime/kernel/mail-send.js';

function transportMock(initial = {}) {
  const state = { mode: 'success', ...initial };
  const calls = [];
  const lookups = [];
  const sent = new Map();
  let seq = 0;
  return {
    calls,
    lookups,
    sent,
    set(mode) { state.mode = mode; },
    async sendMail(input) {
      calls.push(input);
      if (state.mode === 'timeout') return new Promise(() => {});
      if (state.mode === 'network') throw new Error('socket reset');
      if (state.mode === 'reject') return { ok: false, code: 'auth', message: 'SMTP 454 authentication failed' };
      const messageId = 'msg-' + (++seq);
      sent.set(input.dedupeKey, { messageId, input });
      return { ok: true, messageId };
    },
    async lookupMessage(input) {
      lookups.push(input);
      if (state.mode === 'lookup-sent') return { ok: true, found: true, messageId: sent.get(input.dedupeKey)?.messageId ?? 'msg-lookup' };
      if (state.mode === 'lookup-pending') return { ok: true, state: 'uncertain' };
      if (state.mode === 'lookup-hang') return new Promise(() => {});
      if (state.mode === 'lookup-error') throw new Error('lookup unavailable');
      return { ok: true, found: false };
    },
  };
}

function serviceFixture(t, config = {}, options = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-send-test-'));
  const ledgerDbPath = options.ledgerDbPath ?? path.join(base, 'mail-send.sqlite');
  const transport = options.transport ?? transportMock();
  let clock = options.now ?? Date.UTC(2026, 11, 20, 1, 0, 0);
  const service = createMailSend({
    enabled: true, allowlist: ['@example.com'], dailyLimit: 10, sendTimeoutMs: 30, timeZone: 'Asia/Shanghai', ...config,
  }, { ledgerDbPath, transport, now: () => clock, ...options, ...(options.db ? { db: options.db } : {}) });
  t.after(() => {
    try { service.close(); } catch { /* ignore */ }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { service, base, ledgerDbPath, transport, setNow(v) { clock = v; }, advance(ms) { clock += ms; } };
}

function draft(overrides = {}) {
  return {
    to: ['alice@example.com'],
    subject: '周报确认',
    text: '请核对本周进度。\n如需补充请直接回复。',
    dedupeKey: 'draft-1',
    ...overrides,
  };
}

test('默认关闭、空白名单门禁与 DEFAULT_MAIL_SEND 契约', async t => {
  assert.deepEqual(DEFAULT_MAIL_SEND, {
    enabled: false,
    allowlist: [],
    dailyLimit: 10,
    maxSubjectChars: 160,
    maxBodyChars: 4000,
    maxRecipients: 5,
    timeZone: 'Asia/Shanghai',
  });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-send-gate-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const ledgerDbPath = path.join(base, 'ledger.sqlite');
  let sendCalls = 0;
  const transport = {
    async sendMail() { sendCalls++; return { ok: true, messageId: 'no' }; },
    async lookupMessage() { sendCalls++; return { ok: true, found: true }; },
  };
  const input = draft();

  const disabled = createMailSend({ allowlist: ['@example.com'] }, { ledgerDbPath, transport });
  assert.equal(disabled.previewMailDraft(input).code, MAIL_SEND_CODES.disabled);
  assert.equal((await disabled.sendApprovedMail({ draft: input, expectedRevision: 'x' })).code, MAIL_SEND_CODES.disabled);
  assert.equal((await disabled.reconcileMailSend('draft-1')).code, MAIL_SEND_CODES.disabled);
  assert.equal((await disabled.acknowledgeMailUncertain('draft-1')).code, MAIL_SEND_CODES.disabled);
  disabled.close();

  const unconfigured = createMailSend({ enabled: true }, { ledgerDbPath, transport });
  assert.equal(unconfigured.previewMailDraft(input).code, MAIL_SEND_CODES.unconfigured);
  assert.equal((await unconfigured.sendApprovedMail({ draft: input, expectedRevision: 'x' })).code, MAIL_SEND_CODES.unconfigured);
  assert.equal((await unconfigured.reconcileMailSend('draft-1')).code, MAIL_SEND_CODES.unconfigured);
  unconfigured.close();

  const invalidOnly = createMailSend({ enabled: true, allowlist: ['not-an-email', '', {}, { domain: '@@bad' }] }, { ledgerDbPath, transport });
  assert.equal(invalidOnly.previewMailDraft(input).code, MAIL_SEND_CODES.unconfigured);
  assert.equal((await invalidOnly.sendApprovedMail({ draft: input, expectedRevision: 'x' })).code, MAIL_SEND_CODES.unconfigured);
  invalidOnly.close();

  assert.equal(previewMailDraft(input).code, MAIL_SEND_CODES.disabled);
  assert.equal((await sendApprovedMail({ draft: input, expectedRevision: 'x' })).code, MAIL_SEND_CODES.disabled);
  assert.equal((await reconcileMailSend('draft-1')).code, MAIL_SEND_CODES.disabled);
  assert.equal(sendCalls, 0);
  assert.equal(fs.existsSync(ledgerDbPath), false);
});

test('精确/域名白名单、大小写、收件人数组与草稿注入/附件/HTML/头注入拦截', t => {
  const fixture = serviceFixture(t, { allowlist: ['@Example.com', 'carol@example.net'] });
  const { service, transport } = fixture;
  const domain = service.previewMailDraft(draft({
    to: [' Alice@Example.com ', 'BOB@EXAMPLE.COM'],
    dedupeKey: 'allow-domain',
  }));
  assert.equal(domain.ok, true);
  assert.deepEqual(domain.preview.to, ['alice@example.com', 'bob@example.com']);
  assert.match(domain.preview.revision, /^[a-f0-9]{64}$/);

  const exact = service.previewMailDraft(draft({ to: ['carol@example.net'], dedupeKey: 'allow-exact' }));
  assert.equal(exact.ok, true);
  const blocked = service.previewMailDraft(draft({ to: ['dave@evil.example'], dedupeKey: 'block-1' }));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, MAIL_SEND_CODES.blocked);
  assert.deepEqual(blocked.blocked, ['dave@evil.example']);

  const mixed = service.previewMailDraft(draft({ to: ['alice@example.com', 'dave@evil.example', 'erin@evil.example'], dedupeKey: 'block-2' }));
  assert.equal(mixed.code, MAIL_SEND_CODES.blocked);
  assert.deepEqual(mixed.blocked, ['dave@evil.example', 'erin@evil.example']);

  assert.equal(service.previewMailDraft(draft({ to: [] })).code, MAIL_SEND_CODES.invalid);
  assert.equal(service.previewMailDraft(draft({ to: Array.from({ length: 6 }, (_, i) => `u${i}@example.com`) })).code, MAIL_SEND_CODES.invalid);
  assert.equal(service.previewMailDraft(draft({ to: 'alice@example.com,bob@example.com' })).code, MAIL_SEND_CODES.invalid);
  assert.equal(service.previewMailDraft(draft({ to: 'Alice <alice@example.com>' })).code, MAIL_SEND_CODES.invalid);
  assert.equal(service.previewMailDraft(draft({ subject: '主题\r\nX-Bcc: evil@example.com' })).code, MAIL_SEND_CODES.injection);
  assert.equal(service.previewMailDraft(draft({ subject: '主题\u202e伪装' })).code, MAIL_SEND_CODES.injection);
  assert.equal(service.previewMailDraft(draft({ text: '正文\nBcc: evil@example.com' })).code, MAIL_SEND_CODES.injection);
  assert.equal(service.previewMailDraft(draft({ text: '正文\r\nX-Header: injected' })).code, MAIL_SEND_CODES.injection);
  assert.equal(service.previewMailDraft(draft({ text: '<b>HTML</b> 正文' })).code, MAIL_SEND_CODES.injection);
  assert.equal(service.previewMailDraft(draft({ text: '见附件 file:///C:/Temp/report.pdf' })).code, MAIL_SEND_CODES.injection);
  assert.equal(service.previewMailDraft(draft({ text: 'multipart/alternative; boundary=x' })).code, MAIL_SEND_CODES.injection);
  assert.equal(service.previewMailDraft({ ...draft(), attachments: ['/tmp/x'] }).code, MAIL_SEND_CODES.invalid);
  assert.equal(service.previewMailDraft({ ...draft(), html: '<b>x</b>' }).code, MAIL_SEND_CODES.invalid);
  assert.equal(service.previewMailDraft(draft({ subject: '超'.repeat(161) })).code, MAIL_SEND_CODES.invalid);
  assert.equal(service.previewMailDraft(draft({ text: '长'.repeat(4001) })).code, MAIL_SEND_CODES.invalid);
  assert.equal(service.previewMailDraft({ ...draft(), dedupeKey: '' }).code, MAIL_SEND_CODES.invalid);

  const long = service.previewMailDraft(draft({ text: '行'.repeat(300), dedupeKey: 'preview-long' }));
  assert.equal(long.ok, true);
  assert.equal(long.preview.charCount, 300);
  assert.ok(Array.from(long.preview.bodyPreview).length <= 240);

  const revisionA = service.previewMailDraft(draft({ dedupeKey: 'rev-lock' }));
  const revisionB = service.previewMailDraft(draft({ text: '正文被改', dedupeKey: 'rev-lock' }));
  assert.equal(revisionA.ok && revisionB.ok, true);
  assert.notEqual(revisionA.preview.revision, revisionB.preview.revision);
  assert.equal(transport.calls.length, 0);
});

test('草稿 revision 锁、正常发信、同 key 幂等重放与篡改/复用拒绝', async t => {
  const fixture = serviceFixture(t);
  const { service, transport } = fixture;
  const preview = service.previewMailDraft(draft());
  assert.equal(preview.ok, true);

  const sent = await service.sendApprovedMail({ draft: draft(), expectedRevision: preview.preview.revision });
  assert.equal(sent.ok, true);
  assert.equal(sent.state, 'sent');
  assert.equal(sent.status, 'sent');
  assert.equal(sent.idempotent, false);
  assert.equal(sent.verified, true);
  assert.equal(sent.messageId, 'msg-1');
  assert.deepEqual(sent.to, ['alice@example.com']);
  assert.equal(transport.calls.length, 1);
  assert.deepEqual(transport.calls[0], {
    to: ['alice@example.com'], subject: '周报确认', text: '请核对本周进度。\n如需补充请直接回复。',
    dedupeKey: 'draft-1', revision: preview.preview.revision,
  });

  const entry = service.readLedgerEntry('draft-1');
  assert.equal(entry.ok, true);
  assert.equal(entry.entry.status, 'sent');
  assert.deepEqual(entry.entry.to, ['alice@example.com']);
  assert.equal(entry.entry.messageId, 'msg-1');

  const callsAfterSend = transport.calls.length;
  const repeat = await service.sendApprovedMail({ draft: draft(), expectedRevision: preview.preview.revision });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.idempotent, true);
  assert.equal(repeat.state, 'sent');
  assert.equal(repeat.messageId, 'msg-1');
  assert.equal(transport.calls.length, callsAfterSend);

  const stale = await service.sendApprovedMail({ draft: draft(), expectedRevision: '0'.repeat(64) });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, MAIL_SEND_CODES.revisionMismatch);
  assert.equal(transport.calls.length, callsAfterSend);

  const tampered = service.previewMailDraft(draft({ text: '确认后被篡改', dedupeKey: 'draft-1' }));
  const reuse = await service.sendApprovedMail({ draft: draft({ text: '确认后被篡改' }), expectedRevision: tampered.preview.revision });
  assert.equal(reuse.ok, false);
  assert.equal(reuse.code, MAIL_SEND_CODES.dedupeConflict);
  assert.equal(transport.calls.length, callsAfterSend);

  const noTransport = createMailSend({ enabled: true, allowlist: ['@example.com'], sendTimeoutMs: 30 }, { transport: null });
  const missingPreview = noTransport.previewMailDraft(draft({ dedupeKey: 'missing-transport' }));
  const rejected = await noTransport.sendApprovedMail({
    draft: draft({ dedupeKey: 'missing-transport' }), expectedRevision: missingPreview.preview.revision,
  });
  assert.equal(rejected.code, MAIL_SEND_CODES.transportUnconfigured);
  noTransport.close();
});

test('transport 超时/异常进入 uncertain 并锁定；reconcile 只读恢复，不自动重发', async t => {
  const fixture = serviceFixture(t, {}, { transport: transportMock({ mode: 'timeout' }) });
  const { service, transport } = fixture;
  const preview = service.previewMailDraft(draft({ dedupeKey: 'timeout-1' }));
  const first = await service.sendApprovedMail({ draft: draft({ dedupeKey: 'timeout-1' }), expectedRevision: preview.preview.revision });
  assert.equal(first.ok, false);
  assert.equal(first.uncertain, true);
  assert.equal(first.code, MAIL_SEND_CODES.uncertain);
  assert.equal(first.reason, 'transport-timeout');
  assert.equal(first.state, 'uncertain');
  assert.equal(transport.calls.length, 1);

  const callsBeforeRetry = transport.calls.length;
  const second = await service.sendApprovedMail({ draft: draft({ dedupeKey: 'timeout-1' }), expectedRevision: preview.preview.revision });
  assert.equal(second.ok, false);
  assert.equal(second.uncertain, true);
  assert.equal(second.code, MAIL_SEND_CODES.uncertainLocked);
  assert.equal(second.state, 'uncertain');
  assert.equal(transport.calls.length, callsBeforeRetry);

  transport.set('lookup-sent');
  const reconciled = await service.reconcileMailSend('timeout-1');
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.state, 'sent');
  assert.ok(reconciled.messageId);
  assert.equal(transport.calls.length, callsBeforeRetry);
  assert.equal(transport.lookups.length, 1);
  assert.equal(service.readLedgerEntry('timeout-1').entry.status, 'sent');

  const afterReconcile = transport.calls.length;
  const replay = await service.sendApprovedMail({ draft: draft({ dedupeKey: 'timeout-1' }), expectedRevision: preview.preview.revision });
  assert.equal(replay.ok, true);
  assert.equal(replay.idempotent, true);
  assert.equal(transport.calls.length, afterReconcile);
});

test('回读未找到可经 reconcile 解锁为 failed 后重试；网络异常与无 lookup 也可人工解锁', async t => {
  const fixture = serviceFixture(t, {}, { transport: transportMock({ mode: 'network' }) });
  const { service, transport } = fixture;
  const preview = service.previewMailDraft(draft({ dedupeKey: 'network-1' }));
  const first = await service.sendApprovedMail({ draft: draft({ dedupeKey: 'network-1' }), expectedRevision: preview.preview.revision });
  assert.equal(first.uncertain, true);
  assert.equal(first.reason, 'transport-error');
  assert.equal(service.readLedgerEntry('network-1').entry.status, 'uncertain');

  transport.set('lookup-not-found');
  const locked = await service.reconcileMailSend('network-1');
  assert.equal(locked.ok, true);
  assert.equal(locked.reconciled, true);
  assert.equal(locked.state, 'failed');
  assert.equal(locked.applied, false);
  assert.equal(service.readLedgerEntry('network-1').entry.status, 'failed');
  assert.equal(transport.calls.length, 1);

  transport.set('success');
  const retried = await service.sendApprovedMail({ draft: draft({ dedupeKey: 'network-1' }), expectedRevision: preview.preview.revision });
  assert.equal(retried.ok, true);
  assert.equal(retried.idempotent, false);
  assert.equal(retried.messageId, 'msg-1');
  assert.equal(transport.calls.length, 2);

  const manualTransport = {
    calls: [],
    mode: 'timeout',
    async sendMail(input) {
      this.calls.push(input);
      if (this.mode === 'timeout') return new Promise(() => {});
      return { ok: true, messageId: 'msg-manual-' + this.calls.length };
    },
  };
  const manualFixture = serviceFixture(t, {}, { transport: manualTransport });
  const manualPreview = manualFixture.service.previewMailDraft(draft({ dedupeKey: 'manual-1' }));
  const manualFirst = await manualFixture.service.sendApprovedMail({
    draft: draft({ dedupeKey: 'manual-1' }), expectedRevision: manualPreview.preview.revision,
  });
  assert.equal(manualFirst.uncertain, true);
  const noLookup = await manualFixture.service.reconcileMailSend('manual-1');
  assert.equal(noLookup.ok, false);
  assert.equal(noLookup.code, MAIL_SEND_CODES.uncertainLocked);
  assert.equal(manualTransport.calls.length, 1);
  const ack = await manualFixture.service.acknowledgeMailUncertain('manual-1', { decision: 'not-sent', note: '已人工核对未发出' });
  assert.equal(ack.ok, true);
  assert.equal(ack.acknowledged, true);
  assert.equal(ack.state, 'failed');
  assert.equal(manualFixture.service.readLedgerEntry('manual-1').entry.status, 'failed');
  manualTransport.mode = 'success';
  const afterAck = await manualFixture.service.sendApprovedMail({
    draft: draft({ dedupeKey: 'manual-1' }), expectedRevision: manualPreview.preview.revision,
  });
  assert.equal(afterAck.ok, true);
  assert.equal(afterAck.state, 'sent');
  assert.equal(manualTransport.calls.length, 2);
});

test('确定性 transport 拒绝记为 failed，不伪装 uncertain', async t => {
  const fixture = serviceFixture(t, {}, { transport: transportMock({ mode: 'reject' }) });
  const { service, transport } = fixture;
  const preview = service.previewMailDraft(draft({ dedupeKey: 'reject-1' }));
  const rejected = await service.sendApprovedMail({ draft: draft({ dedupeKey: 'reject-1' }), expectedRevision: preview.preview.revision });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.uncertain, undefined);
  assert.equal(rejected.code, 'auth');
  assert.equal(rejected.state, 'failed');
  assert.equal(service.readLedgerEntry('reject-1').entry.status, 'failed');
  assert.equal(transport.calls.length, 1);
});

test('每日发送上限拦截、幂等重放不占额与跨日恢复', async t => {
  const fixture = serviceFixture(t, { dailyLimit: 2 });
  const { service, transport, advance } = fixture;
  const input = n => draft({ to: [`user${n}@example.com`], dedupeKey: 'quota-' + n });
  const p1 = service.previewMailDraft(input(1));
  const p2 = service.previewMailDraft(input(2));
  const p3 = service.previewMailDraft(input(3));
  assert.equal((await service.sendApprovedMail({ draft: input(1), expectedRevision: p1.preview.revision })).ok, true);
  assert.equal((await service.sendApprovedMail({ draft: input(2), expectedRevision: p2.preview.revision })).ok, true);
  assert.equal(transport.calls.length, 2);

  const rejected = await service.sendApprovedMail({ draft: input(3), expectedRevision: p3.preview.revision });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, MAIL_SEND_CODES.dailyLimit);
  assert.equal(rejected.state, 'rejected');
  assert.equal(rejected.dailyLimit, 2);
  assert.equal(rejected.dailyUsed, 2);
  assert.equal(rejected.remaining, 0);
  assert.equal(transport.calls.length, 2);
  assert.equal(service.readLedgerEntry('quota-3').code, MAIL_SEND_CODES.notFound);

  const callsBefore = transport.calls.length;
  const replay = await service.sendApprovedMail({ draft: input(1), expectedRevision: p1.preview.revision });
  assert.equal(replay.ok, true);
  assert.equal(replay.idempotent, true);
  assert.equal(transport.calls.length, callsBefore);

  advance(24 * 60 * 60 * 1000);
  const nextDay = await service.sendApprovedMail({ draft: input(3), expectedRevision: p3.preview.revision });
  assert.equal(nextDay.ok, true);
  assert.equal(nextDay.state, 'sent');
  assert.equal(nextDay.daily.used, 1);
  assert.equal(transport.calls.length, 3);
});

test('专用 db 自管 mail_send_ledger、坏路径降级且跨实例台账幂等', async t => {
  const dedicated = new DatabaseSync(':memory:');
  dedicated.exec('CREATE TABLE keep_me(id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  dedicated.prepare('INSERT INTO keep_me(value) VALUES(?)').run('keep');
  const transport = transportMock();
  const config = { enabled: true, allowlist: ['@example.com'], dailyLimit: 5, sendTimeoutMs: 30 };
  const first = createMailSend(config, { db: dedicated, transport });
  const input = draft({ dedupeKey: 'dedicated-db' });
  const preview = first.previewMailDraft(input);
  const sent = await first.sendApprovedMail({ draft: input, expectedRevision: preview.preview.revision });
  assert.equal(sent.ok, true);
  const kept = dedicated.prepare('SELECT value FROM keep_me').all();
  assert.equal(kept.length, 1);
  assert.equal(kept[0].value, 'keep');
  assert.equal(dedicated.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='mail_send_ledger'").get().n, 1);
  assert.equal(dedicated.prepare("SELECT status FROM mail_send_ledger WHERE dedupe_key='dedicated-db'").get().status, 'sent');
  first.close();
  assert.equal(dedicated.prepare('SELECT 1 AS x').get().x, 1);

  const second = createMailSend(config, { db: dedicated, transport });
  const callsBefore = transport.calls.length;
  const replay = await second.sendApprovedMail({ draft: input, expectedRevision: preview.preview.revision });
  assert.equal(replay.ok, true);
  assert.equal(replay.idempotent, true);
  assert.equal(transport.calls.length, callsBefore);
  second.close();
  dedicated.close();

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-send-badpath-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const bad = createMailSend(config, { transport, ledgerDbPath: base });
  const badPreview = bad.previewMailDraft(draft({ dedupeKey: 'bad-ledger' }));
  const badSend = await bad.sendApprovedMail({ draft: draft({ dedupeKey: 'bad-ledger' }), expectedRevision: badPreview.preview.revision });
  assert.equal(badSend.ok, false);
  assert.equal(badSend.code, MAIL_SEND_CODES.ledgerUnavailable);
  assert.equal(transport.calls.length, 1);
  bad.close();
});
