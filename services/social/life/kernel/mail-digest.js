// 邮箱巡检纯逻辑（零 IO）：敏感验证码邮件硬过滤、优先级分类、游标去重与摘要格式化。
//
// 隐私约束：命中敏感规则的邮件（验证码、OTP、密码重置、支付码等）只计数，
// 主题/发件人/数字绝不进入输出文本与日志。

import { sanitizeTitle } from './redact.js';
import { zonedParts } from './time.js';

const DAY = 24 * 60 * 60 * 1000;
const CURSOR_TTL_MS = 30 * DAY;
const CURSOR_MAX_KEYS = 500;
const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

// 硬过滤：中文/英文验证码、一次性口令、登录/安全/动态码、密码重置、2FA/MFA、
// 魔法链接、异常登录提醒、银行卡/支付/转账验证码。
const SENSITIVE_PHRASE_RE = new RegExp(
  [
    '验证码', '校验码', '动态码', '安全码', '登录码', '登陆码', '认证码', '授权码', '确认码',
    '一次性密码', '动态口令', '密码重置', '重置密码', '找回密码', '修改密码', '重置口令',
    '通行密钥', '双因素', '双重验证', '二次验证', '两步验证', '安全验证',
    '支付密码', '交易密码', '银行卡验证码', '转账验证码', '快捷支付验证码', '刷卡验证码',
    '\\botp\\b',
    '\\bone[-\\s]?time\\s*(?:password|passcode|code|pin|link)\\b',
    '\\bverification\\s*code\\b',
    '\\bverify\\s*(?:your\\s+)?(?:code|account|email|identity|sign[-\\s]?in|login)\\b',
    '\\bauth(?:entication|orization)?\\s*code\\b',
    '\\blogin\\s*(?:code|alert)\\b',
    '\\bsecurity\\s*code\\b',
    '\\bdynamic\\s*code\\b',
    '\\bconfirmation\\s*code\\b',
    '\\baccess\\s*code\\b',
    '\\bpasscode\\b',
    '\\bpassword\\s*reset\\b',
    '\\breset\\s*(?:your\\s+)?password\\b',
    '\\bforgot\\s*(?:your\\s+)?password\\b',
    '\\b2fa\\b',
    '\\bmfa\\b',
    '\\btwo[-\\s]?factor\\b',
    '\\bmulti[-\\s]?factor\\b',
    '\\bmagic\\s*link\\b',
    '\\bsign[-\\s]?in\\s*(?:alert|attempt|code|link|notification)\\b',
    '\\bnew\\s*sign[-\\s]?in\\b',
    '\\bunusual\\s*sign[-\\s]?in\\b',
    '\\bpayment\\s*(?:code|verification|otp)\\b',
    '\\bwire\\s*transfer\\b',
    '\\bbank\\s*card\\b',
    '\\bcard\\s*(?:verification|security)\\s*code\\b',
    '\\bcvv\\b',
    '\\bpin\\s*code\\b'
  ].join('|'),
  'iu'
);

const SENSITIVE_CUE_RE = /(?:码|code|verify|verification|otp|pin|2fa|mfa)/iu;
const DIGIT_TOKEN_RE = /(?<!\d)\d{4,8}(?!\d)/u;
const STANDALONE_6_DIGIT_PHRASE_RE = /(?:(?<!\d)\d{6}(?!\d)\s*(?:is\s+your|为您的|是您的))|(?:(?:您的|is|为|：|:)\s*(?<!\d)\d{6}(?!\d)\s*(?:请|valid|expires|内有效))/iu;

const SCHEDULE_CHANGE_RE = /取消|改期|延期|变更|提前至|推迟|reschedul|cancel|postpon/iu;
const DEADLINE_RE = /截止|截至|到期|最后期限|deadline|due\s+today|due\s+tomorrow/iu;
const ACTION_REQUIRED_RE = /紧急|尽快|请确认|请回复|请审阅|待确认|待审批|urgent|asap|action\s+required|please\s+reply|please\s+confirm|\brsvp\b/iu;

