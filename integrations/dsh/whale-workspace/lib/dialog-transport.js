import { createDialogModel, previewDialogInput } from './workspace-dialog-model.js';
import { pairedTaskQuestion, validRequest } from './task-link.js';

const shape = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join(',') === keys;
const plain = (s, max) => typeof s === 'string' && !!s.trim() && s.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(s);
const invalid = () => { throw new Error('invalid private dialog'); };

const opaque = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

function requireContext(link, body, now, internal = false) {
  if (!validRequest(body, internal) || link?.authorized !== true || !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(link.until) || link.until <= now || link.until - now > 900000) invalid();
}

function versionedSend(body) {
  return body.op === 'dialogSync' || body.op === 'dialogSyncOff' ||
    (body.op === 'dialogSend' && Object.hasOwn(body, 'revision'));
}

function inspectContext(result, body, link, now) {
  requireContext(link, body, now);
  if (result?.state === 'stale' && shape(result, 'state')) return { state: 'stale' };
  if (!shape(result, 'history,persona,revision,state,until') || result.state !== 'context' ||
      link.until !== result.until || result.revision !== body.revision || !plain(result.persona, 1200) ||
      !Array.isArray(result.history) || result.history.length > 10) invalid();
  for (const row of result.history) {
    if (!shape(row, 'role,text') || !['user', 'assistant'].includes(row.role) || !plain(row.text, 1200)) invalid();
  }
  const { persona, history, omitted } = previewDialogInput({
    persona: result.persona, history: result.history, draftBytes: body.draftBytes,
  });
  return { state: 'context', revision: result.revision, remainingMs: link.until - now, persona, history, omitted };
}

// A timeline is a read-only projection. It may outlive a five-minute
// suggestion, but cannot carry action handles, calendar labels or URLs.
function validDayTimeline(card, text, now, match, relative) {
  const timeline = card.timeline;
  const keys = relative ? 'date,day,expires,expiresInMs,gaps,partial,rows' : 'date,day,expires,gaps,partial,rows';
  if (!match(card, 'detail,kind,timeline,title') || card.kind !== 'calendar' || !match(timeline, keys)) return false;
  const { day, date, partial, rows, gaps, expires } = timeline;
  if (!['今天', '明天'].includes(day) || typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date) ||
      new Date(date + 'T00:00:00Z').getUTCDate() !== Number(date.slice(-2)) ||
      card.title !== day + '日程 · ' + date || typeof partial !== 'boolean' ||
      !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(expires) || expires <= 0 ||
      expires - now > 300000 || (relative && timeline.expiresInMs !== Math.max(0, expires - now)) ||
      !Array.isArray(rows) || rows.length > 8 || !Array.isArray(gaps) || gaps.length > (partial ? 0 : 3)) return false;
  const minute = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
    ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3)) : -1;
  const ids = new Set();
  let last = -1, busyEnd = -1, blocks = 0, conflicts = 0;
  for (const row of rows) {
    const start = minute(row?.start);
    if (start < 0 || start < last) return false;
    if (row.type === 'busy') {
      const end = row.end === '24:00' ? 1440 : minute(row.end);
      if (!match(row, 'end,start,type') || start <= busyEnd || start === last || end <= start) return false;
      busyEnd = end;
      blocks++;
    } else if (row.type === 'reminder') {
      const linked = Object.hasOwn(row, 'id');
      if (!match(row, linked ? 'conflict,id,start,type' : 'conflict,start,type') ||
          typeof row.conflict !== 'boolean') return false;
      if (linked) {
        if (typeof row.id !== 'string' || !/^c_[a-f0-9]{16}$/.test(row.id) || ids.has(row.id)) return false;
        ids.add(row.id);
      }
      if (row.conflict) conflicts++;
    } else return false;
    last = start;
  }
  let earliest = 9 * 60;
  for (const gap of gaps) {
    if (!match(gap, 'end,start')) return false;
    const start = minute(gap.start), end = minute(gap.end);
    if (start < earliest || start % 15 !== 0 || end > 18 * 60 || end - start !== 30) return false;
    if (rows.some(row => minute(row.start) < end && (row.type === 'reminder'
      ? minute(row.start) >= start : row.end === '24:00' || minute(row.end) > start))) return false;
    earliest = end;
  }
  // Counts describe the full day. With truncation a conflicting busy period
  // can be absent, so do not infer conflicts from the displayed rows.
  const counts = /^日历忙段 (0|[1-9]\d{0,9}) 段，委托提醒 (0|[1-9]\d{0,9}) 次，冲突 (0|[1-9]\d{0,9}) 次。/.exec(card.detail);
  if (!counts) return false;
  const [busy, reminders, clashes] = counts.slice(1).map(Number);
  if (rows.length !== Math.min(8, busy + reminders) || blocks > busy || rows.length - blocks > reminders ||
      clashes > reminders || (clashes && !busy) || conflicts !== Math.min(8, clashes)) return false;
  const partialNote = '日历未覆盖全天，仅列已核实部分，不推荐空档。';
  if (text !== card.title + '\n按本机时间核对，冲突提醒 ' + clashes + ' 次。' + (partial ? partialNote : '')) return false;
  let note = card.detail.slice(counts[0].length);
  const cut = '仅展示其中 8 条，优先列出冲突。';
  if (busy + reminders > 8) {
    if (!note.startsWith(cut)) return false;
    note = note.slice(cut.length);
  }
  const overnight = '跨日忙段仅列当天部分。';
  if (busy && note.startsWith(overnight)) note = note.slice(overnight.length);
  return note === (partial ? partialNote :
    gaps.length ? '空档仅供参考，未预约。' : '未找到可推荐的空档。');
}

