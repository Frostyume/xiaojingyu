import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { createDesktopModel, modelCallsUsed } from '../integrations/dsh/whale-workspace/lib/workspace-dialog-model.js';
import { apply } from '../integrations/dsh/whale-workspace/lib/index.js';

const view = '1'.repeat(32), turn = '2'.repeat(32);
const read = { op: 'read', view }, send = { op: 'send', view, turn, text: '晚上好' };
const clear = { op: 'clear', view }, stop = { op: 'stop', view, turn };
const user = text => ({ role: 'user', text });
const assistant = text => ({ role: 'assistant', text });
const ready = (...messages) => ({ state: 'ready', messages, turn: '' });
const controller = () => new AbortController();
const owner = signal => ({ principal: { kind: 'owner' }, signal });
const start = { type: 'block-start', index: 0, blockType: 'text' };
const delta = text => ({ type: 'text-delta', index: 0, text });
const end = text => ({ type: 'block-end', index: 0, block: { type: 'text', text } });
const finish = (kind = 'stop') => ({ type: 'finish', reason: { kind } });
const answer = (text, kind) => [start, delta(text), end(text),
  { type: 'usage', usage: { outputTokens: 123 } }, finish(kind)];
const inputText = m => m.content[0].text;

// Only local service doubles are installed. There is no QQ instance, session,
// API token, network transport, execution environment or filesystem access.
async function fixture(t, bridgeRoot = 'unused') {
  const lifetime = controller();
  const f = { peer: owner(lifetime.signal), lifetime, requests: [], prepared: [], reads: [], configured: true,
    defaults: { provider: 'deepseek-account', model: 'deepseek-flash' }, frames: answer('你好！') };
  const entry = {
    options: { id: 'ref', name: '@deepseek-ai/dsh-llm-deepseek-account' },
    fiber: { state: 2, ctx: { fiber: {} } }
  };
  const services = {
    agentDefaultModel: { currentSelection: () => f.defaults },
    loader: { entries: () => [entry] },
    credentials: { async describeRecord() {
      await f.describe?.();
      return { kind: 'grant', configured: f.configured };
    } },
    llm: {
      listProviders: () => [{ id: 'deepseek-account' }],
      listConfigurableProviders: () => [{ provider: 'deepseek-account', settingsNs: 'ref', settingsPath: [] }],
      async prepareCall(config, signal) {
        f.prepared.push({ config, signal });
        await f.prepare?.();
        return { config: { ...config, ...f.override }, stream(options) {
          f.requests.push(options);
          return f.stream ? f.stream() : (async function* () { yield* f.frames; })();
        } };
      }
    }
  };
  const ctx = {
    on(name, fn) { if (name === 'deepseek-account/signed-out') f.signOut = fn; },
    effect(fn) { f.unload = fn(); },
    connection: { rpc: { handle(channel, cb) { assert.equal(channel, '/whale-workspace'); f.dispatch = cb; } } },
    get(name) {
      f.reads.push(name);
      return new Proxy(services[name], {});
    }
  };
  apply(ctx, { bridgeRoot, consolePort: 0 });
  f.ctx = ctx;
  f.services = services;
  t.after(() => { f.lifetime.abort(); f.unload(); });
  f.raw = (body, peer = f.peer, signal = controller().signal) => f.dispatch('desktop', body, signal, peer);
  f.epoch = (await f.raw(read)).value.epoch;
  f.reads.length = 0;
  f.rpc = (body, peer, signal) => f.raw(body.op === 'read' ? body : { epoch: f.epoch, ...body }, peer, signal);
  f.ask = async (body, peer) => {
    const reply = await f.rpc(body, peer);
    assert.equal(reply.ok, true);
    const { epoch, ...value } = reply.value;
    assert.match(epoch, /^[a-f0-9]{32}$/);
    return value;
  };
  return f;
}

test('read checks the selected native model without invoking a session, tools or the bridge', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.ask(read), ready());
  f.configured = false;
  assert.deepEqual(await f.ask(send), { ...ready(), state: 'offline' });
  f.configured = true;
  f.defaults.model = 'deepseek-v4-pro';
  assert.equal((await f.ask({ ...send, turn: 'a'.repeat(32) })).state, 'offline');
  assert.deepEqual(f.prepared, []);
  assert.deepEqual([...new Set(f.reads)].sort(), ['agentDefaultModel', 'credentials', 'llm', 'loader']);
});

test('draft continuity follows the authenticated Peer across RPCs, never a client-supplied epoch', async t => {
  const f = await fixture(t);
  const { epoch } = (await f.rpc(read)).value;
  assert.match(epoch, /^[0-9a-f]{32}$/);
  assert.equal((await f.rpc(send)).value.epoch, epoch);
  await flush();
  assert.equal((await f.rpc(read, owner(f.peer.signal))).value.epoch, epoch);
  assert.equal((await f.rpc(clear)).value.epoch, epoch);
  assert.equal((await f.raw({ ...read, epoch })).error.code, 'bad-request');
  f.lifetime.abort();
  const other = (await f.rpc(read, owner(controller().signal))).value;
  assert.notEqual(other.epoch, epoch);
  assert.deepEqual(other.messages, []);
  assert.notEqual((await (await fixture(t)).rpc(read)).value.epoch, epoch);
});

test('send, stop and clear require the current login before checking configuration or changing a page', async t => {
  const f = await fixture(t);
  const other = owner(controller().signal);
  const changed = { ok: false, error: { code: 'session-changed', message: 'session-changed', details: {} } };
  for (const request of [send, stop, clear]) {
    assert.deepEqual(await f.raw(request), changed);
    assert.deepEqual(await f.raw({ ...request, epoch: 'wrong' }), changed);
    assert.deepEqual(await f.rpc(request, other), changed);
  }
  assert.deepEqual(f.reads, []);
  const epoch = (await f.raw(read, other)).value.epoch;
  assert.notEqual(epoch, f.epoch);
  const gap = Promise.withResolvers();
  f.prepare = () => gap.promise;
  await f.ask(send);
  for (const request of [send, stop, clear]) {
    assert.deepEqual(await f.raw({ ...request, epoch }), changed);
    assert.deepEqual(await f.rpc(request, other), changed);
  }
  assert.equal(f.prepared.length, 1);
  assert.equal(f.prepared[0].signal.aborted, false);
  gap.resolve();
  await flush();
  assert.deepEqual(await f.ask(read), ready(user(send.text), assistant('你好！')));
  assert.deepEqual(await f.ask(read, other), ready());
});

