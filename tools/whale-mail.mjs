// Invoked explicitly by the local owner. Importing the file never opens a port.
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { createMailApi, mailAddress } from '../runtime/kernel/mail-api.js';
import { beginMailLogin } from '../runtime/kernel/mail-oauth.js';
import { createQqReader } from '../runtime/kernel/qq-mail-reader.js';
import { qqMailAvailable, loadQqImap } from '../runtime/kernel/qq-mail-runtime.js';
import { createMailVault, mailAlias, externalKeyPath, qqCredentials } from '../runtime/kernel/mail-vault.js';
import { hardenFile, isHardened } from '../runtime/kernel/state-acl.mjs';

const usage = '使用 npm run mail -- init、connect gmail work、connect outlook work、check qq、connect qq personal、list 或 unlink work。请先阅读工作台指南。';
const root = fileURLToPath(new URL('../', import.meta.url));

function initKey(stateDir, keyFile) {
  const file = externalKeyPath(stateDir, keyFile);
  // Reserve an empty file exclusively. Do not put any key material on disk
  // until the ACL has been set and checked against the current user.
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    const original = fs.fstatSync(fd, { bigint: true });
    if (!hardenFile(file).ok || !isHardened(file)) throw new Error('acl');
    const current = fs.lstatSync(file, { bigint: true });
    if (!current.isFile() || current.ino !== original.ino || current.dev !== original.dev ||
        current.nlink !== 1n || current.size !== 0n) throw new Error('file');
    fs.writeFileSync(fd, randomBytes(32));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function application(provider, env) {
  if (provider === 'gmail') {
    const filename = externalKeyPath(path.join(root, 'state'), env.WHALE_GMAIL_OAUTH_FILE);
    const st = fs.lstatSync(filename);
    if (!st.isFile() || st.nlink !== 1 || st.size > 32768 || !isHardened(filename)) throw new Error('client');
    const { client_id: clientId, client_secret: secret } = JSON.parse(fs.readFileSync(filename, 'utf8')).installed;
    if (!/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId) ||
        typeof secret !== 'string' || !secret || secret.length > 1024) throw new Error('client');
    return { provider, clientId, clientSecret: secret };
  }
  const clientId = env.WHALE_OUTLOOK_CLIENT_ID;
  if (provider !== 'outlook' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(clientId)) throw new Error('client');
  return { provider, clientId };
}

export async function authorizeInBrowser({ app, api, show, serve = createServer, timeout = 300000 }) {
  const local = '127.0.0.1';
  const route = app.provider === 'gmail' ? '/' : '/whale/oauth';
  let session, timer, origin;
  const server = serve();
  server.requestTimeout = 12000;
  server.headersTimeout = 10000;
  try {
    return await new Promise((accept, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), timeout);
      server.once('error', reject);
      server.on('request', async (req, res) => {
        const reply = (code, message) => {
          res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'", Connection: 'close' });
          res.end(message);
        };
        if (!session || session.used || req.method !== 'GET' || req.socket.remoteAddress !== local ||
            req.headers.host !== origin.slice(7) || !req.url.startsWith(route + '?') || req.url.length > 10000) {
          return reply(400, '此请求无效。');
        }
        try {
          const tokens = await session.finish(origin + req.url);
          reply(200, '已收到授权响应，可关闭本页。请返回终端核对绑定结果。');
          accept(tokens);
        } catch {
          reply(400, '无法验证回调。请返回本机终端核对。');
          if (session.used) reject(new Error('oauth'));
        }
      });
      server.listen(app.provider === 'gmail' ? 0 : 53942, local, () => {
        try {
          origin = 'http://' + local + ':' + server.address().port;
          session = beginMailLogin({ app, api, redirect: origin + route });
          show(session.url);
        } catch (error) { reject(error); }
      });
    });
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections?.();
  }
}


// Pair only at an interactive terminal. Neither value crosses argv, the
// environment, normal readline history, logs, QQ or a callback URL.
async function hiddenLine(input, output, question, maximum) {
  if (!input?.isTTY || !output?.isTTY || typeof input.setRawMode !== 'function' || input.isRaw ||
      input.listenerCount('data') || input.listenerCount('readable')) throw new Error('tty');
  const buffer = Buffer.alloc(maximum);
  let used = 0, timer, done = false;
  let data, abort;
  try {
    input.setRawMode(true);
    if (input.isRaw !== true) throw new Error('tty');
    return await new Promise((resolve, reject) => {
      abort = () => {
        if (done) return;
        done = true;
        reject(new Error('cancelled'));
      };
      data = chunk => {
        if (done) return;
        const bytes = Buffer.from(chunk);
        try {
          for (let i = 0; i < bytes.length; i++) {
            const ch = bytes[i];
            if (ch === 10 || ch === 13) {
              if (!used || (i !== bytes.length - 1 && !(ch === 13 && i === bytes.length - 2 && bytes[i + 1] === 10))) {
                return abort();
              }
              done = true;
              return resolve(buffer.toString('ascii', 0, used));
            }
            if (ch === 8 || ch === 127) {
              if (used) buffer[--used] = 0;
            } else if (ch < 33 || ch > 126 || used === maximum) return abort();
            else buffer[used++] = ch;
          }
        } finally { bytes.fill(0); }
      };
      timer = setTimeout(abort, 120000);
      input.once('error', abort);
      input.once('end', abort);
      input.once('close', abort);
      input.on('data', data);
      output.write(question);
      input.resume();
    });
  } finally {
    clearTimeout(timer);
    buffer.fill(0);
    if (abort) {
      for (const name of ['error', 'end', 'close']) input.off(name, abort);
      input.off('data', data);
    }
    try { input.pause(); } finally { input.setRawMode(false); }
    output.write('\n');
  }
}

