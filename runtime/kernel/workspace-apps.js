// DSH may ask for an inventory and stage one narrowly typed change. A QQ
// owner's grant to read the inventory cannot authorize a configuration write.
import { createHash, randomBytes } from 'node:crypto';
import { readConfigSnapshot } from './config-backup.js';
import { applyConfigPatch, validateConfigPatch } from './config-schema.js';
import { FEATURE_BOARDS, FEATURE_CARDS, cardEnabled, cardFor, cardSwitchKey,
  evaluateDependencies, valueAtPath } from '../control/feature-control.js';
import { LIFE_MODULE_ADAPTERS, normalizeLifeModules, adapterEnabled } from '../../services/social/life/config.js';

const modules = [
  ['paper', 'paper', '论文推送'], ['github', 'github', 'GitHub监控'],
  ['calendarMorning', 'calendar', '日历晨报'], ['rssDigest', 'rss', 'RSS摘要'],
  ['weeklyReview', 'weekly', '每周回顾'],
];
const minute = 60000;
const denied = { state: 'denied' };
const code = () => randomBytes(6).toString('hex');
const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const time = at => Number.isSafeInteger(at) && at > 0 && at <= 253402300799999 ? at : null;
const scope = cfg => cfg.simulation?.lifeButler;
const master = cfg => scope(cfg)?.enabled === true;
const adapterConfig = (cfg, id) => ({ ...scope(cfg)?.adapters?.[id], ...cfg.simulation?.life?.adapters?.[id] });
const mismatch = () => { throw new Error('workspace configuration changed'); };
const verb = on => on ? '开启' : '关闭';

