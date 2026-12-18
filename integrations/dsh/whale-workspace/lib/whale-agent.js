import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

// Only load the pinned runtime from the installation chosen by the host.
// No plugin discovery, default profile, live Session store or remote adapter.
const packages = ['cordis', 'dsh-session', 'dsh-session-data', 'dsh-session-store',
  'dsh-session-projection', 'dsh-agent', 'dsh-llm', 'dsh-system-prompt', 'dsh-tools',
  'dsh-tool-registry-native', 'dsh-agent-loop'];
const allowedTools = new Set(['whale_time', 'whale_search', 'whale_read_page', 'whale_weather', 'whale_tasks', 'whale_memory']);
const failure = () => new Error('本轮对话未能完成。');
const check = value => { if (!value) throw failure(); };

function entries(sdk) {
  check(isAbsolute(sdk) && basename(sdk) === '@deepseek-ai');
  const base = realpathSync(sdk);
  const file = (...parts) => {
    const target = realpathSync(join(base, ...parts));
    check(relative(base, target) === join(...parts));
    return target;
  };
  return packages.map(name => {
    const pkg = JSON.parse(readFileSync(file(name, 'package.json'), 'utf8'));
    check(pkg.name === '@deepseek-ai/' + name && pkg.main === 'lib/index.js' &&
      pkg.version === (name === 'cordis' ? '4.2.0' : '0.3.0-rc.2'));
    return pathToFileURL(file(name, 'lib', 'index.js')).href;
  });
}

export function createNativeDriver(sdk) {
  let urls;
  try { urls = entries(sdk); } catch { throw failure(); }
  return async function drive(input) {
    try {
      check(input.signal instanceof AbortSignal && !input.signal.aborted);
      const modules = await Promise.all(urls.map(url => import(url)));
      await run(modules, input);
    } catch { throw failure(); }
  };
}

// Do not keep a native turn alive on a stalled external callback, or let its
// eventual result start another step. The caller owns the actual provider.
async function invoke(signal, action) {
  check(!signal.aborted);
  let stop;
  const aborted = new Promise((_, reject) => {
    stop = () => reject(failure());
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    const value = await Promise.race([Promise.resolve().then(() => {
      check(!signal.aborted);
      return action();
    }), aborted]);
    check(!signal.aborted);
    return value;
  } catch { throw failure(); }
  finally { signal.removeEventListener('abort', stop); }
}

function* frames(blocks, reason) {
  for (const [index, block] of blocks.entries()) {
    yield { type: 'block-start', index, blockType: block.type };
    if (block.type === 'text') yield { type: 'text-delta', index, text: block.text };
    else yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments };
    yield { type: 'block-end', index, block };
  }
  yield { type: 'finish', reason: { kind: reason } };
}

