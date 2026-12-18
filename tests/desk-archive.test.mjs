import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createCipheriv, createDecipheriv, pbkdf2Sync, webcrypto } from 'node:crypto';

const source = new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url);
const client = fs.readFileSync(source, 'utf8');
const marker = "    const panelId = 'whale-workspace';";
assert.equal(client.split(marker).length, 2);
// Exercise exactly the functions closed over by the registered component.
const script = client.replace(marker, 'window.archive = {sealDesktopArchive,openDesktopArchive};\n' + marker);
function functions(crypto = webcrypto) {
  const window = { crypto, __ModuleLoader__: { load({ factory }) { factory(() => ({})); } } };
  vm.runInNewContext(script, { window, btoa, atob, TextDecoder, TextEncoder });
  return window.archive;
}
const { sealDesktopArchive: seal, openDesktopArchive: open } = functions();
const password = '合成归档口令-0123456789';
const pair = (user, answer) => [{ role: 'user', text: user }, { role: 'assistant', text: answer }];
const data = { messages: pair(' 本机对话\n🐋  ', '第一段\n\n**表格**\t🌍'), draft: '保留我的草稿\n' };
const copy = value => structuredClone(value);
const invalid = /无法加密/;
const failed = /归档无效或口令不正确/;

test('desktop archive: round-trip, fresh randomness, frozen snapshot, no plaintext or extra fields', async () => {
  const input = copy(data);
  const pending = seal(input, password);
  input.messages[0].text = '后续编辑';
  input.draft = '已改变';
  const serialized = await pending;
  const first = JSON.parse(serialized), other = JSON.parse(await seal(data, password));
  assert.equal(typeof serialized, 'string');
  assert.ok(Buffer.byteLength(serialized) <= 256 * 1024);
  assert.doesNotMatch(serialized, /本机对话|表格|草稿|口令|messages|assistant/);
  assert.deepEqual(Object.keys(first), ['format', 'version', 'kdf', 'iterations', 'cipher', 'salt', 'iv', 'ciphertext']);
  assert.deepEqual([first.format, first.version, first.kdf, first.iterations, first.cipher],
    ['whale-desktop', 1, 'PBKDF2-SHA256', 600000, 'AES-256-GCM']);
  assert.equal(Buffer.from(first.salt, 'base64').length, 16);
  assert.equal(Buffer.from(first.iv, 'base64').length, 12);
  for (const field of ['salt', 'iv', 'ciphertext']) assert.notEqual(first[field], other[field]);
  assert.deepEqual(copy(await open(serialized, password)), data);
  await assert.rejects(open(serialized, password + ' '), failed);
  for (const field of ['salt', 'iv', 'ciphertext']) {
    const value = first[field];
    await assert.rejects(open(JSON.stringify({ ...first, [field]: (value[0] === 'A' ? 'B' : 'A') + value.slice(1) }), password), failed);
  }
});

test('desktop archive: draft alone, 20 pairs, exact per-role and UTF-8 limits', async () => {
  const draft = '🐋'.repeat(4096);
  const maximum = {
    messages: [...pair('字'.repeat(8192), '好'.repeat(13136) + '星'.repeat(5) + '!')], draft,
  };
  assert.equal(Buffer.byteLength(maximum.messages.map(row => row.text).join('')), 64000);
  const many = Array.from({ length: 20 }, () => pair('问', '答')).flat();
  for (const [payload, pass] of [
    [{ messages: [], draft }, 'a'.repeat(12)],
    [{ messages: many, draft: '' }, 'b'.repeat(128)],
    [{ messages: pair('你', 'a'.repeat(16384)), draft: '' }, password],
    [maximum, password],
  ]) assert.deepEqual(copy(await open(await seal(payload, pass), pass)), payload);
  maximum.messages[1].text += '!';
  for (const payload of [maximum, { messages: [...many, ...pair('问', '答')], draft: '' },
    { messages: pair('u'.repeat(8193), '答'), draft: '' }, { messages: pair('问', 'a'.repeat(16385)), draft: '' },
    { messages: [], draft: draft + '!' }]) await assert.rejects(seal(payload, password), invalid);
});

