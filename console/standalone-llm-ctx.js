// Standalone desktop dialog LLM context: adapts runtime/kernel/providers.js to the
// minimal ctx contract required by integrations/dsh/whale-workspace/lib/workspace-dialog-model.js.
// Zero DSH dependency; no disk reads, state writes, logging or credential exposure.
import { createOpenAICompatProvider, createProviderRouter } from '../runtime/kernel/providers.js';
import { readProviderSecrets } from './standalone-secrets.js';

const PROVIDER_ID = 'deepseek-official';
const PROVIDER_OWNER = '@deepseek-ai/dsh-llm-deepseek-api-key';
const SETTINGS_NS = 'whale-standalone-llm';
const CREDENTIAL_REFERENCE = 'WHALE_STANDALONE_PROVIDER';
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Bidi_Control}\p{Cs}]/gu;
const TOOL_CALL_ID = /^[\w.:-]{1,160}$/;

// route() compares the mounted fiber by identity (===) across lookups, so the
// standalone fiber is frozen once and never rebuilt.
const stableCtx = {};
const stableFiber = Object.freeze({
  state: 2,
  ctx: stableCtx,
  effectiveConfig: Object.freeze({ apiKeyEnv: Object.freeze({ get: () => CREDENTIAL_REFERENCE }) }),
});
stableCtx.fiber = stableFiber;
const stableEntry = Object.freeze({
  options: Object.freeze({ id: SETTINGS_NS, name: PROVIDER_OWNER }),
  fiber: stableFiber,
});

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function describeProvider(provider) {
  try {
    const described = typeof provider?.describe === 'function' ? provider.describe() : null;
    return described && typeof described === 'object' && !Array.isArray(described) ? described : {};
  } catch {
    return {};
  }
}

