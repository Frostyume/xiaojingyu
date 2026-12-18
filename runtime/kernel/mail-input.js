// Match command-like inputs before model dispatch, including quoted receipts
// and split text segments. This detector never grants access on its own.
const compact = s => typeof s === 'string' ? s.normalize('NFKC')
  .replace(/[\s\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, '') : '';

export function mailAccessCommand(text) {
  return /^[\p{P}\p{S}]*(?:授权邮件|撤销邮件)/u.test(compact(text));
}

// Only an exact, unmodified command can request an account read. Natural
// language is a route to instructions, never an implicit account selector.
export const mailBriefAlias = text => /^查邮件 ([a-z][a-z0-9_-]{0,23}) 今日重点$/u.exec(text)?.[1];
export function importantMailRequest(text) {
  if (typeof text !== 'string' || text.length > 512) return false;
  const question = text.normalize('NFKC').replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/[!?。]+$/u, '');
  return /^(?:请)?(?:帮我|给我)?(?:(?:整理|梳理|汇总|查看|查|看)(?:一下)?|看看|查查)?今天(?:的)?重要邮件(?:有哪些|有什么)?(?:呢)?$|^(?:请)?(?:帮我)?(?:看看|查一下|查看)?今天有(?:哪些|什么)重要邮件(?:呢)?$/u.test(question);
}

// These are the original reserved mail markers used by the encrypted memory
// format. New conversational routes must not invalidate an existing notebook.
export function reservedMailInput(text) {
  const value = compact(text).replace(/\p{Cf}/gu, '');
  return /授权邮件|撤销邮件|[md]_[0-9a-f]{12}|本地草稿|草拟回复|回复草稿|本机邮件授权|收件箱未读抽样|QQ邮箱只读抽样|邮件标题来自外部/iu.test(value) ||
    /^[\p{P}\p{S}]*(?:我的草稿|查看草稿|删除草稿|我的邮箱|查邮件|查看邮件|未读邮件|今天哪些邮件需要我处理)/u.test(value);
}

export function privateMailInput(text) {
  if (reservedMailInput(text)) return true;
  const value = compact(text).replace(/\p{Cf}/gu, '');
  return /今日邮件(?:速览|重点)|回复地址与发件人不同|仅按邮件头筛选|邮件头,没|查邮件(?:[a-z][a-z0-9_-]{0,23}|账户别名)今日重点|今天哪些邮件需要我处理|今天(?:的|有(?:哪些|什么))?重要邮件(?:有哪些|有什么)?(?:呢)?(?=$|[\p{P}\p{S}])/iu.test(value);
}

// Use word boundaries for PIN and OTP. A number following e.g. "订单号"
// is not by itself evidence of a credential. Include Re: draft subjects.
export function sensitiveMailSubject(subject) {
  if (typeof subject !== 'string') return true;
  const raw = subject.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')
    .trim().replace(/^(?:re:\s*)+/iu, '');
  const value = raw.replace(/\s/gu, '');
  // Routing markers such as “本地草稿” describe the UI, not a secret.
  // The existing owner-only preview still needs credential and reference filtering.
  return /授权邮件|撤销邮件|[md]_[0-9a-f]{12}/iu.test(value) || /(?:^|[^a-z])(?:pin|otp)(?:$|[^a-z])/iu.test(raw) ||
    /验证码|认证码|登录码|登入码|动态码|校验码|口令|密码|密钥|令牌|审批码|授权码|确认委托|拒绝委托|银行卡|登录链接|password|passcode|(?:verification|security|login|sign-?in|access|auth)code|token[:=]|bearer|[a-z]+:\/\/|www\.|@|CQ:/iu.test(value) ||
    /^(?:\p{Nd}{6}|[a-f0-9]{12})$|(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{6,}|(?:api[_-]?key|cookie|secret)[:=]/iu.test(value);
}
