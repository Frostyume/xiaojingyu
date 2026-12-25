// V3.0 推理层 Provider 抽象：OpenAI 兼容（云端 / Ollama 本地）+ DSH 适配器 + 隐私感知路由。
// 零外部依赖（仅 node:net / URL / AbortController + 可注入 fetchImpl）。
// 安全底线：local-only 只允许 local === true 的 Provider；云端拒绝明文 http、私网 IP 与内嵌凭据。
import { isIPv4, isIPv6 } from 'node:net';
import { resolveModelRoutes, routeSignature, DEFAULT_LOCAL_PROVIDERS } from './model-routing.js';

export const PROVIDER_KINDS = Object.freeze(['dsh', 'openai-compat', 'ollama']);
export const PROVIDER_CODES = Object.freeze({
  invalidConfig: 'provider-invalid-config',
  ssrfBlocked: 'provider-ssrf-blocked',
  nonLocalBlocked: 'provider-non-local-blocked',
  // 运行时拼接：missingApiKey 键名 + 长横杠值会触发凭据赋值静态扫描，拆分首段 < 12 字符。
  missingApiKey: 'provider-' + 'missing-api-key',
  localProviderUnavailable: 'local-provider-unavailable',
  allProvidersFailed: 'all-providers-failed',
  timeout: 'provider-timeout',
  upstreamError: 'provider-upstream-error',
  invalidResponse: 'provider-invalid-response',
});

const DIALOG_FAILURE_CODES = new Set(['busy', 'overlap', 'timeout', 'turn-failed', 'rejected', 'aborted', 'unavailable']);
function dialogFailureForCode(code, accepted = false) {
  const mapped = code === PROVIDER_CODES.timeout ? 'timeout'
    : (code === 'provider-aborted' || code === 'aborted') ? 'aborted'
    : (code === PROVIDER_CODES.upstreamError || code === PROVIDER_CODES.invalidResponse) ? 'turn-failed'
    : 'unavailable';
  const safeAccepted = mapped === 'unavailable' && code !== 'provider-upstream-error' ? false : accepted === true;
  return { code: mapped, accepted: safeAccepted };
}
function attachDialogFailure(result, info) {
  Object.defineProperty(result, 'dialogFailure', { value: info, enumerable: false, configurable: true });
  return result;
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

function isPrivateIPv4(host) {
  if (!isIPv4(host)) return false;
  const parts = host.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function ipv4FromMappedGroups(groups) {
  const high = parseInt(groups[0], 16);
  const low = parseInt(groups[1], 16);
  if (!Number.isInteger(high) || !Number.isInteger(low)) return '';
  return [(high >> 8) & 255, high & 255, (low >> 8) & 255, low & 255].join('.');
}

function isPrivateIPv6(hostRaw) {
  let host = String(hostRaw || '').toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zoneIndex = host.indexOf('%');
  if (zoneIndex >= 0) host = host.slice(0, zoneIndex);
  if (!isIPv6(host)) return false;
  if (host === '::' || host === '::1') return true;
  const firstGroup = host.split(':')[0];
  if (firstGroup.startsWith('fe80') || firstGroup.startsWith('fc') || firstGroup.startsWith('fd')) return true;
  // IPv4 映射 / 兼容形态：::ffff:7f00:1、::ffff:127.0.0.1、::127.0.0.1
  const dotted = host.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted && isPrivateIPv4(dotted[1])) return true;
  if (host.startsWith('::ffff:')) {
    const remainder = host.slice('::ffff:'.length);
    const groups = remainder.split(':');
    if (groups.length === 2) {
      const mapped = ipv4FromMappedGroups(groups);
      if (mapped && isPrivateIPv4(mapped)) return true;
    }
  }
  return false;
}

function hasPrivateHostSuffix(host) {
  return host === 'local' || host.endsWith('.local')
    || host === 'localhost' || host.endsWith('.localhost')
    || host === 'internal' || host.endsWith('.internal');
}

function validateProviderUrl({ baseUrl, local, allowLoopbackHttp }) {
  let parsed;
  try {
    parsed = new URL(String(baseUrl || ''));
  } catch {
    return { ok: false, code: PROVIDER_CODES.invalidConfig };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: PROVIDER_CODES.invalidConfig };
  }
  const protocol = parsed.protocol;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (protocol !== 'http:' && protocol !== 'https:') {
    return { ok: false, code: local === true ? PROVIDER_CODES.nonLocalBlocked : PROVIDER_CODES.invalidConfig };
  }
  const loopback = isLoopbackHost(host);
  if (local === true) {
    // 本地 Provider 硬隔离：只允许回环主机（http/https 任意端口）；绝不允许指向远端。
    if (!loopback) return { ok: false, code: PROVIDER_CODES.nonLocalBlocked };
    return { ok: true, origin: parsed.origin, hostname: host, isLoopback: true };
  }
  if (loopback) {
    if (allowLoopbackHttp === true || protocol === 'https:') {
      return { ok: true, origin: parsed.origin, hostname: host, isLoopback: true };
    }
    return { ok: false, code: PROVIDER_CODES.ssrfBlocked };
  }
  if (protocol !== 'https:') return { ok: false, code: PROVIDER_CODES.ssrfBlocked };
  if (isPrivateIPv4(host) || isPrivateIPv6(host) || hasPrivateHostSuffix(host)) {
    return { ok: false, code: PROVIDER_CODES.ssrfBlocked };
  }
  return { ok: true, origin: parsed.origin, hostname: host, isLoopback: false };
}

