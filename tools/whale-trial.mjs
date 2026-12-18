// Local, disposable DSH Web trial. Never load an installed profile or start a QQ gateway.
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { prepareTrial } from './whale-trial-profile.mjs';
import { createTrialOwner } from './whale-trial-owner.mjs';
import { openTrialBrowser } from './whale-trial-browser.mjs';

const join = path.join;
const supported = '0.3.0-rc.2';

// Additional guard on ordinary Node TCP and UDP clients. This is not an OS sandbox.
const localOnly = [
  "const net = require('node:net'), connect = net.Socket.prototype.connect;",
  "net.Socket.prototype.connect = function(...args) {",
  "  const parts = Array.isArray(args[0]) ? args[0] : args;",
  "  const host = parts[0]?.host ?? (typeof parts[1] === 'string' ? parts[1] : null);",
  "  if (host && !['localhost', '127.0.0.1', '::1'].includes(host)) throw Error('Local trial');",
  "  return connect.apply(this, args);",
  "};",
  "require('node:dgram').Socket.prototype.send = function() { throw Error('Local trial'); };",
].join('\n');

function isolatedEnv(scratch) {
  const home = join(scratch, 'home'), tmp = join(scratch, 'tmp');
  const guard = join(scratch, 'local-only.cjs'), root = join(scratch, 'bridge');
  const env = {
    HOME: home, USERPROFILE: home, TMP: tmp, TEMP: tmp, TMPDIR: tmp,
    DSH_HOME: join(home, '.dsh'), DSH_TELEMETRY_DISABLED: '1', XIAOJINGYU_BRIDGE_ROOT: root,
    LOCALAPPDATA: join(home, 'Local'), APPDATA: join(home, 'Roaming'),
    PATH: [path.dirname(process.execPath), ...(process.platform === 'win32'
      ? [join(process.env.SystemRoot, 'System32')] : ['/usr/bin', '/bin'])].join(path.delimiter),
    NODE_OPTIONS: '--require="' + guard.split(path.sep).join('/') + '"', NO_COLOR: '1',
  };
  for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const dir of [join(home, 'Documents'), tmp, env.DSH_HOME, env.LOCALAPPDATA, env.APPDATA, join(root, 'state')]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(guard, localOnly, { flag: 'wx' });
  return env;
}

// This key belongs only to the disposable trial. Bind access to the actual
// file created by this process, not to a supplied path or any installed key.
function trialMemory(scratch, identity) {
  const keyFile = join(scratch, 'trial-memory.key');
  const original = () => {
    const dir = fs.lstatSync(scratch, { bigint: true });
    return dir.isDirectory() && dir.dev === identity.dev && dir.ino === identity.ino &&
      !path.relative(scratch, fs.realpathSync.native(scratch));
  };
  if (!original()) throw Error('临时目录已变化。');
  const fd = fs.openSync(keyFile, 'wx', 0o600);
  let key;
  try {
    const bytes = randomBytes(32);
    try { fs.writeFileSync(fd, bytes); } finally { bytes.fill(0); }
    key = fs.fstatSync(fd, { bigint: true });
  } finally { fs.closeSync(fd); }
  // On Windows the last-write timestamp can settle when the writer closes.
  const saved = fs.lstatSync(keyFile, { bigint: true });
  if (!saved.isFile() || key.dev !== saved.dev || key.ino !== saved.ino ||
      saved.size !== 32n || saved.nlink !== 1n) throw Error('临时记忆不可用。');
  return Object.freeze({
    stateDir: join(scratch, 'bridge', 'state'), keyFile,
    checkKey(file) {
      if (file !== keyFile || !original()) return false;
      const info = fs.lstatSync(file, { bigint: true });
      return info.isFile() && info.dev === saved.dev && info.ino === saved.ino &&
        info.nlink === 1n && info.size === 32n && info.ctimeNs === saved.ctimeNs && info.mtimeNs === saved.mtimeNs;
    },
  });
}

function startUrl(child) {
  // Consume only the one-time local URL printed by our own DSH child. Never log it.
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = () => finish(null);
    const timer = setTimeout(fail, 60000);
    function finish(url) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', fail);
      if (url) resolve(url);
      else reject(new Error('DSH Web 未就绪。'));
    }
    child.once('error', fail);
    child.once('exit', fail);
    for (const stream of [child.stdout, child.stderr]) {
      let text = '';
      stream.on('data', chunk => {
        if (settled) { text = ''; return; }
        text = (text + chunk).slice(-16384);
        const url = text.match(/http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?[?#]token=[a-z0-9._~%+=_-]+(?=[\s\x1b])/i)?.[0];
        if (url) { text = ''; finish(url); }
      });
    }
  });
}