function normalizeForMatch(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
}

function extractEmail(value) {
  const text = normalizeForMatch(value).trim();
  if (!text) return '';
  const angled = /<([^<>]+@[^<>]+)>/.exec(text);
  const raw = angled ? angled[1] : (/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.exec(text)?.[0] ?? '');
  return raw.trim().toLowerCase();
}

function weekdayOf(ms, tz) {
  const p = zonedParts(ms, tz);
  return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
}

function headerDate(ms, tz) {
  const p = zonedParts(ms, tz);
  return `${p.month}月${p.day}日 ${WEEKDAY_ZH[weekdayOf(ms, tz)] ?? ''}`.trim();
}

function pruneSeen(seenObj, nowMs) {
  const entries = [];
  for (const [key, value] of Object.entries(seenObj && typeof seenObj === 'object' ? seenObj : {})) {
    const ts = Number(value);
    if (!key || !Number.isFinite(ts)) continue;
    if (nowMs - ts > CURSOR_TTL_MS) continue;
    entries.push([key, ts]);
  }
  entries.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(entries.slice(0, CURSOR_MAX_KEYS));
}

const SENSITIVE_BODY_RE = new RegExp(
  [
    '(?:验证码|校验码|动态码|安全码|登录码|登陆码|授权码|确认码|一次性密码|动态口令|密码重置|重置密码|找回密码|通行密钥|双因素|双重验证|两步验证|安全验证|支付密码|交易密码|银行卡验证码|cvv|passcode|otp|2fa|mfa|verification\\s*code|password\\s*reset|reset\\s*(?:your\\s+)?password|magic\\s*link|security\\s*code|login\\s*code|reset\\s*code|confirm(?:ation)?\\s*code|following\\s*code|one[-\\s]?time\\s*(?:password|passcode|code|pin|link))',
    '\\b(?:use|enter|input)\\s+(?:the\\s+)?(?:following\\s+)?(?:code|pin)\\b',
    '\\byour\\s+(?:code|pin)\\s*(?:is|:)',
    '\\b(?:use|enter|input)\\s+(?<!\\d)\\d{4,8}(?!\\d)\\s+to\\s+(?:confirm|verify|reset|sign[-\\s]?in|log[-\\s]?in|authenticate|complete|approve|authorize|unlock)\\b',
    '(?<!\\d)\\d{4,8}(?!\\d)\\s+to\\s+(?:confirm|verify|reset|sign[-\\s]?in|log[-\\s]?in|authenticate|approve|authorize|unlock)\\b',
    '\\b(?:token|reset_token|auth_code|verify_code)=[A-Za-z0-9._-]{8,}',
  ].join('|'),
  'iu'
);

export function isSensitiveMailBody(text) {
  const norm = normalizeForMatch(text).trim();
  if (!norm) return false;
  if (SENSITIVE_PHRASE_RE.test(norm)) return true;
  if (SENSITIVE_BODY_RE.test(norm)) {
    if (/(?:reset_token|auth_code|verify_code|token)=|password\s*reset|重置密码|找回密码|magic\s*link|cvv/iu.test(norm)) return true;
    if (DIGIT_TOKEN_RE.test(norm)) return true;
  }
  if (STANDALONE_6_DIGIT_PHRASE_RE.test(norm)) return true;
  return false;
}

