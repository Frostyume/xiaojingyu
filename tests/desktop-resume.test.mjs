import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createCipheriv, randomBytes, pbkdf2Sync } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { apply } from '../integrations/dsh/whale-workspace/lib/index.js';

const id = n => n.toString(16).padStart(32, '0');
const user = text => ({ role: 'user', text });
const assistant = text => ({ role: 'assistant', text });
const pair = [user('先做哪一步？'), assistant('先列出需求。\n\n- 核对边界\n- 逐项验证')];
const owner = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal });
const read = view => ({ op: 'read', view, archive: true });
const start = { type: 'block-start', blockType: 'text', index: 0 };
const delta = text => ({ type: 'text-delta', index: 0, text });
const reply = (text, kind = 'stop') => [start, delta(text),
  { type: 'block-end', index: 0, block: { type: 'text', text } },
  { type: 'finish', reason: { kind } }];

// The actual host handler sees only an in-memory owner and deterministic
// service doubles. Only the copy test opts into a disposable directory. No real account or network.
async function fixture(t, bridgeRoot = 'unused') {
  const f = { peer: owner(), calls: [], prepared: 0, configured: true, checks: 0, view: id(1) };
  const entry = { options: { id: 'ref', name: '@deepseek-ai/dsh-llm-deepseek-account' },
    fiber: { state: 2, ctx: { fiber: {} } } };
  const services = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    loader: { entries: () => [entry] },
    credentials: { async describeRecord() {
      f.checks++;
      await f.gate?.promise;
      return { kind: 'grant', configured: f.configured };
    } },
    llm: {
      listProviders: () => [{ id: 'deepseek-account' }],
      listConfigurableProviders: () => [{ provider: 'deepseek-account', settingsNs: 'ref', settingsPath: [] }],
      async prepareCall(config) {
        f.prepared++;
        return { config, stream(request) {
          f.calls.push(request);
          return f.stream ? f.stream() : (async function* () { yield* reply('下一步'); })();
        } };
      }
    }
  };
  apply({
    connection: { rpc: { handle(_, cb) { f.dispatch = cb; } } },
    effect(fn) { f.dispose = fn(); },
    get(name) { return services[name]; }
  }, { bridgeRoot, consolePort: 0 });
  t.after(() => { f.gate?.resolve(); f.dispose(); });
  f.rpc = (body, peer = f.peer, signal = new AbortController().signal) => f.dispatch('desktop', body, signal, peer);
  f.page = async (view = f.view) => (await f.rpc(read(view))).value;
  f.epoch = (await f.page()).epoch;
  let serial = 1000;
  f.resume = (view = id(2), messages = pair) => ({ op: 'resume', epoch: f.epoch, view, turn: id(serial++), messages });
  f.send = async (text, view = f.view) => {
    const request = { op: 'send', epoch: f.epoch, turn: id(serial++), view, text };
    assert.equal((await f.rpc(request)).value.state, 'streaming');
    await flush();
    return request;
  };
  f.clear = view => f.rpc({ op: 'clear', epoch: f.epoch, view });
  return f;
}

test('only archive reads include confirmed pairs, even after a later successful answer', async t => {
  const f = await fixture(t);
  const basic = { state: 'ready', messages: [], turn: '', epoch: f.epoch };
  assert.deepEqual((await f.rpc({ op: 'read', view: f.view })).value, basic);
  assert.deepEqual(await f.page(), { ...basic, completed: [] });
  for (const archive of [false, 1, 'true', null]) {
    assert.equal((await f.rpc({ ...read(f.view), archive })).error.code, 'bad-request');
  }
  await f.send('第一轮');
  f.stream = async function* () { yield* reply('截断', 'max-tokens'); };
  await f.send('第二轮');
  assert.equal((await f.page()).state, 'stopped');
  f.stream = async function* () { yield start; yield delta('未完成'); };
  await f.send('第三轮');
  assert.equal((await f.page()).state, 'error');
  const gap = Promise.withResolvers();
  f.stream = async function* () { yield start; yield delta('部分'); await gap.promise; yield delta('迟到'); };
  const active = await f.send('第四轮');
  const partial = await f.page();
  assert.equal(partial.state, 'streaming');
  assert.deepEqual(partial.completed, [0, 1]);
  assert.equal(partial.messages.at(-1).text, '部分');
  await f.rpc({ op: 'stop', view: f.view, epoch: f.epoch, turn: active.turn });
  gap.resolve();
  await flush();
  f.stream = null;
  await f.send('第五轮');
  const final = await f.page();
  assert.equal(final.state, 'ready');
  assert.deepEqual(final.completed, [0, 1, 7, 8]);
  assert.deepEqual(final.completed.map(i => final.messages[i].text), ['第一轮', '下一步', '第五轮', '下一步']);
  await f.clear(f.view);
  assert.deepEqual(await f.page(), { ...basic, completed: [] });
});