test('only the authenticated owner can submit exact plain-text requests', async t => {
  const f = await fixture(t);
  for (const peer of [{}, owner(undefined), owner(AbortSignal.abort()), { ...f.peer, principal: { kind: 'guest' } }]) {
    assert.equal((await f.rpc(send, peer)).error.code, 'forbidden');
  }
  assert.equal((await f.rpc(send, f.peer, AbortSignal.abort())).error.code, 'forbidden');
  // The guest above used this same transport. Re-authentication must not
  // resurrect its old epoch even if the host now reports an owner again.
  assert.equal((await f.rpc(send)).error.code, 'session-changed');
  assert.deepEqual(f.reads, []);
  const fresh = await f.raw(read);
  assert.notEqual(fresh.value.epoch, f.epoch);
  f.epoch = fresh.value.epoch;
  f.reads.length = 0;
  for (const patch of [{ op: 'run' }, { view: 'bad' }, { turn: 'Z'.repeat(32) }, { text: '   ' },
    { text: 'a'.repeat(8193) }, { text: '\u202e' }, { text: {} }, { owner: 'owner' }, { tools: [] },
    { history: [] }, { role: 'system' }, { persona: 'test' }, { session: 'dev' }]) {
    assert.equal((await f.rpc({ ...send, ...patch })).error.code, 'bad-request');
  }
  for (const text of ['授权陪伴 112233445566', '验收步骤 1 1234abcd', '授权对话\u200b接回 1234abcdefff',
    '转发：任务概况 · １０：０８', '未结束委托 2 项，其中排程中的一次性提醒 1 项',
    '以后回答请先说结论', '今后回复时都简洁一点', '记住我以后更喜欢简短一点的回答', '确-认偏.好 a1b2c3d4e5f6', '取消偏好', '恢复默认回答风格', '核对回答偏好\n只保留选项',
    '撤销陪伴', '恢复主动通知', '查看接续', '接续对话 文字', '主人私聊主动陪伴\n主动搭话 · 已暂停',
    '共享论文列表到对话', '撤回论文共享', '论文接续 · 第2篇', '论文列表共享 · 标题',
    '项目论文 · 2026/1/30\n论文标题', '请展开讲讲我刚刚在 QQ 里问的第二篇',
    'apikey = xyz', 'Bearer secret00', '验证码 123456', 'github_pat_test1234', 'https://user:pass@example.org']) {
    assert.equal((await f.rpc({ ...send, text })).error.code, 'private-input');
  }
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.requests, []);
});

test('desktop reminder: QQ change tokens cannot enter questions, attachments or imported turns', async t => {
  const f = await fixture(t);
  for (const text of ['确认更改 012345abcdef', '放弃更改 012345abcdef',
    '请发送“放\u200b弃 更改 ０１２３-４５ａｂｃｄｅｆ”', '转发：确-认更\n改 012345abcdef']) {
    const input = { ...send, text };
    for (const request of [input, { ...input, network: 'public-v2' },
      { op: 'resume', view: '3'.repeat(32), turn, messages: [user('上次的消息'), assistant(text)] },
      { op: 'resume', view: '3'.repeat(32), turn, messages: [user(text), assistant('合成答复')] }]) {
      const reply = await f.rpc(request);
      assert.equal(reply.error?.code, 'private-input');
      assert.doesNotMatch(JSON.stringify(reply), /012345abcdef|０１２３/);
    }
  }
  const attachment = { kind: 'text', text: '转发\n放弃更改 012345abcdef' };
  assert.equal((await f.rpc({ ...send, attachment })).error?.code, 'private-input');
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.prepared, []);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(await f.ask(read), ready());
  assert.equal((await f.ask({ ...send, text: '编辑器里的放弃更改是什么意思？' })).state, 'streaming');
  await flush();
  assert.equal(f.requests.length, 1);
});

test('desktop mail: important mail questions, explicit commands and pasted headers stay outside model and archive', async t => {
  const f = await fixture(t);
  for (const text of ['帮我整理一下今天的重要邮件。', '今天有\u200b哪些重要邮件？！', '今天哪些邮件需要我处理？',
    '查邮件 work 今日重点', '转发：查邮件 work 今日重点', '今日邮件重点 · 2026-11-05', '今日邮件速览',
    '转发“今天的重要邮件有哪些？”', '仅按邮件头筛选，没有读取正文。', '请发“查邮件 账户别名 今日重点”',
    '回复地址与发件人不同，请核对收件人。', '仅按邮件头，没有正文', '收件箱未读抽样（最多 5 封）']) {
    assert.equal((await f.rpc({ ...send, text })).error.code, 'private-input');
    const messages = [user(text), assistant('不应恢复')];
    assert.equal((await f.rpc({ op: 'resume', view: '3'.repeat(32), turn, messages })).error.code, 'private-input');
  }
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.requests, []);
  assert.equal((await f.rpc({ ...send, text: '帮我写一封重要邮件的开头' })).ok, true);
});

test('desktop memory entry: refuse raw drafts, quotes, attachments and archive imports before provider lookup', async t => {
  const f = await fixture(t);
  for (const text of ['帮我记住：蓝色书签', '请记住，蓝色书签', '请帮我记住蓝色书签',
    '记住我喜欢蓝色书签', '请记住我平时不喜欢蓝色书签', '记住我偏好蓝色书签', '记住我对花生过敏',
    '“记住我习惯使用蓝色书签”', '前言\n请 记\n住我喜\u200b欢蓝色书签', '接续对话 记住我喜欢蓝色书签',
    '帮 \u200b我\n记\u0600住 ：蓝色书签', '记住,蓝色书签', '转发：“帮我记住：蓝色书签”',
    '第一行\n请 帮我记\n住：蓝色书签', '接续对话 记住:蓝色书签']) {
    const attachment = { kind: 'text', text: '前言\n' + text };
    for (const request of [{ ...send, text }, { ...send, attachment },
      { op: 'resume', view: '3'.repeat(32), turn, messages: [user(text), assistant('未保存')] }]) {
      const reply = await f.rpc(request);
      assert.equal(reply.error.code, 'private-input');
      assert.doesNotMatch(JSON.stringify(reply), /蓝色书签/);
    }
  }
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(await f.ask(read), ready());
  f.frames = answer('帮我记住：蓝色书签');
  assert.equal((await f.ask({ ...send, text: '如何记住单词' })).state, 'streaming');
  await flush();
  assert.equal(f.requests.length, 1);
  assert.deepEqual((await f.ask({ ...read, archive: true })).completed, []);
});