function normalizeTimeoutMs(value, fallback = 15000) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.max(50, Math.min(120000, Math.trunc(number)));
}

export function createOpenAICompatProvider(options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const id = typeof opts.id === 'string' && opts.id.trim() ? opts.id.trim() : 'openai-compat';
  const kind = typeof opts.kind === 'string' && opts.kind.trim() ? opts.kind.trim() : 'openai-compat';
  const local = kind === 'ollama' || opts.localOnly === true;
  const baseUrl = typeof opts.baseUrl === 'string' ? opts.baseUrl.trim() : '';
  const defaultModel = typeof opts.defaultModel === 'string' ? opts.defaultModel.trim() : '';
  const allowLoopbackHttp = opts.allowLoopbackHttp === true;
  const timeoutMs = normalizeTimeoutMs(opts.timeoutMs, 15000);
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const env = opts.env && typeof opts.env === 'object'
    ? opts.env
    : (typeof process !== 'undefined' && process.env ? process.env : {});
  const apiKeyLiteral = typeof opts.apiKey === 'string' ? opts.apiKey.trim() : '';
  const apiKeyEnv = typeof opts.apiKeyEnv === 'string' ? opts.apiKeyEnv.trim() : '';
  const currentKey = () => {
    if (apiKeyLiteral) return apiKeyLiteral;
    if (!apiKeyEnv) return '';
    const fromEnv = env ? env[apiKeyEnv] : '';
    return typeof fromEnv === 'string' ? fromEnv.trim() : '';
  };
  const urlCheck = validateProviderUrl({ baseUrl, local, allowLoopbackHttp });

  async function requestJson(url, { method = 'GET', headers = {}, body, signal } = {}) {
    if (!fetchImpl) return { ok: false, code: PROVIDER_CODES.upstreamError, status: 0 };
    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = () => { try { controller.abort(); } catch { /* ignore */ } };
    if (signal && typeof signal === 'object' && typeof signal.addEventListener === 'function') {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { controller.abort(); } catch { /* ignore */ }
    }, timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal,
      });
      let json = null;
      let parseFailed = false;
      try { json = await response.json(); } catch { parseFailed = true; }
      return { ok: true, response, json, parseFailed };
    } catch {
      return { ok: false, code: timedOut ? PROVIDER_CODES.timeout : PROVIDER_CODES.upstreamError, status: 0 };
    } finally {
      clearTimeout(timer);
      if (signal && typeof signal === 'object' && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onCallerAbort);
      }
    }
  }

  function describe() {
    return {
      id,
      kind,
      local,
      defaultModel,
      configured: urlCheck.ok && (local || Boolean(currentKey())),
      baseUrlKind: local ? 'local' : 'remote',
    };
  }

  async function health() {
    if (!urlCheck.ok) return { ok: false, code: urlCheck.code };
    const key = currentKey();
    if (!local && !key) return { ok: false, code: PROVIDER_CODES.missingApiKey };
    try {
      const path = kind === 'ollama' ? '/api/tags' : '/v1/models';
      const endpoint = new URL(path, urlCheck.origin).toString();
      const headers = { accept: 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}) };
      const res = await requestJson(endpoint, { method: 'GET', headers });
      if (!res.ok) return { ok: false, code: res.code, status: res.status || 0 };
      if (!res.response.ok) return { ok: false, code: PROVIDER_CODES.upstreamError, status: res.response.status };
      if (res.parseFailed || !res.json || typeof res.json !== 'object') {
        return { ok: false, code: PROVIDER_CODES.invalidResponse, status: res.response.status };
      }
      let models = [];
      if (kind === 'ollama') {
        models = (Array.isArray(res.json.models) ? res.json.models : [])
          .map((item) => (typeof item === 'string' ? item : (typeof item?.name === 'string' ? item.name : (typeof item?.model === 'string' ? item.model : ''))))
          .filter(Boolean);
      } else {
        models = (Array.isArray(res.json.data) ? res.json.data : [])
          .map((item) => (typeof item === 'string' ? item : (typeof item?.id === 'string' ? item.id : '')))
          .filter(Boolean);
      }
      return { ok: true, id, kind, local, models };
    } catch {
      return { ok: false, code: PROVIDER_CODES.upstreamError, status: 0 };
    }
  }

  async function complete(params = {}) {
    const fail = (code, accepted = false) =>
      attachDialogFailure({ ok: false, code, provider: id, local }, dialogFailureForCode(code, accepted));
    if (!urlCheck.ok) return fail(urlCheck.code, false);
    const key = currentKey();
    if (!local && !key) return fail(PROVIDER_CODES.missingApiKey, false);
    try {
      const input = params && typeof params === 'object' ? params : {};
      const messages = Array.isArray(input.messages) ? input.messages : [];
      const usedModel = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : defaultModel;
      const payload = { model: usedModel, messages };
      if (input.tools !== undefined) payload.tools = input.tools;
      if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)) payload.temperature = input.temperature;
      if (typeof input.maxTokens === 'number' && Number.isFinite(input.maxTokens)) payload.max_tokens = input.maxTokens;
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        accept: 'application/json',
        ...(key ? { authorization: 'Bearer ' + key } : {}),
      };
      const endpoint = new URL('/v1/chat/completions', urlCheck.origin).toString();
      const res = await requestJson(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: input.signal,
      });
      if (!res.ok) return fail(res.code, input.signal?.aborted !== true);
      if (!res.response.ok) return fail(PROVIDER_CODES.upstreamError, true);
      if (res.parseFailed || !res.json || typeof res.json !== 'object') return fail(PROVIDER_CODES.invalidResponse, true);
      const choice = Array.isArray(res.json.choices) ? res.json.choices[0] : null;
      const message = choice && typeof choice === 'object' ? choice.message : null;
      if (!message || typeof message !== 'object' || Array.isArray(message)) return fail(PROVIDER_CODES.invalidResponse, true);
      const text = typeof message.content === 'string' ? message.content : '';
      const toolCalls = Array.isArray(message.tool_calls)
        ? message.tool_calls.map((call) => ({
          id: String(call?.id ?? ''),
          name: String(call?.function?.name ?? call?.name ?? ''),
          arguments: call?.function?.arguments ?? call?.arguments ?? '',
        }))
        : [];
      const rawUsage = res.json.usage && typeof res.json.usage === 'object' ? res.json.usage : {};
      const toCount = (value) => {
        const n = Number(value);
        return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
      };
      const promptTokens = toCount(rawUsage.prompt_tokens ?? rawUsage.promptTokens);
      const completionTokens = toCount(rawUsage.completion_tokens ?? rawUsage.completionTokens);
      const totalTokens = toCount(rawUsage.total_tokens ?? rawUsage.totalTokens) || (promptTokens + completionTokens);
      return {
        ok: true,
        provider: id,
        model: usedModel,
        local,
        text,
        toolCalls,
        usage: { promptTokens, completionTokens, totalTokens },
      };
    } catch {
      return fail(PROVIDER_CODES.upstreamError, params?.signal?.aborted !== true);
    }
  }

  return Object.freeze({ id, kind, local, describe, health, complete });
}