export function summarizeMailFallback(snippet, maxChars = 85) {
  const cap = Math.max(20, Math.min(240, Math.round(Number(maxChars) || 85)));
  const cleaned = String(snippet ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/https?:\/\/\S+|www\.\S+/gi, '[链接]')
    .replace(/\n{2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (Array.from(cleaned).length <= cap) return cleaned;
  const slice = Array.from(cleaned).slice(0, cap).join('');
  const cut = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('；'), slice.lastIndexOf('!'), slice.lastIndexOf('？'), slice.lastIndexOf('. '));
  if (cut >= Math.floor(cap * 0.45)) return slice.slice(0, cut + 1).trim();
  const ws = slice.lastIndexOf(' ');
  return `${(ws >= Math.floor(cap * 0.6) ? slice.slice(0, ws) : slice).trim()}…`;
}

export function isSensitiveMailHeader({ subject = '', from = '' } = {}) {
  const subj = normalizeForMatch(subject);
  const sender = normalizeForMatch(from);
  const combined = `${subj} ${sender}`.trim();
  if (!combined) return false;
  if (SENSITIVE_PHRASE_RE.test(combined)) return true;
  if (SENSITIVE_CUE_RE.test(combined) && DIGIT_TOKEN_RE.test(combined)) return true;
  if (STANDALONE_6_DIGIT_PHRASE_RE.test(subj)) return true;
  return false;
}

export function classifyMailPriority(item = {}, keywords = []) {
  const fromEmail = extractEmail(item?.from);
  const replyToEmail = extractEmail(item?.replyTo);
  if (fromEmail && replyToEmail && replyToEmail !== fromEmail) {
    return { important: true, reason: '回复地址不同' };
  }
  const subject = normalizeForMatch(item?.subject);
  if (SCHEDULE_CHANGE_RE.test(subject)) return { important: true, reason: '日程变更' };
  if (DEADLINE_RE.test(subject)) return { important: true, reason: '截止提醒' };
  if (ACTION_REQUIRED_RE.test(subject)) return { important: true, reason: '需处理' };

  const hay = `${subject} ${normalizeForMatch(item?.from)}`.toLowerCase();
  if (Array.isArray(keywords)) {
    for (const rawKw of keywords) {
      const kw = normalizeForMatch(rawKw).trim();
      if (!kw) continue;
      if (hay.includes(kw.toLowerCase())) {
        return { important: true, reason: `关键词：${sanitizeTitle(kw, 24)}` };
      }
    }
  }
  return { important: false, reason: '' };
}

export function parseMailDigestCursor(raw) {
  if (!raw || typeof raw !== 'string') return { v: 1, seen: {} };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.v === 1 && parsed.seen && typeof parsed.seen === 'object' && !Array.isArray(parsed.seen)) {
      return { v: 1, seen: { ...parsed.seen } };
    }
  } catch { /* 损坏的游标按空游标处理 */ }
  return { v: 1, seen: {} };
}

