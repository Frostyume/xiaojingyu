// 控制台记忆管理路由（从 src/bridge.js 迁出）：长期记忆总览 / 个人记忆增删清。
// 零行为变化：状态码、错误文本与响应字段与原 bridge.js 逐字一致；未命中时立即返回 false。
import { buildWeeklyGrowthReport, renderWeeklyReportMarkdown } from '../runtime/kernel/growth-report.js';

export function createMemoryRouteHandler(deps = {}) {
  const source = deps && typeof deps === 'object' ? deps : {};
  const getMemoryStore = typeof source.getMemoryStore === 'function' ? source.getMemoryStore : () => null;
  const listPersonalFacts = typeof source.listPersonalFacts === 'function' ? source.listPersonalFacts : () => [];
  const getCuriosityLoop = typeof source.getCuriosityLoop === 'function' ? source.getCuriosityLoop : () => null;
  const getDreamStatus = typeof source.getDreamStatus === 'function' ? source.getDreamStatus : null;
  const runDream = typeof source.runDream === 'function' ? source.runDream : null;
  const decideDreamProposal = typeof source.decideDreamProposal === 'function' ? source.decideDreamProposal : null;
  const tickCuriosity = typeof source.tickCuriosity === 'function' ? source.tickCuriosity : null;
  const getCfg = typeof source.getCfg === 'function' ? source.getCfg : () => ({});
  const getRoot = typeof source.getRoot === 'function' ? source.getRoot : () => '';
  const getGithubState = typeof source.getGithubState === 'function' ? source.getGithubState : () => null;
  const getPaperState = typeof source.getPaperState === 'function' ? source.getPaperState : () => null;
  const PERSONAL_MEMORY_SOURCE = typeof source.personalMemorySource === 'string' && source.personalMemorySource
    ? source.personalMemorySource : 'personal';

  return async function handleMemoryRequest({ req, url, readBody, sendJson }) {
    const method = req.method, pathname = url.pathname;
    const known =
      (method === 'GET' && (pathname === '/api/memory/facts' || pathname === '/api/memory/personal' ||
        pathname === '/api/memory/curiosity' || pathname === '/api/memory/dream' || pathname === '/api/memory/weekly-report')) ||
      (method === 'POST' && (pathname === '/api/memory/personal' || pathname === '/api/memory/personal/delete' ||
        pathname === '/api/memory/personal/clear' || pathname === '/api/memory/curiosity' || pathname === '/api/memory/dream'));
    if (!known) return false;
    const memoryStore = getMemoryStore();
    if (method === 'GET' && pathname === '/api/memory/weekly-report') {
      const loop = getCuriosityLoop();
      const dreamLogs = getDreamStatus ? (() => { try { return getDreamStatus({ limit: 10 }); } catch { return null; } })() : null;
      const curiosityState = loop ? (() => { try { return { items: loop.list({ limit: 50 }) }; } catch { return null; } })() : null;
      const facts = (() => { try { return listPersonalFacts(200); } catch { return []; } })();
      const report = buildWeeklyGrowthReport({
        root: getRoot(),
        cfg: getCfg(),
        personalMemory: { facts },
        dreamLogs,
        curiosityState,
        githubState: getGithubState(),
        paperState: getPaperState(),
      });
      const format = String(url.searchParams.get('format') ?? 'json').toLowerCase();
      if (format === 'markdown' || format === 'md') {
        sendJson({ ok: true, format: 'markdown', markdown: renderWeeklyReportMarkdown(report), report });
        return true;
      }
      sendJson(report);
      return true;
    }
    if (method === 'GET' && pathname === '/api/memory/curiosity') {
      const loop = getCuriosityLoop();
      if (!loop) {
        sendJson({ ok: true, config: { enabled: false }, stats: { pending: 0, asked: 0, snoozed: 0, resolved: 0, dismissed: 0, expired: 0, total: 0, askedToday: 0, dueNow: 0 }, items: [] });
        return true;
      }
      const status = String(url.searchParams.get('status') ?? '').trim();
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      const nowMs = Date.now();
      const rawStats = loop.stats(nowMs);
      const rawItems = loop.list({ status, limit });
      const items = rawItems.map((it) => ({
        ...it,
        question_text: it.questionText,
        ask_count: it.askCount,
        max_asks: it.maxAsks,
        last_asked_at: it.lastAskedAt,
        next_ask_at: it.nextAskAt,
        resolution_note: it.resolutionNote,
        first_seen_at: it.firstSeenAt,
        updated_at: it.updatedAt,
      }));
      const snoozed = rawItems.filter((it) => (it.status === 'pending' || it.status === 'asked') && Number(it.nextAskAt) > nowMs + 60_000).length;
      sendJson({ ok: true, config: loop.config(), stats: { ...rawStats, snoozed: Number(rawStats.snoozed ?? snoozed) }, items });
      return true;
    }
    if (method === 'POST' && pathname === '/api/memory/curiosity') {
      const loop = getCuriosityLoop();
      if (!loop) { sendJson({ ok: false, error: '主动追问队列未启用' }, 503); return true; }
      const body = await readBody();
      const action = String(body.action ?? '').trim();
      if (action === 'answer') {
        const res = loop.handleReply({ id: body.id || null, text: String(body.text ?? body.answerText ?? ''), memoryStore });
        sendJson(res, res.ok ? 200 : 400);
        return true;
      }
      if (action === 'snooze') {
        const res = loop.snooze(String(body.id ?? ''), body.hours ?? body.snoozeHours);
        sendJson(res, res.ok ? 200 : 400);
        return true;
      }
      if (action === 'dismiss') {
        const res = loop.dismiss(String(body.id ?? ''), String(body.note ?? '已忽略'));
        sendJson(res, res.ok ? 200 : 400);
        return true;
      }
      if (action === 'create') {
        const subject = String(body.subject ?? '').trim();
        const questionText = String(body.questionText ?? body.question ?? '').trim();
        const dedupKey = String(body.dedupKey ?? `manual:${subject}:${Date.now()}`).trim();
        const res = loop.enqueue({ dedupKey, category: body.category || 'manual', priority: body.priority, subject, questionText, evidence: body.evidence || {} });
        sendJson(res, res.ok ? 200 : 400);
        return true;
      }
      if (action === 'tick') {
        const res = tickCuriosity ? await tickCuriosity() : await loop.tick();
        sendJson({ ok: res?.ok !== false, ...res, stats: loop.stats() });
        return true;
      }
      sendJson({ ok: false, error: '未知 action（支持 answer/snooze/dismiss/create/tick）' }, 400);
      return true;
    }
    if (method === 'GET' && pathname === '/api/memory/dream') {
      if (!getDreamStatus) {
        sendJson({ ok: true, config: { enabled: false }, latestRun: null, runs: [], proposals: [], associations: [] });
        return true;
      }
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 10));
      sendJson(getDreamStatus({ limit }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/memory/dream') {
      const body = await readBody();
      const action = String(body.action ?? '').trim();
      if (action === 'run') {
        if (!runDream) { sendJson({ ok: false, error: '梦境整理引擎未启用' }, 503); return true; }
        const res = await runDream(String(body.trigger ?? 'manual'));
        sendJson({ ok: res?.ok !== false, ...res }, res?.ok === false ? 409 : 200);
        return true;
      }
      if (action === 'decide-proposal') {
        if (!decideDreamProposal) { sendJson({ ok: false, error: '梦境提案审批未启用' }, 503); return true; }
        const res = decideDreamProposal({ proposalId: body.proposalId || body.id, decision: body.decision });
        sendJson(res, res.ok ? 200 : 400);
        return true;
      }
      sendJson({ ok: false, error: '未知 action（支持 run/decide-proposal）' }, 400);
      return true;
    }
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
      if (body.id !== undefined && body.id !== null && body.id !== '') {
        const editId = Number(body.id);
        if (!Number.isInteger(editId) || editId <= 0) {
          sendJson({ ok: false, error: 'id 无效' }, 400);
          return true;
        }
        if (typeof memoryStore.update !== 'function') {
          sendJson({ ok: false, error: '当前记忆存储不支持原地更新' }, 501);
          return true;
        }
        const updated = memoryStore.update(editId, {
          ...(body.topic !== undefined ? { topic: topic || '手动记录' } : {}),
          fact: fact.slice(0, 500),
        });
        if (!updated) {
          sendJson({ ok: false, error: '未找到要修改的记忆条目' }, 404);
          return true;
        }
        sendJson({ ok: true, updated, facts: listPersonalFacts(50) });
        return true;
      }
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
