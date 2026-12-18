// Keep the standalone DSH 0.3 browser copy in sync (mail-brief-panel test).
export function mailBrief(items, more, now) {
  // The timestamp is receipt time. Do not parse a date or any instruction
  // from an untrusted subject as a command, deadline or commitment.
  const pad = n => String(n).padStart(2, '0');
  const date = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const day = date(new Date(now));
  const priority = [], ordinary = [];
  let outside = 0, unknown = 0;
  for (const row of items) {
    if (!Number.isSafeInteger(row.at) || row.at <= 0 || row.at > now) { unknown++; continue; }
    const stamp = new Date(row.at);
    if (date(stamp) !== day) { outside++; continue; }
    const time = pad(stamp.getHours()) + ':' + pad(stamp.getMinutes());
    const subject = row.subject.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').toLowerCase();
    const distinct = row.from && row.replyTo && row.from !== row.replyTo;
    const sensitive = /(?:^|[^a-z])(?:pin|otp)(?:$|[^a-z])|验证码|认证码|动态码|登录码|登入码|校验码|授权码|安全码|密钥|令牌|口令|密码|账户异常|异常登录|付款|转账|汇款|收款|银行卡|登录链接|\b(?:passcode|password|payment|security code|one.time code|login code|access code|wire transfer|verification code|sign.in alert)\b/u.test(subject);
    const automatic = /^(?:no[._-]?reply|do[._-]?not[._-]?reply|mailer-daemon)(?:[+@._-])/iu.test(row.replyTo || '') ||
      /请勿回复|(?:无|不)需要?回复|自动回复|\b(?:do not reply|no reply|out of office)\b/u.test(subject);
    let reason = '', advice = '', template = '';
    if (distinct) {
      reason = '回信地址不同';
      advice = '先通过已知渠道核对联系人，再决定是否回复。';
    } else if (sensitive) {
      reason = '涉及账户或款项';
      advice = '请从官方入口核实，不要通过邮件提供密码、验证码或付款信息。';
    } else if (/取消|改期|延期|变更|改为|提前至|推迟|\b(?:rescheduled?|cancelled|canceled|postponed|time change)\b/u.test(subject)) {
      reason = '安排有变';
      advice = '请核对原文中的时间和地点，再检查日历。';
      template = '你好，关于这次安排的变动，方便确认一下最新时间和参与方式吗？谢谢。';
    } else if (/截止|截至|到期|最后期限|限时|\b(?:deadline|due today|due tomorrow|expires?)\b/u.test(subject)) {
      reason = '涉及期限';
      advice = '请核对截止时间、时区和需要提交的内容。';
      template = '你好，方便再确认一下截止时间和需要提交的内容吗？谢谢。';
    } else if (!automatic && /紧急|尽快|请(?:您)?(?:确认|回复|反馈|审阅|审核|审批|提交)|(?<!无|不)需要?(?:您)?(?:确认|回复|处理|审批)|待(?:确认|审批)|\b(?:urgent|asap|action required|please (?:reply|review|confirm)|rsvp)\b/u.test(subject)) {
      reason = '可能需要回应';
      advice = '先看原文，确认是否需要你回复或提交材料。';
      template = '你好，我想核对一下具体要求。请问有哪些事项需要我优先处理？谢谢。';
    } else {
      advice = '标题里没有明确的处理要求，仍建议核对原文。';
      template = '你好，谢谢来信。请问还有哪些细节需要我确认？';
    }
    if (!row.from || !row.replyTo || automatic) template = '';
    if (automatic && !distinct && !sensitive) advice = '可能是自动通知，请从原服务中核对。';
    const entry = { row, time, reason, advice, template };
    (reason ? priority : ordinary).push(entry);
  }
  const recent = (a, b) => b.row.at - a.row.at;
  return { day, total: items.length, more, outside, unknown,
    priority: priority.sort(recent), ordinary: ordinary.sort(recent) };
}