function validate(msg, now, ids, latest) {
  const shareable = msg && Object.hasOwn(msg, 'shareId');
  if (!shape(msg, shareable ? 'cards,role,shareId,text' : 'cards,role,text') || !['user', 'assistant'].includes(msg.role) ||
      !plain(msg.text, 1200) || !Array.isArray(msg.cards) || msg.cards.length > 3 ||
      (msg.role === 'user' && msg.cards.length)) invalid();
  if (shareable) {
    if (!ids || !opaque(msg.shareId) || ids.has(msg.shareId) || msg.cards.length || msg.text.length > 480) invalid();
    ids.add(msg.shareId);
  }
  let tickets = 0;
  const slots = new Set();
  for (const c of msg.cards) {
    const fields = ['kind', 'title', 'detail'];
    if (!plain(c?.title, 100) || !plain(c.detail, 300) || !['task', 'reminder', 'calendar'].includes(c.kind)) invalid();
    if (Object.hasOwn(c, 'timeline')) {
      if (!ids || msg.cards.length !== 1 || !validDayTimeline(c, msg.text, now, shape, false)) invalid();
      c.timeline.expiresInMs = Math.max(0, c.timeline.expires - now);
      continue;
    }
    if (Object.hasOwn(c, 'id')) {
      if (typeof c.id !== 'string' || !/^c_[a-f0-9]{16}$/.test(c.id)) invalid();
      fields.push('id');
    }
    if (Object.hasOwn(c, 'slot')) {
      if (!latest || !ids || c.kind !== 'calendar' || Object.hasOwn(c, 'id') ||
          !opaque(c.slot) || slots.has(c.slot) || c.expires !== msg.cards[0].expires ||
          !Number.isSafeInteger(c.expires) ||
          c.expires <= 0 || c.expires - now > 300000) invalid();
      slots.add(c.slot);
      fields.push('slot', 'expires');
    }
    if (Object.hasOwn(c, 'ticket')) {
      if (c.kind !== 'reminder' || ++tickets > 1 || typeof c.ticket !== 'string' || !/^[0-9a-f]{32}$/.test(c.ticket) ||
          !Number.isSafeInteger(c.expires) || c.expires <= 0 || c.expires - now > 300000) invalid();
      fields.push('ticket', 'expires');
    }
    if (Object.hasOwn(c, 'action')) {
      if (c.kind !== 'reminder' || !['reschedule', 'cancel', 'complete'].includes(c.action) || Object.hasOwn(c, 'id') ||
          (c.ticket && (!latest || msg.cards.length !== 1))) invalid();
      fields.push('action');
    }
    if (!shape(c, fields.sort().join(','))) invalid();
    if (c.ticket || c.slot) c.expiresInMs = Math.max(0, c.expires - now);
  }
  if (slots.size && slots.size !== msg.cards.length) invalid();
}