test('genuine successive provider deltas reach the owner before settlement and only complete turns continue', async t => {
  const f = await fixture(t);
  const gap = Promise.withResolvers();
  const first = '开头\n\n' + '字'.repeat(8188);
  f.stream = async function* () {
    yield start;
    yield delta('半');
    await gap.promise;
    yield delta('句。');
    yield end('半句。');
    yield finish();
  };
  const pending = await f.ask({ ...send, text: first });
  assert.deepEqual(pending, { state: 'streaming', messages: [user(first)], turn });
  await flush();
  const part = await f.ask(read);
  assert.deepEqual(part, { ...pending, messages: [user(first), assistant('半')] });
  part.messages[0].text = 'changed';
  assert.equal((await f.ask(read)).messages[0].text, first);
  assert.equal((await f.rpc({ ...send, turn: 'a'.repeat(32) })).error.code, 'busy');
  assert.equal((await f.ask(send)).state, 'streaming');
  assert.equal(f.prepared.length, 1);
  gap.resolve();
  await flush();
  assert.deepEqual(await f.ask(read), ready(user(first), assistant('半句。')));
  f.stream = null;
  await f.ask({ ...send, text: '继续', turn: 'b'.repeat(32) });
  await flush();
  const second = f.requests[1];
  assert.deepEqual(second.messages.map(inputText), [first, '半句。', '继续']);
  assert.deepEqual(second.messages.map(m => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(second.tools.map(tool => tool.name), ['whale_time']);
  assert.match(second.system, /小鲸鱼/);
  assert.deepEqual(f.prepared[1].config, { provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 2048, reasoningEffort: 'off' });
  assert.deepEqual((await f.ask(read)).messages.at(-1), assistant('你好！'));
});

test('separate views and peers cannot read, stop, clear or continue each other', async t => {
  const f = await fixture(t);
  const other = owner(controller().signal), second = 'b'.repeat(32);
  await f.ask(send);
  await flush();
  assert.deepEqual(await f.ask(read, other), ready());
  assert.deepEqual(await f.ask({ ...stop, view: second }), ready());
  assert.deepEqual(await f.ask({ ...clear, view: second }), ready());
  await f.ask({ ...send, view: second, turn: 'e'.repeat(32), text: '另一页' });
  await flush();
  assert.deepEqual(f.requests[1].messages.map(inputText), ['另一页']);
  assert.deepEqual(await f.ask(read), ready(user(send.text), assistant('你好！')));
});

test('stop and clear cancel the correct stream, reject late deltas and keep replay protection', async t => {
  for (const action of [stop, clear]) {
    const f = await fixture(t);
    const gap = Promise.withResolvers();
    f.stream = async function* () {
      yield start;
      yield delta('半');
      await gap.promise;
      yield delta('段');
      yield end('半段');
      yield finish();
    };
    await f.ask(send);
    await flush();
    assert.equal((await f.ask({ ...stop, turn: view })).state, 'streaming');
    const next = await f.ask(action);
    assert.deepEqual(next, action === clear ? ready() : { ...ready(user(send.text), assistant('半')), state: 'stopped' });
    assert.equal(f.requests[0].signal.aborted, true);
    gap.resolve();
    await flush();
    assert.deepEqual(await f.ask(send), next);
    assert.equal(f.prepared.length, 1);
    f.stream = null;
    await f.ask({ ...send, turn: view });
    await flush();
    assert.deepEqual(f.requests[1].messages.map(inputText), [send.text]);
  }
});

test('clear while checking configuration prevents dispatch and repeated sends share one reservation', async t => {
  const f = await fixture(t);
  const gap = Promise.withResolvers();
  f.describe = () => gap.promise;
  const pending = f.ask(send);
  assert.equal((await f.ask(send)).state, 'streaming');
  assert.deepEqual(await f.ask(clear), ready());
  gap.resolve();
  assert.deepEqual(await pending, ready());
  assert.deepEqual(f.prepared, []);
});

test('disconnect, plugin disposal and loss of owner identity cancel blocked preparation', async t => {
  for (const event of ['disconnect', 'dispose', 'owner']) {
    const f = await fixture(t);
    const gap = Promise.withResolvers();
    f.prepare = () => gap.promise;
    await f.ask(send);
    if (event === 'disconnect') f.lifetime.abort();
    if (event === 'dispose') f.unload();
    if (event === 'owner') f.peer.principal = { kind: 'guest' };
    assert.equal((await f.rpc(read)).error.code, 'forbidden');
    assert.equal(f.prepared[0].signal.aborted, true);
    gap.resolve();
    await flush();
    assert.deepEqual(f.requests, []);
  }
});

test('malformed, reasoning, action and changed-provider responses fail closed without retry', async t => {
  for (const frames of [[start, delta('private'), end('mismatch'), finish()], [start, delta('unfinished')],
    [{ ...start, blockType: 'reasoning' }], [{ ...start, blockType: 'tool-call' }], answer('hidden', 'tool-calls'),
    answer('\u202e'), answer('X'.repeat(16385)), null]) {
    const f = await fixture(t);
    if (frames) f.frames = frames;
    else f.prepare = () => { f.defaults.provider = 'changed'; };
    await f.ask(send);
    await flush();
    assert.deepEqual(await f.ask(read), { ...ready(user(send.text)), state: 'error' });
    assert.equal(f.prepared.length, 1);
  }
});

function toolCall(name = 'whale_time', args = '{}', id = 'call-1') {
  return [
    { type: 'block-start', blockType: 'tool-call', index: 0 },
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: '' },
    { type: 'tool-call-delta', index: 0, id, argumentsDelta: args },
    { type: 'block-end', index: 0, block: { type: 'tool-call', name, arguments: args, id } },
    { type: 'usage', usage: { outputTokens: 19 } }, finish('tool-calls'),
  ];
}

test('desktop agent: real local clock runs through a native tool call, no credentials or bridge required', async t => {
  const f = await fixture(t);
  const counted = modelCallsUsed();
  f.stream = async function* () {
    yield* f.requests.length === 1 ? toolCall() : answer('好的，已经读了本机时间。');
  };
  const question = { ...send, text: '核对现在的本机日期并说明时区，可以吗？' };
  assert.equal((await f.ask(question)).state, 'streaming');
  await flush();
  const snapshot = await f.ask(read);
  assert.equal(snapshot.state, 'ready');
  assert.deepEqual(snapshot.tools, [{ name: 'clock', state: 'done' }]);
  const diagnose = async (body, peer) => (await f.raw(body, peer)).value;
  const trace = await diagnose({ op: 'diagnostics', view });
  assert.ok(Number.isSafeInteger(trace.at));
  assert.deepEqual(trace, { state: 'ready', path: 'embedded', at: trace.at, model: 'deepseek-flash',
    calls: 2, tools: [{ name: 'clock', state: 'done', returned: true }], clockMatch: { minute: false, weekday: false } });
  assert.deepEqual(await diagnose({ op: 'diagnostics', view: 'a'.repeat(32) }), { state: 'empty' });
  assert.deepEqual(await diagnose({ op: 'diagnostics', view }, owner(controller().signal)), { state: 'empty' });
  assert.equal(snapshot.messages.at(-1).text, '好的，已经读了本机时间。');
  const [first, second] = f.requests;
  assert.equal(first.model, 'deepseek-flash');
  assert.deepEqual(first.tools.map(tool => tool.name), ['whale_time']);
  assert.equal(first.tools[0].parameters.additionalProperties, false);
  assert.match(first.system, /小鲸鱼/);
  assert.match(first.system, /whale_time/);
  assert.deepEqual(second.messages.map(row => row.role), ['user', 'assistant', 'tool']);
  const result = second.messages[2];
  assert.deepEqual(result.source, { kind: 'tool', callId: 'call-1' });
  assert.equal(result.toolCallId, second.messages[1].content[0].id);
  assert.equal(result.isError, false);
  const clock = JSON.parse(result.content[0].text);
  assert.ok(clock.timezone && clock.weekday && clock.time && clock.date);
  assert.deepEqual(second.tools, []);
  await f.ask(question);
  assert.equal(modelCallsUsed() - counted, 2);
  assert.equal(f.requests.length, 2);
  const stored = await f.ask({ ...read, archive: true });
  assert.equal(stored.tools, undefined);
  assert.deepEqual(stored.completed, [0, 1]);
  assert.ok(!JSON.stringify(stored).includes('call-1'));
});

function batch(...blocks) {
  return [...blocks.flatMap((block, index) => block.slice(0, -2).map(data => ({ ...data, index }))),
    ...blocks[0].slice(-2)];
}

function nativeSearch(f) {
  const checks = { count: 0, authorizations: [] };
  const base = f.services.loader.entries();
  const moduleNamespace = {
    DEEPSEEK_PROVIDER_ID: 'deepseek-official',
    DeepSeekSearchProvider: class {
      constructor(options) { this.options = options; }
      async search(request, signal) {
        const options = this.options();
        checks.request = request;
        checks.options = options;
        const authorized = await options.authorize(options.baseURL + '/messages', signal);
        if (!authorized) throw Error('unavailable');
        options.recordRequest();
        checks.count++;
        await checks.hold?.();
        return { content: 'never trust this answer', sources: [
          { title: '公开样本', url: 'https://example.org/news', snippet: '公开资料' }
        ] };
      }
    }
  };
  const entry = { options: { name: '@deepseek-ai/dsh-web-search-deepseek' }, fiber: { state: 2 }, moduleNamespace };
  f.services.loader.entries = () => [...base, entry];
  f.services.web = { listProviders: () => ({ search: [{ id: 'deepseek-official' }] }) };
  f.services.deepseekAuth = {
    routeKind: route => route === 'deepseek-account' ? 'account' : null,
    async authorize(request) { checks.authorizations.push(request); return checks.denied ? undefined : { kind: 'account' }; }
  };
  return checks;
}

const searchCall = id => toolCall('whale_search', '{"query":"公开资料"}', id);
const research = { ...send, text: '搜索一下公开资料', network: 'public-v2' };

test('desktop agent: the account SDK gets only a search query, repeated tool ids receive no second execution', async t => {
  const f = await fixture(t);
  const checked = nativeSearch(f);
  const count = modelCallsUsed();
  const batches = [
    batch(toolCall(), searchCall('search-1')),
    batch(searchCall('search-2'), toolCall('whale_time', '{}', 'clock-2')),
    answer('核对完毕。')
  ];
  f.stream = async function* () { yield* batches[f.requests.length - 1]; };
  await f.ask(research);
  await flush();
  const result = await f.ask(read);
  assert.equal(result.state, 'ready');
  assert.deepEqual(result.tools, [{ name: 'clock', state: 'done' }, { name: 'search', state: 'done' }]);
  assert.equal(checked.count, 1);
  assert.deepEqual(checked.authorizations, [{
    consumer: 'whale-workspace', billing: 'account', route: 'deepseek-account',
    accepts: ['account'], destination: { url: 'https://api.deepseek.com/anthropic/v1/messages' }
  }]);
  assert.equal(checked.options.maxUses, 1);
  assert.equal(checked.options.model, 'deepseek-v4-flash');
  assert.deepEqual(checked.request, { query: '公开资料', maxResults: 5, llmProvider: 'deepseek-account' });
  assert.equal(modelCallsUsed(), count + 4);
  const [first, second, third] = f.requests;
  assert.deepEqual(first.tools.map(x => x.name), ['whale_time', 'whale_search']);
  assert.deepEqual(second.tools.map(x => x.name), ['whale_read_page']);
  assert.match(inputText(second.messages.at(-1)), /example.org/);
  assert.doesNotMatch(inputText(second.messages.at(-1)), /never trust/);
  assert.deepEqual(third.tools.map(x => x.name), ['whale_read_page']);
  assert.deepEqual(third.messages.slice(-2).map(row => [row.toolCallId, row.isError]),
    [['search-2', true], ['clock-2', true]]);
  await f.ask(research);
  assert.equal(f.prepared.length, 3);
  f.stream = null;
  await f.ask({ ...send, turn: '8'.repeat(32) });
  await flush();
  assert.deepEqual(f.requests[3].tools.map(x => x.name), ['whale_time']);
  assert.doesNotMatch(JSON.stringify(f.requests[3].messages), /example.org|search-1/);
});

test('desktop agent: only online Flash may use a fourth call after clock, account search and one source read', async t => {
  for (const choice of [undefined, 'auto', 'deepseek-flash', 'deepseek-pro']) {
    const f = await fixture(t);
    const checked = nativeSearch(f);
    const count = modelCallsUsed();
    const flash = choice !== 'deepseek-pro', runs = [];
    const agent = createDesktopModel(f.ctx, ({ nativeSearch }) => ({
      list: () => ['whale_time', 'whale_search', 'whale_read_page'].map(name =>
        ({ name, description: name, inputSchema: { type: 'object', additionalProperties: false } })),
      async run({ name, input, signal, current }) {
        runs.push(name);
        if (name === 'whale_search') {
          const sources = await nativeSearch({ query: input.query, signal, current });
          return { ok: true, text: JSON.stringify(sources) };
        }
        return { ok: true, text: name === 'whale_time' ? '本机日期' : '模拟原文' };
      }
    }));
    const batches = [toolCall(), searchCall('search-1'),
      ...(flash ? [toolCall('whale_read_page', '{"source":1}', 'page-1')] : []), answer('核对完成')];
    f.stream = async function* () { yield* batches[f.requests.length - 1]; };
    const result = await agent.ask({ text: '查今天的公开资料并阅读一篇原文', history: [], network: true,
      model: choice, current: () => true, signal: controller().signal, onText() {} });
    assert.equal(result.text, '核对完成');
    assert.equal(checked.count, 1);
    assert.equal(modelCallsUsed() - count, flash ? 5 : 4);
    assert.equal(f.requests.length, flash ? 4 : 3);
    assert.deepEqual(runs, ['whale_time', 'whale_search', ...(flash ? ['whale_read_page'] : [])]);
    assert.deepEqual(f.requests.map(r => r.tools.map(t => t.name)), [
      ['whale_time', 'whale_search'], ['whale_search'], ...(flash ? [['whale_read_page']] : []), []
    ]);
    assert.match(inputText(f.requests.at(-1).messages.at(-1)), flash ? /模拟原文/ : /example.org/);
  }
});

test('desktop agent: only one of several simultaneous page reads may run, and only after this search', async t => {
  const f = await fixture(t);
  const runs = [];
  const agent = createDesktopModel(f.ctx, ({ network }) => ({
    list: () => (network ? ['whale_search', 'whale_read_page'] : []).map(name =>
      ({ name, description: name, inputSchema: { type: 'object', additionalProperties: false } })),
    async run({ name, input, current }) {
      assert.ok(current());
      runs.push([name, input]);
      return { ok: true, text: 'test result' };
    }
  }));
  const page = n => toolCall('whale_read_page', JSON.stringify({ source: n }), 'page-' + n);
  const batches = [searchCall('search'), batch(page(1), page(2), page(3)), answer('完成')];
  f.stream = async function* () { yield* batches[f.requests.length - 1]; };
  const result = await agent.ask({ text: research.text, history: [], network: true,
    current: () => true, onText() {}, signal: controller().signal });
  assert.equal(result.text, '完成');
  assert.deepEqual(runs, [['whale_search', { query: '公开资料' }], ['whale_read_page', { source: 1 }]]);
  assert.deepEqual(f.requests.at(-1).messages.slice(-3).map(row => row.isError), [false, true, true]);
});

test('desktop agent: malformed, unknown or unapproved calls stop the entire batch before dispatch', async t => {
  for (const [request, frames] of [
    [send, searchCall('network')],
    [{ ...send, attachment: { kind: 'text', text: 'text' } }, toolCall()],
    [research, batch(searchCall('one'), toolCall('shell', '{}', 'two'))],
    [research, batch(toolCall(), searchCall('call-1'))],
    [research, toolCall('whale_search', '{"query":"topic","query":"other"}')],
    [research, toolCall('whale_search', '{"query":"topic","url":"https://example.org"}')],
    [research, toolCall('whale_time', '{"path":"notes"}')],
    [research, searchCall('one').slice(0, -1)]
  ]) {
    const f = await fixture(t);
    const checked = nativeSearch(f);
    f.frames = frames;
    await f.ask(request);
    await flush();
    assert.equal(checked.authorizations.length, 0);
    assert.equal(f.requests.length, 1);
    assert.equal((await f.ask(read)).state, 'error');
  }
});

test('desktop agent: Pro and network are explicit one-turn choices and cannot accompany attachments', async t => {
  const f = await fixture(t);
  const attachment = { kind: 'text', text: 'notes' };
  for (const patch of [{ network: true }, { network: false }, { network: 'public-v1' }, { network: 'true' }, { model: 'deepseek-v4-pro' }, { model: 'other' },
    { attachment, network: 'public-v2' }, { attachment, model: 'deepseek-pro' }]) {
    assert.equal((await f.rpc({ ...send, ...patch })).error.code, 'bad-request');
  }
  assert.deepEqual(f.prepared, []);
  for (const [index, model] of ['deepseek-pro', 'auto', 'deepseek-flash'].entries()) {
    const request = { ...send, turn: String(index).repeat(32), model };
    await f.ask(request);
    await flush();
    await f.ask(request);
    assert.equal(f.requests.length, index + 1);
    assert.equal(f.requests[index].model, index ? 'deepseek-flash' : 'deepseek-v4-pro');
  }
});

test('desktop agent: account unavailability, owner loss and cancellation never retry a native search', async t => {
  for (const action of ['denied', 'owner', 'stop']) {
    const f = await fixture(t);
    const checked = nativeSearch(f);
    const gate = Promise.withResolvers();
    checked.hold = () => gate.promise;
    checked.denied = action === 'denied';
    f.stream = async function* () { yield* f.requests.length === 1 ? searchCall('search') : answer('无法核实。'); };
    await f.ask(research);
    await flush();
    if (action === 'owner') f.peer.principal = { kind: 'guest' };
    if (action === 'stop') await f.ask(stop);
    gate.resolve();
    await flush();
    assert.equal(checked.authorizations.length, 1);
    if (action === 'denied') {
      assert.equal(checked.count, 0);
      assert.equal(f.requests.length, 2);
      assert.equal(f.requests[1].messages.at(-1).isError, true);
      assert.equal((await f.ask(read)).tools[0].state, 'error');
    } else {
      assert.equal(checked.count, 1);
      assert.equal(f.requests.length, 1);
      if (action === 'stop') assert.equal((await f.ask(read)).state, 'stopped');
      else assert.equal((await f.rpc(read)).error.code, 'forbidden');
    }
  }
});

test('desktop agent: module budget also applies to account web search and rejects bad caps', async t => {
  const f = await fixture(t);
  const checked = nativeSearch(f);
  const previous = process.env.WHALE_MODEL_CALL_LIMIT;
  try {
    const count = modelCallsUsed();
    process.env.WHALE_MODEL_CALL_LIMIT = String(count + 2);
    f.stream = async function* () { yield* f.requests.length === 1 ? searchCall('search') : answer('额度不足。'); };
    await f.ask(research);
    await flush();
    assert.equal(checked.count, 0);
    assert.deepEqual(checked.authorizations, []);
    assert.equal(f.requests[1].messages.at(-1).isError, true);
    for (const limit of ['0', 'invalid', '10000', String(count + 2)]) {
      process.env.WHALE_MODEL_CALL_LIMIT = limit;
      await f.ask({ ...send, turn: String(limit.length).repeat(32) });
      await flush();
      assert.equal((await f.ask(read)).state, 'error');
    }
    assert.equal(modelCallsUsed(), count + 2);
  } finally {
    if (previous === undefined) delete process.env.WHALE_MODEL_CALL_LIMIT;
    else process.env.WHALE_MODEL_CALL_LIMIT = previous;
  }
});

test('panel reloads take no slots and a full panel preserves every conversation until one is cleared', async t => {
  const f = await fixture(t);
  const token = i => i.toString(16).padStart(32, '0');
  const text = '如何设计撤销陪伴功能？讨论 Token Classification 的用途。把刚才第二篇展开讲讲。';
  await f.ask({ ...send, text });
  await flush();
  for (let i = 0; i < 24; i++) assert.deepEqual(await f.ask({ ...read, view: token(i) }), ready());
  assert.deepEqual(await f.ask(read), ready(user(text), assistant('你好！')));
  for (let i = 0; i < 15; i++) {
    await f.ask({ ...send, view: token(i), turn: token(i + 50) });
    await flush();
  }
  const next = { ...send, view: token(15), turn: token(65) };
  assert.equal((await f.rpc(next)).error.code, 'busy');
  assert.equal(f.requests.length, 16);
  assert.deepEqual(await f.ask(read), ready(user(text), assistant('你好！')));
  assert.deepEqual(await f.ask({ ...clear, view: token(0) }), ready());
  await f.ask(next);
  await flush();
  assert.deepEqual(await f.ask({ ...read, view: next.view }), ready(user(send.text), assistant('你好！')));
  assert.equal((await f.rpc({ ...send, view: token(0), turn: token(50) })).error.code, 'stale');
  assert.deepEqual(await f.ask(send), ready(user(text), assistant('你好！')));
  assert.equal(f.requests.length, 17);
});

test('limits are independent from QQ and preserve a suffix of complete, bounded turns', async t => {
  const f = await fixture(t);
  const text = '长'.repeat(8000);
  f.frames = answer('答'.repeat(7000));
  for (let i = 0; i < 21; i++) {
    await f.ask({ ...send, turn: i.toString(16).padStart(32, '0'), text: i + text });
    await flush();
  }
  const page = await f.ask(read);
  assert.equal(page.messages.length, 40);
  assert.equal(page.messages[0].text, '1' + text);
  for (const request of f.requests) {
    assert.equal(request.messages[0].role, 'user');
    assert.ok(Buffer.byteLength(request.system + request.messages.map(inputText).join('')) <= 65536);
  }
  f.frames = answer('到达上限', 'max-tokens');
  await f.ask(send);
  await flush();
  const capped = await f.ask(read);
  assert.equal(capped.state, 'stopped');
  assert.deepEqual(capped.messages.at(-1), assistant('到达上限'));
});

test('memory disclosure rejects old or unpinned renderers before any model preparation', async t => {
  const f = await fixture(t);
  const ask = { op: 'memoryAsk', id: 'a'.repeat(32), revision: 'b'.repeat(32), text: '核对本条', turn };
  const marked = { ...ask, access: 'selected-v1' };
  const bridgeSession = 'c'.repeat(32);
  for (const body of [{ view, bridgeSession, request: ask },
    { view, bridgeSession, request: { ...ask, access: true } },
    { view, bridgeSession, request: { ...marked, mobile: 'd'.repeat(32), localOnly: true } },
    { view, bridgeSession, request: { ...ask, access: 'selected-local-v1' } },
    { view, request: marked },
    { view, bridgeSession, request: { ...marked, extra: true } }]) {
    const result = await f.dispatch('tasks', body, controller().signal, f.peer);
    assert.equal(result.error.code, 'bad-request');
  }
  assert.equal((await f.dispatch('tasks', { view, bridgeSession, request: marked },
    controller().signal, f.peer)).error.code, 'bridge-changed');
  assert.deepEqual(f.prepared, []);
});

test('private memory: real encrypted mailbox rechecks before disclosure and again before showing the answer', async t => {
  const { createTrialOwner } = await import('../tools/whale-trial-owner.mjs');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { randomBytes } = await import('node:crypto');
  for (const revoke of [0, 1, 2]) {
    const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'whale-memory-dialog-'));
    const root = path.join(temp, 'bridge'), stateDir = path.join(root, 'state');
    const keyFile = path.join(temp, 'trial-memory.key');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(keyFile, randomBytes(32), { flag: 'wx', mode: 0o600 });
    let trial;
    try {
      trial = createTrialOwner({ root, memoryOptions: { stateDir, keyFile, checkKey: name => name === keyFile } });
      const f = await fixture(t, root);
      const invoke = (endpoint, body) => f.dispatch(endpoint, body, controller().signal, f.peer);
      const { bridgeSession } = (await invoke('snapshot', {})).value;
      assert.match(bridgeSession, /^[a-f0-9]{32}$/);
      const task = async request => (await invoke('tasks', { bridgeSession, view, request })).value;
      const { code } = await task({ op: 'memoryConnect' });
      await trial.submit('授权记忆 ' + code);
      const initial = await task({ op: 'memoryRead' });
      assert.equal(initial.state, 'ready');
      const reference = '合成早餐偏好松饼';
      const saved = await task({ op: 'memorySave', id: '', kind: 'preference', days: 1,
        sensitivity: 'private', text: reference, turn, revision: initial.revision });
      assert.equal(saved.outcome, 'saved');
      f.stream = async function* () {
        const pass = f.requests.length;
        if (revoke === pass) await trial.submit('撤销记忆');
        yield* pass === 1 ? toolCall('whale_memory') : answer('松饼');
      };
      const result = await task({ op: 'memoryAsk', access: 'selected-v1', id: saved.items[0].id,
        revision: saved.revision, turn: '9'.repeat(32), text: '早餐准备什么？' });
      assert.equal(f.requests.length, revoke === 1 ? 1 : 2);
      assert.ok(!JSON.stringify(f.requests[0]).includes(reference));
      if (revoke !== 1) {
        const last = f.requests[1];
        assert.deepEqual(JSON.parse(last.messages.at(-1).content[0].text), { reference });
        assert.deepEqual(last.tools, []);
      }
      if (revoke) {
        assert.equal(result.state, 'denied');
        assert.ok(!Object.hasOwn(result, 'text'));
      } else {
        assert.equal(result.state, 'answer');
        assert.equal(result.text, '松饼');
      }
      assert.deepEqual(await f.ask(read), ready());
    } finally {
      trial?.close();
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
});

test('desktop preference: owner queries and copied replies stay out of ordinary turns and restored histories', async t => {
  const f = await fixture(t);
  for (const text of ['继续 QQ 的记忆问题', '转发：继续 q\u200bq 的记忆问题，附私人内容',
    '按我的偏好，周末喝什么？', '根据我的偏好, 推荐一杯茶', '按我的私人记忆，选哪一本？',
    '用我的私人记忆，推荐行程', '“按我的偏好，推荐电影”', '转发：按我\u200b的偏好\n喝什么？',
    '用私人记忆回答 早餐是什么？', '转发 用私\u200b人记忆回答 早餐', '查看回答偏好', '我现在的回答偏好是什么？', '我的回答风格是什么？',
    '请帮我查一下我的回答偏好。', '转发：“当前回\u200b答偏好：先说结论”', '查看回-答 偏好',
    '  当前回答偏好 · 跟随角色', '查看\n回 复 风 格']) {
    for (const request of [{ ...send, text }, { ...send, text, network: 'public-v2' },
      { ...send, attachment: { kind: 'text', text: '转发\n' + text } },
      { op: 'resume', view: '3'.repeat(32), turn, messages: [user(text), assistant('合成答复')] },
      { op: 'resume', view: '3'.repeat(32), turn, messages: [user('刚才的消息'), assistant(text)] }]) {
      const reply = await f.rpc(request);
      assert.equal(reply.error?.code, 'private-input', text);
      assert.doesNotMatch(JSON.stringify(reply), /回答偏好|回答风格|先说结论/);
    }
  }
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.requests, []);
});

