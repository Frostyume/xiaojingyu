// Read-only mail providers. Remote headers are untrusted data, never commands.
import { createFetchGuard, assertUrlAllowed } from '../../services/social/life/kernel/fetch-guard.js';

const providers = Object.freeze({
  gmail: {
    host: 'gmail.googleapis.com', root: 'https://gmail.googleapis.com/gmail/v1/users/me',
    login: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
    scope: 'https://www.googleapis.com/auth/gmail.metadata',
  },
  outlook: {
    host: 'graph.microsoft.com', root: 'https://graph.microsoft.com/v1.0/me',
    login: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scope: 'https://graph.microsoft.com/Mail.ReadBasic https://graph.microsoft.com/User.Read offline_access',
  },
});

function requireValue(ok) {
  if (!ok) throw new Error('无法核对邮箱响应');
}
export function mailProvider(name) {
  requireValue(Object.hasOwn(providers, name));
  return { ...providers[name] };
}

export function mailAddress(input) {
  if (typeof input !== 'string' || input.length > 254 || /[\s,;<>[\]\\]/.test(input)) return null;
  const parts = input.split('@');
  if (parts.length !== 2 || !/^[A-Za-z0-9_+.'-]{1,64}$/.test(parts[0]) || /^\.|\.\.|\.$/.test(parts[0])) return null;
  const labels = parts[1].split('.');
  return labels.length >= 2 && labels.every(l => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(l)) ? input.toLowerCase() : null;
}

function mailbox(raw) {
  if (typeof raw !== 'string' || /[\r\n,;]/.test(raw)) return null;
  const match = /^[^<@>]*<([^<>]+)>$/.exec(raw.trim());
  return mailAddress(match ? match[1] : raw.trim());
}

export function displayMailText(s, limit) {
  return Array.from(String(s ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .replaceAll('[', '［').replaceAll(']', '］').replace(/\s+/g, ' ').trim()).slice(0, limit).join('');
}

function message(from, replyTo, subject, at) {
  requireValue(Number.isSafeInteger(at) && at > 0 && at < 253402300800000);
  requireValue(subject == null || typeof subject === 'string');
  return { from, replyTo: from ? replyTo : null, subject: displayMailText(subject, 120) || '（无主题）', at };
}

function gmailItem(row, id) {
  requireValue(row?.id === id && Array.isArray(row.labelIds));
  // A user may have read or archived the message between list and get.
  if (!row.labelIds.includes('UNREAD') || !row.labelIds.includes('INBOX')) return null;
  const headers = row.payload?.headers;
  requireValue(Array.isArray(headers));
  const fields = name => headers.filter(h => h?.name?.toLowerCase() === name);
  const single = name => fields(name).length === 1 ? fields(name)[0].value : null;
  const from = mailbox(single('from'));
  return message(from, fields('reply-to').length ? mailbox(single('reply-to')) : from,
    single('subject'), Number(row.internalDate));
}

function graphItem(row) {
  requireValue(row?.isRead === false);
  const from = mailAddress(row.from?.emailAddress?.address);
  const replies = row.replyTo;
  // With an absent or ambiguous replyTo projection, never guess a target.
  const reply = !Array.isArray(replies) ? null : !replies.length ? from :
    replies.length === 1 ? mailAddress(replies[0]?.emailAddress?.address) : null;
  return message(from, reply, row.subject, Date.parse(row.receivedDateTime));
}

function checkScope(provider, scope) {
  requireValue(typeof scope === 'string' && scope.trim());
  const trim = s => s.replace(/^https:\/\/graph\.microsoft\.com\//i, '');
  const granted = new Set(scope.trim().split(/\s+/).map(trim));
  const requested = mailProvider(provider).scope.split(' ').map(trim);
  const optional = provider === 'outlook' ? ['openid', 'profile', 'email', 'offline_access'] : [];
  requireValue(requested.every(s => optional.includes(s) || granted.has(s)));
  requireValue([...granted].every(s => requested.includes(s) || optional.includes(s)));
}

async function limitedJson(response) {
  requireValue(response.status === 200 && response.body?.getReader);
  const reader = response.body.getReader(), chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 65536) {
      await reader.cancel();
      throw new Error('邮箱认证响应过大');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createMailApi({ fetchImpl = globalThis.fetch, resolve, now = Date.now, timeoutMs = 6000 } = {}) {
  const noop = () => {};
  // The same deadline covers DNS, every HTTP hop and the response stream.
  async function run(provider, check, work) {
    const config = mailProvider(provider);
    const stop = new AbortController();
    let timer;
    const verify = () => { stop.signal.throwIfAborted(); check(); };
    const send = (url, options) => {
      verify();
      return fetchImpl(url, { ...options, signal: AbortSignal.any([stop.signal, options.signal].filter(Boolean)) });
    };
    const read = createFetchGuard({ fetchImpl: send, resolve, allowedHosts: [config.host], timeoutMs, maxRedirects: 0, maxBytes: 256 * 1024 });
    async function get(route, access) {
      verify();
      const data = await read.fetch(config.root + route, { headers: { authorization: 'Bearer ' + access, accept: 'application/json' } });
      verify();
      requireValue(data.status === 200);
      return JSON.parse(data.body);
    }
    try {
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => { stop.abort(); reject(new Error('timeout')); }, timeoutMs);
      });
      const value = await Promise.race([work({ get, config, send, verify }), deadline]);
      verify();
      return value;
    } catch {
      throw new Error('邮箱同步或授权未通过核对');
    } finally { clearTimeout(timer); stop.abort(); }
  }

  const token = (app, body, check = noop) => run(app.provider, check, async ({ config, send, verify }) => {
    const params = new URLSearchParams({ ...body, client_id: app.clientId });
    if (app.provider === 'gmail' && app.clientSecret) params.set('client_secret', app.clientSecret);
    if (app.provider === 'outlook') params.set('scope', config.scope);
    await assertUrlAllowed(config.token, { allowedHosts: [new URL(config.token).hostname], resolve });
    const data = await limitedJson(await send(config.token, {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params.toString(),
    }));
    verify();
    if (data.scope != null || body.grant_type !== 'refresh_token') checkScope(app.provider, data.scope);
    const credential = v => typeof v === 'string' && /^[\x21-\x7e]{1,16384}$/.test(v);
    const refresh = data.refresh_token ?? body.refresh_token;
    requireValue(credential(refresh) && credential(data.access_token) && /^bearer$/i.test(data.token_type));
    requireValue(Number.isSafeInteger(data.expires_in) && data.expires_in >= 60 && data.expires_in <= 86400);
    return { access: data.access_token, refresh, expires: now() + data.expires_in * 1000 };
  });

  async function identity({ provider, access }, get) {
    const google = provider === 'gmail';
    const row = await get(google ? '/profile?fields=emailAddress' : '?$select=mail,userPrincipalName', access);
    const address = mailAddress(google ? row.emailAddress : row.mail || row.userPrincipalName);
    requireValue(address);
    return address;
  }

  function list(account, check = noop) {
    return run(account.provider, check, async ({ get }) => {
      requireValue(await identity(account, get) === account.address);
      const google = account.provider === 'gmail';
      const page = await get(google
        ? '/messages?labelIds=INBOX&labelIds=UNREAD&maxResults=6&fields=messages(id),nextPageToken,resultSizeEstimate'
        : '/mailFolders/inbox/messages?$select=id,receivedDateTime,isRead,from,replyTo,subject&$filter=isRead%20eq%20false&$top=6', account.access);
      const rows = google ? (page.messages === undefined && page.resultSizeEstimate === 0 ? [] : page.messages) : page.value;
      if (google && !rows?.length) requireValue(!page.nextPageToken && !(page.resultSizeEstimate > 0));
      requireValue(Array.isArray(rows) && rows.length <= 6 && rows.every(r => typeof r?.id === 'string' && r.id.length));
      requireValue(new Set(rows.map(r => r.id)).size === rows.length);
      const items = await Promise.all(rows.slice(0, 5).map(async row => {
        if (!google) return graphItem(row);
        requireValue(/^[a-z0-9_-]{1,128}$/i.test(row.id));
        const result = await get('/messages/' + row.id + '?format=metadata&metadataHeaders=From&metadataHeaders=Reply-To&metadataHeaders=Subject&fields=id,internalDate,labelIds,payload(headers)', account.access);
        return gmailItem(result, row.id);
      }));
      return { items: items.filter(Boolean), more: rows.length > 5 || !!(google ? page.nextPageToken : page['@odata.nextLink']) };
    });
  }

  return {
    list,
    identity: account => run(account.provider, noop, ({ get }) => identity(account, get)),
    exchange: (app, code, verifier, redirect) => token(app, {
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect,
    }),
    refresh: (account, check) => token(account, { grant_type: 'refresh_token', refresh_token: account.refresh }, check),
  };
}
