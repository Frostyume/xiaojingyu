// doctor 的纯函数与探测helpers。
// 单独成模块是为了能在离线测试里覆盖「端口解析 / DSH 识别 / 日志分类」，
// 不需要真的启动 DSH 或 SnowLuma。

import fs from 'node:fs';
import net from 'node:net';

/** 解析 `netstat -ano -p TCP` 输出，只保留 LISTENING。 */
export function parseNetstatListens(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (!m) continue;
    out.push({ addr: m[1], port: Number(m[2]), pid: Number(m[3]) });
  }
  return out;
}

/** 解析 PowerShell Get-CimInstance 的进程 JSON（单个对象或数组）。 */
export function parseProcessList(jsonText) {
  let parsed;
  try { parsed = JSON.parse(String(jsonText ?? 'null')); } catch { return []; }
  const list = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
  return list
    .map((p) => ({ pid: Number(p.ProcessId), name: String(p.Name ?? ''), cmd: String(p.Cmd ?? '') }))
    .filter((p) => Number.isFinite(p.pid) && p.pid > 0);
}

export function isDshProcess(proc) {
  return /^(?:dsh|deepseek[ -]harness)(?:\.exe)?$/i.test(proc.name);
}

export function isSnowLumaProcess(proc) {
  return /snowluma/i.test(`${proc.name} ${proc.cmd}`);
}

export function listeningPortsOf(processes, listens) {
  const pids = new Set(processes.map((p) => p.pid));
  return [...new Set(listens.filter((l) => pids.has(l.pid)).map((l) => l.port))].sort((a, b) => a - b);
}

// Only retain a bounded prefix locally. Never return pairing HTML, cookies or redirects.
const DSH_PREFIX_BYTES = 32 * 1024;
async function dshPrefix(res) {
  if (!res.body?.getReader) return res.body == null && res instanceof Response ? '' : (await res.text()).slice(0, DSH_PREFIX_BYTES);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let remaining = DSH_PREFIX_BYTES, text = '';
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, remaining);
      remaining -= chunk.length;
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function probeDshPorts(ports, { timeoutMs = 1500, fetchImpl = globalThis.fetch } = {}) {
  const results = [];
  for (const port of new Set(ports)) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const url = 'http://127.0.0.1:' + port + '/';
    let status = 0;
    try {
      const res = await fetchImpl(url, {
        signal: AbortSignal.timeout(timeoutMs), redirect: 'manual', credentials: 'omit', headers: { accept: 'text/html' },
      });
      status = res.status;
      const body = await dshPrefix(res);
      const pairing = (status === 401 || status === 403) && /\bdsh-device-pairing\b/i.test(body);
      const legacy = [200, 401, 403].includes(status) &&
        /(?:^\s*dsh unauthorized\s*$|<title[^>]*>\s*DeepSeek Harness\s*<\/title>|__DSH_BOOT__)/i.test(body);
      results.push({ port, url, status, looksDsh: pairing || legacy, pairing });
    } catch (error) {
      const refused = !status && (error?.cause?.code ?? error?.code) === 'ECONNREFUSED';
      results.push({ port, url, status, looksDsh: false, pairing: false, refused });
    }
  }
  return results;
}