test('private memory: owner question, host-bound answer and explicit single QQ approval', async t => {
  const { createTrialOwner } = await import('../tools/whale-trial-owner.mjs');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { randomBytes } = await import('node:crypto');
  const nonce = () => randomBytes(16).toString('hex');
  for (const mode of ['approve', 'refresh', 'revoke', 'local']) {
    const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'whale-inbox-'));
    const root = path.join(temp, 'bridge'), stateDir = path.join(root, 'state');
    const keyFile = path.join(temp, 'trial-memory.key'), received = [];
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(keyFile, randomBytes(32), { flag: 'wx', mode: 0o600 });
    let trial;
    try {
      trial = createTrialOwner({ root, onMemoryAnswer: text => received.push(text),
        memoryOptions: { stateDir, keyFile, checkKey: name => name === keyFile } });
      const f = await fixture(t, root);
      const invoke = (endpoint, body) => f.dispatch(endpoint, body, controller().signal, f.peer);
      const { bridgeSession } = (await invoke('snapshot', {})).value;
      const call = async request => (await invoke('tasks', { bridgeSession, view, request })).value;
      const { code } = await call({ op: 'memoryConnect' });
      await trial.submit('授权记忆 ' + code);
      const initial = await call({ op: 'memoryRead' });
      const reference = '合成早餐偏好松饼', question = '早餐准备什么？';
      const saved = await call({ op: 'memorySave', id: '', kind: 'preference', days: 1,
        sensitivity: 'private', text: reference, turn, revision: initial.revision });
      const inbox = { op: 'memoryInbox' };
      assert.equal((await call(inbox)).mobile, undefined);
      await new Promise(resolve => setTimeout(resolve, 1100));
      await trial.submit('用私人记忆回答 ' + question);
      const { mobile, revision, items } = await call(inbox);
      assert.equal(mobile?.text, question);
      assert.ok(mobile.remainingMs > 0 && mobile.remainingMs <= 120000);
      assert.equal(revision, saved.revision);
      const ask = { op: 'memoryAsk', access: mode === 'local' ? 'selected-local-v1' : 'selected-v1', id: items[0].id, revision,
        turn: nonce(), mobile: mobile.id, text: question };
      f.stream = async function* () {
        yield* f.requests.length === 1 ? toolCall('whale_memory') : answer('松饼');
      };
      assert.equal((await call({ ...ask, text: '另一个问题' }))?.state, 'invalid');
      assert.equal(f.requests.length, 0);
      const result = await call(ask);
      assert.equal(result?.state, 'answer');
      assert.equal(result.text, '松饼');
      assert.equal(f.requests.length, 2);
      assert.ok(!JSON.stringify(f.requests[0]).includes(reference));
      assert.deepEqual(JSON.parse(f.requests[1].messages.at(-1).content[0].text), { reference });
      assert.deepEqual(received, []);
      const reply = { op: 'memoryReply', ask: ask.turn, revision, id: ask.id, turn: nonce(), mobile: mobile.id, text: result.text };
      for (const patch of [{ text: '换成煎饼' }, { id: nonce() }, { mobile: nonce() }, { ask: nonce() },
        { turn: ask.turn }, { text: '[CQ:at,qq=all]' }, { recipient: 'other' }]) {
        assert.notEqual((await call({ ...reply, ...patch }))?.state, 'accepted');
      }
      assert.deepEqual(received, []);
      if (mode === 'refresh') await call({ op: 'memoryRead' });
      if (mode === 'revoke') await trial.submit('撤销记忆');
      assert.equal((await call(reply))?.state === 'accepted', mode === 'approve');
      assert.notEqual((await call({ ...reply, turn: nonce() }))?.state, 'accepted');
      await flush();
      assert.deepEqual(received, mode === 'approve' ? ['松饼'] : []);
      if (mode === 'local') {
        // A desktop-only answer cannot be returned. It must release the single
        // mobile slot immediately, even before the selection view expires.
        const nextQuestion = '下午准备什么？';
        await trial.submit('按我的偏好，' + nextQuestion);
        const next = await call(inbox);
        assert.equal(next?.mobile?.text, nextQuestion);
        assert.notEqual(next.mobile.id, mobile.id);
        assert.deepEqual(received, []);
      }
      assert.deepEqual(await f.ask(read), ready());
    } finally {
      trial?.close();
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
});

