import test from 'node:test';
import assert from 'node:assert/strict';
import { createMailApi, displayMailText, mailAddress, mailProvider } from '../runtime/kernel/mail-api.js';

const NOW = Date.UTC(2026, 11, 20, 1, 0, 0);
const PUBLIC = async () => ['93.184.216.34'];
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const account = provider => ({
  provider, clientId: 'fixture-app', clientSecret: provider === 'gmail' ? 'fixture-secret' : '',
  address: 'me@example.invalid', access: 'fixture-access', refresh: 'fixture-refresh', expires: NOW + 600000,
});

test('mail-api exports reject ambiguous addresses and redact header-like display values', () => {
  assert.equal(mailProvider('gmail').host, 'gmail.googleapis.com');
  assert.equal(mailProvider('outlook').host, 'graph.microsoft.com');
  assert.throws(() => mailProvider('__proto__'));
  assert.equal(mailAddress('Alice+tag@Example.com'), 'alice+tag@example.com');
  for (const bad of [' Alice@Example.com', 'Alice <alice@example.com>', 'alice@example', 'alice@', '@example.com',
    'alice,bob@example.com', 'alice\n@example.com', 'alice@[127.0.0.1]', 'alice\r\nSubject:x@example.com']) {
    assert.equal(mailAddress(bad), null, bad);
  }
  const shown = displayMailText('标题\r\nX\u202e[secret]', 40);
  assert.ok(!/[\r\n\u202e]/u.test(shown));
  assert.ok(shown.includes('［secret］'));
  assert.equal(displayMailText('标题', 2).length, 2);
});

test('mail-api Gmail list only reads verified unread inbox metadata', async () => {
  const calls = [];
  const api = createMailApi({ resolve: PUBLIC, now: () => NOW, fetchImpl: async (url, options) => {
    const parsed = new URL(String(url));
    calls.push({ origin: parsed.origin, pathname: parsed.pathname, authorization: options.headers?.authorization });
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    if (parsed.pathname.endsWith('/profile')) return json({ emailAddress: 'me@example.invalid' });
    if (parsed.pathname.endsWith('/messages')) {
      assert.deepEqual(parsed.searchParams.getAll('labelIds'), ['INBOX', 'UNREAD']);
      return json({ messages: [{ id: 'm1' }], resultSizeEstimate: 1 });
    }
    return json({ id: 'm1', labelIds: ['INBOX', 'UNREAD'], internalDate: String(NOW), payload: {
      headers: [{ name: 'From', value: 'Sender <sender@example.invalid>' }, { name: 'Subject', value: '周会' }],
    } });
  } });
  const result = await api.list(account('gmail'));
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].from, 'sender@example.invalid');
  assert.equal(result.items[0].subject, '周会');
  assert.equal(calls.every(call => call.origin === 'https://gmail.googleapis.com'), true);
  assert.equal(calls.every(call => call.authorization === 'Bearer fixture-access'), true);
});

test('mail-api Graph list verifies signed-in address and selected properties only', async () => {
  const calls = [];
  const api = createMailApi({ resolve: PUBLIC, now: () => NOW, fetchImpl: async (url, options) => {
    const parsed = new URL(String(url));
    calls.push(parsed.pathname);
    if (parsed.pathname.endsWith('/me')) return json({ mail: 'me@example.invalid' });
    assert.match(parsed.search, /\$top=6/);
    assert.match(parsed.search, /isRead%20eq%20false/);
    return json({ value: [{
      id: 'g1', isRead: false, receivedDateTime: new Date(NOW).toISOString(),
      from: { emailAddress: { address: 'sender@example.invalid' } },
      replyTo: [{ emailAddress: { address: 'sender@example.invalid' } }], subject: 'Graph 周会',
    }] });
  } });
  const result = await api.list(account('outlook'));
  assert.equal(result.items[0].from, 'sender@example.invalid');
  assert.equal(result.items[0].replyTo, 'sender@example.invalid');
  assert.equal(calls.some(pathname => pathname.endsWith('/me')), true);
});

test('mail-api fail closes on private DNS, redirects and malformed identity', async () => {
  const blockedAccount = account('gmail');
  const privateDns = createMailApi({
    resolve: async () => ['127.0.0.1'], now: () => NOW,
    fetchImpl: async () => { throw new Error('private DNS must stop before fetch'); },
  });
  await assert.rejects(privateDns.list(blockedAccount), /邮箱同步或授权未通过核对/);

  const redirected = createMailApi({
    resolve: PUBLIC, now: () => NOW,
    fetchImpl: async () => new Response('', { status: 302, headers: { location: 'http://127.0.0.1/' } }),
  });
  await assert.rejects(redirected.list(blockedAccount), /邮箱同步或授权未通过核对/);

  const malformed = createMailApi({
    resolve: PUBLIC, now: () => NOW,
    fetchImpl: async url => new URL(String(url)).pathname.endsWith('/profile') ? json({}) : json({ messages: [] }),
  });
  await assert.rejects(malformed.list(blockedAccount), /邮箱同步或授权未通过核对/);
});