function checkRuntime(runtime) {
  if (process.versions.node.split('.')[0] !== '24' || !runtime || !path.isAbsolute(runtime) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(runtime))) throw Error();
  const dir = join(runtime, 'node_modules', '@deepseek-ai', 'dsh');
  const pkg = JSON.parse(fs.readFileSync(join(dir, 'package.json'), 'utf8'));
  const cli = join(dir, 'lib', 'bin.js');
  if (pkg.name !== '@deepseek-ai/dsh' || pkg.version !== supported || !fs.statSync(cli).isFile()) throw Error();
  return cli;
}

export async function runTrial({ runtime, headless = false, inspect, executablePath, notify = () => {} }) {
  let stage = '检查 Node 24 和已解包的 DSH 0.3.0-rc.2 运行时';
  let child, owner, browser, scratch, identity, resolveStop, failure;
  const stop = new Promise(resolve => { resolveStop = resolve; });
  let closing = false;
  function interrupt() { closing = true; resolveStop(); }
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const cli = checkRuntime(runtime);
    stage = '创建临时目录';
    const temp = fs.realpathSync.native(os.tmpdir());
    scratch = fs.mkdtempSync(join(temp, 'whale-alpha-'));
    identity = fs.lstatSync(scratch, { bigint: true });
    const env = isolatedEnv(scratch);
    stage = '初始化隔离工作空间';
    prepareTrial({ scratch, cli, env });
    stage = '准备模拟 QQ 私聊';
    owner = createTrialOwner({ root: env.XIAOJINGYU_BRIDGE_ROOT, memoryOptions: trialMemory(scratch, identity) });
    stage = '启动本机 DSH Web';
    child = spawn(process.execPath, [cli, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
      cwd: scratch, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const url = await startUrl(child);
    if (closing) throw Error();
    stage = '打开小鲸鱼试用窗口（需要 Playwright Chromium）';
    const session = await openTrialBrowser({ url, env, headless, executablePath, submit: owner.submit, restart: owner.restart });
    browser = session.browser;
    const { page } = session;
    if (page.isClosed() || !browser.isConnected() || child.exitCode !== null || child.signalCode) throw Error();
    page.once('close', resolveStop);
    browser.once('disconnected', resolveStop);
    child.once('exit', () => { if (!closing) failure = '试用宿主意外退出。'; resolveStop(); });
    notify('小鲸鱼已打开。请只用虚构内容，数据仅供本次试用。关闭窗口或按 Ctrl+C 退出。');
    stage = '核对试用窗口';
    if (inspect) await inspect(page);
    else await stop;
  } catch {
    failure = stage + '失败。';
  } finally {
    closing = true;
    try { owner?.close(); } catch { failure = '结束模拟私聊失败。'; }
    try { await browser?.close(); } catch { failure = '请关闭本次浏览器窗口。'; }
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit', { signal: AbortSignal.timeout(6000) }).catch(() => {});
      try { child.kill(); await done; } catch { failure = '请检查本次试用宿主是否已退出。'; }
    }
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    if (identity) {
      try {
        const actual = fs.lstatSync(scratch, { bigint: true });
        if (!actual.isDirectory() || actual.dev !== identity.dev || actual.ino !== identity.ino ||
            path.relative(scratch, fs.realpathSync.native(scratch)) ||
            (child?.pid && child.exitCode === null && child.signalCode === null)) throw Error();
        fs.rmSync(scratch, { recursive: true, maxRetries: 4, retryDelay: 250 });
      } catch { failure = '试用目录未能安全清理，请检查本次临时目录 ' + path.basename(scratch); }
    }
  }
  if (failure) throw Error(failure);
}

if (process.argv[1] && !path.relative(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const check = args.at(-1) === '--check';
  if (check) args.pop();
  const [runtime, executablePath, ...extra] = args;
  if (!runtime || extra.length || (executablePath !== undefined &&
      (!path.isAbsolute(executablePath) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(executablePath))))) {
    console.error('请传入本机 DSH 0.3.0-rc.2 运行时绝对目录，可另指定 Chromium 绝对路径。');
    process.exitCode = 2;
  } else {
    console.log('仅供本地试用。不连接真实 QQ，不登录模型，不投递提醒。请勿输入真实资料或执行开发命令。');
    try {
      await runTrial({
        runtime, executablePath, headless: check,
        notify: check ? undefined : message => console.log(message),
        inspect: check ? async page => {
          await page.getByRole('button', { name: '模拟 QQ 私聊', exact: true }).click();
          await page.getByLabel('模拟私聊内容', { exact: true }).fill('我的委托');
          await page.getByRole('button', { name: '发送到模拟私聊', exact: true }).click();
          await page.locator('#whale-trial .result').filter({ hasText: /^还没有委托。/ }).waitFor({ timeout: 5000 });
          await page.getByRole('button', { name: '收起', exact: true }).click();
          console.log('已核对小鲸鱼输入框与本机模拟私聊。');
        } : undefined,
      });
      console.log('本次试用已结束，临时目录已清理。');
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