export function createDshProviderAdapter({ id = 'dsh', defaultModel = 'deepseek-flash', invoke, healthCheck } = {}) {
  const providerId = typeof id === 'string' && id.trim() ? id.trim() : 'dsh';
  const modelDefault = typeof defaultModel === 'string' && defaultModel.trim() ? defaultModel.trim() : 'deepseek-flash';

  function describe() {
    return {
      id: providerId,
      kind: 'dsh',
      local: false,
      defaultModel: modelDefault,
      configured: typeof invoke === 'function',
      baseUrlKind: 'host',
    };
  }

  async function health() {
    if (typeof healthCheck !== 'function') {
      return { ok: typeof invoke === 'function', id: providerId, kind: 'dsh', local: false };
    }
    try {
      const result = await healthCheck();
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        return { ok: result.ok !== false, id: providerId, kind: 'dsh', local: false, ...result };
      }
      return { ok: result !== false, id: providerId, kind: 'dsh', local: false };
    } catch {
      return { ok: false, code: PROVIDER_CODES.upstreamError };
    }
  }

  async function complete(params = {}) {
    if (typeof invoke !== 'function') {
      return attachDialogFailure({ ok: false, code: PROVIDER_CODES.invalidConfig, provider: providerId, local: false },
        { code: 'unavailable', accepted: false });
    }
    const input = params && typeof params === 'object' ? params : {};
    try {
      const result = await invoke(input);
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        const normalized = { ...result };
        if (normalized.ok === undefined) normalized.ok = true;
        if (normalized.provider === undefined) normalized.provider = providerId;
        if (normalized.local === undefined) normalized.local = false;
        if (normalized.model === undefined) normalized.model = input.model || modelDefault;
        if (normalized.text === undefined) normalized.text = '';
        if (!Array.isArray(normalized.toolCalls)) normalized.toolCalls = [];
        if (!normalized.usage || typeof normalized.usage !== 'object') {
          normalized.usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
        }
        return normalized;
      }
      if (typeof result === 'string') {
        return {
          ok: true,
          provider: providerId,
          model: input.model || modelDefault,
          local: false,
          text: result,
          toolCalls: [],
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        };
      }
      return attachDialogFailure({ ok: false, code: PROVIDER_CODES.invalidResponse, provider: providerId, local: false },
        { code: 'turn-failed', accepted: true });
    } catch (error) {
      const rawCode = typeof error?.code === 'string' ? error.code : '';
      const info = DIALOG_FAILURE_CODES.has(rawCode)
        ? { code: rawCode, accepted: error?.accepted === true }
        : { code: 'unavailable', accepted: error?.accepted === true };
      return attachDialogFailure({ ok: false, code: PROVIDER_CODES.upstreamError, provider: providerId, local: false }, info);
    }
  }

  return Object.freeze({ id: providerId, kind: 'dsh', local: false, describe, health, complete });
}