function normalizeStandaloneSelection(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = cleanString(raw.source);
  if (source !== 'dsh' && source !== 'provider') return null;
  const provider = cleanString(raw.provider);
  const model = cleanString(raw.model);
  if (!provider || !model) return null;
  const reasoningEffort = cleanString(raw.reasoningEffort);
  return { source, provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

function wrapProvider(provider, reasoningEffort) {
  const described = describeProvider(provider);
  const id = cleanString(provider?.id) || cleanString(described.id);
  return {
    id,
    kind: cleanString(provider?.kind) || cleanString(described.kind),
    local: provider?.local === true || described.local === true,
    describe: () => ({ ...described, id: cleanString(described.id) || id }),
    complete: (params = {}) => provider.complete({
      ...params,
      reasoningEffort: reasoningEffort !== undefined
        ? reasoningEffort
        : (typeof params?.reasoningEffort === 'string' ? params.reasoningEffort : ''),
    }),
  };
}

export function buildStandaloneProviderRouter({ cfg = {}, env = process.env, stateDir, dshProvider, fetchImpl } = {}) {
  const config = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
  const environment = env && typeof env === 'object' ? env : {};
  const secrets = stateDir ? readProviderSecrets(stateDir) : {};
  const mergedEnv = { ...environment };
  const vaultEnv = (key, value) => { if (!mergedEnv[key] && value) mergedEnv[key] = value; };
  vaultEnv('DEEPSEEK_API_KEY', secrets.deepseek);
  vaultEnv('OPENAI_API_KEY', secrets.openai);
  const entries = [];
  const ids = new Set();
  const addOpenAI = (options) => {
    const id = typeof options?.id === 'string' ? options.id.trim() : '';
    if (!id || ids.has(id)) return;
    ids.add(id);
    const next = { ...options, id };
    if (secrets[id] && next.kind !== 'ollama' && (!next.apiKeyEnv || !mergedEnv[next.apiKeyEnv])) {
      const secretKey = '__WHALE_VAULT_' + id.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
      vaultEnv(secretKey, secrets[id]);
      next.apiKeyEnv = secretKey;
    }
    entries.push({
      id,
      isDsh: false,
      raw: createOpenAICompatProvider({ ...next, env: mergedEnv, fetchImpl }),
    });
  };
  const dshDesc = describeProvider(dshProvider);
  const dshId = cleanString(dshProvider?.id) || cleanString(dshDesc.id) || (dshProvider ? 'dsh' : '');
  const dshConfigured = Boolean(dshProvider && typeof dshProvider.complete === 'function' && dshId && dshDesc.configured === true);
  if (dshConfigured) {
    ids.add(dshId);
    entries.push({ id: dshId, isDsh: true, raw: dshProvider });
  }
  if (Array.isArray(config.providers)) {
    for (const item of config.providers) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      addOpenAI(item);
    }
  }
  if (!ids.has('deepseek') && cleanString(mergedEnv.DEEPSEEK_API_KEY)) {
    addOpenAI({
      id: 'deepseek',
      kind: 'openai-compat',
      baseUrl: 'https://api.deepseek.com',
      defaultModel: 'deepseek-chat',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
    });
  }
  if (!ids.has('openai') && cleanString(mergedEnv.OPENAI_API_KEY)) {
    addOpenAI({
      id: 'openai',
      kind: 'openai-compat',
      baseUrl: String(mergedEnv.OPENAI_BASE_URL || 'https://api.openai.com').trim(),
      defaultModel: String(mergedEnv.OPENAI_MODEL || 'gpt-4o-mini').trim(),
      apiKeyEnv: 'OPENAI_API_KEY',
    });
  }
  if (!ids.has('ollama') && config?.standaloneOllama?.enabled === true) {
    addOpenAI({
      id: 'ollama',
      kind: 'ollama',
      baseUrl: String(config.standaloneOllama.baseUrl || 'http://127.0.0.1:11434').trim(),
      defaultModel: String(config.standaloneOllama.model || 'qwen2.5:7b').trim(),
    });
  }
  const explicit = normalizeStandaloneSelection(config.standaloneModel);
  const configuredEntries = entries.filter((entry) => describeProvider(entry.raw).configured === true);
  const firstConfigured = configuredEntries.find((entry) => !entry.isDsh) ?? null;
  const dshEntry = entries.find((entry) => entry.isDsh) ?? null;
  const dshDefaultModel = cleanString(dshDesc.defaultModel) || 'deepseek-flash';
  const dshDefaultEffort = cleanString(config?.dsh?.reasoningEffort);
  const hasProviderInputs = (Array.isArray(config.providers) && config.providers.length > 0)
    || Boolean(cleanString(mergedEnv.DEEPSEEK_API_KEY))
    || Boolean(cleanString(mergedEnv.OPENAI_API_KEY));
  const providerEntry = (id) => entries.find((entry) => !entry.isDsh && entry.id === id) ?? null;
  const defaultModelOf = (entry, fallback = 'deepseek-chat') => cleanString(describeProvider(entry.raw).defaultModel) || fallback;
  let active = null;
  if (explicit?.source === 'provider') {
    const chosen = providerEntry(explicit.provider);
    if (chosen) {
      active = {
        source: 'provider',
        entry: chosen,
        model: explicit.model || defaultModelOf(chosen),
        effort: explicit.reasoningEffort || '',
      };
    }
  }
  if (!active && explicit?.source === 'dsh' && dshEntry) {
    active = {
      source: 'dsh',
      entry: dshEntry,
      model: explicit.model || dshDefaultModel,
      effort: explicit.reasoningEffort || dshDefaultEffort || '',
    };
  }
  if (!active && dshEntry && !hasProviderInputs) {
    active = {
      source: 'dsh',
      entry: dshEntry,
      model: (explicit?.source === 'dsh' ? explicit.model : '') || cleanString(config.standaloneModel?.model) || dshDefaultModel,
      effort: (explicit?.source === 'dsh' ? explicit.reasoningEffort : '')
        || cleanString(config.standaloneModel?.reasoningEffort) || dshDefaultEffort || '',
    };
  }
  if (!active && firstConfigured) {
    active = {
      source: 'provider',
      entry: firstConfigured,
      model: defaultModelOf(firstConfigured),
      effort: '',
    };
  }
  if (!active && dshEntry) {
    active = {
      source: 'dsh',
      entry: dshEntry,
      model: (explicit?.source === 'dsh' ? explicit.model : '') || cleanString(config.standaloneModel?.model) || dshDefaultModel,
      effort: (explicit?.source === 'dsh' ? explicit.reasoningEffort : '')
        || cleanString(config.standaloneModel?.reasoningEffort) || dshDefaultEffort || '',
    };
  }
  if (!active && entries.length) {
    active = {
      source: 'provider',
      entry: entries[0],
      model: defaultModelOf(entries[0]),
      effort: '',
    };
  }
  const routing = config?.modelRouting ?? config?.routing ?? null;
  const baseRoute = active
    ? { provider: active.entry.id, model: active.model, reasoningEffort: active.effort || '' }
    : {};
  const listRouter = createProviderRouter({
    providers: entries.map((entry) => wrapProvider(entry.raw, '')),
    routing,
    dsh: baseRoute,
  });
  return Object.freeze({
    list: () => listRouter.list(),
    complete: async (params = {}) => {
      const input = params && typeof params === 'object' ? params : {};
      if (!active) {
        const emptyRouter = createProviderRouter({
          providers: entries.map((entry) => wrapProvider(entry.raw, '')),
          routing,
          dsh: {},
        });
        return emptyRouter.complete(input);
      }
      const requestedModel = cleanString(input.model);
      const requestedEffort = cleanString(input.reasoningEffort);
      let model = active.model;
      if (active.source === 'dsh' && !explicit && requestedModel && requestedModel !== 'deepseek-flash') {
        model = requestedModel;
      }
      let effort = active.effort;
      if (active.source === 'dsh') {
        if (explicit?.reasoningEffort) effort = explicit.reasoningEffort;
        else if (requestedEffort && (requestedEffort !== 'off' || !effort)) effort = requestedEffort;
      } else if (!effort && requestedEffort) {
        effort = requestedEffort;
      }
      const callRoute = { provider: active.entry.id, model, reasoningEffort: effort || '' };
      const callRouter = createProviderRouter({
        providers: entries.map((entry) => wrapProvider(entry.raw, callRoute.reasoningEffort)),
        routing,
        dsh: callRoute,
      });
      return callRouter.complete(input);
    },
  });
}

function contentBlocks(content) {
  if (Array.isArray(content)) return content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return [];
}

function textBlocks(blocks) {
  return blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text);
}

