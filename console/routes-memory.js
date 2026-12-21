// 控制台记忆管理路由（从 src/bridge.js 迁出）：长期记忆总览 / 个人记忆增删清。
// 零行为变化：状态码、错误文本与响应字段与原 bridge.js 逐字一致；未命中时立即返回 false。
export function createMemoryRouteHandler(deps = {}) {
  const source = deps && typeof deps === 'object' ? deps : {};
  const getMemoryStore = typeof source.getMemoryStore === 'function' ? source.getMemoryStore : () => null;
  const listPersonalFacts = typeof source.listPersonalFacts === 'function' ? source.listPersonalFacts : () => [];
  const PERSONAL_MEMORY_SOURCE = typeof source.personalMemorySource === 'string' && source.personalMemorySource
    ? source.personalMemorySource : 'personal';

  return async function handleMemoryRequest({ req, url, readBody, sendJson }) {
    const method = req.method, pathname = url.pathname;
    const known =
      (method === 'GET' && (pathname === '/api/memory/facts' || pathname === '/api/memory/personal')) ||
      (method === 'POST' && (pathname === '/api/memory/personal' || pathname === '/api/memory/personal/delete' ||
        pathname === '/api/memory/personal/clear'));
    if (!known) return false;
    const memoryStore = getMemoryStore();
    if (method === 'GET' && pathname === '/api/memory/facts') {
      if (!memoryStore) { sendJson({ ok: false, error: '长期记忆未启用' }, 503); return true; }
      const scope = String(url.searchParams.get('scope') ?? '').trim();
      const origin = String(url.searchParams.get('source') ?? '').trim();
      const query = String(url.searchParams.get('query') ?? '').trim().toLowerCase();
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
      const facts = memoryStore.list({ scope, source: origin, limit: 1000 })
        .filter((fact) => !query || `${fact.topic} ${fact.fact} ${fact.scope} ${fact.source}`.toLowerCase().includes(query))
        .slice(0, limit)
        .map((fact) => ({
          id: fact.id,
          scope: fact.scope,
          ownerKey: fact.ownerKey || '',
          source: fact.source || '',
          topic: fact.topic || '',
          fact: fact.fact,
          weight: fact.weight,
          confidence: fact.confidence,
          lastSeenAt: fact.lastSeenAt,
          expiresAt: fact.expiresAt
        }));
      sendJson({ ok: true, facts, total: facts.length, stats: memoryStore.stats() });
      return true;
    }
    if (method === 'GET' && pathname === '/api/memory/personal') {
      if (!memoryStore) { sendJson({ ok: false, error: '长期记忆未启用' }, 503); return true; }
      const query = String(url.searchParams.get('query') ?? '').trim().toLowerCase();
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 100));
      const facts = listPersonalFacts(1000)
        .filter((fact) => !query || `${fact.topic} ${fact.fact}`.toLowerCase().includes(query))
        .slice(0, limit)
        .map((fact) => ({
          id: fact.id,
          topic: fact.topic || '',
          fact: fact.fact,
          weight: fact.weight,
          confidence: fact.confidence,
          lastSeenAt: fact.lastSeenAt
        }));
      sendJson({ ok: true, facts, total: facts.length, stats: memoryStore.stats() });
      return true;
    }
    if (method === 'POST' && pathname === '/api/memory/personal') {
      if (!memoryStore) { sendJson({ ok: false, error: '长期记忆未启用' }, 503); return true; }
      const body = await readBody();
      const fact = String(body.fact ?? '').trim();
      const topic = String(body.topic ?? '').trim().slice(0, 60);
      if (!fact) { sendJson({ ok: false, error: 'fact 不能为空' }, 400); return true; }
      memoryStore.remember({
        scope: 'global',
        ownerKey: null,
        topic: topic || '手动记录',
        fact: fact.slice(0, 500),
        source: PERSONAL_MEMORY_SOURCE,
        confidence: 0.9
      });
      sendJson({ ok: true, facts: listPersonalFacts(50) });
      return true;
    }
    if (method === 'POST' && pathname === '/api/memory/personal/delete') {
      if (!memoryStore) { sendJson({ ok: false, error: '长期记忆未启用' }, 503); return true; }
      const body = await readBody();
      const id = Number(body.id);
      if (!Number.isFinite(id)) { sendJson({ ok: false, error: 'id 无效' }, 400); return true; }
      sendJson({ ok: true, removed: memoryStore.forget(id), facts: listPersonalFacts(50) });
      return true;
    }
    if (method === 'POST' && pathname === '/api/memory/personal/clear') {
      if (!memoryStore) { sendJson({ ok: false, error: '长期记忆未启用' }, 503); return true; }
      const facts = listPersonalFacts(1000);
      for (const fact of facts) memoryStore.forget(fact.id);
      sendJson({ ok: true, cleared: facts.length, facts: [] });
      return true;
    }
    return false;
  };
}
