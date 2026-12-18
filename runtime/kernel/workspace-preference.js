import { createHash, randomBytes } from 'node:crypto';

const minute = 60000;
const time = value => Number.isSafeInteger(value) && value > 0 && value <= 253402300799999;
const token = bytes => randomBytes(bytes).toString('hex');
const opaque = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const styles = new Set(['brief', 'conclusion', 'steps']);
const denied = { state: 'denied' };
const unavailable = { state: 'unavailable' };
const lostAccess = new Error('preference access expired');
const expiredView = new Error('preference view expired');
const unmatched = '没有匹配的偏好申请，或指令已过期。请在自己的 DSH 小鲸鱼页面重新申请。';
const preferenceScope = '已配对的 DSH 普通对话和已授权的双端对话';
export const preferenceGrantReply = '已授权此 DSH 页面管理对话风格，最多 15 分钟。保存后会自动用于' + preferenceScope + '。授权结束后偏好仍保留，恢复默认会删除偏好，从下次模型请求起停止使用。发送“撤销偏好”可收回管理权限。';
export const preferenceRevokeReply = '已撤销桌面偏好管理权限。已保存的风格仍会用于' + preferenceScope + '。要删除偏好，请重新授权并恢复默认。';

function valid(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body).sort().join(',');
  if (body.op !== 'preferenceSave') return keys === 'op' &&
    ['preferenceConnect', 'preferenceRead', 'preferenceClose'].includes(body.op);
  return keys === 'op,revision,style,turn' && opaque(body.turn) && opaque(body.revision) &&
    (body.style === 'default' || styles.has(body.style));
}

// The only stored content is a fixed style and the time of the owner's choice.
// An independent random generation survives deletion to detect default → style
// → default across connections. The first default read creates neither row.
function storeKeys({ account, session }) {
  const tag = digest(['dialog-style-v1', account, session]);
  return { key: 'whale-preference:' + tag, generation: 'whale-preference-generation:' + tag };
}

function encode(key, epoch, style, updatedAt) {
  return JSON.stringify({ style, updatedAt, binding: digest([key, epoch, style, updatedAt]) });
}

function snapshot(db, context) {
  const { key, generation } = storeKeys(context);
  const { raw, epoch } = db.get('SELECT (SELECT value FROM meta WHERE key = ?) AS raw, ' +
    '(SELECT value FROM meta WHERE key = ?) AS epoch', key, generation);
  if (epoch !== null && !opaque(epoch)) throw Error();
  if (raw === null) return { style: 'default', updatedAt: 0, epoch };
  if (!epoch || typeof raw !== 'string' || raw.length > 200) throw Error();
  const { style, updatedAt } = JSON.parse(raw);
  if (!styles.has(style) || !time(updatedAt) || raw !== encode(key, epoch, style, updatedAt)) throw Error();
  return { style, updatedAt, epoch };
}

// Include the original generation so reverting a style cannot silently
// restore an older, single-use conversation authorization.
export function readPreferenceVersion(db, account, session) {
  return digest(snapshot(db, { account, session }));
}