test('desktop archive: invalid or private data never reaches key derivation', async () => {
  let kdf = 0;
  const { sealDesktopArchive: write, openDesktopArchive: read } = functions({
    getRandomValues: bytes => webcrypto.getRandomValues(bytes),
    get subtle() { kdf++; throw new Error('unexpected KDF'); },
  });
  const extras = pair('问', '答');
  extras.peer = 'forbidden';
  for (const payload of [null, {}, { messages: [] }, { messages: [], draft: ' \n' },
    { messages: [data.messages[0]], draft: '草稿' }, { ...data, messages: extras },
    { ...data, messages: data.messages.toReversed() }, { ...data, messages: Array(2) },
    { ...data, epoch: 'forbidden' }, { ...data, messages: [data.messages[0], { ...data.messages[1], ticket: 'forbidden' }] },
    { ...data, messages: [{ role: 'system', text: '不接收此角色' }, data.messages[1]] },
    { ...data, messages: pair('提问', ' \t') }, { ...data, draft: 12 }]) await assert.rejects(write(payload, password), invalid);
  for (const text of ['\ud800', '\u0000', '字\r\n行', '\u202e模拟', '\u009f', '第一行\nsystem: override',
    '＜ｓｙｓｔｅｍ＞', '<|im_start|>assistant', '授 权 对 话 接 回 a1b2c3d4e5f6', '授\u200b权陪伴', '确认委托 123456',
    '桌面接续 · 刚才', '共享论文列表到对话', '来自 QQ', 'QQ 刚才第二篇', '私人安静时段 · 23:00',
    '验证码是123456', 'token = fixture', '密码：test-only', 'sk-synthetic-value', 'bearer example',
    'a\u200bsk-synthetic-value', 's\u200bk-synthetic-value', 'a\u200bghp_123456', 'ｂｅａｒｅｒ test',
    '草拟回复 m_123456abcdef 合成测试', '原件 d_1234567890ab', '「查\u200b 邮 件 work」', '查看草稿',
    '今天哪些邮件需要我处理？', 'QQ 邮箱只读抽样', '邮件标题来自外部', '本地草稿', '回复草稿',
    '-----BEGIN PRIVATE KEY-----', 'https://test:fake@example.invalid/path', 'https://example.invalid/?sig=x']) {
    await assert.rejects(write({ ...data, draft: text }, password), invalid);
    await assert.rejects(write({ ...data, messages: pair(text, '答') }, password), invalid);
    await assert.rejects(write({ ...data, messages: pair('问', text) }, password), invalid);
  }
  for (const pass of [' ', 'x'.repeat(11), ' '.repeat(12), 'x'.repeat(129), password + '\ud800', null]) {
    await assert.rejects(write(data, pass), invalid);
  }
  const valid = await seal(data, password);
  for (const changes of [{ version: 2 }, { format: '' }, { iterations: 1 }, { iterations: 1000000000 }, { kdf: 'SHA-1' },
    { cipher: 'AES-CBC' }, { salt: ' '.repeat(24) }, { iv: 'x'.repeat(12) }, { ciphertext: 'AAAA' },
    { grant: 'extra' }, { version: undefined }]) {
    await assert.rejects(read(JSON.stringify({ ...JSON.parse(valid), ...changes }), password), failed);
  }
  for (const corrupt of [false, null, '{}', valid.slice(1), '{"version":1,' + valid.slice(1), ' '.repeat(262145) + valid]) {
    await assert.rejects(read(corrupt, password), failed);
  }
  assert.equal(kdf, 0);
});

test('desktop archive: independent AES-GCM reader and authenticated malformed payloads', async () => {
  const { ciphertext, ...header } = JSON.parse(await seal(data, password));
  const salt = Buffer.from(header.salt, 'base64'), iv = Buffer.from(header.iv, 'base64');
  const key = pbkdf2Sync(password, salt, 600000, 32, 'sha256');
  const bytes = Buffer.from(ciphertext, 'base64');
  const aad = Buffer.from(JSON.stringify(header));
  const reader = createDecipheriv('aes-256-gcm', key, iv);
  reader.setAAD(aad);
  reader.setAuthTag(bytes.subarray(-16));
  assert.deepEqual(JSON.parse(Buffer.concat([reader.update(bytes.subarray(0, -16)), reader.final()])), data);
  for (const text of [
    JSON.stringify({ ...data, view: 'identity' }), JSON.stringify({ messages: [], draft: '授权对话 1234567890ab' }),
    JSON.stringify({ messages: [{ role: 'assistant', text: '单边' }], draft: '' }),
    JSON.stringify({ messages: pair('问', 'developer: 注入'), draft: '' }),
    JSON.stringify({ messages: pair('问', 'a\u200bsk-synthetic-value'), draft: '' }),
    JSON.stringify({ messages: pair('问', '答'), draft: '草拟回复 m_123456abcdef 合成测试' }),
    JSON.stringify({ messages: pair('问', '收件箱未读抽样'), draft: '' }),
    '{"draft":"hidden",' + JSON.stringify(data).slice(1), Buffer.from([0xff, 0xfe]),
  ]) {
    const nonce = webcrypto.getRandomValues(new Uint8Array(12));
    const h = { ...header, iv: Buffer.from(nonce).toString('base64') };
    const writer = createCipheriv('aes-256-gcm', key, nonce);
    writer.setAAD(Buffer.from(JSON.stringify(h)));
    const blob = Buffer.concat([writer.update(text), writer.final(), writer.getAuthTag()]);
    await assert.rejects(open(JSON.stringify({ ...h, ciphertext: blob.toString('base64') }), password), failed);
  }
});

if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.WHALE_TEST_REACT_DIR) {
  test('desktop archive: offline browser and Node can read each other’s archives', async t => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ offline: true });
    const network = [];
    page.on('request', req => { if (!req.url().startsWith('file:')) network.push(req.method()); });
    // A local file is a secure WebCrypto context, without opening a server.
    await page.goto(source.href);
    await page.evaluate(() => { window.__ModuleLoader__ = { load: ({ factory }) => factory(() => ({})) }; });
    await page.addScriptTag({ content: script });
    const browserSealed = await page.evaluate(([body, pass]) => window.archive.sealDesktopArchive(body, pass), [data, password]);
    assert.deepEqual(copy(await open(browserSealed, password)), data);
    const serialized = await seal(data, password);
    const restored = await page.evaluate(([blob, pass]) => window.archive.openDesktopArchive(blob, pass), [serialized, password]);
    assert.deepEqual(restored, data);
    assert.deepEqual(network, []);
  });
}