// Never keep the supervisor mailbox busy during a model call. A later read
// submits plain text to the same authorized bridge peer; it cannot run actions.
export function dialogTransport(ctx) {
  const model = createDialogModel({ ctx, paired: true });
  // The encrypted bridge still cannot opt this desktop into a network tool.
  // Bind an explicit request to this connection's view and one QQ approval.
  const scopeGrants = new WeakMap();
  const dualChallenges = new WeakMap();
  const pageTurns = new WeakMap();
  function forget(link) {
    const job = link?.job;
    if (!job) return;
    link.job = null;
    job.text = '';
    job.controller.abort();
  }
  function request(link, body, configured) {
    const pulse = body.op === 'dialogPulse';
    if (pulse || body.op === 'dialogContext' || body.op === 'dialogWatch' || versionedSend(body)) {
      requireContext(link, body, Date.now());
    }
    if (body.op === 'dialogWatch') return { op: body.op, revision: body.revision,
      ...(Object.hasOwn(body, 'tasks') && { tasks: body.tasks }) };
    if (body.op === 'dialogClose' || body.op === 'dialogSyncOff' || body.op === 'dialogClear') {
      if (scopeGrants.delete(link) || body.op === 'dialogClose') forget(link);
    }
    if (body.op === 'dialogSend') {
      const ready = configured && model.ready();
      if (body.taskAccess === true && (!ready || link.job)) invalid();
      return { ...body, model: ready };
    }
    if ((pulse || body.op === 'dialogRead') && link.job?.finished && link.job.until > Date.now()) {
      const { turn } = link.job;
      const text = link.job.current?.() === false ? '' : link.job.text;
      // The host consumes this only when publishing the sealed request.
      return { op: 'dialogFinish', text, turn };
    }
    if (pulse) return { op: 'dialogPulse', model: configured && model.ready() && !link.job };
    return body;
  }
  function receive(result, body, link, now, configured, bound) {
    if (body.op === 'dialogPulse') requireContext(link, body, now, true);
    // A probe cannot become a read, renew a grant, or consume a completed job.
    if (body.op === 'dialogWatch') {
      requireContext(link, body, now, true);
      if (result?.state === 'denied' && shape(result, 'state')) {
        forget(link);
        return { state: 'denied' };
      }
      if (!shape(result, 'changed,state,until') || result.state !== 'watch' ||
          result.until !== link.until || typeof result.changed !== 'boolean') invalid();
      return { state: 'watch', until: result.until, changed: result.changed };
    }
    if (versionedSend(body)) {
      requireContext(link, body, now, true);
      if (result?.state === 'stale' && shape(result, 'state')) return { state: 'stale' };
    }
    if (body.op === 'dialogContext' && result?.state !== 'denied') return inspectContext(result, body, link, now);
    if (['closed', 'denied', 'busy'].includes(result.state) && shape(result, 'state')) {
      forget(link);
      return result;
    }
    const dual = !link.authorized && link.dualRequested === true;
    const challenge = dualChallenges.get(link);
    const returning = dual && link.returning;
    const enroll = dual && link.allowReturn === true;
    // The duration is selected locally before the owner approves the exact
    // challenge. Never infer it from a longer deadline returned by the peer.
    const whole = dual && (challenge ? challenge.whole : body.duration === 'page-v1');
    if (whole && (returning || enroll)) invalid();
    const enrollment = link.contextReturn ? 'context' : 'once';
    const resumeMode = link.contextReturn ? 'continue' : 'return';
    if (returning && (enroll || body.op !== 'dialogConnect')) invalid();
    if (body.op === 'dialogConnect' && body.recover !== (enroll ? enrollment : returning ? resumeMode : undefined)) invalid();
    if ((body.dual === true && !dual) || (dual && (body.op === 'dialogConnect'
      ? body.dual !== true || challenge : body.op !== 'dialogRead' || !challenge))) invalid();
    const pending = result.state === 'pending';
    const remainingMs = result.until - now;
    if (!Number.isSafeInteger(result.until) || remainingMs <= 0 || remainingMs > (pending ? 120000 : 900000)) invalid();
    if (pending) {
      if (returning || (enroll && result.recover !== enrollment)) invalid();
      if (whole && result.duration !== 'page-v1') invalid();
      if (!shape(result, whole ? 'code,dual,duration,state,until' : enroll ? 'code,dual,recover,state,until' : dual ? 'code,dual,state,until' : 'code,state,until') || typeof result.code !== 'string' || !/^[a-f0-9]{12}$/.test(result.code) ||
          link.authorized || !['dialogConnect', 'dialogRead'].includes(body.op)) invalid();
      if (dual) {
        if (result.dual !== true || (challenge && (result.code !== challenge.code || result.until !== challenge.until))) invalid();
        if (!challenge) dualChallenges.set(link, { whole, code: result.code, until: result.until, seen: now });
      }
      return { ...result, remainingMs };
    }
    const { dialog, inference, until } = result;
    const versioned = dialog && Object.hasOwn(dialog, 'revision');
    const selected = dialog && Object.hasOwn(dialog, 'shared');
    const sync = dialog && Object.hasOwn(dialog, 'sync');
    const fields = versioned ? 'messages,model,revision' + (selected ? ',shared' : '') + (sync ? ',sync' : '') : 'messages,model';
    if (result.state !== 'ready' || !shape(result, inference ? 'dialog,inference,state,until' : 'dialog,state,until') ||
        !shape(dialog, fields) || (versionedSend(body) && !versioned) ||
        (versioned && !opaque(dialog.revision)) || !['idle', 'busy', 'uncertain'].includes(dialog.model) ||
        !Array.isArray(dialog.messages) || dialog.messages.length > 12 ||
        (link.authorized && link.until !== until)) invalid();
    const ids = versioned ? new Set() : null;
    for (const message of dialog.messages) validate(message, now, ids, message === dialog.messages.at(-1));
    if (selected && !ids?.has(dialog.shared)) invalid();
    const weather = sync && Object.hasOwn(dialog.sync ?? {}, 'weather');
    const web = sync && Object.hasOwn(dialog.sync ?? {}, 'web');
    const tasks = sync && Object.hasOwn(dialog.sync ?? {}, 'tasks');
    const network = weather || web;
    const scoped = network || tasks;
    if (tasks && network) invalid();
    // Only a desktop that received this exact challenge can consume its
    // first active frame. 免授权连接下 dialogSync 可当场返回 active，
    // 但仍须回显本次请求的授权轮次，后续读取沿用同一份授权。
    if (dual && (!sync || scoped || inference || dialog.sync?.state !== 'active' ||
        dialog.sync.remaining < 1 || dialog.sync.until !== until - (whole ? 0 : 300000))) invalid();
    if (returning) {
      const pairs = dialog.messages.length / 2;
      if (!Number.isInteger(pairs) || pairs > (link.contextReturn ? 3 : 0) || pairs > 8 - dialog.sync.remaining) invalid();
      for (const [index, msg] of dialog.messages.entries()) {
        if (!shape(msg, 'cards,role,text') || msg.cards.length ||
            msg.role !== (index % 2 ? 'assistant' : 'user') ||
            msg.text.length > (index % 2 ? 740 : 480) || !msg.text.trim()) invalid();
      }
      if (dialog.model !== 'idle' || dialog.sync.until !== returning.until ||
          dialog.sync.remaining > returning.remaining) invalid();
    } else if (dual && (!challenge || body.op !== 'dialogRead' ||
        now < challenge.seen || until - 900000 > challenge.until)) invalid();
    const extended = dialog.sync?.duration === 'page-v1';
    if (dual && extended !== whole) invalid();
    if (extended && (scoped || dialog.sync.state !== 'active' || dialog.sync.until !== until ||
        ['dialogSyncOff', 'dialogClear', 'dialogSync', 'dialogClose'].includes(body.op) ||
        (!whole && (!pageTurns.has(link) || dialog.sync.remaining > pageTurns.get(link))))) invalid();
    const grant = scopeGrants.get(link);
    if (body.op === 'dialogSync' && (weather !== (body.weather === 'city-v1') ||
        web !== (body.web === 'query-v1') || tasks !== (body.tasks === 'counts-v1') ||
        (scoped && (!['pending', 'active'].includes(dialog.sync.state) || inference)))) invalid();
    if (sync) {
      const info = dialog.sync;
      const extra = tasks ? ',tasks,tasksGrant,until' : ',until' + (weather ? ',weather,weatherGrant' : '') + (web ? ',web,webGrant' : '');
      if (scoped) {
        if (tasks && info.tasks !== 'counts-v1') invalid();
        const turn = tasks ? info.tasksGrant : weather ? info.weatherGrant : info.webGrant;
        if (!opaque(turn) || (weather && info.weather !== 'city-v1') ||
            (web && (info.web !== 'query-v1' || info.webGrant !== turn)) ||
            ['dialogSyncOff', 'dialogClear', 'dialogClose'].includes(body.op)) invalid();
        if (body.op === 'dialogSync') {
          if (turn !== body.turn) invalid();
        } else if (!grant || turn !== grant.turn || weather !== grant.weather || web !== grant.web || tasks !== grant.tasks ||
            (info.state === 'pending' && (grant.active || info.code !== grant.code || info.until !== grant.until)) ||
            (info.state === 'active' && (grant.active ? info.until !== grant.until : info.until > grant.until + 600000))) invalid();
      } else if (grant && body.op !== 'dialogSync') invalid();
      if ((!link.authorized && !dual) || !versioned || !Number.isSafeInteger(info?.until) || info.until > until ||
          info.until <= now) invalid();
      if (info.state === 'pending') {
        if (!shape(info, 'code,state' + extra) || typeof info.code !== 'string' ||
            !/^[a-f0-9]{12}$/.test(info.code) || info.until - now > 120000) invalid();
      } else if (info.state !== 'active' || !shape(info, (extended ? 'duration,' : '') + 'remaining,state' + extra) ||
          !Number.isSafeInteger(info.remaining) || info.remaining < 0 || info.remaining > (extended ? 16 : 8) ||
          info.until - now > (extended ? 900000 : 600000) || selected) invalid();
      if (scoped) {
        if (info.state === 'pending' && inference) invalid();
        scopeGrants.set(link, { turn: info.tasksGrant ?? info.weatherGrant ?? info.webGrant, weather, web, tasks, active: info.state === 'active',
          until: info.until, ...(info.state === 'pending' && { code: info.code }) });
        delete info.tasksGrant;
        delete info.weatherGrant;
        delete info.webGrant;
      }
      info.remainingMs = info.until - now;
    }
    if (!scoped && scopeGrants.delete(link)) forget(link);
    if (extended) pageTurns.set(link, dialog.sync.remaining);
    else pageTurns.delete(link);
    if (dual) dualChallenges.delete(link);
    link.authorized = true;
    link.until = until;
    if (dialog.model !== 'busy') forget(link);
    if (inference) {
      const mobile = body.op === 'dialogPulse';
      const incoming = dialog.messages.at(-1);
      if (link.job?.turn === inference.turn || !body.model || !configured || dialog.model !== 'busy' ||
          !opaque(inference.turn) || !Number.isSafeInteger(inference.until) || inference.until <= now ||
          inference.until > Math.min(now + 60000, dialog.sync?.state === 'active' ? dialog.sync.until : until)) invalid();
      const single = body.op === 'dialogSend' && body.taskAccess === true;
      const paired = tasks && pairedTaskQuestion(inference.text);
      if (tasks && (single || dialog.sync.state !== 'active')) invalid();
      const task = single || paired;
      const inputKeys = paired ? 'history,persona,taskStats,text,turn,until' : 'history,persona,text,turn,until' + (weather ? ',weather' : '') + (web ? ',web' : '');
      if (network) {
        if (task || dialog.sync.state !== 'active' || (weather && inference.weather !== 'city-v1') ||
            (web && inference.web !== 'query-v1') ||
            !shape(inference, inputKeys) || incoming?.role !== 'user' || incoming.shareId ||
            (!mobile && (!opaque(body.revision) || incoming.text !== body.text))) invalid();
      } else if (['weather', 'weatherGrant', 'web', 'webGrant'].some(k => Object.hasOwn(inference, k))) invalid();
      if (tasks && !shape(inference, inputKeys)) invalid();
      if (task) {
        // No history or extra model capabilities in either counts mode.
        const stats = inference.taskStats;
        const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 1000000;
        if ((single && sync) || link.job || !versioned || (!mobile && !opaque(body.revision)) ||
            !shape(inference, 'history,persona,taskStats,text,turn,until') ||
            !plain(inference.persona, 1200) || !Array.isArray(inference.history) || inference.history.length ||
            incoming?.role !== 'user' || (!mobile && incoming.text !== body.text) || incoming.shareId ||
            !shape(stats, 'openTasks,sampledAt,scheduledReminders') ||
            !count(stats.openTasks) || !count(stats.scheduledReminders) || stats.scheduledReminders > stats.openTasks ||
            !Number.isSafeInteger(stats.sampledAt) || stats.sampledAt > now ||
            inference.until - stats.sampledAt > 30000) invalid();
      } else if (Object.hasOwn(inference, 'taskStats')) invalid();
      if (mobile) {
        if (!shape(inference, inputKeys) || dialog.sync?.state !== 'active' ||
            link.job || link.mobileTurns?.has(inference.turn) || !plain(inference.text, 480) ||
            incoming?.role !== 'user' || incoming.text !== '来自 QQ · ' + inference.text || incoming.shareId) invalid();
        (link.mobileTurns ??= new Set()).add(inference.turn);
      } else if (body.op !== 'dialogSend' || inference.turn !== body.turn || body.text !== inference.text) invalid();
      // A fresh turn signed by this peer supersedes a previous job cleared
      // on QQ, even when the desktop has not polled since that clear.
      forget(link);
      const controller = new AbortController();
      const job = link.job = { turn: inference.turn, until: inference.until, controller, text: '', finished: false };
      const current = () => link.job === job && !controller.signal.aborted &&
        Date.now() >= now && Date.now() < job.until && bound();
      job.current = current;
      void model.ask({ text: inference.text, history: inference.history, persona: inference.persona,
        ...(task ? { taskStats: { ...inference.taskStats } } : {}),
        ...(weather ? { weather: 'city-v1' } : {}),
        ...(web ? { web: 'query-v1' } : {}),
        signal: controller.signal, current }).then(text => {
        if (current() && plain(text, 1200)) job.text = text.replace(/\r\n?/gu, '\n').replaceAll('\t', ' ')
          .slice(0, 740).replace(/[\uD800-\uDBFF]$/, '');
      }).catch(() => {}).finally(() => { job.finished = true; });
      const timeout = setTimeout(() => { if (link.job === job) forget(link); }, job.until - now);
      timeout.unref?.();
      controller.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
    }
    if (dialog.model === 'idle') dialog.model = configured && model.ready() ? 'ready' : 'offline';
    return { state: 'ready', dialog, until, remainingMs };
  }
  return { receive, request, forget, configured: model.configured };
}