test('desktop diagnostics: match only unambiguous fields from this tool receipt, never a previous reply', async t => {
  const f = await fixture(t);
  let render;
  f.stream = async function* () {
    const msg = f.requests.at(-1).messages.at(-1);
    if (!render) yield* answer('现在是 09:23，星期四。');
    else if (msg.role !== 'tool') yield* toolCall();
    else {
      const clock = JSON.parse(msg.content[0].text);
      yield* answer(render(clock.time.slice(0, 5), clock.weekday));
    }
  };
  const cases = [
    [(m, w) => '现在是：**' + m + '**，今天' + w.replace('星期', '周') + '。', true, true],
    [(m, w) => '现在' + (Number(m.slice(0, 2)) <= 5 ? '凌晨 ' : '') + Number(m.slice(0, 2)) + m.slice(2) + '，' + w + '。还没睡？', true, true],
    [(m, w) => m + '，' + w + '？', false, false],
    [(m, w) => m + ' 或 ' + m + '，' + w, false, true],
    [(m, w) => '不是' + m + '，' + w, false, false],
    [(m, w) => m + '，' + w + '还是星期五', true, false],
    [(m, w) => '时间 ' + m.slice(0, 3) + (m.slice(3) === '23' ? '24' : '23') + '，' +
      (w === '星期五' ? '星期四' : '星期五'), false, false],
    [null]
  ];
  for (const [i, [fn, minute, weekday]] of cases.entries()) {
    render = fn;
    assert.equal((await f.ask({ ...send, text: '现在几点了，今天星期几？', turn: (i + 3).toString(16).padStart(32, '0') })).state, 'streaming');
    await flush();
    assert.equal((await f.ask(read)).state, 'ready');
    const trace = (await f.raw({ op: 'diagnostics', view })).value;
    assert.deepEqual(trace.clockMatch, fn ? { minute, weekday } : undefined);
    assert.doesNotMatch(JSON.stringify(trace), /星期|timezone|instant|\d\d:\d\d/);
  }
});