export function filterAndDedupMailDigest({
  accountsResult = [],
  cursor = null,
  module = {},
  nowMs = Date.now(),
  timeZone = 'Asia/Shanghai',
  preview = false
} = {}) {
  if (!Array.isArray(accountsResult) || accountsResult.length === 0) {
    return {
      unconfigured: true,
      count: 0,
      filteredSensitive: 0,
      text: preview ? '尚未绑定邮箱，请先在「邮件中心」添加 IMAP 邮箱账号。' : '',
      nextCursor: preview ? null : cursor
    };
  }

  const parsedCursor = typeof cursor === 'string'
    ? parseMailDigestCursor(cursor)
    : (cursor && typeof cursor === 'object' && cursor.seen && typeof cursor.seen === 'object'
      ? { v: 1, seen: { ...cursor.seen } }
      : { v: 1, seen: {} });
  const prevSeen = pruneSeen(parsedCursor.seen, nowMs);
  const nextSeen = { ...prevSeen };

  const maxPerAccount = Math.max(1, Math.min(20, Math.round(Number(module?.maxPerAccount) || 8)));
  const importantOnly = module?.importantOnly === true;
  const summarizeBody = module?.summarizeBody !== false;
  const maxSummaryChars = Math.max(30, Math.min(240, Math.round(Number(module?.maxSummaryChars) || 90)));
  const keywords = Array.isArray(module?.keywords) ? module.keywords : [];

  let filteredSensitive = 0;
  let totalShown = 0;
  const failedAliases = [];
  const sections = [];

  for (const account of accountsResult) {
    const rawAlias = String(account?.alias ?? '默认邮箱').trim() || '默认邮箱';
    const safeAlias = sanitizeTitle(rawAlias, 40) || '默认邮箱';
    if (!account || account.ok !== true) {
      failedAliases.push(safeAlias);
      continue;
    }
    const items = Array.isArray(account.items) ? account.items : [];
    const priorityItems = [];
    const ordinaryItems = [];

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const uid = String(item.uid ?? '').trim();
      const key = `${rawAlias}:${uid}`;
      if (!preview && prevSeen[key]) continue;

      if (isSensitiveMailHeader(item) || item.bodySensitive === true || isSensitiveMailBody(item.snippet || '')) {
        nextSeen[key] = nowMs;
        filteredSensitive += 1;
        continue;
      }

      const priority = classifyMailPriority(item, keywords);
      if (importantOnly && !priority.important) {
        nextSeen[key] = nowMs;
        continue;
      }

      const safeSubject = sanitizeTitle(item.subject || '(无主题)', 80) || '(无主题)';
      const safeFrom = sanitizeTitle(item.from || '', 40);
      let summary = '';
      if (summarizeBody) {
        const rawSummary = typeof item.summary === 'string' && item.summary.trim()
          ? item.summary.trim()
          : summarizeMailFallback(item.snippet || '', maxSummaryChars);
        if (rawSummary && !isSensitiveMailBody(rawSummary)) {
          summary = Array.from(rawSummary.replace(/\s+/g, ' ').trim()).slice(0, maxSummaryChars).join('');
        }
      }
      const entry = { _seenKey: key, safeSubject, safeFrom, important: priority.important, reason: priority.reason, summary };
      if (priority.important) priorityItems.push(entry);
      else ordinaryItems.push(entry);
    }

    const ordered = [...priorityItems, ...ordinaryItems];
    const shown = ordered.slice(0, maxPerAccount);
    if (!shown.length) continue;
    for (const entry of shown) nextSeen[entry._seenKey] = nowMs;

    totalShown += shown.length;
    const lines = [`【${safeAlias}】`];
    for (const entry of shown) {
      const sender = entry.safeFrom ? `（${entry.safeFrom}）` : '';
      if (entry.important) {
        lines.push(`⚠️ [${entry.reason}] ${entry.safeSubject}${sender}`);
      } else {
        lines.push(`• ${entry.safeSubject}${sender}`);
      }
      if (entry.summary) lines.push(`  摘要：${entry.summary}`);
    }
    if (ordered.length > shown.length) {
      lines.push(`  ……其余 ${ordered.length - shown.length} 封未展开`);
    }
    sections.push(lines.join('\n'));
  }

  const prunedNextSeen = pruneSeen(nextSeen, nowMs);
  const nextCursor = preview ? null : JSON.stringify({ v: 1, seen: prunedNextSeen });

  const footer = [];
  if (filteredSensitive > 0) {
    footer.push(`已自动隐藏 ${filteredSensitive} 封含验证码/敏感信息的邮件`);
  }
  if (failedAliases.length > 0) {
    footer.push(`部分邮箱暂未拉取成功：${failedAliases.join('、')}`);
  }

  if (totalShown === 0) {
    if (!preview) {
      return {
        noChange: true,
        count: 0,
        filteredSensitive,
        text: '',
        nextCursor
      };
    }
    const base = '邮箱巡检预览：当前没有需要提醒的新未读邮件'
      + (filteredSensitive ? `（已自动隐藏 ${filteredSensitive} 封含验证码/敏感信息的邮件）` : '');
    const text = failedAliases.length ? `${base}\n部分邮箱暂未拉取成功：${failedAliases.join('、')}` : base;
    return {
      ok: true,
      count: 0,
      filteredSensitive,
      text,
      nextCursor: null
    };
  }

  const lines = [
    `邮箱巡检 · ${headerDate(nowMs, timeZone)} · 共 ${totalShown} 封新未读`,
    ...sections,
    ...footer
  ];
  return {
    ok: true,
    count: totalShown,
    filteredSensitive,
    text: lines.join('\n'),
    nextCursor
  };
}
