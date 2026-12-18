// Private mail is deliberately outside the dialog history and model channel.
const shape = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === keys;
const alias = s => typeof s === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(s);
const line = s => typeof s === 'string' && !!s.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(s);
const address = s => line(s) && s.length <= 254 && /^[a-z0-9._+'-]{1,64}@[a-z0-9.-]+$/i.test(s);
const invalid = () => { throw new Error('invalid mail view'); };

function validate(mail) {
  if (!shape(mail, 'accounts,alias,items,more,status') || !Array.isArray(mail.accounts) ||
      !mail.accounts.length || mail.accounts.length > 32 || typeof mail.more !== 'boolean' ||
      !Array.isArray(mail.items) || mail.items.length > 5) invalid();
  const names = new Set();
  for (const account of mail.accounts) {
    if (!shape(account, 'alias,provider') || !alias(account.alias) || names.has(account.alias) ||
        !['gmail', 'outlook', 'qq'].includes(account.provider)) invalid();
    names.add(account.alias);
  }
  const { status, items } = mail;
  if (!['idle', 'loading', 'headers', 'drafts', 'saved', 'deleted', 'error'].includes(status) ||
      !(names.has(mail.alias) || (mail.alias === '' && ['idle', 'error'].includes(status)))) invalid();
  if (['idle', 'loading', 'error'].includes(status) && (items.length || mail.more)) invalid();
  const ids = new Set();
  for (const item of items) {
    const header = status === 'headers';
    if (!shape(item, header ? 'at,from,id,replyTo,subject' : 'address,body,from,id,replyTo,subject') ||
        typeof item.id !== 'string' || ids.has(item.id) ||
        !(header ? /^m_[0-9a-f]{12}$/ : /^d_[0-9a-f]{12}$/).test(item.id) ||
        !line(item.subject) || [...item.subject].length > 124) invalid();
    ids.add(item.id);
    if (header) {
      if ((item.from !== null && !address(item.from)) ||
          (item.replyTo !== null && (!item.from || !address(item.replyTo))) ||
          !Number.isSafeInteger(item.at) || item.at <= 0 || item.at >= 253402300800000) invalid();
    } else if (!address(item.from) || !address(item.replyTo) || !address(item.address) ||
        !line(item.body) || item.body.length > 400) invalid();
  }
}

export function receiveMail(result, body, link, now) {
  if (shape(result, 'state') && ['closed', 'denied', 'busy'].includes(result.state)) return result;
  const pending = result.state === 'pending';
  if (!Number.isSafeInteger(result.until) || result.until <= now ||
      result.until > now + (pending ? 120000 : 900000)) invalid();
  if (pending) {
    if (!shape(result, 'code,state,until') || typeof result.code !== 'string' || !/^[0-9a-f]{12}$/.test(result.code) ||
        link.authorized || !['mailConnect', 'mailRead'].includes(body.op)) invalid();
  } else {
    if (!shape(result, 'mail,state,until') || result.state !== 'ready' ||
        body.op === 'mailClose' || (link.authorized && result.until > link.until)) invalid();
    validate(result.mail);
    const { status, items } = result.mail;
    if (status === 'saved' && (body.op !== 'mailSave' || items[0]?.body !== body.body)) invalid();
    if (status === 'deleted' && (body.op !== 'mailDelete' || items.some(item => item.id === body.id))) invalid();
    link.authorized = true;
    link.until = result.until;
  }
  return { ...result, remainingMs: Math.min(pending ? 120000 : 30000, result.until - now) };
}