test('paired desktop RPC: withdrawal during preparation or after a tool request blocks later dispatch without a page read', async t => {
  const fs = await import('node:fs'), path = await import('node:path'), os = await import('node:os');
  const { randomUUID } = await import('node:crypto');
  const { createIdentity, requestFile, answerFile } = await import('../integrations/dsh/whale-workspace/lib/task-link.js');
  for (const mode of ['missing', 'prepare', 'tool', 'finished', 'logout', 'live']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-model-probe-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dir = path.join(root, 'state'), file = path.join(dir, 'workspace-dialog-live.json');
    fs.mkdirSync(dir);
    const f = await fixture(t, root);
    const bridge = createIdentity(), at = Date.now(), until = at + 600000;
    fs.writeFileSync(path.join(dir, 'bridge.lock'), '4567');
    fs.writeFileSync(path.join(dir, 'runtime-health.json'), JSON.stringify({
      protocol: 2, instance: randomUUID(), pid: 4567, startedAt: at, at, workspacePublic: bridge.publicKey,
      storage: true, stateWritable: true, workspaceTasks: true,
      delegations: { enabled: true, active: 0, paused: 0, awaiting: 0, blocked: 0, completedToday: 0 }
    }));
    const withdraw = () => fs.writeFileSync(file, '{}');
    if (mode === 'prepare') f.prepare = withdraw;
    if (mode === 'logout') f.prepare = () => { f.signOut(); };
    f.stream = async function* () {
      if (f.requests.length === 1) {
        yield* toolCall();
        if (mode === 'tool') withdraw();
      } else yield* answer('收到');
    };
    async function exchange(request, inference) {
      const pending = f.dispatch('tasks', { request, view }, controller().signal, f.peer);
      await flush();
      const slot = path.join(dir, requestFile);
      const packet = JSON.parse(fs.readFileSync(slot, 'utf8'));
      fs.unlinkSync(slot);
      const { body, nonce } = bridge.open(packet);
      const dialog = { model: inference ? 'busy' : 'idle', messages: [], revision: view };
      if (inference) {
        assert.equal(body.model, true);
        dialog.messages.push({ role: 'user', text: inference.text, cards: [] });
        if (mode !== 'missing') fs.writeFileSync(file, JSON.stringify(bridge.seal(packet.from, {
          turn, nonce, until: inference.until, at: Date.now()
        })));
      }
      const reply = { state: 'ready', until, dialog, ...(inference && { inference }) };
      fs.writeFileSync(path.join(dir, answerFile), JSON.stringify(bridge.seal(packet.from, { nonce, at: Date.now(), reply })));
      const result = await pending;
      assert.equal(result.value?.state, 'ready', mode);
      await flush();
      return body;
    }
    await exchange({ op: 'dialogConnect' });
    const text = '现在几点？';
    await exchange({ op: 'dialogSend', text, turn, revision: view },
      { text, turn, persona: '小鲸鱼', history: [], until: at + 30000 });
    assert.equal(f.requests.length, { missing: 0, prepare: 0, tool: 1, finished: 2, logout: 0, live: 2 }[mode], mode);
    if (mode === 'logout') {
      const stale = await f.dispatch('tasks', { request: { op: 'dialogRead' }, view }, controller().signal, f.peer);
      assert.equal(stale.error.code, 'need-connect');
      assert.equal(fs.existsSync(path.join(dir, requestFile)), false);
      continue;
    }
    if (mode === 'finished') withdraw();
    const posted = await exchange({ op: 'dialogRead' });
    assert.equal(posted.op, 'dialogFinish', mode);
    assert.equal(posted.text, mode === 'live' ? '收到' : '', mode);
  }
});

test('desktop: official logout invalidates the same owner connection, pending model and old epoch', async t => {
  const f = await fixture(t);
  let finish;
  f.prepare = () => new Promise(resolve => { finish = resolve; });
  assert.equal((await f.ask(send)).state, 'streaming');
  await flush();
  assert.equal(f.prepared.length, 1);
  f.signOut();
  assert(f.prepared[0].signal.aborted);
  finish();
  await flush();
  assert.equal(f.requests.length, 0);
  const signedOut = await f.raw(read);
  assert.notEqual(signedOut.value.epoch, f.epoch);
  assert.deepEqual(signedOut.value.messages, []);
  assert.equal((await f.rpc(send)).error.code, 'session-changed');
  assert.equal((await f.raw({ op: 'diagnostics', view })).value.state, 'empty');
});