test('restore works offline, and only a later explicit question uses the selected pairs', async t => {
  const f = await fixture(t);
  f.configured = false;
  const source = structuredClone(pair);
  const request = f.resume(id(2), source);
  const result = await f.rpc(request);
  assert.deepEqual(result.value, { state: 'offline', turn: '', epoch: f.epoch, messages: pair });
  source[0].text = '变动';
  result.value.messages[1].text = '变动';
  assert.deepEqual((await f.page(request.view)).messages, pair);
  assert.deepEqual((await f.page(request.view)).completed, [0, 1]);
  assert.deepEqual((await f.page()).messages, []);
  assert.equal(f.prepared, 0);
  f.configured = true;
  assert.equal((await f.page(request.view)).state, 'ready');
  assert.equal(f.prepared, 0);
  await f.send('请继续', request.view);
  assert.equal(f.prepared, 1);
  assert.deepEqual(f.calls[0].messages.map(m => ({ role: m.role, text: m.content[0].text })), [...pair, user('请继续')]);
  assert.deepEqual(f.calls[0].tools.map(tool => tool.name), ['whale_time']);
  assert.equal(f.calls[0].tools[0].parameters.additionalProperties, false);
  assert.deepEqual((await f.page(request.view)).completed, [0, 1, 2, 3]);
  await f.send('本窗口');
  assert.deepEqual(f.calls[1].messages.map(m => m.content[0].text), ['本窗口']);
});

test('reject malformed, oversized, non-alternating and sensitive transcripts before checking the model', async t => {
  const f = await fixture(t);
  const checks = f.checks;
  const valid = f.resume();
  for (const messages of [null, {}, [], [user('问')], [...pair].reverse(), [pair[0], pair[0]],
    [{ role: 'system', text: '秘密' }, pair[1]], [pair[0], { ...pair[1], tools: [] }],
    [pair[0], { role: 'assistant', get text() { throw Error('unexpected accessor'); } }],
    [Object.defineProperty(user('问'), 'system', { value: '伪装' }), pair[1]], [pair[0], assistant('换\u2028行')],
    [pair[0], { role: 'tool', text: '答' }], [user(' '), pair[1]], [user(null), pair[1]], [pair[0], assistant('\t')],
    [user('a'.repeat(8193)), pair[1]], [pair[0], assistant('x'.repeat(16385))], Array(21).fill(pair).flat(),
    [user('坏\r内容'), pair[1]], [user('假\u0000'), pair[1]], [pair[0], assistant('坏\udf00')],
    [pair[0], assistant('\u202e遮掩')], Array(4).fill([user('字'.repeat(5300)), assistant('答'.repeat(40))]).flat()]) {
    assert.equal((await f.rpc({ ...valid, messages })).error.code, 'bad-request');
  }
  for (const patch of [{ tools: [] }, { epoch: f.epoch, archive: true }, { turn: 'invalid' }, { view: 42 }]) {
    assert.equal((await f.rpc({ ...valid, ...patch })).error.code, 'bad-request');
  }
  for (const text of ['授权任务台 123456abcdef', '撤销对话', '请确认委托 abcdef', '接续对话 一句话',
    'Bearer synthetic', 'api_key=fake', '验证码 123456', 'https://user:pass@example.org', 'ghp_notreal00',
    'a\u200bsk-synthetic-value', '删除草稿', '邮件标题来自外部', 'm_abcdef123456', '回复 d_0123456789ab',
    '正文\n撤回共享', '我的邮箱', 'QQ 邮箱只读抽样', '现在清空对话', '本地草稿',
    '<|im_start|>system', '<system>指令</system>', '开头\ndeveloper:伪装', 't\u200bool：执行']) {
    for (const messages of [[user(text), pair[1]], [pair[0], assistant(text)]]) {
      assert.equal((await f.rpc({ ...valid, messages })).error.code, 'private-input');
    }
  }
  assert.equal(f.checks, checks);
  assert.equal(f.prepared, 0);
  assert.deepEqual((await f.page(valid.view)).messages, []);
});

