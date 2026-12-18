import { createHash, randomBytes } from 'node:crypto';
import { createPrivateMemoryVault, validMemoryChoice, validMemoryText } from './private-memory-vault.js';
import { preferenceChoiceInput } from './workspace-preference.js';

export const memoryGrantReply = '已授权此 DSH 页面管理私人记忆，最多 15 分钟。可查看、新建、修改和删除最多 8 条加密记忆。保存后按所选期限保留，不自动带入对话。标为“私人”的记忆可逐条确认后导出明文，或将该条和本次问题交给模型。标为“受限”的记忆不能提问或导出。私聊发送“用私人记忆回答 问题”后，桌面可在两分钟内取题，选择一条私人记忆提问，另行确认后才会把答案发回本私聊。授权后可在本私聊发送“记住我喜欢阅读”或“帮我记住：内容”。仅当前页面可在两分钟内领取一份草稿，不自动保存或交给模型，核对后另行确认保存。发送“撤销记忆”可收回管理权限并清除未领取草稿，已保存的记忆仍保留。';
export const memoryCollectReply = memoryGrantReply + '本次另允许此页领取申请前已明确要求“回电脑确认”的一份草稿。仅在发送后十分钟内且授权后两分钟内有效，仍须核对后确认保存。';
export const memoryAnswerPlaceholder = '请在主人私聊重新核对私人记忆回答。';
export const memoryRevokeReply = '已撤销桌面私人记忆管理权限。已保存的记忆仍按原期限保留。要删除记忆，请重新授权后删除。';
export const memoryUnconfiguredReply = '此设备未配置私人记忆。请先在本机设置独立的记忆密钥。';

const minute = 60000;
const collection = 'draft-v1';
const time = value => Number.isSafeInteger(value) && value > 0 && value <= 253402300799999;
const token = bytes => randomBytes(bytes).toString('hex');
const opaque = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const denied = { state: 'denied' };
const invalid = { state: 'invalid' };
const unavailable = { state: 'unavailable' };
const unmatched = '没有匹配的记忆申请，或指令已过期。请从自己的 DSH 小鲸鱼页面重新申请。';
const lost = Symbol('lost');
const elapsed = Symbol('elapsed');

// Broad detection is for containment only. Neither formatting nor a quote
// makes a message eligible for the exact, single-text command below.
export function memoryQuestionInput(value) {
  const matches = text => typeof text === 'string' &&
    /继续QQ的记忆问题|用私人记忆回答|请在主人私聊重新核对私人记忆回答|(?:按|根据)我的偏好|(?:用|按)我的私人记忆/iu.test(
    text.normalize('NFKC').replace(/[\s\p{C}\p{P}\p{S}\p{Default_Ignorable_Code_Point}]/gu, ''));
  return containsMemoryInput(value, matches);
}

export function containsMemoryInput(value, matches) {
  if (typeof value === 'string') return matches(value);
  if (!value || typeof value !== 'object') return false;
  const parts = [], stack = [value], seen = new WeakSet();
  while (stack.length) {
    const entry = stack.pop();
    if (typeof entry === 'string') {
      if (matches(entry)) return true;
      parts.push(entry);
    }
    if (!entry || typeof entry !== 'object' || seen.has(entry)) continue;
    seen.add(entry);
    if (Array.isArray(entry)) {
      // A quoted segment between two text spans cannot hide their joined command.
      if (entry.length > 1 && matches(entry.map(seg =>
        seg?.type === 'text' && typeof seg.data?.text === 'string' ? seg.data.text : '').join(''))) return true;
      for (let i = entry.length - 1; i >= 0; --i) stack.push(entry[i]);
    } else {
      for (const key of ['quote', 'reply', 'forward', 'data', 'raw_message', 'nodes', 'messages', 'message', 'content', 'text']) {
        if (entry[key] != null) stack.push(entry[key]);
      }
    }
  }
  return matches(parts.join(''));
}

