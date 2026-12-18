import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { isPublicKey, pairedTaskQuestion } from '../../integrations/dsh/whale-workspace/lib/task-link.js';
import { privateProposalInput } from './proposal-input.js';
import { memoryQuestionInput } from './workspace-memory.js';
import { privateMailInput } from './mail-input.js';
import { createDialogActions, dialogTaskCard, notificationIntent, waitingTaskStatus } from './workspace-dialog-actions.js';
import { preferenceChoiceInput, readPreferenceVersion } from './workspace-preference.js';
import { dialogReminderCommand } from './workspace-dialog-reminder.js';
import { repositoryCommand } from './owner-repository.js';
import { companionIntent } from './owner-companion.js';
import { paperDetailCommand } from './owner-paper-detail.js';
import { dayLookupText, pastedDayAgenda } from './day-agenda.js';
import { slotRequest } from './owner-slots.js';
import { dialogPersona, dialogPersonaSnapshot, privateDialogMaterial } from './dialog-persona.js';

const token = bytes => randomBytes(bytes).toString('hex');
const identifier = s => typeof s === 'string' && /^[a-f0-9]{32}$/.test(s);
const denied = { state: 'denied' };
const pageDuration = 'page-v1';
const syncRounds = scope => scope.duration === pageDuration ? 16 : 8;
const basicNotice = (minutes, rounds) => `此 DSH 页面授权 15 分钟，可使用模型，查委托、通知静默时段、日历忙段、空档、提醒冲突和指定公开仓库的同步计数，预览并确认一次 QQ 提醒。请保持桌面在前台。仅本页与主人 QQ 私聊共享开启后的普通问答，最多 ${minutes} 分钟、共 ${rounds} 轮。不导入群聊、旧记录或私人记忆，未授权天气、联网检索或任务概况分析。刚确认且尚未发送的提醒可再核对后改期、取消或标记完成。发送“撤销双端对话”结束共享并清空本次对话，发送“撤销对话”断开页面。`;
export const dualGrantText = '已连接小鲸鱼对话和基础双端对话。' + basicNotice(10, 8);
export const pageGrantText = '已连接小鲸鱼对话和基础双端对话，覆盖本页整段授权。' + basicNotice(15, 16);
export const recoverGrantText = '已连接小鲸鱼对话和基础双端对话，允许原页面重连一次。' +
  '仅在桥接重启后，原 DSH 页面可在本次双端期限内手动重连。重连不恢复旧消息，不增加时间或轮数。关闭、清空、撤销、换角色或偏好变更会使重连许可失效。' +
  dualGrantText.slice(dualGrantText.indexOf('。') + 1);
export const contextGrantText = '已连接小鲸鱼对话和基础双端对话，允许原页面续聊一次。' +
  '本次最近 3 对符合条件的普通问答会在本机临时加密保存。仅桥接重启后，原 DSH 页面可在双端期限内手动恢复，并用于后续模型对话。' +
  '不恢复草稿、审批或任务卡，不增加时间或轮数。关闭、清空、撤销、换角色或偏好变更会使续聊许可失效。' +
  dualGrantText.slice(dualGrantText.indexOf('。') + 1).replace('群聊、旧记录', '群聊、授权前记录');
export const syncGranted = '已开启双端对话。仅本次已配对页面和主人 QQ 私聊共享开启后的普通问答，最多 10 分钟、共 8 轮。请保持桌面在前台。刚确认的提醒可在私聊申请改期或取消，也可标记完成，核对时间后用当次口令或桌面按钮确认。业务指令不加入模型，群聊、旧记录和私人记忆不导入。发送“撤销双端对话”可结束并清空本次共享。';
const weatherNotice = '本次另允许查询天气。仅将本轮问题中明确指定的城市发给 Open-Meteo，不从历史消息推断位置。';
const webNotice = '仅当你在本轮明确用“搜索”或“查一下”询问公开主题时，我才会将检索词发送给 Bing 或 Hacker News（Algolia），最多读取结果中的一页。检索不发送对话历史。';
export const syncWeatherGranted = syncGranted + weatherNotice;
export const syncWebGranted = syncGranted + webNotice;
export const syncBothGranted = syncWeatherGranted + webNotice;
export const syncTasksGranted = syncGranted + '本次另授权双端任务概况。仅在任一端明确请求根据任务数量或概况分析安排时，模型可读取未结束委托数、排程中的一次性提醒数及采样时间。不传任务标题或对话历史，分析问答不进入后续模型上下文。与普通问答共用 8 轮，不延长期限。';
export function syncGrantText(scope) {
  if (scope?.tasks === 'counts-v1') return syncTasksGranted;
  if (scope?.web === 'query-v1') return scope.weather === 'city-v1' ? syncBothGranted : syncWebGranted;
  return scope?.weather === 'city-v1' ? syncWeatherGranted : syncGranted;
}
// Public tool markers and proof of the initiating page are deliberately
// separate. The model input can receive markers, never the request turn.
function publicTools(source) {
  return { ...(Object.hasOwn(source, 'weather') && source.weather === 'city-v1' && { weather: 'city-v1' }),
    ...(Object.hasOwn(source, 'web') && source.web === 'query-v1' && { web: 'query-v1' }) };
}
function syncOptions(source) {
  return Object.hasOwn(source, 'tasks') && source.tasks === 'counts-v1' ? { tasks: 'counts-v1' } : publicTools(source);
}
export const syncRevoked = '已结束双端对话。原桌面对话授权仍按原期限生效，已送达的 QQ 消息不会撤回。';
export const syncCommand = text => typeof text === 'string' &&
  /(?:授权|撤销)双端对话|双端对话授权|已开启双端对话|已结束双端对话|请在主人私聊重新核对双端对话/u.test(
    text.normalize('NFKC').replace(/[\s\p{C}\p{P}\p{S}\p{Default_Ignorable_Code_Point}]/gu, ''));