function toOpenAIMessages(system, messages) {
  const output = [];
  if (typeof system === 'string' && system) output.push({ role: 'system', content: system });
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== 'object') continue;
    const blocks = contentBlocks(message.content);
    if (message.role === 'user') {
      const text = textBlocks(blocks).join('\n');
      const images = blocks.filter((block) => block?.type === 'image');
      if (!images.length) {
        output.push({ role: 'user', content: text });
        continue;
      }
      output.push({
        role: 'user',
        content: [
          { type: 'text', text },
          ...images.map((image) => ({
            type: 'image_url',
            image_url: { url: 'data:' + image.mimeType + ';base64,' + image.data },
          })),
        ],
      });
    } else if (message.role === 'assistant') {
      const row = { role: 'assistant', content: textBlocks(blocks).join('\n') };
      const calls = blocks.filter((block) => block?.type === 'tool-call' && typeof block.name === 'string');
      if (calls.length) {
        row.tool_calls = calls.map((call) => ({
          id: String(call.id ?? ''),
          type: 'function',
          function: {
            name: call.name,
            arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
          },
        }));
      }
      output.push(row);
    } else if (message.role === 'tool') {
      output.push({ role: 'tool', tool_call_id: message.toolCallId, content: textBlocks(blocks).join('\n') });
    }
  }
  return output;
}

function toOpenAITools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
}

function cleanText(value) {
  return (typeof value === 'string' ? value : '')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS, '');
}

