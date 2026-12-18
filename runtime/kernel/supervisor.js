import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { atomicWriteJson } from './state-file.js';

function read(dir, file) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); }
  catch { return null; }
}

// Keep the heartbeat field compatible, but include local runtime sources.
// Hash only fixed code roots. Never traverse state, configuration or links.
const runtimeRoots = ['app', 'channels', 'console', 'features', 'integrations', 'runtime', 'services'];

function runtimeFingerprint(root, entry) {
  const digest = createHash('sha256').update('runtime-sources-v1\0');
  const files = new Set([path.resolve(entry)]);
  function collect(dir) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (item.name === 'node_modules' || item.name.startsWith('.')) continue;
      const file = path.join(dir, item.name);
      if (item.isSymbolicLink()) throw new Error('Unverified runtime link');
      if (item.isDirectory()) collect(file);
      else if (item.isFile() && /\.[cm]?js$/i.test(item.name)) files.add(file);
    }
  }
  for (const source of runtimeRoots) {
    const dir = path.resolve(root, source);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isDirectory()) throw new Error('Invalid runtime directory');
    collect(dir);
  }
  for (const file of [...files].sort()) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (rel.startsWith('../') || path.isAbsolute(rel) || !fs.lstatSync(file).isFile()) throw new Error('Invalid runtime file');
    digest.update(rel).update('\0').update(createHash('sha256').update(fs.readFileSync(file)).digest());
  }
  return digest.digest('hex').slice(0, 16);
}

export function runtimeBuild(root, entry) {
  const pkg = read(root, 'package.json');
  let entryHash = null;
  try { entryHash = runtimeFingerprint(root, entry); }
  catch { /* bundled or virtual entry */ }
  return { version: typeof pkg?.version === 'string' ? pkg.version : null, entryHash };
}

// A listening socket alone does not identify the local bridge. Match the heartbeat,
// the lock and the listener before using any operator credential.
export function ownsConsole({ alive, pid, listeners, port, view }) {
  if (!alive || !Number.isSafeInteger(pid) || pid <= 0 || !view?.console ||
      !Number.isInteger(port) || port <= 0 || port > 65535 || view.consolePort !== port) return false;
  const matches = listeners.filter(l => l.port === port && /^(127\.0\.0\.1|0\.0\.0\.0|::)$/.test(l.addr));
  return matches.length > 0 && matches.every(l => l.pid === pid);
}

export function checkConsoleReply(body, view) {
  return typeof body?.mode === 'string' && !!body.mode && typeof body.dshReady === 'boolean'
    && typeof body.snowluma?.connected === 'boolean' && body.supervisor?.console === true
    && Boolean(view?.runId) && body.supervisor.runId === view.runId
    && body.supervisor.consolePort === view.consolePort
    && body.supervisor.version === view.version && body.supervisor.entryHash === view.entryHash;
}

export function receiveStatus(health) {
  if (health?.connected !== true) return 'disconnected';
  if (health.good === false || health.accountOnline === false || health.degraded || health.silent) return 'degraded';
  if (health.good !== true || !Number.isFinite(health.lastPacketAgoMs) || health.lastPacketAgoMs < 0) return 'unknown';
  return 'ok';
}

const REQUEST_TTL = 15000;
const requestIdOK = value => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const refusalReasons = new Set(['busy', 'settlement', 'private', 'usage']);

export function freshInstance(info, pid, now = Date.now()) {
  return !!info && Number.isSafeInteger(pid) && pid > 0 && pid === info.pid &&
    requestIdOK(info.instance) && Number.isFinite(info.at) &&
    info.at <= now && now - info.at < 30000;
}

export function restartMatches(info, request, pid, now = Date.now()) {
  return freshInstance(info, pid, now) && info.guarded === true &&
    request?.instance === info.instance && request.pid === pid &&
    Number.isFinite(request.at) && now >= request.at && now - request.at < REQUEST_TTL;
}

export function runtimeStatus(dir) {
  const info = read(dir, 'runtime-health.json');
  return freshInstance(info, read(dir, 'bridge.lock')) ? info : null;
}