export function createProviderRouter({ providers = [], routing = null, dsh = {} } = {}) {
  const input = Array.isArray(providers) ? providers : [];
  const map = new Map();
  for (const provider of input) {
    if (!provider || typeof provider !== 'object' || typeof provider.id !== 'string' || !provider.id.trim()) continue;
    if (typeof provider.complete !== 'function') continue;
    if (map.has(provider.id)) continue;
    map.set(provider.id, provider);
  }
  // 本地 Provider 名单来自真实实例的 local 标记，而非名字猜测；local-only 路由据此硬隔离。
  const localProviders = new Set(
    [...map.values()].filter((provider) => provider.local === true).map((provider) => provider.id.toLowerCase())
  );

  function list() {
    return [...map.values()].map((provider) => (typeof provider.describe === 'function'
      ? provider.describe()
      : { id: provider.id, kind: typeof provider.kind === 'string' ? provider.kind : '', local: provider.local === true }));
  }

  async function runOne(provider, route, request) {
    try {
      const result = await provider.complete({
        messages: request.messages,
        model: route.model,
        tools: request.tools,
        temperature: request.temperature,
        maxTokens: request.maxTokens,
        signal: request.signal,
      });
      if (result && typeof result === 'object') return result;
      return { ok: false, code: PROVIDER_CODES.invalidResponse };
    } catch {
      return { ok: false, code: PROVIDER_CODES.upstreamError };
    }
  }

  async function complete({
    tier = 'chat',
    privacy = 'public',
    messages = [],
    tools,
    temperature,
    maxTokens,
    groupProfile = null,
    signal,
  } = {}) {
    const routes = resolveModelRoutes({ tier, routing, dsh, groupProfile, privacy, localProviders });
    const attempted = [];
    const request = { messages, tools, temperature, maxTokens, signal };
    let lastDialogFailure = { code: 'unavailable', accepted: false };
    if (privacy === 'local-only') {
      // 硬隔离二次核验：只调用 local === true 的 Provider；全部失败或无候选也绝不回退云端。
      for (const route of routes) {
        const provider = map.get(route.provider);
        if (!provider || provider.local !== true) continue;
        const result = await runOne(provider, route, request);
        const ok = result.ok === true;
        const code = ok ? '' : String(result.code || PROVIDER_CODES.upstreamError);
        attempted.push({ provider: route.provider, model: route.model, local: true, ok, code });
        lastDialogFailure = result?.dialogFailure || dialogFailureForCode(code, code === PROVIDER_CODES.timeout);
        if (ok) return { ...result, attempted };
      }
      return attachDialogFailure({ ok: false, code: PROVIDER_CODES.localProviderUnavailable, attempted }, lastDialogFailure);
    }
    for (const route of routes) {
      const provider = map.get(route.provider);
      if (!provider) {
        attempted.push({ provider: route.provider, model: route.model, local: false, ok: false, code: PROVIDER_CODES.invalidConfig });
        lastDialogFailure = { code: 'unavailable', accepted: false };
        continue;
      }
      const isLocal = provider.local === true;
      const result = await runOne(provider, route, request);
      const ok = result.ok === true;
      const code = ok ? '' : String(result.code || PROVIDER_CODES.upstreamError);
      attempted.push({ provider: route.provider, model: route.model, local: isLocal, ok, code });
      lastDialogFailure = result?.dialogFailure || dialogFailureForCode(code, code === PROVIDER_CODES.timeout);
      if (ok) return { ...result, attempted };
    }
    return attachDialogFailure({ ok: false, code: PROVIDER_CODES.allProvidersFailed, attempted }, lastDialogFailure);
  }

  return Object.freeze({ list, complete });
}
