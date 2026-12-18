import { createHash, randomBytes } from 'node:crypto';
import { mailProvider } from './mail-api.js';

export function beginMailLogin({ app, api, redirect, now = Date.now }) {
  const callback = new URL(redirect);
  const route = app.provider === 'gmail' ? '/' : '/whale/oauth';
  if (callback.origin + route !== redirect || callback.protocol !== 'http:' ||
      callback.hostname !== '127.0.0.1' || Number(callback.port) < 1024) throw new Error('需要本机回调地址');
  const { login, scope } = mailProvider(app.provider);
  const state = randomBytes(32).toString('base64url'), verifier = randomBytes(48).toString('base64url');
  const start = now();
  const params = new URLSearchParams({
    client_id: app.clientId, scope, redirect_uri: redirect, response_type: 'code',
    state, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    ...(app.provider === 'gmail' ? { access_type: 'offline', prompt: 'consent' } : { prompt: 'select_account', response_mode: 'query' }),
  });
  let used = false;
  async function finish(raw) {
    const uri = new URL(raw), query = uri.searchParams;
    const code = query.get('code');
    if (used || now() < start || now() >= start + 300000 || uri.hash || uri.username || uri.password ||
        uri.origin + uri.pathname !== redirect || query.has('error') || query.getAll('state').length !== 1 ||
        query.get('state') !== state || query.getAll('code').length !== 1 || !code || code.length > 8192) {
      throw new Error('授权请求无效或已过期');
    }
    used = true;
    return api.exchange(app, code, verifier, redirect);
  }
  return { url: login + '?' + params.toString(), finish, get used() { return used; } };
}
