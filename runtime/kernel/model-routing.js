// 模型 / effort 路由与 fallback（纯函数）。
//
// 解析顺序（先命中先用）：
//   1. 群级覆盖：simulation.groupProfiles[key].model
//   2. 任务档位：routing.tiers[<chat|reflection|research>]
//   3. 备用链路：routing.fallback[]（provider 故障/模型下线时降级）
//   4. 基础配置：dsh.provider / dsh.model / dsh.reasoningEffort
//
// 去重按 provider+model+effort；空 provider/model 的条目会被忽略或补齐基础值。
//
// 隐私感知（V3.0）：
//   - public / 缺省：与原实现完全一致
//   - private：routing.privateTier 与本地 Provider 路由排前，其余保持原有兜底
//   - local-only：硬隔离，仅保留本地 Provider 路由；无本地路由返回 []，绝不回退云端 base

export const ROUTE_TIERS = Object.freeze(['chat', 'reflection', 'research']);
export const PRIVACY_LEVELS = Object.freeze(['public', 'private', 'local-only']);
export const DEFAULT_LOCAL_PROVIDERS = Object.freeze(['ollama', 'lm-studio', 'local-openai']);

export function normalizeRouteEntry(entry, base) {
  if (!entry) return null;
  if (typeof entry === 'string') {
    // 支持 "provider/model" 或只写 "model"
    const [maybeProvider, maybeModel] = entry.includes('/') ? entry.split('/') : [null, entry];
    entry = { provider: maybeProvider ?? undefined, model: maybeModel };
  }
  if (typeof entry !== 'object' || Array.isArray(entry)) return null;
  const provider = String(entry.provider ?? base.provider ?? '').trim();
  const model = String(entry.model ?? base.model ?? '').trim();
  if (!provider || !model) return null;
  const effort = entry.effort === null ? '' : String(entry.effort ?? base.effort ?? '').trim();
  return { provider, model, effort };
}

export function routeSignature(route) {
  return `${route.provider}/${route.model}@${route.effort || '-'}`;
}

export function resolveModelRoutes({
  tier = 'chat',
  routing = null,
  dsh = {},
  groupProfile = null,
  privacy = 'public',
  localProviders = null,
} = {}) {
  const base = normalizeRouteEntry({}, {
    provider: dsh.provider || 'deepseek-official',
    model: dsh.model || 'deepseek-flash',
    effort: dsh.reasoningEffort || ''
  }) ?? { provider: 'deepseek-official', model: 'deepseek-flash', effort: '' };
  const localSource = Array.isArray(localProviders) || localProviders instanceof Set
    ? [...localProviders]
    : DEFAULT_LOCAL_PROVIDERS;
  const localSet = new Set(
    localSource
      .filter((value) => typeof value === 'string' && value.trim())
      .map((value) => value.trim().toLowerCase())
  );
  const isLocal = (route) => localSet.has(route.provider.toLowerCase());
  const routes = [];
  const addTo = (list, entry) => {
    const route = normalizeRouteEntry(entry, base);
    if (!route) return;
    if (list.some((r) => routeSignature(r) === routeSignature(route))) return;
    list.push(route);
  };
  const add = (entry) => addTo(routes, entry);
  const enabled = routing?.enabled !== false;
  if (enabled) {
    if (groupProfile?.model) add(groupProfile.model);
    if (groupProfile?.provider || groupProfile?.effort) {
      add({
        provider: groupProfile.provider ?? base.provider,
        model: groupProfile.model ?? base.model,
        effort: groupProfile.effort ?? base.effort
      });
    }
    add(routing?.tiers?.[tier]);
    for (const fallback of (Array.isArray(routing?.fallback) ? routing.fallback : [])) add(fallback);
  }
  add(base);
  if (privacy === 'local-only') {
    // 隐私硬隔离：仅保留本地 Provider 路由，privateTier 优先；无本地路由返回 []，绝不回退云端 base。
    const localRoutes = [];
    if (routing?.privateTier) addTo(localRoutes, routing.privateTier);
    for (const route of routes) addTo(localRoutes, route);
    return localRoutes.filter(isLocal);
  }
  if (privacy === 'private') {
    // 隐私优先：privateTier 与本地 Provider 路由排前，其余按原顺序兜底，仍保持去重。
    const ordered = [];
    if (routing?.privateTier) addTo(ordered, routing.privateTier);
    for (const route of routes) if (isLocal(route)) addTo(ordered, route);
    for (const route of routes) if (!isLocal(route)) addTo(ordered, route);
    return ordered;
  }
  return routes;
}