function persist(db, context, before, style, at) {
  const deleting = style === 'default';
  if (deleting && before.style === 'default') return before;
  const { key, generation } = storeKeys(context);
  const epoch = token(16);
  function put(name, value) {
    if (db.run('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      name, value).changes !== 1) throw Error();
  }
  put(generation, epoch);
  if (deleting) {
    if (db.run('DELETE FROM meta WHERE key=?', key).changes !== 1) throw Error();
  } else put(key, encode(key, epoch, style, at));
  const saved = snapshot(db, context);
  if (saved.epoch !== epoch || saved.style !== style || saved.updatedAt !== (deleting ? 0 : at)) throw Error();
  return saved;
}

// Routing is deliberately broader than acceptance. Never parse a style or
// code from quoted, normalized, multi-line or otherwise reconstructed text.
export const preferenceQuery = /^(?:请问|请)?(?:(?:帮我)?(?:查看|查询|查一下|看看|看一下))?(?:我(?:现在|当前)?的|(?:现在|当前)的?)?(?:回答|回复)(?:偏好|风格)(?:是什么(?:样的)?|是怎样的)?呢?[？?。!！]?$/u;
export function preferenceChoiceInput(value) {
  if (typeof value !== 'string') return false;
  const command = value.normalize('NFKC').replace(/[\s\p{P}\p{S}\p{C}\p{Default_Ignorable_Code_Point}]/gu, '');
  return /当前回答偏好|(?:查看|查询|查一下|看看|看一下)(?:我(?:现在|当前)?的|(?:现在|当前)的?)?(?:回答|回复)(?:偏好|风格)|(?:回答|回复)(?:偏好|风格)(?:是什么|是怎样的)|^(?:请问|请)?(?:我(?:现在|当前)?的|(?:现在|当前)的?)?(?:回答|回复)(?:偏好|风格)呢?$/u.test(command) ||
    /(?:确认|取消)偏好|核对回答偏好|已保存回答偏好|已恢复默认回答风格|恢复默认回答风格|记住.{0,30}(?:回答|回复|简短|简洁|结论|分步)/u.test(command) ||
    /(?:以后|今后)请?的?(?:回答|回复)时?请?都?(?:先(?:说|给出?)结论|分步(?:说明|回答|回复)|[再更]?(?:简短|简洁))/u.test(command);
}

const preferenceNames = new Map([['brief', '简短回答'], ['conclusion', '先说结论'], ['steps', '分步说明'], ['default', '跟随角色']]);
const placeholder = '请在主人私聊重新核对回答偏好。';
const staleChoice = '没有可确认的回答偏好，或偏好已变化。请重新说一遍你的选择。';
const choiceHelp = '没有保存。只支持“简短回答”“先说结论”“分步说明”。可说“记住我喜欢简短回答”或“恢复默认回答风格”。';
// The dialog guard handles intact management receipts first. Keep the old
// prefixes protected too if an older receipt has lost its grant and proof.
export const preferenceChoiceReply = payload => !!payload && (Object.hasOwn(payload, 'preferenceChoice') ||
  payload.text === placeholder || /^(?:当前回答偏好|核对回答偏好|已保存回答偏好|已恢复默认回答风格|已授权此 DSH 页面管理对话风格|已撤销桌面偏好管理权限)/u.test(payload.text));

function choiceStyle(input) {
  if (input.length > 80 || /[\p{C}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(input)) return null;
  if (/^(?:请)?(?:帮我)?恢复默认回答风格[。！!]?$/u.test(input)) return 'default';
  // Without “记住”, require an explicit rule for future replies. The entire
  // original message must name a single style before we even offer a change.
  const future = /^请?(?:以后|今后)(?:请|的)?(?:回答|回复)时?请?都?(.+?)[。！!]?$/u.exec(input);
  if (future) {
    if (/^[再更]?(?:简短|简洁)(?:一点|一些)?$/u.test(future[1])) return 'brief';
    if (/^先(?:说|给出?)结论$/u.test(future[1])) return 'conclusion';
    if (/^分步(?:说明|回答|回复)$/u.test(future[1])) return 'steps';
    return null;
  }
  const match = /^(?:请)?(?:帮我)?记住[，,:：]?(?:我)?(?:以后|今后)?(?:我)?(?:更)?(?:喜欢|希望|偏好|想要)?(.+?)[。！!]?$/u.exec(input);
  if (!match) return null;
  const body = match[1];
  if (/^(?:简短|简洁)(?:一点|一些)?的?(?:回答|回复)$|^(?:回答|回复)(?:再|更)?(?:简短|简洁)(?:一点|一些)?$/u.test(body)) return 'brief';
  if (/^(?:回答时|回复时)?先(?:说|给|给出)结论(?:的?(?:回答|回复))?$/u.test(body)) return 'conclusion';
  if (/^(?:回答时|回复时)?分步(?:说明|回答|回复)(?:的?(?:回答|回复))?$/u.test(body)) return 'steps';
  return null;
}

// Same rows and generation as the desktop editor. This one-use QQ decision
// never grants a page access. Its challenge exists only in this process.
export function createPreferenceChoice({ db, owner, target, allowed, now, outbox }) {
  let current = null;
  // Reads never replace the one pending change. Keep only short-lived proofs,
  // not the owner's question or the style to be returned.
  const queries = new Map();
  function reset() { current = null; queries.clear(); }
  function observeOwner(account) {
    if (current && current.account !== account) reset();
    for (const [id, entry] of queries) if (entry.account !== account) queries.delete(id);
  }
  function authorized(entry) {
    const at = now();
    return entry && time(at) && at >= entry.at && at < entry.until && allowed() === true &&
      entry.account === owner() && entry.session === target() &&
      /^owner:[1-9]\d*$/.test(entry.account) && entry.session === 'private:' + entry.account.slice(6);
  }
  function live(entry) {
    if (authorized(entry)) return true;
    current = null;
    return false;
  }
  function matches(item, entry) {
    const p = item?.payload;
    return entry && item?.key === entry.session && item.kind === 'commitment-reply' &&
      item.dedupeKey === entry.marker && time(item.createdAt) && item.createdAt >= entry.at && item.createdAt <= now() &&
      p?.type === 'command_reply' && p.owner === entry.account && p.preferenceChoice === entry.id &&
      p.text === placeholder && Object.keys(p).sort().join(',') === 'owner,preferenceChoice,text,type';
  }
  function received(entry, stamp, messageId) {
    const item = outbox.findByDedupe(entry.marker);
    const id = item?.result?.message_id;
    return matches(item, entry) && item.state === 'sent' && !item.receiptConflict &&
      time(item.sentAt) && item.updatedAt === item.sentAt && item.sentAt >= item.createdAt &&
      stamp > item.sentAt && (typeof id === 'string' || Number.isSafeInteger(id)) &&
      /^-?[1-9]\d*$/.test(String(id)) && String(id) !== String(messageId);
  }
  function enqueue(entry) {
    return { text: placeholder, preferenceChoice: entry.id, committed() { current = entry; } };
  }
  function query(request) {
    if (!authorized(request)) return null;
    const version = digest(snapshot(db, request));
    if (!authorized(request)) return null;
    return { text: placeholder, preferenceChoice: request.id, committed() {
      const row = outbox.findByDedupe(request.marker);
      if (!matches(row, request) || row.state !== 'pending' || !authorized(request)) return;
      for (const [id, entry] of queries) if (entry.until <= request.at || entry.at > request.at) queries.delete(id);
      if (queries.size >= 32) queries.delete(queries.keys().next().value);
      queries.set(request.id, { ...request, version, rowId: row.id, createdAt: row.createdAt });
    } };
  }
  function deliverQuery(item, entry) {
    let verified = false;
    try {
      if (!matches(item, entry) || !authorized(entry)) return null;
      const row = outbox.findByDedupe(entry.marker);
      if (!matches(row, entry) || row.id !== entry.rowId || row.createdAt !== entry.createdAt ||
          row.receiptConflict || row.sentAt !== null || !['pending', 'sending'].includes(row.state) ||
          row.updatedAt < row.createdAt || row.updatedAt > now() ||
          (row.state === 'sending' && row.lockedUntil <= now()) ||
          JSON.stringify(row) !== JSON.stringify(item)) return null;
      const value = snapshot(db, entry);
      if (digest(value) !== entry.version || !authorized(entry) || queries.get(entry.id) !== entry) return null;
      verified = true;
      return '当前回答偏好 · ' + preferenceNames.get(value.style) + '。用于' + preferenceScope + '。';
    } finally {
      if (!verified) queries.delete(entry.id);
    }
  }
  // Called inside the same BEGIN IMMEDIATE as sendCommandReply. If insertion
  // or a final access check fails, both the change and the receipt roll back.
  function prepare(input, marker, stamp, messageId) {
    const at = now();
    if (!time(stamp) || stamp > at || at - stamp >= 2 * minute || !/^commitment-reply:[a-f0-9]{64}$/.test(marker)) return null;
    const request = { account: owner(), session: target(), marker, id: token(32), at, until: stamp + 2 * minute };
    if (preferenceQuery.test(input)) return query({ ...request, until: stamp + 30000 });
    if (!live(request)) return null;
    const entry = current;
    const code = /^确认偏好 ([a-f0-9]{12})$/u.exec(input)?.[1];
    if (input === '取消偏好') {
      if (!entry?.code || !live(entry) || stamp < Math.floor(entry.at / 1000) * 1000) return { text: staleChoice };
      reset();
      return { text: '已取消这次偏好申请，没有更改已保存的回答风格。' };
    }
    if (code) {
      if (!entry || code !== entry.code || !live(entry) || entry.marker === marker) return { text: staleChoice };
      if (!received(entry, stamp, messageId)) return { text: '尚未核对原申请送达时间。请收到后稍等一秒，用新消息确认。' };
      const before = snapshot(db, entry);
      if (current !== entry || digest(before) !== entry.version || !live(entry)) {
        reset();
        return { text: staleChoice };
      }
      const saved = persist(db, entry, before, entry.style, at);
      if (!live(entry) || current !== entry) throw lostAccess;
      return enqueue({ ...request, version: digest(saved), style: saved.style });
    }
    const style = choiceStyle(input);
    if (!style) return { text: choiceHelp };
    const before = snapshot(db, request);
    if (!live(request)) return null;
    return enqueue({ ...request, style, version: digest(before), code: token(6) });
  }
  function delivery(item) {
    const read = queries.get(item?.payload?.preferenceChoice);
    if (read) return deliverQuery(item, read);
    const entry = current;
    if (!matches(item, entry) || !live(entry)) return null;
    const value = snapshot(db, entry);
    if (digest(value) !== entry.version || !live(entry) || current !== entry) return null;
    const name = preferenceNames.get(entry.style);
    if (entry.code) {
      const operation = entry.style === 'default' ? '删除已保存的风格，恢复跟随角色' : '将回答风格设为“' + name + '”';
      return '核对回答偏好\n' + operation + '。确认后，' + preferenceScope + '从下一问起生效，重启后保留。只保存风格选项，不保存原话。' +
        '\n请在两分钟内单独发送“确认偏好 ' + entry.code + '”，或发送“取消偏好”。确认前不会更改。';
    }
    if (value.style !== entry.style) return null;
    return entry.style === 'default' ? '已恢复默认回答风格。' + preferenceScope + '从下一问起跟随角色。' :
      '已保存回答偏好“' + name + '”。' + preferenceScope + '从下一问起生效。你可以在桌面偏好管理中修改或恢复默认。';
  }
  // Only a placeholder is durable. A delivered challenge can be discarded
  // on restart, but a still-deliverable receipt must first leave the queue.
  const settled = new WeakSet();
  function busy() {
    for (const entry of [current, ...queries.values()]) {
      if (!entry || settled.has(entry) || !authorized(entry)) continue;
      try {
        const row = outbox.findByDedupe(entry.marker);
        if (matches(row, entry) && !row.receiptConflict && row.sentAt === null &&
            (row.state === 'pending' || row.state === 'sending') &&
            (entry.rowId === undefined || (row.id === entry.rowId && row.createdAt === entry.createdAt)) &&
            digest(snapshot(db, entry)) === entry.version) return true;
        if (row && ['sent', 'dead', 'cancelled'].includes(row.state)) settled.add(entry);
      } catch {
        return true; // A transient read failure cannot prove settlement.
      }
    }
    return false;
  }
  return { prepare, delivery, reset, observeOwner, busy };
}

export function createPreferenceWorkspace({ db, owner, target, allowed, now = Date.now }) {
  let pending, grant, revocation, previousTime;
  function reset() {
    pending = grant = revocation = previousTime = undefined;
  }
  function observeOwner(principal) {
    const entry = grant || pending || revocation;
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
      const entry = grant || pending || revocation;
      if (entry && at >= entry.until) reset();
      previousTime = at;
      return { account, session, at };
    } catch { reset(); return null; }
  }

  // Reading the owner's chosen style does not require or confer management rights.
  function currentStyle() {
    try {
      const before = expire();
      if (!before) return 'default';
      const value = snapshot(db, before);
      const after = expire();
      if (before.account === after?.account && before.session === after.session) return value.style;
    } catch { /* Missing or malformed local data must not enter the model. */ }
    return 'default';
  }

  function consent(input, stamp) {
    const context = expire();
    const entry = grant || pending || revocation;
    if (!context || typeof input !== 'string' || !time(stamp) || stamp > context.at ||
        context.at - stamp >= 2 * minute || (entry && Math.floor(stamp / 1000) < Math.floor(entry.at / 1000))) {
      return { text: unmatched };
    }
    if (input === '撤销偏好') {
      reset();
      // A revocation receipt can be verified in the QQ outbox, but can
      // never authorize reads or writes. A new request supersedes it.
      previousTime = context.at;
      revocation = { ...context, id: token(32), until: stamp + 2 * minute };
      return { text: preferenceRevokeReply, id: revocation.id };
    }
    const code = /^授权偏好 ([a-f0-9]{12})$/.exec(input)?.[1];
    if (!pending || code !== pending.code) return { text: unmatched };
    const id = token(32), until = context.at + 15 * minute;
    return { id, text: preferenceGrantReply, committed() {
      const current = expire();
      if (!current || pending !== entry || current.at >= until) return;
      grant = { ...context, peer: entry.peer, id, until, turns: new Set() };
      pending = undefined;
    } };
  }

  function show(g, value, outcome) {
    const { style, updatedAt, epoch } = value;
    const at = now();
    if (!g.view || g.view.epoch !== epoch || g.view.style !== style || at >= g.view.until || outcome !== 'current') {
      g.view = { epoch, style, revision: token(16) };
    }
    g.view.until = Math.min(at + 30000, g.until);
    return { state: 'ready', until: g.until, style, revision: g.view.revision, updatedAt, outcome };
  }

  function execute(peer, body, deadline, ownsLock) {
    try {
      const context = expire();
      const scoped = () => ownsLock() === true && now() < deadline;
      if (!context || !valid(body) || typeof peer !== 'string' || !peer || !time(deadline) || !scoped()) return denied;
      const entry = grant || pending;
      if (body.op === 'preferenceClose') {
        if (entry?.peer === peer) reset();
        return { state: 'closed' };
      }
      if (entry && entry.peer !== peer) return body.op === 'preferenceConnect' ? { state: 'busy' } : denied;
      if (!entry && body.op === 'preferenceConnect') {
        snapshot(db, context);
        const after = expire();
        if (after?.account !== context.account || !scoped()) return denied;
        revocation = undefined;
        pending = { ...context, peer, code: token(6), until: context.at + 2 * minute };
      }
      if (pending && body.op !== 'preferenceSave') {
        return { state: 'pending', code: pending.code, until: pending.until };
      }
      const g = grant;
      if (!g) return denied;
      const live = () => !!expire() && g === grant && scoped();
      if (body.op !== 'preferenceSave') {
        const value = snapshot(db, g);
        return live() ? show(g, value, 'current') : denied;
      }
      const view = g.view;
      if (!view) return denied;
      const replay = g.turns.has(body.turn);
      g.turns.add(body.turn);
      const apply = () => {
        // BEGIN IMMEDIATE can wait. Recheck access, the exact displayed row
        // and the supervisor lock under the same write transaction.
        if (!live()) return null;
        const value = snapshot(db, g);
        if (!live()) return null;
        const at = now();
        if (replay || view !== g.view || body.revision !== view.revision || at >= view.until ||
            value.epoch !== view.epoch || value.style !== view.style) {
          return { value, outcome: 'stale' };
        }
        const saved = persist(db, g, value, body.style, at);
        if (!live()) throw lostAccess;
        if (now() >= view.until) throw expiredView;
        return { value: saved, outcome: body.style === 'default' ? 'deleted' : 'saved' };
      };
      let decision;
      try { decision = db.transaction(apply); }
      catch (error) {
        if (error !== expiredView) throw error;
        if (!live()) return denied;
        decision = { value: snapshot(db, g), outcome: 'stale' };
      }
      return decision && live() ? show(g, decision.value, decision.outcome) : denied;
    } catch (error) {
      reset();
      return error === lostAccess ? denied : unavailable;
    }
  }

  return { execute, consent, currentStyle, reset, expire, observeOwner,
    active: id => !!expire() && typeof id === 'string' && (grant?.id === id || revocation?.id === id) };
}
