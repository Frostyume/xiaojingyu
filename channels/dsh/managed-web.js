// One supervised Web instance for the QQ profile. No desktop credentials,
// inherited login sessions, launch logs, external hosts or browser redirects.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createServer } from 'node:net';

export const managedOrigin = 'http://127.0.0.1:58444';
const startupLine = /^dsh web: http:\/\/127\.0\.0\.1:58444\/\?token=([A-Za-z0-9_-]{32,128})$/;
const unavailable = () => new Error('独立 DSH Web 尚未就绪或已退出');
const invalid = () => new Error('独立 DSH Web 目录或官方版本不符合要求');
const guard = new URL('./managed-web-guard.js', import.meta.url);

function local(raw) {
  if (!raw || typeof raw !== 'string' || !path.isAbsolute(raw) || /^[\\/]{2}/.test(raw) ||
      /[\0-\x1f\x7f]/.test(raw)) throw invalid();
  const actual = fs.realpathSync.native(raw);
  if (/^[\\/]{2}/.test(actual) || path.relative(actual, path.resolve(raw))) throw invalid();
  return actual;
}

function contains(root, child) {
  const rel = path.relative(root, child);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// A dedicated, pre-created DSH_HOME. Use an empty OS user directory inside it
// even if the bridge runs under the same OS identity as a desktop installation.
function optionsFor(options) {
  try {
    const cli = local(options.cli);
    const home = local(options.home);
    const pkg = path.resolve(cli, '..', '..');
    if (path.basename(cli) !== 'bin.js' || path.basename(path.dirname(cli)) !== 'lib' ||
        !fs.statSync(cli).isFile() || !fs.statSync(home).isDirectory() ||
        contains(home, cli) || contains(home, os.homedir())) throw invalid();
    for (const used of [path.join(os.homedir(), '.dsh'), process.env.DSH_HOME]) {
      if (used && (contains(used, home) || contains(home, used))) throw invalid();
    }
    const meta = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'));
    if (meta.name !== '@deepseek-ai/dsh' || meta.version !== '0.3.0-rc.2') throw invalid();
    for (const folder of ['profiles', 'profiles/web', '.web-user', '.web-tmp']) {
      const target = path.join(home, folder);
      try {
        const stat = fs.lstatSync(target);
        if (!stat.isDirectory() || stat.isSymbolicLink() || local(target) !== target) throw invalid();
      } catch (error) {
        if (error?.code !== 'ENOENT') throw invalid();
      }
    }
    const user = path.join(home, '.web-user');
    const tmp = path.join(home, '.web-tmp');
    fs.mkdirSync(user, { recursive: true, mode: 0o700 });
    fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
    const env = {
      DSH_HOME: home, HOME: user, USERPROFILE: user,
      TEMP: tmp, TMP: tmp, TMPDIR: tmp,
      APPDATA: path.join(user, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(user, 'AppData', 'Local'),
      NO_COLOR: '1', QQ_MODE_DIAG: '',
    };
    for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LANG', 'TZ']) {
      if (process.env[name]) env[name] = process.env[name];
    }
    const args = ['--import', guard.href, cli, 'web', '--host', '127.0.0.1', '--port', '58444', '--no-open'];
    // Only an explicit in-process test harness can supply an outbound blocker.
    if (options.offlineGuard) args.unshift('--require', local(options.offlineGuard));
    return { args, env, cwd: user };
  } catch { throw invalid(); }
}

// Only bind to detect an occupied port. Never probe, stop or reuse its server.
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', () => reject(new Error('独立 DSH Web 需要独占本机端口 58444')));
    server.listen({ host: '127.0.0.1', port: 58444, exclusive: true }, () => server.close(resolve));
  });
}

// Fixed loopback request. A successful /connect issues an API Peer with a
// single socket lifetime. Never follow a redirect or print the request URL.
function exchange(token, signal) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('独立 DSH Web API 登录失效'));
    const req = http.get({
      host: '127.0.0.1', port: 58444, agent: false, signal,
      path: '/connect?interactions=answer&token=' + token,
    }, res => {
      res.resume();
      const values = res.headers['set-cookie'];
      const cookie = values?.length === 1 && values[0].split(';', 1)[0];
      if (res.statusCode !== 302 || res.headers.location !== './api/remote.mux' ||
          !cookie || !/^[\w.-]+=[A-Za-z0-9._~%=-]+$/.test(cookie)) return fail();
      resolve(cookie);
    });
    req.on('error', fail);
  });
}

export class ManagedWeb {
  #options;
  #stopped = false;
  #child;
  #lifetime;
  #starting;
  #retryAt = 0;
  #exit = () => { this.#child?.kill(); };
  constructor(options, invalidate) {
    this.#options = options === true ? { cli: process.env.WHALE_WEB_CLI, home: process.env.WHALE_WEB_HOME } : { ...options };
    this.invalidate = invalidate;
  }

  // Process identity only. Cookies and API peers rotate on the same child,
  // and neither authentication nor the event handshake is implied here.
  childLifetime() {
    const signal = this.#lifetime?.signal;
    return this.#child && !this.#stopped && !this.#child.killed && !signal?.aborted ? signal : null;
  }

  async #start() {
    if (Date.now() < this.#retryAt) throw unavailable();
    if (this.#child) throw unavailable();
    const { args, cwd, env } = optionsFor(this.#options);
    await freePort();
    if (this.#stopped) throw unavailable();
    return new Promise((resolve, reject) => {
      const child = this.#child = spawn(process.execPath, args, {
        cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
      });
      process.once('exit', this.#exit);
      const abort = this.#lifetime = new AbortController();
      let line = '';
      const timer = setTimeout(() => {
        abort.abort();
        child.kill();
        reject(unavailable());
      }, 90000);
      const read = chunk => {
        line += chunk;
        let offset;
        while ((offset = line.indexOf('\n')) >= 0) {
          const match = startupLine.exec(line.slice(0, offset).replace(/\r$/, ''));
          line = line.slice(offset + 1);
          if (!match || this.#stopped) continue;
          clearTimeout(timer);
          child.stdout.off('data', read);
          child.stdout.resume();
          line = '';
          resolve({ token: match[1], signal: abort.signal });
          return;
        }
        if (line.length > 8192) line = '\0';
      };
      child.stdout.setEncoding('utf8').on('data', read);
      child.stdout.on('error', () => child.kill());
      const ended = () => {
        if (this.#child !== child) return;
        clearTimeout(timer);
        process.off('exit', this.#exit);
        this.#child = undefined;
        this.#lifetime = undefined;
        this.#starting = undefined;
        abort.abort();
        this.invalidate();
        reject(unavailable());
      };
      child.once('error', ended);
      child.once('exit', ended);
    });
  }

  async connect() {
    if (this.#stopped) throw unavailable();
    if (!this.#starting) {
      const pending = this.#starting = this.#start();
      pending.catch(() => {
        if (this.#starting === pending) this.#starting = undefined;
        this.#retryAt = Date.now() + 5000;
      });
    }
    const { token, signal } = await this.#starting;
    if (signal.aborted || this.#stopped || !this.#child || this.#child.killed) throw unavailable();
    return exchange(token, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
  }

  async close() {
    this.#stopped = true;
    this.#lifetime?.abort();
    const child = this.#child;
    if (child) {
      await new Promise(resolve => {
        child.once('close', resolve);
        child.kill();
      });
    }
  }
}
