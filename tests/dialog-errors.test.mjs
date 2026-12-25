import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDshProviderAdapter, createProviderRouter } from '../runtime/kernel/providers.js';
import { createStandaloneLlmContext } from '../console/standalone-llm-ctx.js';
import { createDesktopDialog } from '../integrations/dsh/whale-workspace/lib/desktop-dialog.js';

const VIEW = '1'.repeat(32);
const turnId = n => n.toString(16).padStart(32, '0');
const dialogTexts = {
  busy: '当前有一轮对话正在进行，请稍后再试。',
  overlap: '上一轮对话尚未结束，请稍后再试。',
  timeout: '模型响应超时，请稍后再试。',
  'turn-failed': '本轮回复生成失败，请稍后重试。',
  rejected: '本轮请求未被受理，请稍后重试。',
  aborted: '本轮对话已中断。',
  unavailable: '对话服务暂时不可用，请稍后重试。',
};

function typedError(code, accepted) {
  const err = new Error('independent-chat-' + code);
  err.code = code;
  err.dialogText = dialogTexts[code];
  err.accepted = accepted;
  return err;
}

function openDialog(t, invoke, wrapCtx) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-dialog-err-'));
  const adapter = createDshProviderAdapter({
    id: 'dsh', defaultModel: 'deepseek-flash', invoke, healthCheck: () => ({ ok: true }),
  });
  const router = createProviderRouter({
    providers: [adapter],
    dsh: { provider: 'dsh', model: 'deepseek-flash', reasoningEffort: 'low' },
  });
  const baseCtx = createStandaloneLlmContext({ router });
  const ctx = wrapCtx ? wrapCtx(baseCtx) : baseCtx;
  const dialog = createDesktopDialog(ctx, dir);
  const lifetime = new AbortController();
  const peer = { principal: { kind: 'owner' }, signal: lifetime.signal };
  t.after(() => {
    dialog.dispose();
    lifetime.abort();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const call = (body) => dialog.request(body, new AbortController().signal, peer);

  async function readFrame() {
    const res = await call({ op: 'read', view: VIEW });
    assert.equal(res.ok, true, JSON.stringify(res));
    return res.value;
  }
  async function settle() {
    const deadline = Date.now() + 5000;
    while (true) {
      const value = await readFrame();
      if (value.state !== 'streaming') return value;
      if (Date.now() > deadline) throw new Error('dialog turn did not settle');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  async function send(turn, text = '今晚过得怎么样') {
    const epoch = (await readFrame()).epoch;
    const res = await call({ op: 'send', view: VIEW, turn, epoch, text });
    assert.equal(res.ok, true, JSON.stringify(res));
    return settle();
  }
  return { dialog, call, readFrame, send };
}

test('dialog failure chain maps provider/router/ctx/model rejections to whitelisted error { code, text, accepted }', async t => {
  const cases = [
    ['busy', false], ['overlap', false], ['timeout', true], ['turn-failed', true],
    ['rejected', false], ['aborted', false], ['unavailable', false],
  ];
  for (const [code, accepted] of cases) {
    const d = openDialog(t, async () => { throw typedError(code, accepted); });
    const value = await d.send(turnSeed(code));
    assert.equal(value.state, 'error', code);
    assert.ok(value.error, 'expected error payload for ' + code);
    assert.deepEqual(Object.keys(value.error).sort(), ['accepted', 'code', 'text']);
    assert.equal(value.error.code, code);
    assert.equal(value.error.accepted, accepted, code);
    assert.equal(value.error.text, dialogTexts[code]);
  }

  const plain = openDialog(t, async () => {
    const err = new Error('private stack detail credential-redacted');
    err.stack = 'Error: private stack detail\n    at C:\\secret\\bridge.js:123';
    throw err;
  });
  const failed = await plain.send(turnId(500));
  assert.equal(failed.state, 'error');
  assert.deepEqual(failed.error, { code: 'unavailable', text: dialogTexts.unavailable, accepted: false });
  assert.doesNotMatch(JSON.stringify(failed), /private stack|credential-redacted|bridge\.js/i);

  const unsafeText = openDialog(t, async () => {
    const err = typedError('busy', false);
    err.dialogText = 'Error: secret stack at C:\\private\\x.js:1';
    throw err;
  });
  const scrubbed = await unsafeText.send(turnId(501));
  assert.equal(scrubbed.state, 'error');
  assert.equal(scrubbed.error.code, 'busy');
  assert.equal(scrubbed.error.text, dialogTexts.busy);
  assert.doesNotMatch(scrubbed.error.text, /secret|stack|private/i);

  const unknownCode = openDialog(t, async () => { throw typedError('internal-db-error', true); });
  const fallback = await unknownCode.send(turnId(502));
  assert.equal(fallback.state, 'error');
  assert.equal(fallback.error.code, 'unavailable');
  assert.equal(fallback.error.accepted, true);

  const cleared = await d_clear(plain);
  assert.equal(cleared.state, 'ready');
  assert.equal('error' in cleared, false);

  async function d_clear(target) {
    const res = await target.call({ op: 'clear', view: VIEW, epoch: (await target.readFrame()).epoch });
    assert.equal(res.ok, true, JSON.stringify(res));
    return res.value;
  }
});

function turnSeed(code) {
  let hash = 0;
  for (const ch of code) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return (hash % 0xffff + 1000).toString(16).padStart(32, '0');
}

test('internal validation failures expose state error without error payload, and stop/clear drop stale error state', async t => {
  const brokenStream = openDialog(t, async () => ({ ok: true, text: 'unused' }), baseCtx => ({
    get(name) {
      if (name !== 'llm') return baseCtx.get(name);
      const llm = baseCtx.get('llm');
      return {
        ...llm,
        prepareCall(config, signal) {
          const call = llm.prepareCall(config, signal);
          return { ...call, stream() {
            return (async function* () {
              yield { type: 'block-start', index: 0, blockType: 'text' };
              yield { type: 'text-delta', index: 0, text: 'private partial' };
              yield { type: 'block-end', index: 0, block: { type: 'text', text: 'mismatch' } };
              yield { type: 'finish', reason: { kind: 'stop' } };
            })();
          } };
        },
      };
    },
  }));
  const internal = await brokenStream.send(turnId(600));
  assert.equal(internal.state, 'error');
  assert.equal('error' in internal, false, JSON.stringify(internal));
  assert.doesNotMatch(JSON.stringify(internal), /mismatch|private partial/);

  let releaseInvoke;
  const slow = openDialog(t, ({ signal }) => new Promise((resolve, reject) => {
    releaseInvoke = () => reject(typedError('aborted', true));
    signal?.addEventListener?.('abort', () => reject(typedError('aborted', true)), { once: true });
  }));
  const epoch = (await slow.readFrame()).epoch;
  const started = await slow.call({ op: 'send', view: VIEW, turn: turnId(601), epoch, text: '正在生成' });
  assert.equal(started.ok, true);
  assert.equal(started.value.state, 'streaming');
  for (let i = 0; i < 50 && !releaseInvoke; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(typeof releaseInvoke, 'function');

  const stopped = await slow.call({ op: 'stop', view: VIEW, turn: turnId(601), epoch });
  assert.equal(stopped.ok, true);
  releaseInvoke();
  await new Promise(resolve => setTimeout(resolve, 30));
  const afterStop = await slow.readFrame();
  assert.equal(afterStop.state, 'stopped');
  assert.equal('error' in afterStop, false, JSON.stringify(afterStop));
});