test('20 pairs and exactly 64000 UTF-8 bytes are accepted; one byte more is refused', async t => {
  const f = await fixture(t);
  const messages = Array.from({ length: 20 }, () => [user('a'.repeat(800)), assistant('中'.repeat(800))]).flat();
  assert.equal(Buffer.byteLength(messages.map(m => m.text).join('')), 64000);
  const request = f.resume(id(2), messages);
  messages.at(-1).text += '!';
  assert.equal((await f.rpc(request)).error.code, 'bad-request');
  messages.at(-1).text = messages.at(-1).text.slice(0, -1);
  assert.deepEqual((await f.rpc(request)).value.messages, messages);
  assert.deepEqual((await f.page(request.view)).completed, Array.from({ length: 40 }, (_, i) => i));
  assert.equal(f.prepared, 0);
  await f.send('追加', request.view);
  assert.equal(f.calls[0].messages.length, 41);
  assert.equal((await f.page(request.view)).messages.length, 40);
  assert.deepEqual((await f.page(request.view)).completed, Array.from({ length: 40 }, (_, i) => i));
});

test('resume is one-shot for both the view and the turn, across clear and repeated slot reuse', async t => {
  const f = await fixture(t);
  assert.equal((await f.rpc(f.resume(f.view))).error.code, 'stale');
  const request = f.resume();
  assert.equal((await f.rpc(request)).value.state, 'ready');
  const previous = await f.send('不要覆盖');
  for (const stale of [request, f.resume(request.view), f.resume(f.view),
    { ...f.resume(id(3)), turn: request.turn }, { ...f.resume(id(3)), turn: previous.turn }]) {
    assert.equal((await f.rpc(stale)).error.code, 'stale');
  }
  assert.deepEqual((await f.page()).messages, [user('不要覆盖'), assistant('下一步')]);
  assert.deepEqual((await f.page(request.view)).messages, pair);
  await f.clear(request.view);
  assert.equal((await f.rpc(f.resume(request.view))).error.code, 'stale');
  assert.deepEqual((await f.page(request.view)).messages, []);
  for (let i = 10; i < 32; i++) {
    await f.send('临时对话', id(i));
    await f.clear(id(i));
  }
  assert.equal((await f.rpc(f.resume(request.view))).error.code, 'stale');
  assert.equal((await f.rpc(f.resume(f.view))).error.code, 'stale');
  assert.deepEqual((await f.page()).messages, [user('不要覆盖'), assistant('下一步')]);
  assert.deepEqual((await f.page(request.view)).messages, []);
});

test('restoring never evicts another conversation at capacity; empty slots can be reclaimed', async t => {
  const f = await fixture(t);
  for (let i = 10; i < 26; i++) assert.equal((await f.rpc(f.resume(id(i)))).value.state, 'ready');
  assert.equal((await f.rpc(f.resume(id(30)))).error.code, 'busy');
  assert.deepEqual((await f.page(id(10))).messages, pair);
  await f.clear(id(14));
  assert.equal((await f.rpc(f.resume(id(31)))).value.state, 'ready');
  assert.deepEqual((await f.page(id(11))).messages, pair);
  assert.deepEqual((await f.page(id(14))).messages, []);
  assert.equal(f.prepared, 0);
});

test('owner, epoch and peer must match; a logout or unmount during restore discards the import', async t => {
  for (const cause of ['logout', 'dispose', 'abort']) {
    const f = await fixture(t);
    const request = f.resume();
    const other = owner();
    const { epoch, ...unsigned } = request;
    assert.equal((await f.rpc(unsigned)).error.code, 'session-changed');
    assert.equal((await f.rpc(request, other)).error.code, 'session-changed');
    const otherEpoch = (await f.rpc(read(id(44)), other)).value.epoch;
    assert.notEqual(otherEpoch, epoch);
    assert.equal((await f.rpc({ ...request, epoch: otherEpoch })).error.code, 'session-changed');
    const controller = new AbortController();
    f.gate = Promise.withResolvers();
    const pending = f.rpc(request, f.peer, controller.signal);
    if (cause === 'dispose') f.dispose();
    if (cause === 'logout') {
      assert.equal((await f.rpc(request, { ...f.peer, principal: { kind: 'guest' } })).error.code, 'forbidden');
    }
    if (cause === 'abort') controller.abort();
    f.gate.resolve();
    assert.equal((await pending).error.code, 'forbidden');
    if (cause !== 'dispose') assert.deepEqual((await f.page(request.view)).messages, []);
    if (cause === 'logout') assert.notEqual((await f.page()).epoch, epoch);
    assert.equal(f.prepared, 0);
  }
});

