import { createHmac, randomBytes } from 'node:crypto';

const read = /^(?:请)?(?:帮我)?(?:查看|查询|看看|查一下|查)?(?:我的)?(?:主人)?(?:私聊主动陪伴|主动陪伴|私聊陪伴|陪伴设置|陪伴状态|主动搭话|自动追问)(?:的?设置|的?状态|是否(?:已)?暂停|暂停了吗|是什么|呢)?[？?。！!]?$/u;
const scope = /(?:主人)?(?:私聊)?(?:主动陪伴|陪伴(?:设置)?|主动搭话|自动追问)(?:(?:和|、|及)(?:主动搭话|自动追问))?/.source;
const verb = /(?:暂停|恢复|停止|关闭|开启|打开|取消暂停|取消|关掉|管理|连接|设置|调整|修改|禁用|启用|不要再?|别再?)/.source;
const change = new RegExp('^(?:请)?(?:帮我)?(?:确认|暂时|先|立即|以后)?(?:' +
  verb + '(?:一下)?(?:我的|全部|所有)?' + scope + '|(?:把|将)?' + scope + '(?:都|全部|先)?' + verb +
  ')(?:一下|一会儿?|吧|了|好吗)?[？?。！!]?$', 'u');
export const companionQuery = new RegExp(read.source + '|' + change.source, 'u');
export const companionGuide = '未更改陪伴设置。请在 DSH 的“社交陪伴”页找到“主人私聊陪伴”，点“连接私聊陪伴”，单独授权后再选择暂停或恢复。';
const heading = '主人私聊主动陪伴';
const placeholder = '请在主人私聊重新核对陪伴设置。';
const ttl = 30000;

export function companionIntent(text) {
  const value = text.normalize('NFKC').replace(/[\s\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, '');
  if (read.test(value)) return 'read';
  return change.test(value) ? 'guide' : null;
}

export function companionAnswer(source) {
  let blocked;
  try { blocked = source?.(); } catch { /* Show only the fixed unavailable message. */ }
  const status = name => {
    if (blocked === name || blocked === 'both') return '已暂停';
    if (blocked === null || blocked === 'topic' || blocked === 'followup') return '按原规则';
    return '暂时无法核对，先行暂缓';
  };
  return [heading, '主动搭话 · ' + status('topic'), '自动追问 · ' + status('followup'),
    '按原规则时仍取决于原开关、时段和概率，不会自动开启。',
    '只影响主人私聊，不改变群聊、明确提问的回复、日程提醒或其他通知。',
    '如需调整，请前往 DSH 的“社交陪伴”页。'].join('\n');
}

export const companionReply = p => p && (Object.hasOwn(p, 'companionView') || p.text === placeholder ||
  (p.type === 'command_reply' && typeof p.text === 'string' && p.text.startsWith(heading + '\n')));

// The management grant has its own proof and lifetime. A status query neither
// needs nor issues that grant. Sign this small set of states with a private key
// so a persisted outbox row does not disclose the choice by enumeration.
export function createOwnerCompanion({ owner, target, allowed, now, privateCompanion }) {
  const key = randomBytes(32);
  function snapshot(marker, at) {
    const principal = owner(), session = target();
    if (!allowed()) return null;
    const text = companionAnswer(privateCompanion);
    const until = Math.min(at + ttl, new Date(at).setHours(24, 0, 0, 0));
    if (!allowed() || owner() !== principal || target() !== session || now() < at || now() >= until) return null;
    const proof = createHmac('sha256', key).update(JSON.stringify([principal, session, marker, at, until, text])).digest('hex');
    return { text, until, proof };
  }

  function prepare(intent, input, marker, reference) {
    const at = now();
    if (!reference || reference > at || at - reference >= ttl ||
        new Date(at).toDateString() !== new Date(reference).toDateString() ||
        input.length > 128 || /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(input)) {
      return { text: '请单独发送“陪伴设置”重新核对。未更改任何设置。' };
    }
    if (intent === 'guide') return { text: companionGuide };
    const result = snapshot(marker, at);
    if (!result) return { text: '暂时无法核对陪伴设置，请检查主人私聊和委托权限。' };
    return { text: placeholder, companionView: { at, until: result.until, proof: result.proof } };
  }

  function delivery(item) {
    const p = item.payload, ref = p.companionView, current = now();
    if (!ref || p.text !== placeholder || Object.keys(p).sort().join(',') !== 'companionView,owner,text,type' ||
        Object.keys(ref).sort().join(',') !== 'at,proof,until' || !Number.isSafeInteger(ref.at) || ref.at <= 0 ||
        !Number.isSafeInteger(item.createdAt) || item.createdAt < ref.at || item.createdAt > current ||
        !Number.isSafeInteger(ref.until) || ref.until <= current || ref.until > ref.at + ttl) return null;
    const result = snapshot(item.dedupeKey, ref.at);
    return result && result.until === ref.until && result.proof === ref.proof ? result.text : null;
  }
  return { prepare, delivery };
}