export function createWorkspaceApps({ cfg, db, now, writer, life, resync, allowed, mailStatus, documentStatus, githubPullStatus, buildStatus, paperStatus }) {
  let pending, grant, proposal;
  function reset() { pending = grant = proposal = null; }
  function current(row) { const at = now(); return !!row && at >= row.at && at < row.until; }
  function expire() {
    if (!current(pending)) pending = null;
    if (!current(grant)) grant = proposal = null;
    if (!current(proposal)) proposal = null;
  }

  function consent(text, reference, messageId) {
    expire();
    if (text === '撤销应用台') {
      reset();
      return { text: '应用台访问和待确认的开关申请已撤销，已保存的配置保持不变。' };
    }
    const fresh = row => current(row) && Number.isSafeInteger(reference) &&
      reference + 999 >= row.at && reference <= now() + 999 && allowed();
    const request = pending;
    if (request && text === '授权应用台 ' + request.code && fresh(request)) {
      const at = now(), id = digest([messageId, request.peer, request.code]);
      return {
        text: '已授权此页面查看功能开关与连接摘要，15 分钟后失效。修改仍需逐项确认。随时发送“撤销应用台”。',
        id,
        committed() {
          if (request !== pending || !fresh(request)) return;
          grant = { peer: request.peer, at, until: at + 15 * minute, id, owner: String(cfg.ownerQQ) };
          pending = proposal = null;
        },
      };
    }
    const change = proposal;
    if (change && text === change.command && !change.approved && fresh(change) &&
        current(grant) && change.grant === grant.id) {
      return {
        text: '已同意' + verb(change.enabled) + change.label + '。请回到原页面应用一次，当前配置尚未改变。',
        id: change.ticket,
        committed() {
          if (change === proposal && fresh(change) && current(grant) && change.grant === grant.id) change.approved = true;
        },
      };
    }
    return { text: '没有匹配的有效应用台申请。请核对页面上的完整指令和有效期。' };
  }

  // The scheduler's nextRunFor() predicts a time. Query durable jobs instead.
  // Do not call health.snapshot(): it may initialize missing records on a read.
  function observe(id, adapter) {
    try {
      const health = db.get('SELECT state, last_success FROM life_sync_state WHERE adapter=?', adapter || id);
      const job = db.get("SELECT MIN(run_after) AS due FROM jobs WHERE type='life.push' AND state='pending' " +
        "AND (dedupe_key GLOB ? OR dedupe_key GLOB ?) AND json_valid(payload_json) " +
        "AND json_extract(payload_json,'$.module')=? AND json_extract(payload_json,'$.text') IS NULL",
        'life:push:' + id + ':*', 'life:push:initial:' + id + ':*', id);
      return { state: health?.state, lastSuccess: time(health?.last_success), nextRun: time(job?.due) };
    } catch { return null; }
  }

  function inventory() {
    const config = scope(cfg);
    const on = master(cfg);
    const source = normalizeLifeModules(config?.modules);
    const service = life();
    const loaded = on && service?.started === true && service.config?.enabled === true &&
      service.ownerKey === String(cfg.ownerQQ);
    const rows = modules.map(([id, , label]) => {
      const enabled = source[id].enabled;
      const adapter = LIFE_MODULE_ADAPTERS[id];
      const origin = adapterConfig(cfg, adapter);
      const standalone = ['calendar-ics', 'rss'].includes(adapter) && origin.enabled === true;
      const missing = (id === 'github' && !source.github.repos.length) ||
        (id === 'calendarMorning' && !String(origin.url || '').trim()) ||
        (id === 'rssDigest' && !source.rssDigest.feeds.length && !String(origin.url || '').trim());
      const registered = loaded && service.config.modules?.[id]?.enabled === true && (!adapter || (adapterEnabled(service.config, adapter) &&
        service.adapters?.some(item => item.id === adapter && item.enabled === true)));
      const meta = enabled && registered ? observe(id, adapter) : null;
      let status = 'off';
      if (enabled) {
        if (!on) status = 'parent';
        else if (missing) status = 'setup';
        else if (!registered) status = 'unloaded';
        else if (!meta) status = 'unknown';
        else if (meta.state === 'disabled') status = 'auth';
        else if (['open', 'degraded'].includes(meta.state)) status = 'error';
        else status = meta.nextRun ? 'loaded' : 'unqueued';
      }
      // Health is historical per adapter. Even a successful sync does not
      // establish the current account, a delivery receipt or a future run.
      return { id, label, enabled, status, standalone, missing, editable: enabled || (on && !missing),
        lastSuccess: meta?.lastSuccess ?? null, next: meta?.nextRun ?? null };
    });
    const boards = FEATURE_BOARDS.map(board => ({
      label: board.label,
      items: FEATURE_CARDS.filter(c => c.board === board.id && !modules.some(([, key]) => key === c.id)).map(c => ({
        label: c.label, enabled: cardEnabled(c, cfg),
        missing: evaluateDependencies(c, cfg).filter(d => !d.soft && !d.ok).map(d => d.label),
      })),
    })).filter(group => group.items.length);
    return { master: on, rows, boards };
  }

  // Return local counts only. Never forward account records or probe a remote inbox.
  function mailSummary() {
    const unknown = { state: 'unknown' };
    try {
      const data = mailStatus();
      const { state, gmail, outlook, qq, qqAvailable, until } = data;
      if (state === 'disabled' || state === 'setup') return { state };
      if (state !== 'paired' || !time(until) || until <= now()) return unknown;
      const hasQq = Object.hasOwn(data, 'qq') || Object.hasOwn(data, 'qqAvailable');
      if (hasQq && (!Number.isSafeInteger(qq) || qq <= 0 || typeof qqAvailable !== 'boolean')) return unknown;
      if (![gmail, outlook].every(count => Number.isSafeInteger(count) && count >= 0)) return unknown;
      const total = gmail + outlook + (hasQq ? qq : 0);
      if (total < 1 || total > 8) return unknown;
      return { state, gmail, outlook, until, ...(hasQq ? { qq, qqAvailable } : {}) };
    } catch { return unknown; }
  }

  // Only an authorized view needs this summary. Never forward library rows or errors.
  function documents() {
    if (documentStatus == null) return { state: 'disabled', count: 0, until: null };
    try {
      const { state, count, until } = documentStatus();
      if (state === 'empty' && count === 0 && until === null) return { state, count, until };
      if (state === 'ready' && Number.isSafeInteger(count) && count > 0 && count <= 32 &&
          time(until) && until > now()) return { state, count, until };
    } catch { /* A document status failure must not interrupt other applications. */ }
    return { state: 'unavailable', count: 0, until: null };
  }

  // The application grant covers settings. Only the independently authorized
  // owner snapshot can confirm coverage. Never return repository or PR fields.
  function pullSummary(apps) {
    const row = apps.rows.find(item => item.id === 'github');
    const github = normalizeLifeModules(scope(cfg)?.modules).github;
    row.pullsEnabled = row.enabled && github.metrics.pulls === true;
    const unavailable = { state: 'unavailable' };
    if (!apps.master || !row.pullsEnabled || !github.repos.length) return unavailable;
    try {
      const { state, configured, covered, at } = githubPullStatus();
      const age = now() - at;
      if (state === 'ready' && configured === github.repos.length && configured <= 20 &&
          Number.isSafeInteger(covered) && covered >= 0 && covered <= configured &&
          time(at) && age >= 0 && age < 86400000) return { state, configured, covered, at };
    } catch { /* Invalid or unavailable samples do not affect the application controls. */ }
    return unavailable;
  }

  // A local capability check only. The application grant cannot approve a build query.
  function buildSummary(apps) {
    const row = apps.rows.find(item => item.id === 'github');
    if (apps.master && row.enabled && !row.missing) {
      try {
        if (buildStatus()?.state === 'ready') return { state: 'ready' };
      } catch { /* Keep the other application controls available. */ }
    }
    return { state: 'unavailable' };
  }

  // Only the owner's paper policy can report consent. A module switch or
  // an earlier successful sync alone says nothing about this mode.
  function paperSummary(apps) {
    const unavailable = { state: 'unavailable' };
    try {
      const { state, hasKeywords, daily, time, timezone } = paperStatus();
      if (!['setup', 'available', 'active', 'paused'].includes(state) ||
          typeof hasKeywords !== 'boolean' || typeof daily !== 'boolean' ||
          typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) ||
          typeof timezone !== 'string' || !/^[A-Za-z0-9_+:/-]{1,64}$/.test(timezone)) return unavailable;
      if (['available', 'active'].includes(state) && (!apps.master || !hasKeywords || !daily ||
          !apps.rows.some(row => row.id === 'paper' && row.enabled))) return unavailable;
      new Intl.DateTimeFormat('en', { timeZone: timezone });
      return { state, hasKeywords, daily, time, timezone };
    } catch { return unavailable; }
  }

  function sourceFile() {
    return JSON.parse(readConfigSnapshot(writer.configFile).bytes.toString('utf8').replace(/^\uFEFF/, ''));
  }
  function version(file) {
    return digest([grant.id, cfg.ownerQQ, master(cfg), scope(cfg), adapterConfig(cfg, 'calendar-ics'), adapterConfig(cfg, 'rss'), file]);
  }
  function view(result) {
    const info = inventory();
    if (typeof mailStatus === 'function') info.mail = mailSummary();
    let revision = '';
    try { revision = version(sourceFile()); } catch { /* keep the inventory read-only */ }
    if (proposal && proposal.revision !== revision) { proposal = null; result = 'changed'; }
    const review = proposal ? { command: proposal.command, until: proposal.until, id: proposal.id,
      enabled: proposal.enabled, ticket: proposal.ticket, approved: proposal.approved } : null;
    return { state: 'ready', until: grant.until, apps: { ...info, revision, review }, result };
  }

  function patch(id, enabled, file) {
    const row = modules.find(([key]) => key === id);
    const card = row && cardFor(row[1]);
    if (!card || typeof enabled !== 'boolean' || (enabled && !master(cfg)) ||
        String(file.ownerQQ) !== String(cfg.ownerQQ)) mismatch();
    const key = cardSwitchKey(card);
    if (key !== 'simulation.lifeButler.modules.' + id + '.enabled') mismatch();
    let current = file;
    for (const part of key.split('.').slice(0, -1)) {
      if (!Object.hasOwn(current, part)) break;
      current = current[part];
      if (!current || typeof current !== 'object' || Array.isArray(current)) mismatch();
    }
    const live = valueAtPath(cfg, key, false);
    if (typeof live !== 'boolean' || live === enabled || valueAtPath(file, key, false) !== live) mismatch();
    if (enabled) {
      if (!master(file) || !inventory().rows.find(r => r.id === id)?.editable) mismatch();
      // A disk edit made before the page was opened can name a different
      // source from the loaded one. Never silently activate the older target.
      const settings = obj => normalizeLifeModules(scope(obj)?.modules)[id];
      if (digest(settings(cfg)) !== digest(settings(file))) mismatch();
      const adapter = LIFE_MODULE_ADAPTERS[id];
      if (adapter === 'calendar-ics' || adapter === 'rss') {
        const target = obj => String(adapterConfig(obj, adapter).url || '').trim();
        if (target(cfg) !== target(file)) mismatch();
      }
    }
    const result = validateConfigPatch(cfg, { [key]: enabled });
    if (!result.ok || Object.keys(result.values).length !== 1 || result.values[key] !== enabled) mismatch();
    return { key, values: result.values, label: row[2] };
  }

  function apply(body, deadline, ownsLock) {
    const change = proposal;
    if (!change || body.ticket !== change.ticket) return view('changed');
    if (!change.approved) return view('waiting');
    // Consume before the first write. A lost reply must never reapply the operation.
    proposal = null;
    const check = () => {
      if (!current(grant) || !current(change) || grant.owner !== String(cfg.ownerQQ) || grant.id !== change.grant || now() >= deadline ||
          !allowed() || !ownsLock()) mismatch();
    };
    let key;
    try {
      check();
      const saved = writer.update(file => {
        check();
        if (version(file) !== change.revision) mismatch();
        const next = patch(change.id, change.enabled, file);
        key = next.key;
        return applyConfigPatch(file, next.values);
      }, 'workspace', check);
      if (!saved?.changed || valueAtPath(sourceFile(), key) !== change.enabled) return view('verify');
      const config = scope(cfg);
      config.modules ??= {};
      config.modules[change.id] ??= {};
      config.modules[change.id].enabled = change.enabled;
      resync([key]);
      return view('saved');
    } catch {
      if (!current(grant) || grant.owner !== String(cfg.ownerQQ) || !allowed()) { reset(); return denied; }
      return view('verify');
    }
  }

  function execute(peer, body, deadline, ownsLock) {
    expire();
    if (!allowed()) return denied;
    if (body.op === 'appClose') {
      if (pending?.peer === peer) pending = null;
      if (grant?.peer === peer) grant = proposal = null;
      return { state: 'closed' };
    }
    if (body.op === 'appConnect' && grant?.peer !== peer) {
      if (pending && pending.peer !== peer) return { state: 'busy' };
      const at = now();
      pending ??= { peer, at, code: code(), until: at + 2 * minute };
    }
    if (pending?.peer === peer && ['appConnect', 'appRead'].includes(body.op)) {
      return { state: 'pending', code: pending.code, until: pending.until };
    }
    if (grant?.peer !== peer) return denied;
    if (body.op === 'appConnect' || body.op === 'appRead') {
      // Checking local file grants can be slow. Keep it off the switch write path.
      const reply = view();
      if (!current(grant) || grant.owner !== String(cfg.ownerQQ) || !allowed()) return denied;
      if (typeof paperStatus === 'function') reply.apps.projectPapers = paperSummary(reply.apps);
      if (typeof buildStatus === 'function') reply.apps.githubBuilds = buildSummary(reply.apps);
      reply.apps.documents = documents();
      if (typeof githubPullStatus === 'function') reply.apps.githubPulls = pullSummary(reply.apps);
      if (!current(grant) || grant.owner !== String(cfg.ownerQQ) || !allowed()) return denied;
      return reply;
    }
    if (body.op === 'appApply') return apply(body, deadline, ownsLock);
    if (body.op === 'appCancel') {
      if (proposal?.ticket !== body.ticket) return view('changed');
      proposal = null;
      return view('cancelled');
    }
    if (body.op !== 'appPrepare' || proposal) return view('changed');
    try {
      const file = sourceFile();
      if (version(file) !== body.revision) return view('changed');
      const { id, enabled, revision } = body;
      const { label } = patch(id, enabled, file);
      const at = now();
      proposal = { id, enabled, revision, grant: grant.id, label, at, until: Math.min(grant.until, at + 2 * minute),
        command: '确认开关 ' + verb(enabled) + ' ' + label + ' ' + code(), ticket: randomBytes(16).toString('hex'), approved: false };
      return view();
    } catch { return view('changed'); }
  }
  return { execute, consent, reset, expire, active(id) {
    expire();
    return !!grant && (id === grant.id || (proposal?.approved === true && id === proposal.ticket));
  } };
}