// A separate acknowledgement lets a caller distinguish a rejected save from a
// replacement. The private instance nonce and process id never leave the local files.
export function supervisorView(dir, expectedPid = null, expectedInstance = null) {
  const info = runtimeStatus(dir);
  if (info?.protocol !== 2 || (expectedPid !== null && info.pid !== expectedPid)
      || (expectedInstance !== null && info.instance !== expectedInstance)) return null;
  const receipt = read(dir, 'restart-result.json');
  let restart = null;
  if (requestIdOK(receipt?.id) && requestIdOK(receipt.instance)
      && ['prepared', 'refused'].includes(receipt.state) && Number.isFinite(receipt.at) && receipt.at <= Date.now()
      && Date.now() - receipt.at < 120000) {
    const replaced = receipt.state === 'prepared' && receipt.instance !== info.instance
      && info.guarded === true && info.console === true
      && Number.isInteger(info.consolePort) && info.consolePort > 0 && info.consolePort <= 65535
      && Number.isFinite(info.startedAt) && info.startedAt >= receipt.at && info.at >= info.startedAt;
    if (replaced || receipt.instance === info.instance) {
      const state = replaced ? 'replaced' : receipt.state === 'refused' ? 'refused' : 'pending';
      restart = { id: receipt.id, state };
      if (state === 'refused' && refusalReasons.has(receipt.reason)) restart.reason = receipt.reason;
    }
  }
  return {
    at: info.at, guarded: info.guarded === true, console: info.console === true,
    runId: createHash('sha256').update(info.instance).digest('hex').slice(0, 16),
    consolePort: Number.isInteger(info.consolePort) ? info.consolePort : null,
    receive: ['ok', 'degraded', 'disconnected'].includes(info.receive) ? info.receive : 'unknown',
    qq: info.qq === true, dsh: info.dsh === true, storage: info.storage === true,
    volatileJobResult: info.volatileJobResult === true,
    privateSessions: Number.isSafeInteger(info.privateSessions) && info.privateSessions >= 0 ? info.privateSessions : null,
    privateStateUnverified: typeof info.privateStateUnverified === 'boolean' ? info.privateStateUnverified : null,
    backupError: info.backupError === true, stateWritable: info.stateWritable === true,
    version: typeof info.version === 'string' ? info.version : null,
    entryHash: /^[0-9a-f]{16}$/.test(info.entryHash) ? info.entryHash : null,
    restart
  };
}

export function createSupervisorPoll({ dir, guarded, status, prepareRestart, shutdown, log, pid = process.pid, instance = randomUUID() }) {
  if (!requestIdOK(instance)) throw new Error('Invalid launch identity');
  const startedAt = Date.now();
  const requestFile = path.join(dir, 'restart-request.json');
  const consumed = new Map();
  let lastWrite = 0, lastStatus;
  const ownsLock = () => read(dir, 'bridge.lock') === pid;
  function beforeReplace() {
    if (!ownsLock()) throw new Error('Instance lock changed');
  }
  function publish(file, data) {
    atomicWriteJson(path.join(dir, file), data, { beforeReplace });
  }
  function takeRequest(identity) {
    if (!guarded) return null;
    const now = identity.at;
    for (const [id, expires] of consumed) if (expires <= now) consumed.delete(id);
    const request = read(dir, 'restart-request.json');
    if (!requestIdOK(request?.id) || !restartMatches(identity, request, pid, now)) return null;
    // Consume before any fallible health, save or receipt write. If an unlink
    // fails or an earlier copy reappears, never retry it during its lifetime.
    const replay = consumed.has(request.id);
    consumed.set(request.id, request.at + REQUEST_TTL);
    beforeReplace();
    fs.unlinkSync(requestFile);
    return replay ? null : request.id;
  }
  return () => {
    try {
      if (!ownsLock()) return;
      const now = Date.now();
      const identity = { protocol: 2, instance, startedAt, pid, at: now, guarded };
      const id = takeRequest(identity);
      const result = (state, reason) => publish('restart-result.json', {
        id, instance, at: Date.now(), state,
        ...(state === 'refused' && refusalReasons.has(reason) ? { reason } : {})
      });
      try {
        const health = status();
        const signature = JSON.stringify(health);
        if (now - lastWrite >= 10000 || now < lastWrite || signature !== lastStatus) {
          // Polling the local mailbox can take time. Stamp the finished sample
          // after collecting it. A restart still uses the poll's original time.
          publish('runtime-health.json', { ...health, ...identity, at: Date.now() });
          lastWrite = now;
          lastStatus = signature;
        }
      } catch (error) {
        if (id && ownsLock()) result('refused');
        throw error;
      }
      if (!id || !ownsLock()) return;
      let prepared = false;
      const refusal = {};
      try { prepared = prepareRestart(refusal) === true; } catch { /* fail closed */ }
      if (!ownsLock()) return;
      if (!prepared) {
        result('refused', refusal.reason);
        if (refusal.reason === 'busy') log('[supervisor] 仍有消息或任务执行中，已拒绝重启');
        else if (refusal.reason === 'usage') log('[supervisor] 预算用量仅存于内存，已拒绝重启');
        else if (refusal.reason === 'settlement') log('[supervisor] 任务结果仅存于内存，已拒绝重启，请检查 SQLite 写入');
        else if (refusal.reason === 'private') log('[supervisor] 后台静默记录写入待核对，已拒绝重启');
        else log('[supervisor] 状态未能持久化，已拒绝重启并保留当前实例');
        return;
      }
      result('prepared');
      if (!ownsLock()) return;
      try { shutdown(); } catch (error) {
        result('refused');
        throw error;
      }
    } catch { log('[supervisor] 无法更新运行状态或处理请求'); }
  };
}