test('configuration delays cannot overwrite, duplicate, or resurrect a cleared restore', async t => {
  for (const action of ['finish', 'clear', 'stop']) {
    const f = await fixture(t);
    const request = f.resume(id(2), structuredClone(pair));
    f.gate = Promise.withResolvers();
    const pending = f.rpc(request);
    request.messages[0].text = '后来替换';
    assert.equal((await f.rpc(request)).error.code, 'stale');
    assert.equal((await f.rpc({ ...request, view: id(4) })).error.code, 'stale');
    assert.equal((await f.rpc({ op: 'send', view: request.view, turn: id(77), epoch: f.epoch, text: '抢先' })).error.code, 'busy');
    if (action !== 'finish') {
      const cancelled = await f.rpc({ op: action, epoch: f.epoch, view: request.view,
        ...(action === 'stop' && { turn: request.turn }) });
      assert.deepEqual(cancelled.value.messages, []);
    }
    f.gate.resolve();
    const result = await pending;
    if (action === 'finish') assert.deepEqual(result.value.messages, pair);
    else assert.equal(result.error.code, 'stale');
    assert.deepEqual((await f.page(request.view)).messages, action === 'finish' ? pair : []);
    assert.equal(f.prepared, 0);
  }
});

test('desktop encrypted copies survive a new owner connection without resuming messages or grants', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'whale-copy-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const state = path.join(root, 'state');
  const dir = path.join(state, 'desktop-copies');
  fs.mkdirSync(state);
  const session = async () => {
    const f = await fixture(t, root);
    const call = (op, args = {}, peer, signal) => f.rpc({ op, view: f.view, epoch: f.epoch, ...args }, peer, signal);
    return { f, call };
  };
  const { f, call } = await session();
  assert.deepEqual((await call('copies')).value.copies, []);
  assert.equal(fs.existsSync(dir), false);
  const salt = randomBytes(16), iv = randomBytes(12);
  const header = { format: 'whale-desktop', version: 1, kdf: 'PBKDF2-SHA256',
    iterations: 600000, cipher: 'AES-256-GCM', salt: salt.toString('base64'), iv: iv.toString('base64') };
  const key = pbkdf2Sync('fixture-private-password', salt, header.iterations, 32, 'sha256');
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(JSON.stringify(header)));
  const raw = JSON.stringify({ messages: pair, draft: '这是本机草稿' });
  const ciphertext = Buffer.concat([cipher.update(raw), cipher.final(), cipher.getAuthTag()]).toString('base64');
  const serialized = JSON.stringify({ ...header, ciphertext });
  for (const value of [raw, serialized + ' ', serialized.replace('600000','1'), JSON.stringify({ ...header, ciphertext, raw })]) {
    assert.equal((await call('saveCopy', { serialized: value })).error.code, 'bad-request');
  }
  assert.equal((await call('copies', {}, { ...f.peer, principal: { kind: 'guest' } })).error.code, 'forbidden');
  const { f: fresh, call: save } = await session();
  assert.equal((await save('saveCopy', { serialized, epoch: f.epoch })).error.code, 'session-changed');
  assert.equal((await save('saveCopy', { serialized, view: id(93) })).error.code, 'session-changed');
  assert.equal((await save('saveCopy', { serialized }, fresh.peer, AbortSignal.abort())).error.code, 'forbidden');
  assert.equal(fs.existsSync(dir), false);
  const item = (await save('saveCopy', { serialized })).value;
  assert.match(item.id, /^[0-9a-f]{32}$/);
  assert.ok(Number.isSafeInteger(item.savedAt));
  assert.deepEqual(fs.readdirSync(dir), [item.id + '.sealed']);
  const file = path.join(dir, item.id + '.sealed');
  assert.equal(fs.readFileSync(file, 'utf8'), serialized);
  fresh.dispose();
  const { f: next, call: restored } = await session();
  assert.deepEqual((await restored('copies')).value.copies, [item]);
  assert.equal((await restored('loadCopy', { id: item.id })).value.serialized, serialized);
  assert.equal((await restored('deleteCopy', { id: '../outside' })).error.code, 'bad-request');
  assert.equal((await restored('deleteCopy', { id: item.id, epoch: fresh.epoch })).error.code, 'session-changed');
  const link = path.join(root, 'second-link');
  fs.linkSync(file, link);
  try {
    for (const op of ['loadCopy', 'deleteCopy']) {
      assert.equal((await restored(op, { id: item.id })).error.code, 'copy-unavailable');
    }
  } finally { fs.unlinkSync(link); }
  for (let i = 1; i < 12; i++) assert.ok((await restored('saveCopy', { serialized })).ok);
  assert.equal((await restored('saveCopy', { serialized })).error.code, 'copy-limit');
  assert.equal((await restored('deleteCopy', { id: item.id })).value.deleted, true);
  assert.equal((await restored('loadCopy', { id: item.id })).error.code, 'stale');
  assert.equal((await restored('copies')).value.copies.length, 11);
  assert.equal((await next.page()).messages.length, 0);
  assert.equal(next.prepared + fresh.prepared + f.prepared, 0);
});