export async function connectQqMailbox({ input, output, vault, principal, owner, alias, reader, available }) {
  const valid = () => {
    try {
      return /^owner:[1-9]\d*$/.test(principal) && owner() === principal && mailAlias(alias) &&
        available() === true && vault.get(principal, alias) === null;
    } catch { return false; }
  };
  if (!valid() || vault.list(principal).length >= 8) throw new Error('unavailable');
  output.write('仅在本机配对。授权码本身可能允许收发邮件，小鲸鱼只读收件箱。请勿在聊天或命令参数中输入授权码。\n');
  const address = mailAddress(await hiddenLine(input, output, '输入完整的 @qq.com 邮箱地址（不回显，Ctrl+C 取消）：', 254));
  if (!address?.endsWith('@qq.com') || !valid()) throw new Error('address');
  const account = { provider: 'qq', address, authorizationCode: await hiddenLine(input, output,
    '输入 QQ 邮箱专用授权码（不回显，请勿使用登录密码）：', 128) };
  try {
    if (!qqCredentials(account) || !valid() || await reader.verify(account, valid) !== true || !valid()) {
      throw new Error('verify');
    }
    vault.link(principal, alias, account, { exclusive: true });
  } catch { throw new Error('pairing'); }
  finally { account.authorizationCode = ''; }
}

async function main(args) {
  const [op, id, alias] = args;
  if (op === 'check' && id === 'qq' && args.length === 2) {
    try {
      loadQqImap();
      console.log('本机可加载 QQ 邮箱组件。未连接邮箱，未核验账户。');
    } catch {
      console.error('未能加载兼容的 QQ 邮箱组件。请核对工作台指南。');
      process.exitCode = 1;
    }
    return;
  }
  if (!['init', 'connect', 'unlink', 'list'].includes(op)) { console.log(usage); return; }
  const stateDir = path.join(root, 'state'), keyFile = process.env.WHALE_MAIL_KEY_FILE;
  if (op === 'init' && args.length === 1) {
    initKey(stateDir, keyFile);
    console.log('已建立本机账户密钥。请妥善保管，勿复制到项目内。');
    return;
  }
  const owner = () => 'owner:' + JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8').replace(/^\uFEFF/, '')).ownerQQ;
  const principal = owner();
  const vault = createMailVault({ stateDir, keyFile });
  const list = vault.list(principal);
  if (op === 'list' && args.length === 1) {
    if (!list.length) console.log('当前主人没有有效的本机邮件授权。');
    for (const row of list) console.log(row.alias, row.provider, '至', new Date(row.until).toISOString());
    return;
  }
  if (op === 'unlink' && mailAlias(id) && args.length === 2) {
    console.log(vault.unlink(principal, id) ? '本机已解除绑定。请另行在邮箱服务商处撤销授权。' : '未找到此账户。');
    return;
  }
  if (op !== 'connect' || !mailAlias(alias) || args.length !== 3 || !process.stdin.isTTY || !process.stdout.isTTY) throw new Error('usage');
  if (list.some(r => r.alias === alias)) {
    console.log('别名已有授权。请换用其他别名，或核对后先解除旧绑定。');
    process.exitCode = 1;
    return;
  }
  if (id === 'qq') {
    if (!qqMailAvailable()) {
      console.error('本机缺少兼容的 QQ 邮箱组件，请先运行 npm run mail -- check qq。');
      process.exitCode = 1;
      return;
    }
    loadQqImap();
    await connectQqMailbox({ input: process.stdin, output: process.stdout, vault, principal, owner, alias,
      available: qqMailAvailable, reader: createQqReader() });
    console.log('已绑定本机 QQ 邮箱，最长三十天。可在主人私聊发送“查邮件 ' + alias + '”核对未读摘要。');
    return;
  }
  const app = application(id, process.env);
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  let expected;
  try {
    expected = mailAddress((await prompt.question('请输入将要授权的邮箱地址，身份不一致时会放弃绑定。\n')).trim());
  } finally { prompt.close(); }
  if (!expected) throw new Error('address');
  const api = createMailApi();
  const tokens = await authorizeInBrowser({ app, api, show(url) {
    console.log('请在本机浏览器打开以下一次性地址，五分钟内完成授权。请勿转发。');
    console.log(url);
  } });
  const address = await api.identity({ ...app, ...tokens });
  if (address !== expected || principal !== owner()) throw new Error('identity');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  vault.link(principal, alias, { ...app, ...tokens, address }, { exclusive: true });
  console.log('已绑定本机只读账户，有效期最长三十天。在 QQ 主人私聊发送“我的邮箱”核对。');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(() => {
    console.error('操作未能确认。请核对本机密钥路径、文件权限、主人配置、应用类型、回调、邮箱地址和登录状态。');
    console.error(usage);
    process.exitCode = 1;
  });
}