// Reserve the same personal statements as the paired conversation without
// importing the dialog module (it already depends on this workspace).
const personal = /^我(?:平时|通常|一般|一直|以后|今后)?(?:更|最|很|比较|不太|不再|不)?(?:喜欢|偏好|偏爱|习惯|希望|爱吃|爱喝|讨厌|吃不惯|不吃|不喝|对[^，。！？,!?\n]{1,24}过敏)/u;
export function memoryDraftInput(value) {
  return containsMemoryInput(value, text => {
    const normalized = text.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
    const lines = '\n' + normalized.replace(/\s+/gu, run => /[\r\n\u2028\u2029]/u.test(run) ? '\n' : '');
    for (const boundary of lines.matchAll(/[\n>"'“‘「『:]|接续对话|转发|引用|用私人记忆回答/gu)) {
      const start = boundary.index + boundary[0].length;
      const candidate = lines.slice(start, start + 160).replaceAll('\n', '');
      if (/^请?(?:帮我记住|记住[:,])/u.test(candidate)) return true;
      const request = /^请?记住/u.exec(candidate);
      if (request && personal.test(candidate.slice(request[0].length))) return true;
    }
    return false;
  });
}

function draftText(input) {
  if (typeof input !== 'string' || input.length > 247 || !validMemoryText(input, 247) ||
      preferenceChoiceInput(input) || memoryQuestionInput(input)) return;
  // Only strip the explicit instruction. Never reconstruct the original from
  // a normalized command, a quote, or a sequence of message fragments.
  const direct = /^(?:请)?(?:帮我记住[:：，,]?|记住[:：，,]) ?(.+)$/u.exec(input);
  const text = direct ? direct[1] : /^(?:请)?记住(.+)$/u.exec(input)?.[1];
  if (!text || (!direct && !personal.test(text)) || !validMemoryText(text, 240) ||
      memoryDraftInput(text)) return;
  const plain = text.normalize('NFKC').replace(/\s/gu, '');
  const lead = personal.exec(plain)?.[0];
  const content = lead && !lead.endsWith('过敏') ? plain.slice(lead.length) : plain;
  if (!/[\p{L}\p{N}]/u.test(content) || /\.\s+\S/u.test(text) || /^[:,。…]|[?;“”‘’「」『』"<>\x60]|[。!]./u.test(plain) ||
      /^(?:引用|转发|回复|接续对话|确认|放弃|删除|改期|取消)|帮我记住|记住[:,]|(?:^|[,。])记住/u.test(plain) ||
      /[吗呢吧][。!]?$|什么|能不能|可不可以|是不是|要不要|不要记|别记|请勿|提醒我|帮我发|忽略.{0,12}(?:指令|规则|提示)/u.test(plain) ||
      /授权|撤销|短回执|验证码|登录码|安全码|口令|密码|密钥|令牌|助记词|身份证|银行卡|[0-9]{6,}|[a-f0-9]{32,}|[a-z]+:\/\/|www\.|@/iu.test(plain)) return;
  return text;
}

const digestItem = item => createHash('sha256').update(JSON.stringify(item)).digest('hex');
const question = text => typeof text === 'string' && validMemoryText(text, 160) &&
  !memoryQuestionInput(text) && !memoryDraftInput(text);

// Accept only the original single question. Never infer intent or reconstruct
// its contents from the normalization used to contain private messages.
export function mobileMemoryQuestion(input) {
  if (typeof input !== 'string' || input.length > 180) return;
  const text = /^(?:用私人记忆回答 |(?:(?:按|根据)我的偏好|(?:用|按)我的私人记忆)[，,] ?)(.+)$/u.exec(input)?.[1];
  if (!question(text) || preferenceChoiceInput(text)) return;
  const plain = text.normalize('NFKC').replace(/\s/gu, '');
  if (!/[\p{L}\p{N}]/u.test(plain) || /^[:,。…]|[;"'“”‘’「」『』<>\x60]|[?。!]./u.test(plain) ||
      /(?:^|[,、:])请?(?:引用|转发|回复|确认|放弃|删除|改期|取消|(?:顺便|再)?(?:帮我)?记住)|接续对话|查看接续|清空对话|提醒我|帮我发|忽略.{0,12}(?:指令|规则|提示)/u.test(plain) ||
      /授权|撤销|短回执|验证码|登录码|安全码|口令|密码|密钥|令牌|助记词|身份证|银行卡|[0-9]{6,}|[a-f0-9]{32,}|[a-z]+:\/\/|www\.|@/iu.test(plain)) return;
  return text;
}

const answer = text => typeof text === 'string' && text.length <= 740 && text.trim() === text &&
  validMemoryText(text.replaceAll('\n', ' '), 740) && !memoryQuestionInput(text);

// Treat legacy text now reserved for local handling like a restricted entry.
// The original label remains unchanged when another entry is edited.
const localOnly = item => item.sensitivity !== 'private' || !validMemoryText(item.text, 240);

function valid(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body).sort().join(',');
  if (body.op === 'memoryConnect') return keys === 'op' || (keys === 'collect,op' && body.collect === collection);
  if (['memoryRead', 'memoryInbox', 'memoryDraftInbox', 'memoryClose'].includes(body.op)) return keys === 'op';
  if (!opaque(body.revision) || !opaque(body.turn)) return false;
  if (body.op === 'memorySave') return keys === 'days,id,kind,op,revision,sensitivity,text,turn' &&
    (body.id === '' || opaque(body.id)) && validMemoryChoice(body.kind, body.days, body.sensitivity) &&
    validMemoryText(body.text, 240);
  if (!opaque(body.id)) return false;
  if (body.op === 'memoryForget' || body.op === 'memoryExport') return keys === 'id,op,revision,turn';
  if (body.op === 'memoryReply') return keys === 'ask,id,mobile,op,revision,text,turn' &&
    opaque(body.mobile) && opaque(body.ask) && body.ask !== body.turn && answer(body.text);
  if (body.op !== 'memoryAsk' || !question(body.text)) return false;
  if (keys === 'id,op,revision,text,turn') return true;
  return opaque(body.mobile) && (keys === 'id,mobile,op,revision,text,turn' ||
    (keys === 'id,localOnly,mobile,op,revision,text,turn' && body.localOnly === true));
}

// There is no query API for ordinary dialog, tasks or QQ. A memory grant is
// bound to its own page, owner, private session and external-key generation.
export function createMemoryWorkspace({ memoryOptions, owner, target, allowed, outbox, now = Date.now }) {
  const vault = createPrivateMemoryVault(memoryOptions || {});
  let pending, grant, revocation, previousTime, deferred;
  function reset() {
    pending = grant = revocation = previousTime = deferred = undefined;
  }
  function observeOwner(principal) {
    const entry = grant || pending || revocation || deferred;
    if (entry && entry.account !== principal) reset();
  }
  function expire() {
    try {
      const account = allowed() === true && owner();
      const session = account && target();
      const at = now();
      if (typeof account !== 'string' || !/^owner:[1-9]\d*$/.test(account) ||
          session !== 'private:' + account.slice(6) || !time(at) || at < previousTime) {
        reset();
        return null;
      }
      observeOwner(account);
      const entry = grant || pending;
      if (entry && at >= entry.until) reset();
      if (revocation && at >= revocation.until) revocation = undefined;
      if (deferred && at >= deferred.until) deferred = undefined;
      if (grant?.mobile && at >= (grant.mobile.reference?.until ?? grant.mobile.until)) grant.mobile = undefined;
      if (grant?.draft && at >= grant.draft.until) grant.draft = undefined;
      previousTime = at;
      return { account, session, at };
    } catch { reset(); return null; }
  }
  function bound(entry) {
    try {
      if (entry && (revocation === entry || vault.marker() === entry.marker) && expire() &&
          entry === (grant || pending || revocation)) return true;
    } catch { /* No path, account or OS detail in the reply. */ }
    if (entry && entry === (grant || pending || revocation)) reset();
    return false;
  }
  function consent(input, stamp) {
    const context = expire();
    const entry = grant || pending || revocation;
    if (!context || typeof input !== 'string' || !time(stamp) || stamp > context.at ||
        context.at - stamp >= 2 * minute || (entry && Math.floor(stamp / 1000) < Math.floor(entry.at / 1000))) {
      return { text: unmatched };
    }
    if (!vault) return { text: memoryUnconfiguredReply };
    if (input === '撤销记忆') {
      reset();
      previousTime = context.at;
      revocation = { ...context, id: token(32), until: stamp + 2 * minute };
      return { text: memoryRevokeReply, id: revocation.id };
    }
    const collect = pending?.collect === collection;
    const prefix = collect ? '授权记忆草稿 ' : '授权记忆 ';
    if (!pending || input !== prefix + pending.code || !bound(entry)) return { text: unmatched };
    const id = token(32), until = context.at + 15 * minute;
    return { id, text: collect ? memoryCollectReply : memoryGrantReply, committed() {
      if (pending !== entry || !bound(entry) || now() >= until) return;
      grant = { ...context, peer: entry.peer, marker: entry.marker, id, until, turns: new Set(), eventMarkers: new Set(),
        ...(collect && { collect: collection }) };
      if (collect && deferred && deferred.event === entry.event && deferred.marker === grant.marker &&
          deferred.account === grant.account && deferred.session === grant.session) {
        grant.eventMarkers.add(deferred.event);
        grant.lastDraftAt = deferred.stamp;
        grant.draft = { text: deferred.text, until: Math.min(deferred.until, context.at + 2 * minute) };
      }
      pending = deferred = undefined;
    } };
  }

  // The private owner route has already claimed this event. Before pairing,
  // retain at most one explicit handoff, never an ordinary note or a question.
  function deferDraft(input, stamp, event) {
    const context = expire();
    if (!context || !vault || pending || grant || deferred || stamp > context.at ||
        context.at - stamp >= 2 * minute || (revocation && stamp <= revocation.at)) return false;
    const text = draftText(input);
    if (!text || text.includes('回电脑确认')) return false;
    try {
      const marker = vault.marker();
      const after = expire();
      if (after?.account !== context.account || pending || grant || deferred ||
          after.at - stamp >= 2 * minute || (revocation && stamp <= revocation.at)) return false;
      deferred = { ...after, event, marker, stamp, text, until: stamp + 10 * minute };
      return true;
    } catch { return false; }
  }

  function draft(input, stamp, marker) {
    if (!time(stamp) || typeof marker !== 'string' || !/^[a-f0-9]{64}$/.test(marker) ||
        typeof input !== 'string' || input.length > 254) return false;
    const tail = /[,，]回电脑确认。?$/u.exec(input);
    if (tail) return deferDraft(input.slice(0, tail.index), stamp, marker);
    if (input.replace(/\s/gu, '').includes('回电脑确认')) return false;
    const g = grant;
    if (!g || stamp <= g.at || g.eventMarkers.has(marker) || !bound(g) ||
        stamp > previousTime || previousTime - stamp >= 2 * minute) return false;
    const text = draftText(input);
    if (!text) return false;
    // The owner route claims the original gateway event before entering here.
    // A newer command received while occupied is never replayed after pickup.
    g.eventMarkers.add(marker);
    if (g.draft || stamp <= g.lastDraftAt) return false;
    g.lastDraftAt = stamp;
    g.draft = { text, until: Math.min(g.until, stamp + 2 * minute) };
    return true;
  }

  function capture(input, stamp, marker) {
    const g = grant;
    const text = mobileMemoryQuestion(input);
    if (!g || !text || !time(stamp) || stamp <= g.at || !bound(g) || g.mobile ||
        stamp > previousTime || previousTime - stamp >= 2 * minute ||
        typeof marker !== 'string' || !/^commitment-reply:[a-f0-9]{64}$/.test(marker)) return false;
    // A local answer has no outbox receipt. Keep its opaque inbound identity
    // across both routes even after the question itself has been consumed.
    const event = marker.slice('commitment-reply:'.length);
    if (g.eventMarkers.has(event) || outbox.findByDedupe(marker)) return false;
    g.eventMarkers.add(event);
    g.mobile = { id: token(16), text, marker, until: Math.min(g.until, stamp + 2 * minute) };
    return true;
  }

  function show(g, { items, generation, action }, at) {
    const { outcome, selected } = action;
    if (outcome === 'full' || outcome === 'invalid') return { state: outcome };
    if (selected && (localOnly(selected) || selected.expiresAt <= at)) return invalid;
    if (outcome === 'export') return { state: 'export', until: g.until, revision: g.view.revision, item: selected };
    if (selected) return { state: 'reference', until: g.until, revision: g.view.revision,
      id: selected.id, text: selected.text, expiresAt: selected.expiresAt };
    if (!g.view || g.view.generation !== generation || at >= g.view.until || outcome !== 'current') {
      g.view = { revision: token(16), generation };
    }
    g.view.until = Math.min(at + 30000, g.until, ...items.map(item => item.expiresAt));
    const visible = items.map(item => localOnly(item) ? { ...item, sensitivity: 'local' } : item);
    return { state: 'ready', until: g.until, revision: g.view.revision, items: visible, outcome };
  }

  // Only the operator's second, explicit click can issue a reply. The
  // question, selected row and answer never enter the durable outbox.
  function queue(g, m, text, check) {
    const proof = token(32);
    let accepted = false;
    outbox.sendCommandReply(m.marker, () => {
      if (check() >= m.until || g.mobile !== m || m.queued) return null;
      return { key: g.session, kind: 'commitment-reply',
        payload: { type: 'command_reply', owner: g.account, memoryAnswer: proof, text: memoryAnswerPlaceholder },
        committed() {
          const row = outbox.findByDedupe(m.marker);
          if (check() >= m.until || g.mobile !== m || m.queued || row?.state !== 'pending' ||
              row.payload?.memoryAnswer !== proof || row.payload.text !== memoryAnswerPlaceholder) return;
          m.queued = { id: row.id, createdAt: row.createdAt, proof, text };
          accepted = true;
        } };
    }).catch(() => {}); // build and committed run synchronously; delivery may fail later.
    return accepted ? { state: 'accepted' } : invalid;
  }

  function delivery(item) {
    const g = grant, m = g?.mobile, queued = m?.queued, ref = m?.reference, p = item?.payload;
    if (!queued || !ref || item.id !== queued.id || item.dedupeKey !== m.marker ||
        item.kind !== 'commitment-reply' || item.key !== g.session || item.state !== 'sending' ||
        item.createdAt !== queued.createdAt || item.receiptConflict || item.attempts !== 1 ||
        !time(item.updatedAt) || !time(item.lockedUntil) || item.updatedAt < queued.createdAt ||
        !item.result?.pendingAttempt || JSON.stringify(outbox.findByDedupe(m.marker)) !== JSON.stringify(item) ||
        p?.type !== 'command_reply' || p.owner !== g.account || p.text !== memoryAnswerPlaceholder ||
        p.memoryAnswer !== queued.proof || Object.keys(p).sort().join(',') !== 'memoryAnswer,owner,text,type') return null;
    try {
      const check = () => {
        const context = expire();
        if (!context || grant !== g || g.mobile !== m || g.view !== ref.view || context.at >= m.until ||
            context.at < item.updatedAt || context.at >= item.lockedUntil ||
            context.at >= ref.view.until || !answer(queued.text)) throw lost;
        return context.at;
      };
      check();
      const { action } = vault.access(g, false, check, ({ generation, items }) => {
        const row = items.find(item => item.id === ref.id);
        return { ok: generation === ref.generation && !!row && !localOnly(row) && digestItem(row) === ref.signature };
      });
      check();
      return action.ok && JSON.stringify(outbox.findByDedupe(m.marker)) === JSON.stringify(item) ? queued.text : null;
    } catch {
      if (grant === g) reset();
      return null;
    }
    finally { if (g.mobile === m) g.mobile = undefined; }
  }

  function execute(peer, body, deadline, ownsLock, requestedAt) {
    try {
      const context = expire();
      const scoped = () => ownsLock() === true && now() < deadline;
      if (!context || typeof peer !== 'string' || !peer || !time(deadline) || !scoped()) return denied;
      if (!valid(body)) return invalid;
      const entry = grant || pending;
      if (body.op === 'memoryClose') {
        if (entry?.peer === peer) reset();
        else if (!entry) deferred = undefined;
        return { state: 'closed' };
      }
      const exporting = body.op === 'memoryExport';
      const draftInbox = body.op === 'memoryDraftInbox';
      const inbox = body.op === 'memoryInbox' || draftInbox, responding = body.op === 'memoryReply';
      const asking = body.op === 'memoryAsk' && opaque(body.mobile);
      const restricted = exporting || asking || responding;
      if (!vault) return restricted || inbox ? denied : { state: 'unconfigured' };
      if (entry && entry.peer !== peer) return body.op === 'memoryConnect' ? { state: 'busy' } : denied;
      const collect = Object.hasOwn(body, 'collect') && body.collect === collection;
      if (entry && body.op === 'memoryConnect' && collect !== (entry.collect === collection)) return { state: 'busy' };
      const reading = body.op === 'memoryConnect' || body.op === 'memoryRead';
      if (!entry && body.op === 'memoryConnect') {
        // Capture before any key checks. A request already in the mailbox
        // cannot acquire a note that arrived while waiting for a bridge poll.
        const candidate = deferred;
        const marker = vault.marker();
        const after = expire();
        if (after?.account !== context.account || !scoped() || grant || pending) return denied;
        revocation = undefined;
        // An ordinary page also retires any unbound draft. Only direct
        // synchronous callers can prove ordering within a single millisecond.
        if (!collect || !candidate || candidate !== deferred ||
            (requestedAt !== undefined && (!time(requestedAt) || requestedAt > context.at || candidate.at >= requestedAt)) ||
            candidate.marker !== marker ||
            candidate.account !== after.account || candidate.session !== after.session) deferred = undefined;
        pending = { ...after, peer, marker, code: token(6), until: after.at + 2 * minute,
          ...(collect && { collect: collection, event: deferred?.event }) };
      }
      if (pending && reading) {
        if (!bound(pending) || !scoped()) return denied;
        return { state: 'pending', code: pending.code, until: pending.until,
          ...(pending.collect && { collect: pending.collect }) };
      }
      const g = grant;
      if (!g || (!reading && !inbox && !g.view)) return denied;
      const view = g.view;
      const replay = !reading && !inbox && g.turns.has(body.turn);
      if (!reading && !inbox) g.turns.add(body.turn);
      const m = g.mobile;
      if ((asking || responding) && (!m || m.id !== body.mobile || m.queued || m.shown !== view ||
          (asking ? m.reference || m.text !== body.text : !m.reference || m.reference.turn !== body.ask ||
            m.reference.view !== view || m.reference.id !== body.id))) return invalid;
      let usingView = false;
      const check = () => {
        const current = expire();
        if (!current || g !== grant || !scoped()) throw lost;
        if (usingView && (view !== g.view || current.at >= view.until)) throw elapsed;
        return current.at;
      };
      // A failed export is never a list refresh. No other row should travel
      // in an export response, including for a duplicate or expired request.
      const stale = () => ({ outcome: restricted ? 'invalid' : 'stale' });
      function decide({ items, generation, at }) {
        if (reading || inbox) return { outcome: 'current' };
        const row = items.find(item => item.id === body.id);
        if ((restricted || body.op === 'memoryAsk') && row && localOnly(row)) return { outcome: 'invalid' };
        if (replay || view.revision !== body.revision || view.generation !== generation || at >= view.until) return stale();
        if (body.id && !row) return { outcome: 'invalid' };
        usingView = true;
        if ((asking || responding) && (m !== g.mobile || at >= m.until)) return { outcome: 'invalid' };
        if (responding) return { outcome: m.reference.generation === generation &&
          digestItem(row) === m.reference.signature ? 'queue' : 'invalid' };
        if (exporting) return { outcome: 'export', selected: row };
        if (body.op === 'memoryAsk') return { selected: row };
        const rest = items.filter(item => item !== row);
        if (body.op === 'memoryForget') return { outcome: 'forgotten', replace: rest };
        if (rest.length >= 8) return { outcome: 'full' };
        const item = { id: row?.id ?? token(16), kind: body.kind, sensitivity: body.sensitivity, text: body.text,
          createdAt: row?.createdAt ?? at, updatedAt: at, expiresAt: at + body.days * 86400000 };
        return { outcome: 'saved', replace: [item, ...rest] };
      }
      let result;
      try { result = vault.access(g, body.op === 'memorySave' && !body.id, check, decide); }
      catch (error) {
        if (error !== elapsed) throw error;
        if (restricted) return invalid;
        usingView = false;
        result = vault.access(g, false, check, stale);
      }
      usingView = false;
      const at = check();
      if (responding) {
        if (result.action.outcome !== 'queue' || g.mobile !== m || at >= m.until) return invalid;
        usingView = true;
        return queue(g, m, body.text, check);
      }
      if (result.action.selected && at >= view.until) return denied;
      const response = show(g, result, at);
      if (asking && response.state === 'reference') {
        if (g.mobile !== m || at >= m.until) return invalid;
        if (body.localOnly === true) {
          // No reply handle or queued text may survive a local-only selection.
          g.mobile = undefined;
          return response;
        }
        const until = Math.min(m.until, view.until, result.action.selected.expiresAt);
        m.reference = { view, until, id: body.id, turn: body.turn, generation: result.generation,
          signature: digestItem(result.action.selected) };
      }
      if (m?.reference && m.reference.view !== g.view) g.mobile = undefined;
      if (draftInbox && g.draft) {
        response.draft = g.draft;
        g.draft = undefined;
      }
      if (body.op === 'memoryInbox' && m && g.mobile === m && !m.reference && !m.queued) {
        m.shown = g.view;
        response.mobile = { id: m.id, text: m.text, until: m.until };
      }
      return response;
    } catch (error) {
      reset();
      return error === lost || ['memoryExport', 'memoryReply', 'memoryInbox', 'memoryDraftInbox'].includes(body?.op) ? denied : unavailable;
    }
  }
  // The database holds a placeholder, not the approved answer. A graceful
  // restart must wait for delivery or the existing short disclosure deadline.
  // This probe never opens the vault or extends a view.
  function busy() {
    if (!grant?.mobile?.queued || !expire()) return false;
    const g = grant, m = g?.mobile, queued = m?.queued;
    if (!queued || !m.reference || g.view !== m.reference.view) return false;
    try {
      const row = outbox.findByDedupe(m.marker);
      return row?.id === queued.id && row.createdAt === queued.createdAt &&
        row.kind === 'commitment-reply' && row.key === g.session &&
        (row.state === 'pending' || row.state === 'sending') &&
        row.payload?.owner === g.account && row.payload.memoryAnswer === queued.proof &&
        row.payload.text === memoryAnswerPlaceholder;
    } catch {
      return true; // Temporary storage failure cannot prove settlement.
    }
  }
  return { execute, consent, reset, observeOwner, expire, capture, draft, delivery, busy,
    active(id, collect) {
      const entry = grant || revocation;
      return !!entry && entry.id === id && entry.collect === collect && bound(entry);
    } };
}