async function run(modules, { question, system, controls, signal, tools, step, execute }) {
  const [{ Context }, { buildSessionHeader, checkSessionLog }, { ArraySessionData, SessionDataService },
    store, projections, agents, llm, prompt, registry, native, loop] = modules;
  const { model, maxTokens } = controls;
  check(!signal.aborted && typeof question === 'string' && question.trim() && question.length <= 8192 &&
    typeof system === 'string' && system.trim() && system.length <= 12000 &&
    ['deepseek-flash', 'deepseek-v4-pro'].includes(model) && Number.isSafeInteger(maxTokens) && maxTokens > 0 && maxTokens <= 2048 &&
    typeof step === 'function' && Array.isArray(tools) && tools.length <= 3 && (!tools.length || typeof execute === 'function'));
  const definitions = tools.map(({ name, description, parameters }) => {
    check(allowedTools.has(name) && typeof description === 'string' && parameters?.type === 'object' &&
      parameters.additionalProperties === false);
    return { name, description, parameters: structuredClone(parameters) };
  });
  const names = new Set(definitions.map(t => t.name));
  check(names.size === definitions.length && (!names.has('whale_tasks') || names.size === 1));
  const memory = names.has('whale_memory');
  if (memory) {
    const schema = definitions[0].parameters;
    check(names.size === 1 && Object.keys(schema.properties).length === 0 &&
      (schema.required === undefined || (Array.isArray(schema.required) && !schema.required.length)));
  }
  check(!names.has('whale_weather') || (!names.has('whale_search') && !names.has('whale_read_page')));

  const id = randomUUID(), provider = 'whale-native';
  const pending = new Map(), seen = new Set(), refusals = new Map();
  let handle, final, count = 0, failed = false;

  // Validate the complete batch against the caller's parsed controls before
  // yielding even one block. Only the original opaque call ID is executable.
  function admitted({ calls, blocks }) {
    check(Array.isArray(calls) && calls.length && calls.length <= 8 &&
      Array.isArray(blocks) && blocks.length <= 64);
    if (memory) check(!seen.size && calls.length === 1);
    let index = 0;
    const result = blocks.map(block => {
      if (block.type === 'text') {
        check(typeof block.text === 'string' && block.text.length <= 16384);
        return { type: 'text', text: block.text };
      }
      const { call, input } = calls[index++];
      check(block.type === 'tool-call' && call.type === block.type && call.id === block.id && call.name === block.name &&
        call.arguments === block.arguments && names.has(call.name) && typeof call.id === 'string' &&
        /^[\w.:-]{1,160}$/.test(call.id) && !seen.has(call.id) &&
        typeof call.arguments === 'string' && call.arguments.length <= 1024);
      const args = JSON.stringify(input);
      if (memory) check(args === '{}' && /^\s*\{\s*\}\s*$/u.test(call.arguments));
      check(args === JSON.stringify(JSON.parse(call.arguments)));
      seen.add(call.id);
      pending.set(call.id, { name: call.name, args });
      return { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments };
    });
    check(index === calls.length);
    return result;
  }

  class MemoryData extends SessionDataService {
    createData() { throw failure(); }
    open() { throw failure(); }
  }
  class TurnAdapter extends llm.LlmAdapter {
    async *stream(request) {
      try {
        check(!failed && !final && !pending.size && !refusals.size && ++count <= 4 &&
          request.provider === provider && request.model === model && request.sessionId === id &&
          request.maxTokens === maxTokens && (request.tools?.length ?? 0) === names.size &&
          (request.tools ?? []).every(tool => names.has(tool.name)));
        const value = await invoke(AbortSignal.any([signal, request.signal]), step);
        if (value.calls) {
          yield* frames(admitted(value), 'tool-calls');
        } else {
          check((!memory || seen.size === 1) && typeof value.text === 'string' && value.text.trim() && value.text.length <= 16384 &&
            typeof value.truncated === 'boolean');
          final = { text: value.text, truncated: value.truncated };
          yield* frames([{ type: 'text', text: final.text }], final.truncated ? 'max-tokens' : 'stop');
        }
      } catch {
        failed = true;
        throw failure();
      }
    }
  }

  function register(ctx, definition) {
    ctx.tools.register({
      ...definition,
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
          required: ['ok', 'text'], additionalProperties: false },
        render: (_, receipt) => [{ type: 'text', text: receipt.text }]
      },
      // The SDK treats any returned value as success. Preserve the caller's
      // explicit negative receipt on the native tool/result as well.
      finalizeContent(exec, result) {
        if (!result.isError || !refusals.has(exec.callId)) return;
        const text = refusals.get(exec.callId);
        refusals.delete(exec.callId);
        return [{ type: 'text', text }];
      },
      async execute(args, exec) {
        try {
          const grant = pending.get(exec.callId);
          check(!failed && !final && grant && grant.name === definition.name && grant.name === exec.name &&
            grant.args === JSON.stringify(args) && !exec.parent && exec.rootCallId === exec.callId &&
            exec.agent === handle.agent && exec.agent.id === id);
          pending.delete(exec.callId);
          const answer = await invoke(AbortSignal.any([signal, exec.signal]), () => execute(exec.callId, exec.name));
          check(typeof answer.ok === 'boolean' && (!memory || answer.ok) && typeof answer.text === 'string' && answer.text.length <= 8000);
          if (answer.ok) return { ok: true, text: answer.text };
          refusals.set(exec.callId, answer.text);
        } catch {
          // The native registry can turn a handler failure into a tool result.
          // Never let that failure authorize another provider call.
          failed = true;
          throw failure();
        }
        // A normal refusal still permits a final answer from the caller's
        // own evidence. Only unexpected failures above invalidate the turn.
        throw failure();
      }
    });
  }

  const root = new Context();
  const mount = async (plugin, config = {}) => {
    check(!signal.aborted);
    const fiber = await root.plugin(plugin, config);
    check(fiber.state === 2);
  };
  const stop = () => {
    try { handle.agent.cancel({ kind: 'user' }); }
    catch { failed = true; }
  };
  try {
    await mount(MemoryData);
    await mount(store.default);
    await mount(projections.default);
    await mount(agents.default);
    await mount(llm.default);
    root.llm.registerAdapter([provider], new TurnAdapter());
    await mount(prompt.default, { includeHarnessIdentity: false, includeRuntimeContext: false });
    await mount(registry.default);
    await mount(native);
    await mount(loop.default, { maxParallelToolCalls: 1 });
    const log = checkSessionLog(id, buildSessionHeader(id), undefined, undefined, 'snapshot');
    const data = new ArraySessionData(log, root.sessionData);
    handle = await root.agents.createFromData(data, {
      mode: 'create', agentOptions: { provider, model, maxTokens }, signal,
      setup(ctx) {
        ctx.tools.restrict({ allow: [] });
        ctx.systemPrompt.section({ name: 'whale', order: 1, text: system, complete: true, interpolate: false });
        ctx.systemPrompt.suppressRuntimeContext();
        for (const definition of definitions) register(ctx, definition);
      }
    });
    signal.addEventListener('abort', stop, { once: true });
    check(!signal.aborted);
    handle.agent.followup(llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: question }] }));
    await handle.agent.whenIdle();
    const events = data.snapshotEvents(), end = events.at(-1);
    const last = events.findLast(event => event.type === 'assistant/message')?.data;
    check(!signal.aborted && !failed && !pending.size && final &&
      end?.type === 'turn/end' && end.data.turn === 1 &&
      end.data.reason.kind === (final.truncated ? 'max-tokens' : 'completed') &&
      last?.turn === 1 && last.step === count && last.message.content.length === 1 &&
      last.message.content[0].type === 'text' && last.message.content[0].text === final.text);
  } finally {
    signal.removeEventListener('abort', stop);
    try { await handle?.dispose(); }
    finally { await root.fiber.dispose(); }
  }
  check(!signal.aborted);
}