// An anonymous HTTP response cannot establish a usable bridge session. Restrict
// automatic repairs to a single legacy endpoint after a definite connection refusal.
export async function inspectDshEndpoint(baseUrl, processes, listens, options) {
  const url = parseUrlSafe(baseUrl);
  const local = url?.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    !url.username && !url.password && !url.search && !url.hash && url.pathname === '/';
  const configuredPort = local ? Number(url.port || 80) : null;
  const owned = new Set(processes.filter(isDshProcess).map(p => p.pid));
  const ipv4 = listens.filter(l => l.addr === '127.0.0.1' || l.addr === '0.0.0.0');
  const ports = listeningPortsOf(processes.filter(isDshProcess), ipv4)
    .filter(port => ipv4.every(l => l.port !== port || owned.has(l.pid)));
  const probes = await probeDshPorts(configuredPort ? [configuredPort, ...ports] : ports, options);
  const current = probes.find(p => p.port === configuredPort);
  const matches = probes.filter(p => p.looksDsh && ports.includes(p.port));
  const candidates = matches.map(p => p.port);
  const pairingPorts = matches.filter(p => p.pairing).map(p => p.port);
  const reachable = !!current?.status;
  const same = candidates.includes(configuredPort);
  const repairable = current?.refused && !ipv4.some(l => l.port === configuredPort) &&
    matches.length === 1 && !matches[0].pairing;
  const target = repairable ? candidates[0] : 0;
  const state = !local ? 'unsupported-url'
    : same ? (current.pairing ? 'pairing-page' : 'matched')
    : reachable ? 'unverified-listener'
    : candidates.length > 1 ? 'ambiguous'
    : pairingPorts.length ? 'pairing-page'
    : target ? 'port-changed' : 'unavailable';
  const note = ({
    'unsupported-url': '仅检查本机 HTTP 根地址，当前配置不自动修正',
    'pairing-page': '检测到 DSH 设备配对页，请核验受支持的连接方式及桥接鉴权，未改写端口',
    'matched': '进程与 HTTP 特征匹配，桥接鉴权仍需单独核验',
    'unverified-listener': '配置端口有 HTTP 响应，无法确认归属及 DSH 特征，未改写端口',
    'ambiguous': '发现多个 DSH 候选，请人工核对实例',
    'port-changed': '原端口拒绝连接，可显式修正至端口 ' + target,
    'unavailable': '未确认可用的 DSH 端口，未改写配置',
  })[state];
  return { state, note, configuredPort, reachable, candidates, pairingPorts, target,
    auth: 'unverified', origin: local ? url.origin : null, status: current?.status || 0 };
}

/** TCP 连通性（SnowLuma / 控制台端口），不发送任何协议数据。 */
export function checkTcp(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (ok, error = '') => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve({ ok, error });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, 'timeout'));
    socket.once('error', (error) => finish(false, String(error?.code ?? error?.message ?? error)));
  });
}

export function parseUrlSafe(value) {
  try { return new URL(String(value)); } catch { return null; }
}

export function tailLines(file, n = 200) {
  try {
    const stat = fs.statSync(file);
    const size = Math.min(stat.size, 512 * 1024);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, stat.size - size);
    fs.closeSync(fd);
    return buf.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-n);
  } catch { return []; }
}

const ERROR_RE = /error|fatal|失败|错误|异常|崩溃|⚠️|❌/i;

export function classifyLogLines(lines) {
  const errors = [];
  for (const line of lines) {
    if (!ERROR_RE.test(line)) continue;
    // 自愈完成本身是成功事件；reason 里可能带 "error"/"失败" 字样（例如
    // close 事件的原始描述），把它算进“最近错误”会让巡检永远有一条假警告。
    if (/自愈完成/.test(line)) continue;
    // 启动预热早于 WS 打开，旧版本会刷这条 warn；根因已在 syncStickerLibrary 里改为
    // 未连接时直接用缓存，历史日志行不应继续污染巡检。
    if (/\[sticker\] 同步收藏表情失败: SnowLuma WebSocket closed before opening/.test(line)) continue;
    errors.push(String(line)
      .replace(/(Bearer\s+)\S+/gi, '$1***')
      .replace(/((?:token|key|secret|password)\s*[=:]\s*)\S+/gi, '$1***')
      // QQ 号/群号至少 6 位；端口通常 4~5 位，不受影响。
      .replace(/\b\d{6,}\b/g, '<id>')
      .slice(0, 400));
  }
  return errors.slice(-10);
}

export function deepMerge(base, override) {
  if (override === null || typeof override !== 'object' || Array.isArray(override)) return override === undefined ? base : override;
  const out = (base && typeof base === 'object' && !Array.isArray(base)) ? { ...base } : {};
  for (const [k, v] of Object.entries(override)) {
    out[k] = (v && typeof v === 'object' && !Array.isArray(v)) ? deepMerge(out[k], v) : v;
  }
  return out;
}

export function freeDiskSpace(dir) {
  try {
    const stat = fs.statfsSync(dir);
    return { total: stat.blocks * stat.bsize, free: stat.bavail * stat.bsize };
  } catch { return null; }
}

export function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}