export function attachSupervisor(options) {
  const poll = createSupervisorPoll(options);
  poll();
  const timer = setInterval(poll, 2000);
  timer.unref();
  return () => clearInterval(timer);
}

export function requestRestart(dir, expectedPid = null, expectedInstance = null) {
  const current = runtimeStatus(dir);
  if (current?.protocol !== 2 || current.guarded !== true ||
      (expectedPid !== null && current.pid !== expectedPid) ||
      (expectedInstance !== null && current.instance !== expectedInstance)) {
    throw new Error('未找到本目录有效的受守护实例，已拒绝重启');
  }
  const pending = read(dir, 'restart-request.json');
  if (requestIdOK(pending?.id) && restartMatches(current, pending, current.pid)) return pending.id;
  const id = randomUUID();
  atomicWriteJson(path.join(dir, 'restart-request.json'), {
    id, instance: current.instance, pid: current.pid, at: Date.now()
  }, { beforeReplace() {
    const latest = runtimeStatus(dir);
    if (latest?.instance !== current.instance || latest.pid !== current.pid ||
        latest.protocol !== 2 || latest.guarded !== true) throw new Error('实例状态已改变，已取消提交重启请求');
  } });
  return id;
}

export function queueFeedback(status) {
  const block = status?.blocked;
  if (!block) return '任务已排队，尚未确认主控接单。';
  const reason = /login|auth/i.test(block.outcome) ? '需要恢复登录' : '执行受阻';
  const next = block.retryAt > 0 && Number.isFinite(new Date(block.retryAt).getTime())
    ? new Date(block.retryAt).toISOString() + ' 之后有新事件才会尝试恢复。' : '等待人工恢复。';
  return '任务已排队，主控' + reason + '，尚未接单。' + next;
}

// Never use a free TCP port as evidence of a dead process. The owner may be initializing.
export function claimInstance(file, pid, probe) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const create = target => {
    try {
      fs.writeFileSync(target, String(pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  };

  function acquire(target, depth) {
    if (create(target)) return true;
    // A previous takeover can itself crash. Serialize takeover of that guard with
    // another exclusive claim. Never follow a chain of arbitrary length.
    if (depth >= 4) return false;
    if (depth > 0) {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat) return create(target);
      if (!stat.isFile() || stat.nlink !== 1 || Date.now() - stat.mtimeMs < 30000) return false;
    }
    const guard = target + '.reclaim';
    if (!acquire(guard, depth + 1)) return false;
    try {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat) return create(target);
      if (!stat.isFile() || stat.nlink !== 1) return false;
      if (depth > 0 && Date.now() - stat.mtimeMs < 30000) return false;
      const text = fs.readFileSync(target, 'utf8').trim();
      if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) return false;
      try { probe(Number(text)); return false; }
      catch (error) { if (error.code !== 'ESRCH') return false; }
      const current = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!current?.isFile() || current.nlink !== 1 || current.ino !== stat.ino ||
          current.mtimeMs !== stat.mtimeMs || fs.readFileSync(target, 'utf8').trim() !== text) return false;
      fs.unlinkSync(target);
      return create(target);
    } finally {
      const held = fs.lstatSync(guard, { throwIfNoEntry: false });
      if (held?.isFile() && held.nlink === 1 && fs.readFileSync(guard, 'utf8') === String(pid)) fs.unlinkSync(guard);
    }
  }
  return acquire(file, 0);
}