export const dialogResumeReply = '已接回小鲸鱼对话。旧页面已断开，沿用原截止时间和剩余额度。新页面仅保留最近的普通对话和 QQ 接续文字，卡片、预览和共享选择未转移。发送“撤销对话”可断开。';
const compactBrief = text => text.normalize('NFKC').replace(/[\s\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, '');
const statusPrefix = '委托状态 · ';
const statsStale = '任务统计已变化或过期，本轮结果已丢弃。请重新核对后再问。';
const statsDenied = '请在配对页面单独申请双端任务概况权限，本轮未提交给模型。';
const statsPrivate = '本次只允许询问任务统计。请移除私人资料、口令或操作指令后再问。';
const statsFailed = '本轮未能取得可核实的回答，未自动重试。请重新授权后再问。';
const staleStatus = '这次核对已过期或状态有变，请重新查“我的委托”。';
const noFocus = '无法确定你指的是哪一条。请在配对页面查看“我的委托”，再选一项或按编号查询。';
const taskLabels = new Map(Object.entries({
  active: '进行中', waiting_external: '等待外部结果', paused: '已暂停', blocked: '需要核对投递结果',
  waiting_user: '待你处理', cancelled: '已取消，已停止后续提醒',
  done: '已完成', expired: '已过期', failed: '失败',
}));
const signature = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
// Recognize questions only. “取消掉” and “改到四点” must still take the
// separate preview/confirmation path. No owner data is needed to classify.
function taskQuestion(text, focused = false) {
  if (typeof text !== 'string' || text.length > 480) return null;
  const q = compactBrief(text).replace(/^(?:请问|请)?(?:帮我)?(?:查一下|核对一下|看看)?/u, '')
    .replace(/^(?:那么|那(?=,|现在|目前|还会|几点|什么时候|刚才|刚刚)),?/u, '')
    .replace(/[?。!]+$/u, '');
  const count = /^(?:我|现在|目前|我现在|我目前)?还?有(?:几|多少)(?:个|项|条)?(?:(?:未完成|没完成|未结束|没结束|有效)的?)?(提醒|委托|任务)(?:还没完成|未完成|没完成|还有效|未结束|没结束|呢)?$/u.exec(q) ||
    /^(?:我的?)?(提醒|委托|任务)(?:目前|现在)?还有(?:几|多少)(?:个|项|条)?(?:呢)?$/u.exec(q);
  if (count) return count[1] === '提醒' ? 'reminders' : 'tasks';
  if (!focused && !/提醒|委托|任务|刚才|刚刚|改到|改成|调到|改为|安排在/u.test(q)) return null;
  // A reference to QQ or the desktop does not select another task. Only
  // taskStatus can resolve the already bound id and re-read its live state.
  const rest = q.replace(/^(?:我)?(?:(?:刚才|刚刚)(?:我)?(?:在(?:QQ|手机|桌面|任务中心)(?:上|里)?)?(?:的|建的|设置的|设的|改的|修改的|改期的|创建的)?(?:这个|那个|这条|那条|这项|那项)?|这个|那个|这条|那条|这项|那项)(?:提醒|委托|任务)?的?|^(?:我的)?(?:提醒|委托|任务)的?/iu, '');
  const question = rest.replace(/^,?(?:(?:现在|目前|当前)的?|到底是?|已经|后来|还是)?是?/u, '');
  const named = rest !== q || /提醒|改到|改成|调到|改为|定在|安排在/u.test(q);
  if (named && /^(?:提醒时间是?|时间是?|改到|改成|调到|改为|定在|变成|安排在|调整到)?(?:什么时间|什么时候|啥时候|几点钟?)(?:了|提醒我?|提醒我了|呢)?$/u.test(question)) return 'one';
  // Require an outcome question, never the bare time or imperative.
  if (named && /^(?:改到|改成|改为|调到|调整到)(?:今天|明天|后天)?(?:早上|上午|下午|晚上)?(?:[零一二两三四五六七八九十\d]{1,3}点(?:半|钟|[零一二三四五六七八九十\d]{1,3}分)?|\d{1,2}:\d{2})了(?:吗|没|没有)$/u.test(question)) return 'one';
  if ((focused || rest !== q || question.includes('提醒')) &&
      /^(?:还在|还有|还有效|还会再?提醒我?|还生效|还要提醒我?|生效|(?:已)?(?:取消掉?|暂停|改好|改期|改|恢复|完成)(?:成功)?|还没完成|会再提醒我?|提醒过我?)了?(?:吗|没|没有)$/u.test(question)) return 'one';
  if ((focused || rest !== q) && /^(?:什么状态|状态(?:是什么|如何|怎么样)?|怎么样了|进展如何|有变化吗|还会不会再?提醒我?)$/u.test(question)) return 'one';
  return null;
}
// A pasted local brief may include owner-only counts and task titles.
const pastedBrief = /今[日天]的?简报·\d{4}-\d\d-\d\d|待办共\d+项,待你处理\d+项|今日计划提醒\d+项\(含有效订阅\)/u;
const pastedNotifications = /通知与静默\(本机时间\)|委托提醒与每日待办订阅·|生活管家推送·|私人安静时段·|每日打扰预算·|主动通知状态·|请在主人私聊重新核对通知时段/u;
const pastedCompanion = /主动搭话·|自动追问·|主人私聊主动陪伴(?:主动搭话|自动追问)|请在主人私聊重新核对陪伴设置/u;
// Detection only. Never parse a value for storage from this normalized copy.
export function paperRecallIntent(text) {
  if (typeof text !== 'string') return false;
  const query = text.normalize('NFKC').replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
  return /^(?:请)?(?:帮我)?(?:找回|找|查|翻出|打开|查看)(?:一下)?(?:我)?(?:上次|最近|之前)(?:看过|看|读过|读|选过|选中|收藏)(?:的)?(?:那|这)?(?:一)?篇论文[。!?]*$/u.test(query);
}
export function trackIntent(text) {
  if (typeof text !== 'string') return false;
  const compact = text.normalize('NFKC').replace(/[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
  const plain = compact.replace(/[\p{P}\p{S}]/gu, '');
  if (/授权项目跟进|撤销项目跟进|项目跟进授权|确认一次项目跟进|项目跟进申请|跟进授权码/u.test(plain)) return true;
  if (/^(?:请)?(?:帮我)?(?:(?:持续|每周|长期)跟进(?:一下)?(?:这个|一个|该)?项目:|(?:查看|查询|核对)项目进度)/u.test(compact)) return true;
  return /^(?:请)?(?:帮我)?(?:(?:持续|每周|长期)跟进(?:一下)?(?:这个|一个|该)?项目|(?:开启|新建|开始|申请)项目跟进)$/u.test(plain);
}

export function memoryEntryInput(text) {
  if (typeof text !== 'string') return false;
  const normalized = text.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
  const memoryLead = /^(?:请)?(?:帮我记住\s*[:：，,]?|记住\s*(?:[:：，,]|(?=我(?:平时|通常|一般|一直|以后|今后)?(?:更|最|很|比较|不太|不再|不)?(?:喜欢|偏好|偏爱|习惯|希望|爱吃|爱喝|讨厌|吃不惯|不吃|不喝|对[^，。！？,!?\n]{1,24}过敏))))/u;
  // Match handoffs and pasted lines too. Only the original, unmodified input can become a draft.
  const lines = '\n' + normalized.replace(/\s+/gu, run => /[\r\n\u2028\u2029]/u.test(run) ? '\n' : '');
  for (const boundary of lines.matchAll(/[\n>"'“‘「『:]|接续对话|转发|引用/gu)) {
    const start = boundary.index + boundary[0].length;
    // Bound each lookahead even in a long paste with many line breaks.
    if (memoryLead.test(lines.slice(start, start + 160).replaceAll('\n', ''))) return true;
  }
  return false;
}

function mobileDecisionInput(value) {
  return typeof value === 'string' && /^(?:确认|放弃)更改|(?:确认|放弃|取消)(?:更改|改期|修改|变更)[a-z0-9]{8,}/iu.test(
    value.normalize('NFKC').replace(/[\s\p{C}\p{P}\p{S}\p{Default_Ignorable_Code_Point}]/gu, ''));
}
function protectedText(value) {
  if (memoryQuestionInput(value) || syncCommand(value) || preferenceChoiceInput(value) || mobileDecisionInput(value)) return true;
  if (paperRecallIntent(value) || trackIntent(value) || memoryEntryInput(value) || privateProposalInput(value, true) || privateMailInput(value) || paperDetailCommand(value)) return true;
  const plain = value.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/\p{Cc}/gu, ' ');
  const compact = plain.replace(/\s/gu, '');
  if (/historyKey["']?[:=]|[a-f0-9]{64}/iu.test(compact)) return true;
  if (/任务概况·\d\d:\d\d|未结束委托\d+项,其中排程中的一次性提醒\d+项/u.test(compact) ||
      /委托状态·|未结束的委托\d+条,历史记录\d+条|仍在排程的一次性提醒\d+条|已取消·历史记录,已停止后续提醒/u.test(compact) ||
      (/c_[a-f0-9]{16}/iu.test(compact) &&
      !/^(?:(?:查看|查询|看看|查一下|查)(?:委托)? *c_[a-f0-9]{16}|c_[a-f0-9]{16}(?:的?详情)?)[？?。]?$/u.test(value.trim()))) return true;
  if (pastedBrief.test(compact) || pastedDayAgenda.test(compact) ||
      pastedNotifications.test(compact) || pastedCompanion.test(compact)) return true;
  if (/(?:授权|撤销)(?:偏好|记忆|静默|打扰预算|主动通知|陪伴)|授权对话双端|已连接小鲸鱼对话和基础双端对话/u.test(compact.replace(/[\p{Cf}\p{P}\p{S}]/gu, ''))) return true;
  if (/授权(?:对话|任务台|应用台|阅读清单)|(?:授权|确认|拒绝|同意|取消|审批)[^\s]{0,24}?(?:[a-fA-F0-9]{6,}|开关|复现|读网页|构建查询)|(?:confirm|待确认)[a-f0-9]{6,}|短回执|(?:验收|提交|退回)步骤|(?:密码|令牌|验证码|授权码)[:：]?\S+/iu.test(compact)) return true;
  // Match actual credential material before model dispatch and QQ handoff.
  // A question about e.g. API keys or token classification is still ordinary input.
  if (/(?:password|passwd|passphrase|api[_-]?key|access[_-]?key|token|secret|authorization|cookie|otp|sessionid|密钥|口令|私钥|助记词)["']?[:=].|-----begin.*privatekey/iu.test(compact)) return true;
  if (/(?:bearer\s+|(?:password|api[ _-]?key|access[ _-]?token|client[ _-]?secret)\s+(?:is\s+|(?=[a-z0-9_./+=-]*[0-9_+=-])))[a-z0-9_./+=-]{8,}/iu.test(plain)) return true;
  if (/(?:^|[^a-z0-9])(?:s\s*k\s*-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)(?:\s*[\w-]){6,}/iu.test(plain)) return true;
  return /[a-z][a-z0-9+.-]*:\/\/[^/\s]*@|[?&](?:key|code|sig|signature|auth)=/iu.test(compact);
}

// Only the original, intact plain text is eligible. Normalize a copy to
// detect disguised commands and credential material; never share that copy.
export function shareableDialogText(text) {
  return shareableText(text, 480);
}
function shareableText(text, limit) {
  if (typeof text !== 'string' || !text.trim() || text.length > limit ||
      /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(text.replaceAll('\n', '')) || protectedText(text)) return false;
  const value = text.normalize('NFKC');
  const compact = value.replace(/[\s\p{Default_Ignorable_Code_Point}]/gu, '');
  if (!compact || /CQ:|授权|审批|确认委托|拒绝委托|短回执|密码|口令|密钥|令牌|凭据|验证码|授权码|助记词|私钥/iu.test(compact)) return false;
  if (taskQuestion(text) || dayLookupText(compact) || notificationIntent(text) || companionIntent(text) || dialogReminderCommand(text) || repositoryCommand(text) ||
      /^(?:接续对话|查看接续|桌面接续|来自QQ|撤销对话|撤回共享|清空对话|我的委托|确认提醒|取消提醒|今日待办|今日简报|明日安排|\/confirm|\/approve)/iu.test(compact)) return false;
  if (/(?:password|passwd|passphrase|client[_-]?secret|api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|authorization|bearer|cookie|-----begin.*privatekey|(?:token|secret|otp|sessionid)[:=])/iu.test(compact)) return false;
  return !/(?:^|\D)\d{6}(?!\d)|\d{11,}|(?:^|[^a-z0-9])[a-f0-9]{8,}(?![a-z0-9])|[a-z]:[\\/]|\\\\[^\\]+\\|\/(?:home|users|root)\//iu.test(value);
}

// Only one confirmed page can own the reconnect permit. The sender is the
// public key that authenticated the sealed RPC, never a client-supplied id.
// Never persist plaintext, operation handles, keys, grant ids or raw account
// details. The optional ciphertext is authenticated even for zero pairs.
const reconnectSlot = 'whale-dialog-reconnect:v1';
const contextHead = 'whale-dialog-context-head:v1';
function contextAAD(row) {
  return Buffer.from(JSON.stringify([contextHead, row.generation, row.account, row.peer, row.bridge,
    row.profile, row.issued, row.last, row.remaining]));
}
function sealPairs(row, key, pairs) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(contextAAD(row));
  const data = Buffer.from(JSON.stringify(pairs));
  try {
    const sealed = Buffer.concat([cipher.update(data), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64url');
  } finally { data.fill(0); }
}
function openPairs(row, key, eligible) {
  const data = Buffer.from(row.sealed, 'base64url');
  if (data.length < 30 || data.toString('base64url') !== row.sealed) throw Error();
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAAD(contextAAD(row));
  decipher.setAuthTag(data.subarray(12, 28));
  const plain = decipher.update(data.subarray(28));
  try {
    decipher.final();
    const pairs = JSON.parse(plain.toString());
    if (!Array.isArray(pairs) || pairs.length > Math.min(3, 8 - row.remaining) ||
        !pairs.every(pair => Array.isArray(pair) && pair.length === 2 && eligible(...pair))) throw Error();
    return pairs;
  } finally { plain.fill(0); }
}
function createReconnectStore({ db, owner, target, now, bridgeKey, persona, preference, allowed }, eligible) {
  if (!db?.get || !db?.run || !db?.transaction || typeof bridgeKey !== 'function') return null;
  const hash = value => signature([reconnectSlot, value]);
  const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  // A second, transactional head catches replay of an entire earlier valid
  // permit, in addition to GCM detecting a moved or altered ciphertext.
  const sealedRow = value => value !== null && Object.hasOwn(JSON.parse(value), 'sealed');
  function raw() {
    const { value, head } = db.get('SELECT (SELECT value FROM meta WHERE key=?) AS value, ' +
      '(SELECT value FROM meta WHERE key=?) AS head', reconnectSlot, contextHead);
    if (value !== null && (typeof value !== 'string' || !value || value.length > 18000)) throw Error();
    if (head !== (sealedRow(value) ? hash(value) : null)) throw Error();
    return value;
  }
  const encode = ({ account, peer, bridge, profile, issued, last, remaining, generation, sealed }) => {
    const fields = { account, peer, bridge, profile, issued, last, remaining, generation };
    if (sealed !== undefined) fields.sealed = sealed;
    return JSON.stringify({ ...fields, check: hash(fields) });
  };
  function read() {
    const value = raw();
    if (value === null) return null;
    const row = JSON.parse(value);
    if (Object.hasOwn(row, 'sealed') && (typeof row.sealed !== 'string' || !/^[a-zA-Z0-9_-]{40,17000}$/.test(row.sealed))) throw Error();
    if (![row.account, row.peer, row.bridge, row.profile].every(validHash) || !identifier(row.generation) ||
        !Number.isSafeInteger(row.issued) || row.issued <= 0 || !Number.isSafeInteger(row.issued + 900000) ||
        !Number.isSafeInteger(row.last) || row.last < row.issued || row.last >= row.issued + 600000 ||
        !Number.isInteger(row.remaining) || row.remaining < 1 || row.remaining > 8 || encode(row) !== value) throw Error();
    return row;
  }
  const transact = fn => db.raw?.isTransaction ? fn() : db.transaction(fn);
  function replace(before, next) {
    if (raw() !== before) throw Error();
    const result = next == null ? db.run('DELETE FROM meta WHERE key=? AND value=?', reconnectSlot, before)
      : before == null ? db.run('INSERT INTO meta(key,value) VALUES (?,?)', reconnectSlot, next)
      : db.run('UPDATE meta SET value=? WHERE key=? AND value=?', next, reconnectSlot, before);
    if (sealedRow(next)) {
      db.run('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', contextHead, hash(next));
    } else if (sealedRow(before)) db.run('DELETE FROM meta WHERE key=?', contextHead);
    if (result.changes !== 1 || raw() !== next) throw Error();
  }
  function context(snapshot) {
    const principal = owner(), session = target(), key = bridgeKey();
    if (!isPublicKey(key) || !/^owner:[1-9]\d*$/.test(principal) || session !== 'private:' + principal.slice(6)) throw Error();
    const epoch = readPreferenceVersion(db, principal, session);
    return { account: hash([principal, session]), bridge: hash(key),
      profile: hash([snapshot.role, snapshot.persona, epoch]) };
  }
  function binding(peer, snapshot) {
    if (damaged || !isPublicKey(peer) || peer === bridgeKey()) return null;
    try { return { ...context(snapshot), peer: hash(peer) }; }
    catch { return null; }
  }
  // Undefined until the first writable heartbeat. A cold-start policy check
  // must not interpret "not ready yet" as withdrawal by an existing owner.
  let stored, observed = 0, damaged = false, retiring = null, removalFailed = false, liveKey;
  function forgetKey() {
    liveKey?.fill(0);
    liveKey = undefined;
  }
  function settleRemoval() {
    const before = retiring;
    if (before === null) return;
    try {
      if (raw() === before) transact(() => { if (raw() === before) replace(before, null); });
      if (!db.raw?.isTransaction) retiring = null;
      removalFailed = false;
    } catch { removalFailed = true; }
  }
  function discard() {
    forgetKey();
    if (!stored) return;
    retiring = encode(stored);
    stored = null;
    settleRemoval();
    // QQ can revoke inside the outbox transaction. If enqueue rolls back,
    // remove just that old version after the transaction, never a new grant.
    if (retiring !== null) queueMicrotask(settleRemoval);
  }
  function observeOwner(principal) {
    if (stored && stored.account !== hash([principal, 'private:' + String(principal).slice(6)])) discard();
  }
  function inspect(at) {
    // A corrupt optional permit must neither stop the supervisor heartbeat
    // nor be overwritten by an unrelated grant.
    settleRemoval();
    try {
      if (stored === undefined) stored = read();
      const row = stored;
      if (!row) return;
      if (raw() !== encode(row)) throw Error();
      const ctx = context(dialogPersonaSnapshot(persona, preference));
      if (!Number.isSafeInteger(at) || at < Math.max(row.last, observed) || at >= row.issued + 600000 ||
          ctx.account !== row.account || ctx.profile !== row.profile) discard();
      else observed = at;
    } catch {
      damaged = true;
      discard();
      stored = null;
    }
  }
  function issue(request, at) {
    const { peer, binding: expected } = request;
    const row = transact(() => {
      const current = binding(peer, dialogPersonaSnapshot(persona, preference));
      const last = now();
      if (!current || hash(current) !== hash(expected) || allowed() !== true || last < at || last >= request.until) throw Error();
      const next = { ...current, issued: at, last, remaining: 8, generation: token(16) };
      if (request.recover === 'context') {
        const key = Buffer.from(request.historyKey, 'hex');
        try { next.sealed = sealPairs(next, key, []); } finally { key.fill(0); }
      }
      replace(stored ? encode(stored) : null, encode(next));
      return next;
    });
    forgetKey();
    if (row.sealed) liveKey = Buffer.from(request.historyKey, 'hex');
    delete request.historyKey;
    stored = row;
    observed = row.last;
    return row.generation;
  }
  function spend(sync, at) {
    const row = stored;
    if (!row || row.generation !== sync.reconnect || row.remaining !== sync.remaining ||
        at < Math.max(row.last, observed) || at >= row.issued + 600000) throw Error();
    const next = row.remaining > 1 ? { ...row, remaining: row.remaining - 1, last: at } : null;
    if (next && row.sealed) next.sealed = sealPairs(next, liveKey, openPairs(row, liveKey, eligible));
    transact(() => replace(encode(row), next && encode(next)));
    if (!next) forgetKey();
    stored = next;
    observed = at;
  }
  function completed(sync, question, answer) {
    const row = stored;
    if (!row?.sealed || row.generation !== sync.reconnect || !eligible(question, answer)) return;
    const at = now();
    if (row.remaining !== sync.remaining || at < Math.max(row.last, observed) || at >= row.issued + 600000) throw Error();
    const pairs = openPairs(row, liveKey, eligible);
    pairs.push([question, answer]);
    const next = { ...row, last: at };
    next.sealed = sealPairs(next, liveKey, pairs.slice(-3));
    transact(() => replace(encode(row), encode(next)));
    stored = next;
    observed = at;
  }
  function consume(peer, scoped, historyKey) {
    const row = stored;
    if (!row || !!row.sealed !== !!historyKey || !isPublicKey(peer) || row.peer !== hash(peer) || row.bridge === hash(bridgeKey()) ||
        db.raw?.isTransaction) return null;
    const recovered = transact(() => {
      const snapshot = dialogPersonaSnapshot(persona, preference);
      const current = binding(peer, snapshot), at = now();
      if (!current || current.account !== row.account || current.profile !== row.profile ||
          current.bridge === row.bridge || at < Math.max(observed, row.last) || at >= row.issued + 600000 ||
          !scoped() || stored !== row) throw Error();
      let pairs = [];
      if (row.sealed) {
        const key = Buffer.from(historyKey, 'hex');
        try { pairs = openPairs(row, key, eligible); } finally { key.fill(0); }
      }
      replace(encode(row), null);
      if (!scoped() || now() < at || now() >= row.issued + 600000) throw Error();
      return { at, until: row.issued + 600000, remaining: row.remaining, snapshot, pairs };
    });
    stored = null;
    return recovered;
  }
  return { binding, observeOwner, inspect, issue, spend, completed, consume, discard,
    get removalFailed() { return removalFailed; },
    issued: () => stored?.issued,
    active: (generation, context) => !!stored && stored.generation === generation &&
      (context === undefined || context === !!stored.sealed),
    close(peer) { if (stored?.peer === hash(peer)) discard(); } };
}

// This grant is separate from task, application and reading grants. The
// authoritative conversation lives only in this process for this grant.
export function createWorkspaceDialog(options) {
  const { owner, target, allowed, now, persona } = options;
  let pending, grant;
  const recovery = createReconnectStore(options, resumablePair);
  const paperLines = new WeakMap();
  const statusLines = new WeakMap();
  const taskBindings = new WeakMap();
  function releaseInference(g) {
    if (!g?.inFlight) return;
    g.inFlight = null;
    options.endInference?.();
  }
  const reset = () => {
    releaseInference(grant);
    clearTimeout(grant?.sync?.timer);
    pending = grant = null;
    recovery?.discard();
  };
  function observeOwner(principal) {
    recovery?.observeOwner(principal);
    if ((grant && principal !== grant.principal) || (pending && principal !== pending.principal)) reset();
  }
  function changed(g, at = now()) {
    if (grant === g && pending?.sourceId) pending = null;
    g.revision = token(16);
    g.changedAt = at;
  }
  function live(entry, t) {
    return entry && /^owner:[1-9]\d*$/.test(entry.principal) && entry.principal === owner() && entry.session === target() &&
      entry.session === 'private:' + entry.principal.slice(6) && Number.isSafeInteger(t) &&
      t >= (entry.changedAt ?? entry.at) && t < entry.until;
  }
  function resumable(request) {
    return grant && !grant.inFlight && !grant.uncertain && request.peer !== grant.peer &&
      request.sourceId === grant.id && request.sourceRevision === grant.revision &&
      request.principal === grant.principal && request.session === grant.session;
  }
  function expire() {
    const t = now();
    if (allowed() !== true) return reset();
    recovery?.inspect(t);
    if (!live(pending, t)) pending = null;
    if (pending?.dual) {
      const requested = pending.snapshot;
      const next = dialogPersonaSnapshot(persona, options.preference);
      if (next.role !== requested.role || next.persona !== requested.persona ||
          (pending.recover && signature(pending.binding) !== signature(recovery.binding(pending.peer, next)))) pending = null;
    }
    if (!live(grant, t)) { releaseInference(grant); clearTimeout(grant?.sync?.timer); grant = null; }
    const g = grant, sync = g?.sync;
    if (sync) {
      if (sync.reconnect && !recovery.active(sync.reconnect)) delete sync.reconnect;
      const next = t >= sync.at && t < sync.until && dialogPersonaSnapshot(persona, options.preference, sync.ceiling);
      if (!next || sync.role !== next.role || (!sync.scope && sync.persona !== next.persona)) {
        endSync(g);
      } else {
        // A saved enum affects future dispatches only. Existing turns retain
        // their original input, reply binding, deadline and shared turn count.
        if (sync.persona !== next.persona) {
          sync.persona = next.persona;
          changed(g, t);
        }
      }
      if (g.sync === sync && sync.wait && t >= sync.wait.until) {
        finishSync(g, '', '桌面未及时响应，本次未调用模型。请打开配对对话后重新提问。');
      } else if (g.inFlight?.sync && t >= g.inFlight.until) {
        finishSync(g, '', g.inFlight.taskStats ? statsStale : '本轮未能核实模型结果，未自动重试。请稍后重新提问。');
      }
    }
    if (pending?.sourceId && !resumable(pending)) pending = null;
    if (grant?.inFlight && (t < grant.inFlight.at || t >= grant.inFlight.until)) {
      const stats = grant.inFlight.taskStats;
      releaseInference(grant);
      grant.uncertain = !stats;
      if (stats) append(grant, 'assistant', statsStale);
      else changed(grant, t);
    }
  }
  // One read-only reference, independent of edit previews. Match identity
  // across schedule versions, never a title, sort position or guessed id.
  function visibleTask(g, item) {
    return item && /^c_[a-f0-9]{16}$/u.test(item.id) && item.owner === g.principal && item.target_session === g.session &&
      options.mine(item) === true && item.authorization?.explicit === true && !item.authorization.revoked &&
      taskLabels.has(item.status);
  }
  function identity(item) {
    return signature([item.id, item.owner, item.target_session, item.created_at, item.source_event_id,
      item.goal, item.authorization, item.notification_kind, item.acceptance_condition,
      !!item.watch, item.recurrence?.kind, item.recurrence?.approval]);
  }
  // Bind the object that produced the original title, not a later lookup
  // by id. No task data or handle is added to the transcript or the model.
  function bindTaskCard(card, item) {
    try {
      if (card.id === item.id && Number.isSafeInteger(item.created_at) && item.created_at > 0) {
        taskBindings.set(card, identity(item));
      }
    } catch { /* Unverifiable cards stay unbound. */ }
  }
  function projectTasks(g, line, snapshot, at, detach = true) {
    if (!line.cards.some(card => card.kind === 'task' && Object.hasOwn(card, 'id'))) return line;
    const cards = line.cards.map(card => {
      if (card.kind !== 'task' || !Object.hasOwn(card, 'id')) return card;
      try {
        const proof = taskBindings.get(card);
        if (proof && typeof card.id === 'string' && /^c_[a-f0-9]{16}$/u.test(card.id)) {
          if (!snapshot.has(card.id)) snapshot.set(card.id, options.tasks.get(card.id));
          const task = snapshot.get(card.id);
          if (visibleTask(g, task) && task.id === card.id && identity(task) === proof &&
              (task.expires_at == null || task.expires_at > at || ['cancelled', 'done', 'expired', 'failed'].includes(task.status))) {
            const steps = task.recurrence?.kind === 'weekly' ? options.tasks.goalStepView?.(task) : null;
            if (!steps?.invalid) {
              const value = dialogTaskCard(task, { formatTime: options.formatTime, steps, current: true });
              if (value.title === card.title) return value;
            }
          }
        }
      } catch { /* Hide the old title, time and id on an unreadable task. */ }
      // Once detached, this old card cannot bind to a later replacement.
      if (detach) taskBindings.delete(card);
      return { kind: 'task', title: '委托不可用', detail: '当前状态 · 无法核对，请重新查询委托' };
    });
    return { ...line, cards };
  }
  // External edits do not rotate the chat revision. Compare only projections
  // from the last displayed frame, never paper text, previews or new tasks.
  function watchTasks(g, messages) {
    const checks = [];
    g.messages.forEach((line, index) => {
      const shown = messages[index];
      const current = statusLines.get(line);
      if (current && shown.text !== staleStatus) checks.push(current);
      if (shown.cards.some(card => card.kind === 'task' && card.id)) {
        const proof = signature(shown.cards);
        checks.push((snapshot, at) => signature(projectTasks(g, line, snapshot, at, false).cards) === proof);
      }
    });
    return checks.length ? () => {
      const snapshot = new Map(), at = now();
      return checks.some(check => !check(snapshot, at));
    } : null;
  }
  function focus(g, card) {
    try {
      const item = options.tasks.get(card.id), at = now();
      if (item?.id === card.id && visibleTask(g, item) && taskBindings.get(card) === identity(item) &&
          live(g, at) && allowed() === true) {
        g.focus = { id: card.id, identity: identity(item), at, until: Math.min(g.until, at + 120000) };
      }
    } catch { g.focus = null; }
  }
  function openTasks(g, time) {
    return options.tasks.list().filter(item => visibleTask(g, item) &&
      !['cancelled', 'done', 'expired', 'failed'].includes(item.status) &&
      (item.expires_at == null || item.expires_at > time));
  }
  const scheduledReminder = item => item.status === 'active' && !item.watch && !item.recurrence &&
    item.notification_kind === 'explicit_reminder' && Number.isSafeInteger(item.next_check_at) && item.next_check_at > 0 &&
    (item.expires_at == null || item.next_check_at < item.expires_at);

  // Construct a new object containing only the two aggregates and clock.
  // Do not use task cards, selections, prior messages or cached summaries.
  function hasTaskScope(g, scope, at) {
    return !!scope && g.sync?.scope === scope && scope.tasks === 'counts-v1' && !scope.weather && !scope.web &&
      identifier(g.sync.requestTurn) && at >= scope.at && at < scope.until;
  }
  function sampleStats(g, sampledAt, scope) {
    try {
      if (g !== grant || (scope ? !hasTaskScope(g, scope, sampledAt) : g.sync) ||
          !live(g, sampledAt) || sampledAt <= 0 || sampledAt > 253402300799999 ||
          allowed() !== true) return null;
      const rows = openTasks(g, sampledAt);
      if (rows.length > 1000000 || g !== grant || (scope ? !hasTaskScope(g, scope, now()) : g.sync)) return null;
      return { openTasks: rows.length, scheduledReminders: rows.filter(scheduledReminder).length, sampledAt };
    } catch { return null; }
  }

  function taskStatus(g, type, stamp) {
    const ref = g.focus, at = now();
    if (type === 'one' && (!ref || at < ref.at || at >= ref.until || (stamp != null && stamp <= ref.at))) {
      return { text: noFocus };
    }
    const until = Math.min(at + 30000, g.until, type === 'one' ? ref.until : Infinity);
    function read() {
      const time = now();
      if (g !== grant || !live(g, time) || allowed() !== true || time < at || time >= until) return null;
      if (type !== 'one') {
        const rows = openTasks(g, time);
        if (type === 'tasks') return { text: '未结束的委托 ' + rows.length + ' 条。', proof: signature(rows) };
        const alerts = rows.filter(scheduledReminder);
        return { text: '仍在排程的一次性提醒 ' + alerts.length + ' 条，不含暂停或周期委托。', proof: signature(alerts) };
      }
      const item = options.tasks.get(ref.id);
      if (!visibleTask(g, item) || item.id !== ref.id || identity(item) !== ref.identity ||
          (item.expires_at != null && item.expires_at <= time && !['cancelled', 'done', 'expired', 'failed'].includes(item.status))) return null;
      const status = item.status === 'waiting_user' ? waitingTaskStatus(item) : taskLabels.get(item.status);
      const due = item.next_check_at;
      const localTime = ms => {
        const result = options.formatTime(ms);
        if (typeof result !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u.test(result)) throw new Error('time');
        return result;
      };
      const lines = [status];
      if (item.status === 'active' && !item.watch && Number.isSafeInteger(due) && due > 0 &&
          (item.expires_at == null || due < item.expires_at)) {
        if (Number.isSafeInteger(item.event_at) && item.authorization.source === 'workspace_dialog_confirmed') {
          lines.push('事项时间 ' + localTime(item.event_at));
        }
        lines.push('计划提醒 ' + localTime(due) + '（本机时间）');
        if (due <= time) lines.push('已到计划时间，尚未核实送达');
      }
      return { text: lines.join('，') + '。', proof: signature(item) };
    }
    try {
      const result = read();
      if (!result) return { text: staleStatus };
      const current = () => {
        try {
          const snapshot = read();
          return snapshot?.proof === result.proof && snapshot.text === result.text &&
            grant === g && allowed() === true && live(g, now()) && now() < until;
        } catch { return false; }
      };
      return { text: statusPrefix + result.text, current };
    } catch { return { text: staleStatus }; }
  }
  function append(g, role, text, cards = [], original = false) {
    const line = { role, text, cards };
    if (role === 'assistant' && cards.length === 1 && cards[0].kind === 'task' && cards[0].id) focus(g, cards[0]);
    if (original && !cards.length && shareableDialogText(text)) line.shareId = token(16);
    g.messages.push(line);
    if (g.messages.length > 12) {
      const removed = g.messages.shift();
      if (g.selection && removed.shareId === g.selection.source) g.selection = null;
    }
    changed(g);
  }
  function clear(g) {
    if (g.sync?.scope) g.syncSeen = true;
    releaseInference(g);
    if (g.sync?.reconnect) recovery.discard();
    clearTimeout(g.sync?.timer);
    g.sync = null;
    // Keep the grant and consumed turn IDs so a delayed operation cannot
    // restore a cleared message or finish the old model request.
    g.messages = [];
    g.history = [];
    g.actions = g.valid = g.selection = g.paperScope = g.focus = null;
    g.uncertain = false;
    g.clearedAt = now();
    changed(g, g.clearedAt);
  }
  function source(g, id) {
    return g.messages.find(line => line.shareId === id && !line.cards.length && shareableDialogText(line.text));
  }
  function shared() {
    expire();
    const g = grant, choice = g?.selection;
    if (!choice || !live(g, now())) return null;
    const line = source(g, choice.source);
    if (!line) return null;
    return { id: choice.id, text: line.text, role: line.role, at: choice.at, until: g.until };
  }
  function edit(g, body) {
    const { op, turn, revision, id } = body;
    if (g.turns.has(turn) || revision !== g.revision) return;
    g.turns.add(turn);
    if (op === 'dialogClear') return clear(g);
    if (op === 'dialogShare') {
      if (!source(g, id)) return;
      const at = now();
      // This is a new delivery identity even for a previously selected line.
      g.selection = { source: id, id: token(16), at };
      changed(g, at);
    } else if (g.selection) {
      g.selection = null;
      changed(g);
    }
  }
  function clearTickets(g) {
    if (g.sync) g.sync.edit = null;
    for (const message of g.messages) for (const card of message.cards) {
      delete card.ticket;
      delete card.slot;
      delete card.expires;
    }
  }
  function safeHistoryText(text) {
    const original = text.replace(/^来自 QQ · /u, '');
    return !taskQuestion(original) && !/c_[a-f0-9]{16}/iu.test(compactBrief(original)) &&
      !protectedText(original) && !privateDialogMaterial(original) &&
      !dialogReminderCommand(original) && !repositoryCommand(original);
  }
  // Only a completed, ordinary model turn can be sealed. Never select from the
  // displayed transcript: it also contains previews, drafts and local replies.
  function resumablePair(question, answer) {
    if (!syncInput(question) || !shareableText(question, 480) || !shareableText(answer, 740)) return false;
    return [question, answer].every(text => {
      const compact = compactBrief(text);
      return safeHistoryText(text) && !pairedTaskQuestion(text) && !slotRequest(text) &&
        !/https?:\/\/|www\.|<\/?(?:tool|developer|system|assistant|user)\b|(?:^|[^\w])(?:[cmdpf]_[a-f0-9]{12,16})(?!\w)|whale_(?:tasks|memory|search|weather|time|read_page)|任务概况|委托编号|私人记忆|接续对话|确认提醒|取消提醒|审批|短回执|(?:确认|放弃)更改|验证码|授权码/iu.test(compact);
    });
  }
  // Keep the transcript separate from context. A prompt joins context only
  // with its matching completed answer or through an explicit QQ handoff.
  function remember(g, question, answer) {
    if (!safeHistoryText(question)) return;
    g.history.push({ role: 'user', text: question });
    if (answer && safeHistoryText(answer)) g.history.push({ role: 'assistant', text: answer });
    while (g.history.length > 10) {
      g.history.shift();
      if (g.history[0]?.role === 'assistant') g.history.shift();
    }
  }
  function priorMessages(g) {
    return g.history.map(({ role, text }) => ({ role, text }));
  }
  function modelInput(g) {
    return { persona: g.sync?.scope ? g.sync.persona : dialogPersona(persona, options.preference), history: priorMessages(g) };
  }

  // Both clients use one temporary page, one restricted model call at a
  // time and only completed pairs from this grant. Never replay a prompt.
  function endSync(g = grant) {
    if (!g?.sync) return;
    if (g.sync.scope) clear(g);
    else { g.sync = null; changed(g); }
  }
  function syncScope() { expire(); return grant?.sync?.scope ?? null; }
  function syncInput(text) {
    return typeof text === 'string' && text.length <= 480 && text.trim() &&
      !/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(text.replaceAll('\n', '')) &&
      !taskQuestion(text) && !privateDialogMaterial(text) && !protectedText(text) && !dialogReminderCommand(text) && !repositoryCommand(text) &&
      !/(?:\[CQ:|<\/?(?:tool|developer|system)>|(?:^|\s)\/[a-z]|(?:^|[^\w])(?:[cmdp]_[a-f0-9]{12,16})(?!\w))/iu.test(text) &&
      !/^(?:接续对话|来自QQ|桌面接续|查看接续|撤回共享|清空对话|撤销|授权|审批|同意|确认|验收|待确认|拒绝|读网页|查询委托|委托|项目论文|今日论文|我的文献库|\/)/u.test(compactBrief(text));
  }
  function statsQuestion(text) {
    if (/[\p{C}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(text) ||
        privateDialogMaterial(text) || protectedText(text)) return false;
    const type = taskQuestion(text);
    if (type) return type !== 'one';
    if (!syncInput(text) || !shareableDialogText(text) || slotRequest(text)) return false;
    const compact = compactBrief(text);
    return !/(?:[cmdpf]_[a-f0-9]{8,}|https?:\/\/|@|<\||[<>]|(?:system|developer|assistant|tool):|提醒我|确认提醒|放弃更改|确认改期|查看接续|查询委托|待确认委托|撤销|网页|文件|文档|邮件|邮箱|私信|论文|私人记忆|任务标题|任务正文|任务详情|任务编号|任务清单)/iu.test(compact) &&
      !/^(?:请)?(?:帮我)?(?:把|将)?(?:今天的?日程|明天的?日程|查看委托|看看委托|我有哪些委托|委托列表|查看第|第[一二三四五六七八九十\d]+[条项个]|取消|删除|创建|新增|修改|暂停|恢复|提前|改到|改成|改期|完成委托|发送|执行|设置提醒)/u.test(compact);
  }
  function statsCurrent(g, request, at) {
    const { taskStats: stats, until, scope } = request;
    if (at < stats.sampledAt || at >= until) return false;
    const latest = sampleStats(g, at, scope);
    return latest?.openTasks === stats.openTasks && latest.scheduledReminders === stats.scheduledReminders &&
      now() >= at && now() < until;
  }
  // A turn ID alone can be reused by another grant. Only the original
  // dispatch on this exact peer may renew its host-side permission.
  function inferencePermit(peer, { turn, until }) {
    const g = grant, request = g?.inFlight, scope = g?.sync?.scope;
    if (!request || peer !== g.peer || request.turn !== turn || request.until !== until) return null;
    const role = scope ? g.sync.role : dialogPersonaSnapshot(persona, options.preference).role;
    return {
      invalidate() { request.invalid = true; },
      current() {
        const at = now();
        return !request.invalid && g === grant && request === g.inFlight && at >= request.at && at < until &&
          (!scope || (at >= scope.at && at < scope.until)) && allowed() === true && live(g, at) &&
          role === dialogPersonaSnapshot(persona, options.preference, g.sync?.ceiling).role &&
          (!request.taskStats || statsCurrent(g, request, at)) &&
          g === grant && request === g.inFlight && g.sync?.scope === scope && now() < until;
      },
    };
  }
  function finishStats(g, text, active) {
    const request = g.inFlight;
    const { taskStats: stats, scope } = request;
    // A delayed QQ delivery may outlive the RPC lock. Recheck the very same
    // grant and numbers, never ask the model again or transfer the answer.
    const verify = () => !request.invalid && statsCurrent(g, request, now());
    const current = verify();
    if (g.inFlight !== request) return false;
    if (scope) {
      if (g.sync?.scope !== scope) return false;
      clearTimeout(g.sync.timer);
      g.sync.timer = null;
    }
    releaseInference(g);
    if (!active()) return false;
    const usable = typeof text === 'string' && text.trim() && text.length <= 740 &&
      !/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(text.replaceAll('\n', '')) &&
      !/\[CQ:|<\/?(?:tool|developer|system)>|[cmdpf]_[a-f0-9]{12,16}/iu.test(compactBrief(text)) &&
      !privateDialogMaterial(text) && !protectedText(text);
    // Only a turn originating on QQ can have a return channel. Neither side
    // enters model history, share selection or page handover.
    // Keep the authoritative counts separate from the model's paraphrase.
    // No task identifier, navigation or share capability is attached.
    const cards = [];
    if (current && usable) {
      const at = new Date(stats.sampledAt);
      const clock = [at.getHours(), at.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
      cards.push({ kind: 'task', title: '任务概况 · ' + clock,
        detail: '未结束委托 ' + stats.openTasks + ' 项，其中排程中的一次性提醒 ' + stats.scheduledReminders + ' 项' });
    }
    const answer = current ? (usable ? text : statsFailed) : statsStale;
    append(g, 'assistant', answer, cards);
    if (scope && request.reply) {
      if (cards.length) request.reply(answer + '\n' + cards[0].title + '\n' + cards[0].detail, verify);
      else request.reply(answer);
    }
    return true;
  }
  function finishSync(g, text, fallback = '这一轮未能取得可用的回答，未自动重试。请稍后重新提问。') {
    const s = g.sync, request = s.wait || g.inFlight;
    // An unanswered first question must not move its grace to a later one.
    if (s.wait) g.syncSeen = true;
    clearTimeout(s.timer);
    s.timer = s.wait = null;
    releaseInference(g);
    const ok = typeof text === 'string' && !!text.trim() && text.length <= 740 &&
      !/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(text.replaceAll('\n', '')) &&
      !/\[CQ:|<\/?(?:tool|developer|system)>/iu.test(text) && !protectedText(text) &&
      !privateDialogMaterial(text) && !repositoryCommand(text);
    if (ok) {
      remember(g, request.text, text);
      if (s.reconnect && request.sync && !request.taskStats) {
        try { recovery.completed(s, request.text, text); }
        catch { recovery.discard(); }
      }
    }
    append(g, 'assistant', ok ? text : fallback);
    request.reply?.(ok ? text : fallback);
  }
  function wakeAfter(delay) {
    const timer = setTimeout(() => {
      try { expire(); } catch { reset(); }
    }, delay);
    timer.unref?.();
    return timer;
  }
  function editLabel(action) {
    return action === 'complete' ? '完成提醒' : action === 'cancel' ? '取消提醒' : '改期';
  }
  function mobilePreview(g, scope, text, stamp, reply) {
    const ref = g.focus;
    if (!ref || !g.actions?.hasReminder() || typeof text !== 'string' || text.length > 480 ||
        /[\p{C}\u2028\u2029]/u.test(text) || protectedText(text) || privateDialogMaterial(text)) return false;
    const valid = () => grant === g && g.sync?.scope === scope && live(g, now()) &&
      allowed() === true && now() < scope.until && now() < ref.until && stamp > g.changedAt;
    // A completed desktop RPC no longer owns its lock. Temporarily use
    // this synchronous private inbound event to validate the preview.
    const previous = g.valid;
    let result;
    try {
      g.valid = valid;
      result = g.actions.previewReminderChange(text, ref.id, token(16));
    } catch {
      g.actions = null;
      result = false;
    } finally {
      g.valid = previous;
    }
    if (result === null) return false;
    g.dispatches++;
    if (!result || !valid()) {
      reply('未生成预览，未作更改。请在桌面核对刚才的提醒和时间。');
      return true;
    }
    clearTickets(g);
    g.focus = null;
    const card = result.cards[0];
    card.expires = Math.min(card.expires, scope.until);
    append(g, 'assistant', '来自 QQ 的更改请求 · ' + result.text, result.cards);
    const line = g.messages.at(-1);
    // Keep the private reply code out of the desktop card, history and
    // persisted outbox. Only the time change, never the title or task id,
    // accompanies this one-use proof.
    const edit = { code: token(6), line, card, ticket: card.ticket, at: now() };
    g.sync.edit = edit;
    const current = () => grant === g && g.sync?.scope === scope && g.sync.edit === edit &&
      g.messages.at(-1) === line && card.ticket === edit.ticket && now() < card.expires;
    reply('刚才的提醒 · ' + editLabel(card.action) + '预览\n' + card.detail +
      '\n请在配对的桌面对话里核对预览并点击确认，或核对时间后在本私聊单独回复“确认更改 ' +
      edit.code + '”。不更改请回复“放弃更改 ' + edit.code + '”。确认前原提醒仍然有效。', current, edit.code);
    return true;
  }
  function mobileDecision(g, scope, text, stamp, reply, received, eventId) {
    const match = /^(确认|放弃)更改 ([a-f0-9]{12})$/u.exec(text);
    const edit = g.sync.edit;
    const reject = () => reply('未能核实这次提醒预览，请在配对桌面查看最新状态。');
    if (!match || !edit || match[2] !== edit.code || stamp <= edit.at || !g.actions) return reject();
    const { line, card, ticket } = edit;
    const valid = () => grant === g && g.sync?.scope === scope && live(g, now()) &&
      allowed() === true && now() < scope.until && now() < card.expires && now() >= stamp;
    if (received?.(edit.code) !== true || !valid() || g.sync.edit !== edit ||
        g.messages.at(-1) !== line || card.ticket !== ticket) return reject();
    const accept = match[1] === '确认', cancel = card.action === 'cancel', complete = card.action === 'complete';
    if (complete && accept && (typeof eventId !== 'string' || !/^[a-f0-9]{64}$/.test(eventId))) return reject();
    const previous = g.valid;
    // Consume before calling the same checked transaction as the desktop.
    // Do not remove card.expires until the transaction's last validity check.
    g.sync.edit = null;
    g.dispatches++;
    let result;
    try {
      g.valid = valid;
      result = g.actions.decide(ticket, accept, eventId);
    } finally {
      g.valid = previous;
      clearTickets(g);
      if (!g.actions?.hasReminder()) g.actions = null;
    }
    if (grant !== g || g.sync?.scope !== scope) return;
    append(g, 'user', '来自 QQ · ' + (!accept ? '放弃更改' : '确认' + editLabel(card.action)));
    append(g, 'assistant', result.text, result.cards);
    const abandoned = !accept && result.text === '已放弃本次更改。';
    const saved = result.cards[0]?.kind === 'task';
    const last = g.messages.at(-1);
    reply(saved ? (complete ? '已将刚才的提醒标记为完成。' : cancel ? '已取消刚才的提醒。' : '刚才的提醒已改期。') :
      abandoned ? result.text : '未能核实更改，请在配对桌面查看最新状态。',
      () => grant === g && g.sync?.scope === scope && g.messages.at(-1) === last);
  }
  function mobile(scope, text, stamp, reply, received, eventId) {
    if (!scope || scope !== syncScope()) return false;
    const g = grant, s = g.sync, at = now();
    const query = taskQuestion(text, !!g.focus);
    if (!Number.isSafeInteger(stamp) || stamp <= scope.at || stamp > at || at - stamp >= 60000 ||
        s.until - at < 43000) reply('消息时间无法核对或授权即将到期。请在桌面确认连接后重新提问。');
    else if (s.wait || g.inFlight) reply('上一轮双端对话还没结束，这条未提交。请等回答后再发。');
    else if (!s.remaining || g.dispatches >= 100) reply('本次双端对话轮数已用完，请在桌面结束并重新申请。');
    else if (mobileDecisionInput(text)) mobileDecision(g, scope, text, stamp, reply, received, eventId);
    else if (query && !protectedText(text) && !/[\p{C}\u2028\u2029]/u.test(text)) {
      // A private read stays off the shared transcript and model. Never
      // deliver a cached answer after a task changes or the reference moves.
      g.dispatches++;
      const ref = g.focus;
      const result = taskStatus(g, query, stamp);
      reply(result.text, result.current ? () => (query !== 'one' || ref === g.focus) && result.current() : undefined);
    } else if (pairedTaskQuestion(text) && !hasTaskScope(g, scope, at)) reply(statsDenied);
    else if (mobilePreview(g, scope, text, stamp, reply)) return true;
    else if (!syncInput(text)) reply('这条消息未加入双端对话。请只发送不含凭据或操作指令的普通文字，最多 480 字。');
    else {
      clearTickets(g);
      g.actions = g.focus = null;
      s.wait = { turn: token(16), text, reply, until: at + 7000 };
      append(g, 'user', '来自 QQ · ' + text);
      s.timer = wakeAfter(7001);
    }
    return true;
  }
  // The first authorized read can land just before the phone question's
  // cutoff. Allow one more supervisor poll, never a rolling read extension.
  function observeActivation(g, body, requestedAt) {
    const s = g.sync;
    if (!s?.scope || g.syncSeen) return;
    g.syncSeen = true;
    if (body.op !== 'dialogRead' || Object.keys(body).length !== 1 || !s.wait || g.inFlight ||
        s.remaining !== syncRounds(s.scope)) return;
    const at = now(), original = s.wait.until;
    if (at >= original || (requestedAt != null &&
        (!Number.isSafeInteger(requestedAt) || requestedAt < s.at || requestedAt > at))) return;
    // Keep the normal 35-second model limit and the one-second margin.
    const until = Math.min(original + 3000, at + 3500, s.until - 36000);
    if (until <= original) return;
    clearTimeout(s.timer);
    s.wait.until = until;
    s.timer = wakeAfter(until - at + 1);
  }
  function startSync(g, request) {
    const s = g.sync, at = now();
    clearTimeout(s.timer);
    s.wait = null;
    if (s.reconnect) {
      // The model can only be invoked after the durable debit. A failed
      // answer or an exit after this point never refunds the turn.
      try { recovery.spend(s, at); }
      catch { reset(); return; }
    }
    if (pairedTaskQuestion(request.text)) {
      const until = Math.min(s.until, at + 30000);
      const taskStats = hasTaskScope(g, s.scope, at) && statsQuestion(request.text) && sampleStats(g, at, s.scope);
      if (g !== grant || g.sync !== s) return;
      if (!taskStats || now() < at || now() >= until || allowed() !== true) {
        append(g, 'assistant', statsStale);
        request.reply?.(statsStale);
        return;
      }
      s.remaining--;
      g.inFlight = { turn: request.turn, reply: request.reply, at, until, taskStats, sync: true, scope: s.scope };
      s.timer = wakeAfter(until - at + 1);
      changed(g);
      return { turn: request.turn, text: request.text, persona: s.persona, history: [], taskStats: { ...taskStats }, until };
    }
    s.remaining--;
    g.inFlight = { ...request, at, sync: true, until: Math.min(s.until, at + 35000) };
    s.timer = wakeAfter(g.inFlight.until - at + 1);
    changed(g);
    return { turn: request.turn, text: request.text, ...modelInput(g), until: g.inFlight.until,
      ...publicTools(s.scope) };
  }
  function approveResume(request, id, approvedAt) {
    return { id, text: dialogResumeReply, committed() {
      expire();
      const at = now();
      if (pending !== request || at < approvedAt || !live(request, at) || !live(grant, at) ||
          !resumable(request)) return;
      // Copy only model history, not local commands or the old page's capability graph.
      // Keep turn consumption and the absolute expiry across every handover.
      const history = priorMessages(grant);
      const messages = history.map(({ role, text }) => ({
        role, text, cards: [], ...(shareableDialogText(text) && { shareId: token(16) }),
      }));
      const retired = new Set(grant.retired);
      retired.add(grant.peer);
      grant = { principal: grant.principal, session: grant.session, peer: request.peer,
        id, at, until: grant.until, dispatches: grant.dispatches, turns: new Set(grant.turns),
        retired, history, messages, uncertain: false, clearedAt: grant.clearedAt, reminderChanges: grant.reminderChanges };
      pending = null;
      changed(grant, at);
    } };
  }
  function openPage(request, id, at, sync, until = at + 900000) {
    if (!sync?.reconnect) recovery?.discard();
    const page = { peer: request.peer, principal: request.principal, session: request.session,
      id, at, until, turns: new Set(), dispatches: 0, messages: [], history: [],
      uncertain: false, reminderChanges: true, ...(sync && { sync }) };
    changed(page, at);
    pending = null;
    grant = page;
  }
  function consent(text, stamp) {
    expire();
    const at = now();
    const valid = Number.isSafeInteger(stamp) && stamp > 0 && stamp <= at && at - stamp < 120000;
    const incomplete = { text: '未能核实重连许可已撤销，请稍后重试。' };
    const issued = recovery?.issued();
    if (issued && !grant && valid && ['撤销对话', '撤销双端对话', '清空对话'].includes(text)) {
      if (Math.floor(stamp / 1000) < Math.floor(issued / 1000)) {
        return { text: '无法核实撤销指令时间，请重新发送。' };
      }
      recovery.discard();
      if (recovery.removalFailed) return incomplete;
      if (text !== '撤销对话' && !pending?.dual) return { text: '已撤销原页面重连许可。' };
    }
    if (text === '撤销对话') {
      const entry = grant || pending;
      // QQ timestamps carry whole seconds. Allow a same-second emergency
      // disconnect, never a command sent before this grant's second.
      if (!valid || (entry && Math.floor(stamp / 1000) < Math.floor(entry.at / 1000))) {
        return { text: '无法核实撤销指令时间，请重新发送“撤销对话”。' };
      }
      reset();
      if (recovery?.removalFailed) return incomplete;
      return { text: '已断开小鲸鱼工作空间对话。已确认的委托保留。' };
    }
    const current = grant;
    if (syncCommand(text)) {
      const s = current?.sync;
      const expired = { text: '没有可核对的双端对话申请，或消息已过期。请在自己的配对页面重新核对。' };
      if (text === '撤销双端对话' && pending?.dual) {
        if (!valid || stamp + 999 < pending.at) return expired;
        pending = null;
        return { text: '已撤销本次对话和双端申请，页面未获授权。' };
      }
      if (!s || !valid || stamp + 999 < s.at) return expired;
      if (text === '撤销双端对话') {
        endSync(current);
        if (recovery?.removalFailed) return incomplete;
        return { text: syncRevoked, id: current.id };
      }
      const command = '授权双端对话' + (s.tasks ? '任务' : '') + (s.weather ? '天气' : '') + (s.web ? '联网' : '') + ' ';
      if (s.scope || text !== command + s.code || current.inFlight || current.uncertain) return expired;
      const scope = Object.freeze({ id: token(16), at, until: Math.min(current.until, at + 600000),
        ...syncOptions(s) });
      return { text: syncGrantText(scope), id: scope.id, committed() {
        expire();
        if (current !== grant || current.sync !== s || current.inFlight || current.uncertain ||
            now() < at || now() >= scope.until) return;
        clear(current);
        current.sync = { scope, at, until: scope.until, remaining: 8, persona: s.persona, role: s.role, ceiling: s.ceiling,
          ...syncOptions(scope), requestTurn: s.requestTurn };
      } };
    }
    if (text === '撤回共享' || text === '清空对话') {
      // Do not allow a delayed QQ command to clear a newer selection or
      // conversation. Revocation takes effect even if the reply cannot send.
      if (!current || !valid || stamp <= current.changedAt) {
        return { text: '对话未连接，或消息早于最新变更。请核对后稍等 1 秒再发。' };
      }
      if (text === '清空对话') {
        clear(current);
        if (recovery?.removalFailed) return incomplete;
        return { text: '已清空本次对话和共享，仍保持连接。已确认的委托保留。', id: current.id };
      }
      if (!current.selection) return { text: '当前没有共享内容。' };
      current.selection = null;
      changed(current);
      return { text: '已撤回桌面共享。已送达的 QQ 消息仍保留。', id: current.id };
    }
    const handoff = /^接续对话\s+(.{1,460})$/u.exec(text);
    if (handoff) {
      if (current?.sync?.scope) return { text: '双端对话已连接，请直接发送普通文字。' };
      const body = handoff[1].trim();
      if (!current || !valid || current.at > stamp + 999 || !body || protectedText(body) || repositoryCommand(body) ||
          taskQuestion(body) || dayLookupText(compactBrief(body)) ||
          notificationIntent(body) || companionIntent(body) ||
          stamp <= current.clearedAt || current.inFlight || /[\p{Cc}\p{Bidi_Control}]/u.test(body)) {
        return { text: '请在对话授权有效且空闲时发送“接续对话 内容”。请勿包含凭据或审批口令。' };
      }
      const revision = current.revision;
      return { text: '已将这段话交给电脑。打开小鲸鱼并刷新对话，接着问就好。', id: current.id,
        committed() {
          expire();
          if (current === grant && current.revision === revision) {
            clearTickets(current);
            current.actions = current.focus = null;
            const line = '来自 QQ · ' + body;
            remember(current, line);
            append(current, 'user', line);
          }
        } };
    }
    const request = pending;
    const fullPage = request?.duration === pageDuration;
    const dualPrefix = fullPage ? '授权对话双端整段 ' : request?.recover === 'context' ? '授权对话双端续聊 ' :
      request?.recover ? '授权对话双端重连 ' : '授权对话双端 ';
    const code = request?.dual ? (text === dualPrefix + request.code ? request.code : undefined)
      : request?.sourceId ? /^授权对话接回 ([0-9a-f]{12})$/.exec(text)?.[1]
      : /^授权对话\s+([0-9a-f]{12})$/i.exec(text)?.[1]?.toLowerCase();
    if (!request || !valid || stamp + 999 < request.at || request.code !== code) {
      return { text: '没有匹配的对话申请。请从自己的 DSH 小鲸鱼页面重新连接。' };
    }
    const id = token(16);
    if (request.sourceId) return approveResume(request, id, at);
    if (request.dual) {
      // The receipt is bound to the sync scope, never the page id, even
      // when both deadlines match. A sync revocation leaves the page alone.
      // Publish both grants together only after the owner reply was queued.
      const scope = Object.freeze({ id: token(16), at, until: at + (fullPage ? 900000 : 600000),
        ...(fullPage && { duration: pageDuration }) });
      const text = fullPage ? pageGrantText : request.recover === 'context' ? contextGrantText :
        request.recover ? recoverGrantText : dualGrantText;
      return { id: scope.id, text, committed() {
        expire();
        const time = now();
        if (pending !== request || grant || time < at || !live(request, time)) return;
        const sync = { scope, at, until: scope.until, remaining: syncRounds(scope), ...request.snapshot };
        if (request.recover) {
          try { sync.reconnect = recovery.issue(request, at); }
          catch { pending = null; return; }
        }
        openPage(request, id, at, sync);
      } };
    }
    return { id, text: '已授权此 DSH 页面 15 分钟。可查委托、通知静默时段、日历忙段、提醒冲突、空档和指定公开仓库的同步计数，预览并确认一次 QQ 提醒，使用模型对话。本次对话刚建且尚未发送的提醒可在核对后改期或取消，也可标记完成。发送“接续对话 内容”可把选中的话带到桌面。桌面选中一条消息后，可发送“查看接续”取回或“撤回共享”停止共享。发送“撤销对话”可收回。不会同步全部聊天记录。',
      committed() {
        expire();
        if (pending !== request) return;
        openPage(request, id, now());
      } };
  }
  function paperScope() {
    expire();
    if (!grant || !live(grant, now())) return null;
    return grant.paperScope ??= Object.freeze({
      id: token(16), at: Math.max(grant.at, grant.clearedAt ?? 0), until: grant.until,
    });
  }
  function execute(peer, body, deadline, ownsLock, requestedAt) {
    expire();
    const scoped = () => now() < deadline && ownsLock() && allowed() === true;
    if (!scoped()) return denied;
    const { op, turn } = body;
    const withWeather = Object.hasOwn(body, 'weather');
    const withWeb = Object.hasOwn(body, 'web');
    const withTasks = Object.hasOwn(body, 'tasks');
    // Only the original paired page may request this capability. The grant
    // echoes that request's turn to the host, never a caller-supplied proof.
    if (Object.hasOwn(body, 'weatherGrant') || Object.hasOwn(body, 'webGrant') || Object.hasOwn(body, 'tasksGrant') ||
        (withTasks && !(op === 'dialogWatch' && body.tasks === 'displayed-v1') &&
         (op !== 'dialogSync' || body.tasks !== 'counts-v1' || withWeather || withWeb)) ||
        (withWeather && (op !== 'dialogSync' || body.weather !== 'city-v1')) ||
        (withWeb && (op !== 'dialogSync' || body.web !== 'query-v1'))) return denied;
    const withStats = Object.hasOwn(body, 'taskAccess');
    if (Object.hasOwn(body, 'taskStats') || (withStats &&
        (op !== 'dialogSend' || body.taskAccess !== true || body.model !== true ||
         !identifier(turn) || !identifier(body.revision) || typeof body.text !== 'string' ||
         !body.text.trim() || body.text.length > 480 ||
         Object.keys(body).sort().join(',') !== 'model,op,revision,taskAccess,text,turn'))) return denied;
    if (Object.hasOwn(body, 'resume') && (op !== 'dialogConnect' || body.resume !== true ||
        Object.keys(body).sort().join(',') !== 'op,resume')) return denied;
    const dual = Object.hasOwn(body, 'dual');
    const recovering = Object.hasOwn(body, 'recover');
    const fullPage = Object.hasOwn(body, 'duration');
    if (fullPage && (!dual || recovering || body.duration !== pageDuration)) return denied;
    const withHistory = recovering && (body.recover === 'context' || body.recover === 'continue');
    if (Object.hasOwn(body, 'historyKey') !== withHistory || (withHistory &&
        (typeof body.historyKey !== 'string' || !/^[a-f0-9]{64}$/.test(body.historyKey)))) return denied;
    if (recovering && (!dual || !recovery || (!withHistory && !['once', 'return'].includes(body.recover)))) return denied;
    if (dual && (op !== 'dialogConnect' || body.dual !== true ||
        Object.keys(body).sort().join(',') !== (fullPage ? 'dual,duration,op' : withHistory ? 'dual,historyKey,op,recover' :
          recovering ? 'dual,op,recover' : 'dual,op'))) return denied;
    if (recovering && (body.recover === 'return' || body.recover === 'continue')) {
      if (grant || pending) return { state: 'busy' };
      // Only the authenticated sender of this sealed RPC can consume the
      // permit. No claimed peer, device id, old message or deadline is input.
      const session = target(), principal = owner();
      let saved;
      try { saved = recovery.consume(peer, scoped, withHistory ? body.historyKey : undefined); } catch { return denied; }
      if (!saved) return denied;
      const { at, until, remaining, snapshot } = saved;
      const scope = Object.freeze({ id: token(16), at, until });
      openPage({ peer, session, principal }, token(16), at,
        { scope, at, until, remaining, ...snapshot }, until + 300000);
      for (const [question, answer] of saved.pairs) {
        grant.history.push({ role: 'user', text: question }, { role: 'assistant', text: answer });
      }
      grant.messages = grant.history.map(line => ({ ...line, cards: [] }));
    } else if (op === 'dialogConnect' && ((dual && grant) ||
        (pending && (!!pending.dual !== dual || (pending.duration === pageDuration) !== fullPage ||
          pending.recover !== body.recover ||
          (withHistory && pending.historyKey !== body.historyKey))))) return { state: 'busy' };
    if (op === 'dialogClose') {
      recovery?.close(peer);
      if (pending?.peer === peer) pending = null;
      if (grant?.peer === peer) reset();
      return { state: 'closed' };
    }
    if (op === 'dialogConnect' && Object.hasOwn(body, 'resume')) {
      if (!grant || grant.peer === peer || grant.retired?.has(peer)) return denied;
      if (grant.sync || grant.inFlight || grant.uncertain || (pending && pending.peer !== peer)) return { state: 'busy' };
      const at = now();
      if (!live(grant, at)) return denied;
      pending ??= { principal: grant.principal, session: grant.session, peer, at,
        sourceId: grant.id, sourceRevision: grant.revision,
        until: Math.min(at + 120000, grant.until), code: token(6) };
    } else if (op === 'dialogConnect' && grant?.peer !== peer) {
      if (grant || (pending && pending.peer !== peer)) return { state: 'busy' };
      const at = now();
      if (!pending) {
        const snapshot = dual && dialogPersonaSnapshot(persona, options.preference);
        const binding = recovering && recovery.binding(peer, snapshot);
        if (recovering && !binding) return denied;
        pending = { principal: owner(), session: target(), at, until: at + 120000, peer, code: token(6),
          ...(dual && { dual: true, snapshot }), ...(recovering && { recover: body.recover, binding }),
          ...(fullPage && { duration: pageDuration }),
          ...(withHistory && { historyKey: body.historyKey }) };
      }
    }
    if (pending?.peer === peer && ['dialogConnect', 'dialogRead'].includes(op)) {
      return { state: 'pending', code: pending.code, until: pending.until, ...(pending.dual && { dual: true }),
        ...(pending.recover && { recover: pending.recover }), ...(pending.duration && { duration: pending.duration }) };
    }
    const g = grant;
    if (!g || g.peer !== peer) return denied;
    const active = () => g === grant && live(g, now()) && scoped();
    if (!active() || grant !== g) return denied;
    // Check the version before rendering any private lines. Polling must not
    // resolve shared papers, generate previews or consume turns or tickets.
    if (op === 'dialogWatch') {
      if (Object.keys(body).sort().join(',') !== (withTasks ? 'op,revision,tasks' : 'op,revision') ||
          !identifier(body.revision)) return denied;
      const dirty = body.revision !== g.revision || (withTasks && g.taskWatch?.() === true);
      if (!active() || grant !== g) return denied;
      return { state: 'watch', until: g.until, changed: dirty };
    }
    // Legacy clients do not send a version. A stale guarded send is not a
    // write, including while a different turn is awaiting its model reply.
    if (op === 'dialogSend' && Object.hasOwn(body, 'revision')) {
      if (!identifier(body.revision)) return denied;
      if (body.revision !== g.revision) return { state: 'stale' };
    }
    // Pending consent cannot schedule inference or silently downgrade a
    // tool question into a regular model request.
    if (op === 'dialogSend' && g.sync?.requestTurn && !g.sync.scope) return { state: 'stale' };
    if (op === 'dialogContext') {
      if (Object.keys(body).sort().join(',') !== 'draftBytes,op,revision' || !identifier(body.revision) ||
          !Number.isSafeInteger(body.draftBytes) || body.draftBytes < 0 || body.draftBytes > 1440) return denied;
      const stale = () => g.revision !== body.revision || g.inFlight || g.sync?.wait || g.uncertain;
      if (stale()) return { state: 'stale' };
      const input = modelInput(g);
      if (!active()) return denied;
      if (stale()) return { state: 'stale' };
      return { state: 'context', until: g.until, revision: g.revision, ...input };
    }
    let inference, staleDecision = false;
    if (withStats) {
      if (g.sync || g.inFlight || g.uncertain || g.dispatches >= 100) return denied;
      if (g.turns.has(turn)) return { state: 'stale' };
      g.dispatches++;
      g.turns.add(turn);
      clearTickets(g);
      g.actions = g.focus = null;
      if (!statsQuestion(body.text)) {
        append(g, 'assistant', statsPrivate);
      } else {
        const at = now(), until = Math.min(g.until, at + 30000);
        const taskStats = sampleStats(g, at);
        if (!active()) return denied;
        if (!taskStats || now() < at || now() >= until) append(g, 'assistant', statsStale);
        else {
          append(g, 'user', body.text);
          g.inFlight = { turn, at, until, taskStats };
          inference = { turn, text: body.text, persona: dialogPersona(persona, options.preference),
            history: [], taskStats: { ...taskStats }, until };
        }
      }
    } else if (op === 'dialogSync' || op === 'dialogSyncOff') {
      const keys = 'op,revision' + (withTasks ? ',tasks' : '') + ',turn' + (withWeather ? ',weather' : '') + (withWeb ? ',web' : '');
      if (!identifier(turn) || !identifier(body.revision) || Object.keys(body).sort().join(',') !== keys) return denied;
      if (g.revision !== body.revision || g.turns.has(turn)) return { state: 'stale' };
      if (op === 'dialogSyncOff') {
        g.turns.add(turn);
        endSync(g);
      } else {
        if (g.sync || g.inFlight || g.uncertain || g.dispatches >= 100) return { state: 'stale' };
        const at = now();
        g.turns.add(turn);
        g.sync = { code: token(6), at, until: Math.min(g.until, at + 120000),
          ...syncOptions(body), ...((withWeather || withWeb || withTasks) && { requestTurn: turn }),
          ...dialogPersonaSnapshot(persona, options.preference) };
        changed(g, at);
      }
    } else if (op === 'dialogPulse') {
      if (Object.keys(body).sort().join(',') !== 'model,op' || typeof body.model !== 'boolean') return denied;
      if (g.sync?.wait) {
        if (!body.model) finishSync(g, '', '桌面对话模型暂不可用，本次未调用。请检查桌面连接后重发。');
        else {
          g.dispatches++;
          inference = startSync(g, g.sync.wait);
        }
      }
    } else if (['dialogShare', 'dialogUnshare', 'dialogClear'].includes(op)) {
      const selecting = op === 'dialogShare';
      if (!identifier(turn) || !identifier(body.revision) || (selecting && !identifier(body.id)) ||
          Object.keys(body).sort().join(',') !== (selecting ? 'id,op,revision,turn' : 'op,revision,turn')) return denied;
      edit(g, body);
    } else if (op === 'dialogFinish') {
      if (g.inFlight && g.inFlight.turn === turn && now() < g.inFlight.until) {
        if (g.inFlight.taskStats) {
          if (Object.keys(body).sort().join(',') !== 'op,text,turn' || !finishStats(g, body.text, active)) return denied;
        } else if (g.inFlight.sync) finishSync(g, g.inFlight.invalid ? '' : body.text);
        else {
          const request = g.inFlight;
          releaseInference(g);
          g.uncertain = !!request.invalid || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 740 ||
            /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(body.text.replaceAll('\n', ''));
          if (!g.uncertain) {
            remember(g, request.text, body.text);
            append(g, 'assistant', body.text, [], true);
          } else changed(g);
        }
      }
    } else if (op === 'dialogSend' || op === 'dialogDecide' || op === 'dialogSlot') {
      if (g.sync?.scope && op === 'dialogSend' && !body.revision) return denied;
      if (g.sync?.scope && op === 'dialogSend' && (g.inFlight || g.sync.wait)) return { state: 'stale' };
      if (g.sync?.wait) return denied;
      if (g.inFlight) return denied;
      const fresh = !g.turns.has(turn);
      if (fresh) {
        if (g.dispatches >= 100) return denied;
        g.dispatches++;
        g.turns.add(turn);
      }
      const validTicket = fresh && op === 'dialogDecide' && g.messages.at(-1)?.cards.find(card =>
        card.kind === 'reminder' && card.ticket === body.ticket && now() < card.expires);
      // An old button is a consumed turn, not a new instruction. In particular
      // it must not clear a newer phone preview or detach its queued receipt.
      staleDecision = fresh && op === 'dialogDecide' && !validTicket;
      if (fresh && !staleDecision) {
        g.valid = active;
        g.actions ??= createDialogActions({ ...options, bindTaskCard, reminderChanges: g.reminderChanges === true,
          repositoryActive: () => g === grant && live(g, now()) && ownsLock() && allowed() === true,
          allowed: () => g.valid() });
        const validSlot = op === 'dialogSlot' && identifier(body.slot) && g.messages.at(-1)?.cards.some(card =>
          card.kind === 'calendar' && card.slot === body.slot && now() < card.expires);
        clearTickets(g);
        let reply;
        const question = op === 'dialogSend' && taskQuestion(body.text, !!g.focus);
        if (question !== 'one') g.focus = null;
        if (op === 'dialogDecide') {
          const action = validTicket.action;
          append(g, 'user', !action ? (body.accept ? '确认提醒' : '取消提醒') :
            !body.accept ? '放弃更改' : '确认' + editLabel(action));
          reply = g.actions.decide(body.ticket, body.accept, identifier(turn) ? 'workspace:' + turn : undefined);
          if (g.actions.hasReminder?.() !== true) g.actions = null;
        } else if (op === 'dialogSlot') {
          if (!validSlot || typeof body.goal !== 'string') {
            g.actions = null;
            reply = { text: '空档已失效，请重新查询。没有创建提醒。', cards: [] };
          } else if (protectedText(body.goal)) {
            g.actions = null;
            reply = { text: '请勿在这里填写口令、验证码或审批凭据。', cards: [] };
          } else {
            append(g, 'user', '在所选空档开始时提醒我' + body.goal);
            reply = g.actions.prepareSlot(body.slot, body.goal, turn);
          }
        } else if (memoryQuestionInput(body.text)) {
          g.actions = null;
          reply = { text: '请到 DSH 的“私人记忆”页面单独授权，选择一条记忆并核对问题。这里没有提交给模型。', cards: [] };
        } else if (paperRecallIntent(body.text)) {
          g.actions = null;
          reply = { text: '请在 DSH 小鲸鱼对话中单独授权阅读清单，再按收藏核对。', cards: [] };
        } else if (trackIntent(body.text)) {
          g.actions = null;
          reply = { text: '请在小鲸鱼工作空间填写项目跟进计划。仅在单项授权和确认后创建。', cards: [] };
        } else if (memoryEntryInput(body.text)) {
          g.actions = null;
          const text = preferenceChoiceInput(body.text)
            ? '请在 QQ 主人私聊确认回答偏好，或在 DSH 的“记忆管理”中设置。回答偏好尚未更改。'
            : '这条记忆尚未保存。请在 DSH 的私人记忆中单独授权，核对内容后再确认保存。';
          reply = { text, cards: [] };
        } else if (paperDetailCommand(body.text)) {
          g.actions = null;
          const detail = options.paperDetail?.desktop(body.text, requestedAt);
          if (detail?.question) append(g, 'user', detail.question);
          append(g, 'assistant', detail?.text || '请在 QQ 主人私聊核对论文列表与共享设置。');
          if (detail?.resolve) paperLines.set(g.messages.at(-1), detail.resolve);
        } else if (pastedCompanion.test(compactBrief(body.text))) {
          g.actions = null;
          reply = { text: '粘贴的陪伴设置不会转交给模型。请直接发送“陪伴设置”重新核对。', cards: [] };
        } else if (pastedNotifications.test(compactBrief(body.text))) {
          g.actions = null;
          reply = { text: '粘贴的通知设置不会转交给模型。请直接发送“静默时段”重新核对。', cards: [] };
        } else if (pastedDayAgenda.test(compactBrief(body.text))) {
          g.actions = null;
          reply = { text: '粘贴的日程不会转交给模型。请直接问“今天有哪些安排”或“明天有哪些安排”重新核对。', cards: [] };
        } else if (pastedBrief.test(compactBrief(body.text))) {
          g.actions = null;
          reply = { text: '粘贴的简报不会转交给模型。请直接发送“今日简报”核对最新内容。', cards: [] };
        } else if (privateMailInput(body.text)) {
          g.actions = null;
          reply = { text: '请在“临时邮件”或“邮件中心”单独连接邮箱。这里不会转交邮件指令或保存草稿。', cards: [] };
        } else if (protectedText(body.text)) {
          g.actions = null;
          reply = { text: '请勿在这里填写口令、验证码或审批凭据。', cards: [] };
        } else if (question) {
          if (g.actions.hasReminder?.() !== true) g.actions = null;
          if (/[\p{C}\u2028\u2029]/u.test(body.text) ||
              (question === 'one' && requestedAt != null && requestedAt < g.focus?.at)) {
            reply = { text: noFocus };
          } else {
            append(g, 'user', body.text);
            reply = taskStatus(g, question);
          }
        } else {
          const analysis = pairedTaskQuestion(body.text);
          if (analysis) {
            g.actions = null;
            if (!hasTaskScope(g, g.sync?.scope, now())) reply = { text: statsDenied, cards: [] };
          } else reply = g.actions.ask(dayLookupText(body.text) || body.text, turn);
          const ordinary = !reply;
          if (!reply && g.sync?.scope && !syncInput(body.text)) {
            reply = { text: '这条内容不能进入双端对话。请先移除私人资料和操作指令。', cards: [] };
          } else if (!reply && g.sync?.scope && !g.sync.remaining) {
            reply = { text: '本次双端对话轮数已用完，请结束后重新申请。', cards: [] };
          } else if (!reply && g.sync?.scope && g.sync.until - now() < 36000) {
            reply = { text: '双端授权即将结束，本轮未提交。请结束后重新申请。', cards: [] };
          } else if (!reply && body.model === true && g.sync?.scope) {
            inference = startSync(g, { turn, text: body.text });
          } else if (!reply && body.model === true) {
            const at = now();
            g.inFlight = { turn, text: body.text, at, until: Math.min(g.until, at + 60000) };
            g.uncertain = false;
            inference = { turn, text: body.text, ...modelInput(g), until: g.inFlight.until };
          } else if (!reply) {
            reply = { text: '当前没有可用的对话模型。仍可查“我的委托”“明日安排”，或输入“明天 10:00 提醒我整理材料”。', cards: [] };
          }
          if (!g.sync?.scope || !ordinary || inference) {
            append(g, 'user', body.text, [], ordinary && !g.sync?.scope);
          }
        }
        if (reply) {
          append(g, 'assistant', reply.text, reply.cards);
          if (reply.current) statusLines.set(g.messages.at(-1), reply.current);
        }
      }
    }
    if (!active()) return denied;
    const model = g.inFlight || g.sync?.wait ? 'busy' : g.uncertain ? 'uncertain' : 'idle';
    const snapshot = new Map(), sampledAt = now();
    const messages = g.messages.map(line => {
      const current = statusLines.get(line);
      if (current && !current()) {
        statusLines.set(line, () => false);
        return { ...line, text: staleStatus };
      }
      const resolve = paperLines.get(line);
      if (!resolve) return projectTasks(g, line, snapshot, sampledAt);
      const text = resolve();
      if (!text) paperLines.delete(line);
      return text ? { ...line, text } : line;
    });
    if (!active()) return denied;
    if (inference?.taskStats && (g.inFlight?.turn !== inference.turn || now() < inference.taskStats.sampledAt ||
        now() >= inference.until)) return denied;
    const dialog = { model, revision: g.revision, messages: structuredClone(messages),
      ...(g.selection && { shared: g.selection.source }) };
    if (staleDecision) {
      // Decorate only this response. Keep task row identity for subsequent
      // pulses and keep actionable tickets on the very last message.
      const notice = '旧预览已失效，本次未执行。请重新核对。';
      const last = dialog.messages.at(-1);
      const task = last?.cards.find(card => card.kind === 'task' && card.id);
      if (task && task.detail.length + notice.length + 1 <= 300) {
        task.detail += ' ' + notice;
      } else if (last?.cards.some(card => card.ticket || card.slot) && last.text.length + notice.length + 1 <= 1200) {
        // Keep the completion prompt on one line for the renderer's compact form.
        const completion = last.cards.some(card => card.ticket && card.action === 'complete');
        last.text = notice + (completion ? ' ' : '\n') + last.text;
      } else {
        if (dialog.messages.length === 12) {
          const pinned = dialog.shared && dialog.messages[0].shareId === dialog.shared;
          dialog.messages.splice(pinned ? 1 : 0, 1);
        }
        const beforePreview = last?.cards.some(card => card.ticket || card.slot);
        dialog.messages.splice(beforePreview ? -1 : dialog.messages.length, 0, { role: 'assistant', text: notice, cards: [] });
      }
    }
    if (g.sync) dialog.sync = g.sync.scope
      ? { state: 'active', until: g.sync.until, remaining: g.sync.remaining,
          ...(g.sync.scope.duration === pageDuration && { duration: pageDuration }) }
      : { state: 'pending', until: g.sync.until, code: g.sync.code };
    if (g.sync?.weather === 'city-v1') Object.assign(dialog.sync, { weather: 'city-v1', weatherGrant: g.sync.requestTurn });
    if (g.sync?.web === 'query-v1') Object.assign(dialog.sync, { web: 'query-v1', webGrant: g.sync.requestTurn });
    if (g.sync?.tasks === 'counts-v1') Object.assign(dialog.sync, { tasks: 'counts-v1', tasksGrant: g.sync.requestTurn });
    g.taskWatch = watchTasks(g, messages);
    observeActivation(g, body, requestedAt);
    return { state: 'ready', until: g.until, dialog, ...(inference && { inference }) };
  }
  // These replies can only be recovered while this exact page is alive.
  // Keep the restart check read-only: expiry and delivery run elsewhere.
  function holdReply(scope, until, pending) {
    const s = grant?.sync;
    if (!scope || scope !== s?.scope || !Number.isSafeInteger(until) || typeof pending !== 'function') return;
    (s.receipts ??= new Set()).add({ until: Math.min(until, s.until), pending });
  }
  function busy() {
    const g = grant, s = g?.sync;
    if (!g?.inFlight && !s?.wait && !s?.receipts?.size) return false;
    const at = now();
    if (!live(g, at) || allowed() !== true || g !== grant) return false;
    if (g.inFlight && !g.inFlight.sync) return at < g.inFlight.until;
    if (!s?.scope || at < s.at || at >= s.until ||
        s.role !== dialogPersonaSnapshot(persona, options.preference, s.ceiling).role) return false;
    if (at < s.wait?.until || at < g.inFlight?.until) return true;
    for (const receipt of s.receipts ?? []) {
      if (at < receipt.until) {
        try { if (receipt.pending()) return true; }
        catch { return true; } // A read outage must not lose a still-live reply.
      }
      s.receipts.delete(receipt);
    }
    return false;
  }
  return { execute, expire, reset, observeOwner, consent, shared, paperScope, mobile, syncScope, busy, holdReply, inferencePermit, endSync: () => endSync(),
    recoverActive(scope) { return !!scope && scope === syncScope() && !!recovery?.active(grant.sync.reconnect, false); },
    contextActive(scope) { return !!scope && scope === syncScope() && !!recovery?.active(grant.sync.reconnect, true); },
    active(id) { expire(); return !!grant && grant.id === id; } };
}