export function createStandaloneLlmContext({ router, getRouter, supportsImage = false } = {}) {
  const activeRouter = () => (typeof getRouter === 'function' ? getRouter() : router);

  async function* streamTurn(options, callerSignal) {
    const messages = toOpenAIMessages(options?.system, options?.messages);
    const tools = toOpenAITools(options?.tools);
    const tier = options?.model === 'deepseek-v4-pro' ? 'research' : 'chat';
    const signal = callerSignal && options?.signal
      ? AbortSignal.any([callerSignal, options.signal])
      : (options?.signal || callerSignal);
    const res = await activeRouter().complete({
      tier,
      model: options?.model,
      reasoningEffort: options?.reasoningEffort,
      messages,
      tools,
      maxTokens: options?.maxTokens,
      signal,
    });
    if (!res || res.ok !== true) {
      const codes = new Set(['busy', 'overlap', 'timeout', 'turn-failed', 'rejected', 'aborted', 'unavailable']);
      const texts = {
        busy: '当前有一轮对话正在进行，请稍后再试。',
        overlap: '上一轮对话尚未结束，请稍后再试。',
        timeout: '模型响应超时，请稍后再试。',
        'turn-failed': '本轮回复生成失败，请稍后重试。',
        rejected: '本轮请求未被受理，请稍后重试。',
        aborted: '本轮对话已中断。',
        unavailable: '对话服务暂时不可用，请稍后重试。',
      };
      const info = res?.dialogFailure && typeof res.dialogFailure === 'object' ? res.dialogFailure : null;
      const code = info && codes.has(info.code) ? info.code
        : res?.code === 'provider-timeout' ? 'timeout'
        : res?.code === 'provider-aborted' ? 'aborted' : 'unavailable';
      const err = new Error('provider-unavailable');
      err.code = code;
      err.dialogText = texts[code];
      err.accepted = info ? info.accepted === true : code === 'timeout' || code === 'turn-failed';
      throw err;
    }
    const text = cleanText(res.text);
    const toolCalls = Array.isArray(res.toolCalls) ? res.toolCalls : [];
    const hasToolCalls = toolCalls.length > 0;
    let index = 0;
    if (text || !hasToolCalls) {
      yield { type: 'block-start', index, blockType: 'text' };
      yield { type: 'text-delta', index, text };
      yield { type: 'block-end', index, block: { type: 'text', text } };
      index++;
    }
    if (hasToolCalls) {
      for (const call of toolCalls) {
        const id = typeof call?.id === 'string' && TOOL_CALL_ID.test(call.id) ? call.id : 'call_' + index;
        const name = typeof call?.name === 'string' ? call.name : '';
        const args = typeof call?.arguments === 'string' ? call.arguments : JSON.stringify(call?.arguments ?? {});
        yield { type: 'block-start', index, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index, id, name, argumentsDelta: args };
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } };
        index++;
      }
    }
    const outputTokens = res.usage?.completionTokens;
    if (Number.isSafeInteger(outputTokens) && outputTokens >= 0 && outputTokens <= options?.maxTokens) {
      yield { type: 'usage', usage: { outputTokens } };
    }
    yield { type: 'finish', reason: { kind: hasToolCalls ? 'tool-calls' : 'stop' } };
  }

  const llm = {
    listProviders: () => [{ id: PROVIDER_ID }],
    listConfigurableProviders: () => [{ provider: PROVIDER_ID, settingsNs: SETTINGS_NS, settingsPath: [] }],
    prepareCall(controls, callerSignal) {
      return {
        config: {
          provider: controls.provider,
          model: controls.model,
          maxTokens: controls.maxTokens,
          reasoningEffort: controls.reasoningEffort,
        },
        inputModalities: supportsImage ? ['text', 'image'] : ['text'],
        stream(options) { return streamTurn(options, callerSignal); },
      };
    },
  };

  // 'deepseek-flash' as the gate selection lets route() accept every desktop
  // choice (auto/undefined, deepseek-flash, deepseek-pro); 'deepseek-v4-pro'
  // would reject the default auto choice and every op:'read' configuration check.
  const services = new Map([
    ['agentDefaultModel', { currentSelection: () => ({ provider: PROVIDER_ID, model: 'deepseek-flash' }) }],
    ['loader', { entries: () => [stableEntry] }],
    ['credentials', {
      describe(ref) {
        return Promise.resolve({
          configured: ref === CREDENTIAL_REFERENCE && Boolean(activeRouter()?.list?.().some((provider) => provider?.configured === true)),
        });
      },
    }],
    ['llm', llm],
  ]);
  return { get(name) { return services.get(name); } };
}
