// V2.5 开箱向导内核：3 套场景预设 + 数据源只读试检 + 运行自检摘要。
// 全部为纯函数 / 同步只读检测：不发起网络请求、不写入任何文件、不回显物理路径、URL 凭据或完整邮箱。
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import dns from 'node:dns';

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const UNC_OR_POSIX_NET_RE = /^(?:\\\\|\/\/)/;

const PKM_BLOCKED_ROOT_NAMES = new Set(['node_modules', 'state', 'secrets', 'credentials', '.git', '.ssh', '.gnupg', '.aws']);
const PKM_SKIP_DIRS = new Set(['node_modules', 'state', 'secrets', 'credentials']);
const PKM_SKIP_EXTS = new Set(['.key', '.pem', '.env', '.json', '.p12', '.pfx', '.crt', '.sqlite', '.sqlite3', '.db']);
const PKM_INDEXABLE_EXTS = new Set(['.md', '.markdown', '.txt']);
const PKM_MAX_DEPTH = 6;
const PKM_MAX_ENTRIES = 2000;
const PKM_MAX_SAMPLE_NAMES = 8;
const PKM_MAX_FILE_BYTES = 256 * 1024;

const MAIL_EXACT_RE = /^[^\s@<>,"';:\\]+@[^\s@<>,"';:\\]+\.[^\s@<>,"';:\\]+$/;
const MAIL_DOMAIN_RE = /^@[^\s@<>,"';:\\]+\.[^\s@<>,"';:\\]+$/;

export const ONBOARDING_PRESETS = Object.freeze([
  Object.freeze({
    id: 'desktop-only',
    name: '仅桌面个人助理',
    badge: '最安静 · 推荐首次试用',
    summary: '聚焦 DSH 桌面「与我对话」、委托提醒与生活管家，关闭群聊主动发言、空间说说与语音。',
    cautions: Object.freeze([
      '不会主动向群聊或空间发送内容',
      '外部日历写、邮件发与本地 PKM 索引仍保持默认关闭',
    ]),
    patch: Object.freeze({
      'features.share': false,
      'features.shareModule': false,
      'features.qzone': false,
      'features.qzoneCommentReply': false,
      'features.signature': false,
      'features.dailyReport': false,
      'features.voice': false,
      'simulation.innerLife.enabled': false,
      'simulation.dailyReport.enabled': false,
      'simulation.lifeButler.enabled': true,
      'simulation.lifeButler.digest.enabled': false,
      'simulation.reminders.enabled': true,
    }),
  }),
  Object.freeze({
    id: 'personal-plus-dm',
    name: '桌面 + 主人私聊提醒',
    badge: '日常效率平衡',
    summary: '开启个人定时提醒、生活简报与出门见闻，仍关闭群分享、空间说说、群日报与语音。',
    cautions: Object.freeze([
      '早晚简报遵循夜间静默时间窗',
      '不会在群聊中主动分享或发空间说说',
    ]),
    patch: Object.freeze({
      'features.outerWorld': true,
      'features.share': false,
      'features.shareModule': false,
      'features.qzone': false,
      'features.qzoneCommentReply': false,
      'features.signature': false,
      'features.dailyReport': false,
      'features.voice': false,
      'simulation.innerLife.enabled': true,
      'simulation.dailyReport.enabled': false,
      'simulation.lifeButler.enabled': true,
      'simulation.lifeButler.digest.enabled': true,
      'simulation.reminders.enabled': true,
    }),
  }),
  Object.freeze({
    id: 'full-companion',
    name: '完整双端（桌面 + QQ 陪伴）',
    badge: '双端完整体验',
    summary: '同时启用桌面个人助理与 QQ 陪伴（含内心生活、出门见闻、白饭感知与主动分享），高扰动项维持默认关闭。',
    cautions: Object.freeze([
      '空间说说、群日报与语音仍默认关闭，需在运行中心按需单独开启',
      '群聊始终遵守白名单与频率硬上限',
    ]),
    patch: Object.freeze({
      'features.share': true,
      'features.outerWorld': true,
      'features.qzone': false,
      'features.qzoneCommentReply': false,
      'features.dailyReport': false,
      'features.voice': false,
      'simulation.innerLife.enabled': true,
      'simulation.rice.enabled': true,
      'simulation.lifeButler.enabled': true,
      'simulation.lifeButler.digest.enabled': true,
      'simulation.reminders.enabled': true,
    }),
  }),
]);

export function getOnboardingPreset(presetId) {
  const hit = ONBOARDING_PRESETS.find((item) => item.id === presetId);
  return hit ? JSON.parse(JSON.stringify(hit)) : null;
}

function pkmFailure(code, message) {
  return { ok: false, code, message };
}

function pkmLimit(value, fallback, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

export function probePkmDirectory(dirPath, options = {}) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    return pkmFailure('pkm-path-empty', '请填写本地笔记目录的绝对路径');
  }
  const trimmed = dirPath.trim();
  const raw = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
  if (!raw) {
    return pkmFailure('pkm-path-empty', '请填写本地笔记目录的绝对路径');
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    return pkmFailure('pkm-path-invalid', '目录路径包含非法控制字符或 NUL');
  }
  if (!path.isAbsolute(raw) || UNC_OR_POSIX_NET_RE.test(raw) || raw.split(/[\\/]+/).includes('..')) {
    return pkmFailure('pkm-path-not-absolute', '仅支持本机绝对目录路径，不支持相对路径、网络共享（UNC）或 .. 跳转');
  }
  let rootStat;
  try { rootStat = fs.lstatSync(raw); } catch {
    return pkmFailure('pkm-dir-missing', '目录不存在或无法访问（试检未回显路径）');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return pkmFailure('pkm-dir-symlink-or-file', '该路径是符号链接或不是目录，请填写真实的普通目录');
  }
  const rootName = path.basename(path.resolve(raw));
  if (rootName.startsWith('.') || PKM_BLOCKED_ROOT_NAMES.has(rootName.toLowerCase())) {
    return pkmFailure('pkm-dir-blocked', '该目录属于敏感或隐藏目录，已禁止试检');
  }
  const limits = {
    maxDepth: pkmLimit(options?.maxDepth, PKM_MAX_DEPTH, 0, 12),
    maxEntries: pkmLimit(options?.maxEntries, PKM_MAX_ENTRIES, 1, 20000),
    maxSampleNames: pkmLimit(options?.maxSampleNames, PKM_MAX_SAMPLE_NAMES, 0, 32),
  };
  const stats = { eligibleFiles: 0, skippedSensitive: 0, skippedSymlinks: 0, truncated: false, sampleNames: [] };
  let inspected = 0;
  const queue = [{ dir: path.resolve(raw), depth: 0, rel: '' }];
  while (queue.length && !stats.truncated) {
    const { dir, depth, rel } = queue.shift();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (inspected >= limits.maxEntries) { stats.truncated = true; break; }
      inspected += 1;
      const name = String(entry.name);
      const relName = rel ? `${rel}/${name}` : name;
      if (name.startsWith('.')) { stats.skippedSensitive += 1; continue; }
      const full = path.join(dir, name);
      let entryStat;
      try { entryStat = fs.lstatSync(full); } catch { continue; }
      if (entryStat.isSymbolicLink()) { stats.skippedSymlinks += 1; continue; }
      if (entryStat.isDirectory()) {
        if (PKM_SKIP_DIRS.has(name.toLowerCase())) { stats.skippedSensitive += 1; continue; }
        if (depth >= limits.maxDepth) { stats.truncated = true; continue; }
        queue.push({ dir: full, depth: depth + 1, rel: relName });
        continue;
      }
      if (!entryStat.isFile()) continue;
      const ext = path.extname(name).toLowerCase();
      if (PKM_SKIP_EXTS.has(ext)) { stats.skippedSensitive += 1; continue; }
      if (!PKM_INDEXABLE_EXTS.has(ext)) continue;
      if (entryStat.size > PKM_MAX_FILE_BYTES) continue;
      try { fs.accessSync(full, fs.constants.R_OK); } catch { continue; }
      stats.eligibleFiles += 1;
      if (stats.sampleNames.length < limits.maxSampleNames) stats.sampleNames.push(relName);
    }
  }
  return { ok: true, code: 'ok', message: '目录安全可读（试检未修改任何文件）', stats };
}

function calendarFailure(code, message) {
  return { ok: false, code, message };
}

function isPrivateCalendarHost(hostname) {
  let host = String(hostname || '').toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zone = host.indexOf('%');
  if (zone !== -1) host = host.slice(0, zone);
  host = host.replace(/\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  const family = net.isIP(host);
  if (family === 4) {
    const [a, b, c] = host.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT RFC 6598
    if (a === 169 && b === 254) return true; // link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // multicast & reserved & broadcast
    return false;
  }
  if (family === 6) {
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('ff')) return true;
    const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
    if (dotted) return isPrivateCalendarHost(dotted[1]);
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return isPrivateCalendarHost([(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join('.'));
    }
    return false;
  }
  return false;
}

export function probeCalendarSource(input = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const kind = source.kind === undefined || source.kind === null || source.kind === '' ? 'ics' : String(source.kind);
  if (kind !== 'ics' && kind !== 'caldav') {
    return calendarFailure('calendar-kind-invalid', '日历源类型仅支持 ics 或 caldav');
  }
  const raw = typeof source.url === 'string' ? source.url.trim() : '';
  let parsed;
  try { parsed = new URL(raw); } catch {
    return calendarFailure('calendar-url-invalid', '请填写合法的 https:// 日历地址（试检未发起外网连接）');
  }
  if (parsed.protocol !== 'https:') {
    return calendarFailure('calendar-url-invalid', '仅支持 https:// 日历地址，拒绝明文 http 及其他协议');
  }
  if (parsed.username || parsed.password) {
    return calendarFailure('calendar-url-credentials', '日历地址不能内嵌账号或密码，凭据请单独保管');
  }
  if (isPrivateCalendarHost(parsed.hostname)) {
    return calendarFailure('calendar-url-private-host', '日历地址不能指向本机、内网或链路本地主机');
  }
  // 只返回 hostname，绝不回显 query 参数，避免泄露 ICS secret token。
  return {
    ok: true,
    code: 'ok',
    kind,
    host: parsed.hostname,
    message: '地址格式与 HTTPS/私网边界校验通过（试检未发起外网连接）',
  };
}

export function probeMailRule(input = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const rawList = source.allowedRecipients;
  let entries = [];
  if (Array.isArray(rawList)) {
    entries = rawList.map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim())).filter(Boolean);
  } else if (typeof rawList === 'string') {
    entries = rawList.split(/[,\n]/).map((item) => item.trim()).filter(Boolean);
  }
  if (!entries.length) {
    return { ok: false, code: 'mail-allowlist-empty', message: '收件白名单不能为空；留空时邮件发送保持关闭' };
  }
  let exactCount = 0;
  let domainCount = 0;
  for (const entry of entries) {
    if (/[\r\n*]/.test(entry)) {
      return { ok: false, code: 'mail-recipient-invalid', message: '收件白名单包含非法条目：不允许换行或 * 通配' };
    }
    if (MAIL_EXACT_RE.test(entry)) { exactCount += 1; continue; }
    if (MAIL_DOMAIN_RE.test(entry)) { domainCount += 1; continue; }
    return { ok: false, code: 'mail-recipient-invalid', message: '收件白名单包含非法条目：仅支持标准邮箱或 @domain 域名通配' };
  }
  const rawLimit = source.dailyLimit === undefined || source.dailyLimit === null || source.dailyLimit === ''
    ? 10
    : source.dailyLimit;
  const dailyLimit = typeof rawLimit === 'number'
    ? rawLimit
    : (typeof rawLimit === 'string' && /^\d+$/.test(rawLimit.trim()) ? Number(rawLimit.trim()) : NaN);
  if (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 50) {
    return { ok: false, code: 'mail-limit-invalid', message: '每日发送上限必须是 1–50 的整数' };
  }
  return {
    ok: true,
    code: 'ok',
    normalizedCount: entries.length,
    exactCount,
    domainCount,
    dailyLimit,
    message: `收件白名单规则校验通过：精确邮箱 ${exactCount} 个、域名通配 ${domainCount} 个，每日上限 ${dailyLimit} 封（试检不发送邮件、不回显地址）`,
  };
}

export function buildOnboardingSummary({ cfg = {}, status = {}, activePreset = '' } = {}) {
  const dshReady = Boolean(status?.dshReady);
  const snowlumaConnected = Boolean(status?.snowluma?.connected);
  const storageEnabled = cfg?.storage?.enabled !== false;
  const pkmCfg = cfg?.pkm && typeof cfg.pkm === 'object' ? cfg.pkm : {};
  const pkmAllowCount = Array.isArray(pkmCfg.allowlist) ? pkmCfg.allowlist.filter(item => typeof item === 'string' && item.trim()).length : 0;
  const pkmOn = pkmCfg.enabled === true && pkmAllowCount > 0;
  const calWriteCfg = cfg?.calendarWrite && typeof cfg.calendarWrite === 'object' ? cfg.calendarWrite : {};
  const calOn = calWriteCfg.enabled === true;
  const mailSendCfg = cfg?.mailSend && typeof cfg.mailSend === 'object' ? cfg.mailSend : {};
  const mailAllowCount = Array.isArray(mailSendCfg.allowedRecipients) ? mailSendCfg.allowedRecipients.filter(item => typeof item === 'string' && item.trim()).length : 0;
  const mailOn = mailSendCfg.enabled === true && mailAllowCount > 0;
  return {
    dshReady,
    snowlumaConnected,
    storageEnabled,
    mode: String(status?.mode || 'unknown'),
    activePreset: activePreset || null,
    checks: [
      { id: 'dsh', label: 'DSH 思考引擎', level: dshReady ? 'ok' : 'warn', detail: dshReady ? '已就绪' : '未连接，请确认 DSH 已启动' },
      { id: 'storage', label: '本地 SQLite 存储', level: storageEnabled ? 'ok' : 'warn', detail: storageEnabled ? '已启用（本地 WAL）' : '未启用' },
      { id: 'qq', label: 'QQ 渠道（SnowLuma）', level: snowlumaConnected ? 'ok' : 'info', detail: snowlumaConnected ? '已连接' : '未连接（仅用桌面端可忽略）' },
      { id: 'pkm', label: '本地知识库（PKM）', level: pkmOn ? 'ok' : 'info', detail: pkmOn ? `已启用（白名单 ${pkmAllowCount} 个目录）` : '默认关闭 · 可通过向导第 2 步试检目录' },
      { id: 'calendar', label: '日历写入（CalDAV）', level: calOn ? 'ok' : 'info', detail: calOn ? '已启用（仍需预览确认卡片）' : '默认关闭 · 需显式开启并确认卡片' },
      { id: 'mail', label: '邮件审批发件', level: mailOn ? 'ok' : 'info', detail: mailOn ? `已启用（白名单 ${mailAllowCount} 项）` : '默认关闭 · 需配置收件白名单后启用' },
    ],
  };
}

// ── 阶段 1 增强：首次启动 3 步引导 + 本地模型自动探测 + 免 QQ 30 秒真实价值 ──
const ONBOARDING_STATE_NAME = 'onboarding-state.json';
const CURATED_INTEREST_TERMS = [
  'LLM', 'Agent', 'Agentic Workflow', 'RAG', 'RLHF', 'VLM', 'Diffusion',
  'Chiplet', 'AI for EDA', 'EDA', 'RTL Generation', 'Macro Placement', 'FPGA',
  'ASIC', 'RISC-V', 'Compiler', 'CUDA', 'Inference', 'Quantization', 'System',
  'Database', 'Distributed Systems', 'Robotics', 'Computer Vision', 'NLP',
  'Security', 'Privacy', 'Bioinformatics', 'Transformer', 'Multimodal',
];
const DEFAULT_PREVIEW_PAPERS = Object.freeze([
  {
    title: 'Sample Preview: Efficient Local Agent Workflows for Personal Assistants',
    topic: 'Agent',
    summary: '离线预览示例：展示如何用确定性规则与本地记忆层降低日常助手 Token 消耗。',
    tldr: '离线预览示例：展示如何用确定性规则与本地记忆层降低日常助手 Token 消耗。',
    url: 'https://arxiv.org/abs/2501.00001',
    preview: true,
  },
  {
    title: 'Sample Preview: Structured Memory Consolidation with User Approval Gates',
    topic: 'LLM',
    summary: '离线预览示例：展示四阶段记忆整理与人工确认闸门如何防止误删长期偏好。',
    tldr: '离线预览示例：展示四阶段记忆整理与人工确认闸门如何防止误删长期偏好。',
    url: 'https://arxiv.org/abs/2501.00002',
    preview: true,
  },
]);
const DEFAULT_PREVIEW_REPOS = Object.freeze([
  { name: 'owner/sample-agent-kit', stars: 1200, description: '离线预览示例仓库（连网或填写 GitHub 用户名后将替换为真实公开动态）。', url: 'https://github.com/owner/sample-agent-kit', preview: true },
]);

export function readOnboardingState(stateDir) {
  const fallback = { completed: false, dismissed: false, previewMode: false, updatedAt: 0 };
  if (!stateDir) return fallback;
  try {
    const file = path.join(stateDir, ONBOARDING_STATE_NAME);
    if (!fs.existsSync(file)) return fallback;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback;
    return {
      completed: raw.completed === true,
      dismissed: raw.dismissed === true,
      previewMode: raw.previewMode === true,
      updatedAt: Number(raw.updatedAt) || 0,
    };
  } catch {
    return fallback;
  }
}

export function writeOnboardingState(stateDir, patch = {}) {
  if (!stateDir) throw new Error('stateDir 不能为空');
  fs.mkdirSync(stateDir, { recursive: true });
  const prev = readOnboardingState(stateDir);
  const next = {
    completed: patch.completed !== undefined ? patch.completed === true : prev.completed,
    dismissed: patch.dismissed !== undefined ? patch.dismissed === true : prev.dismissed,
    previewMode: patch.previewMode !== undefined ? patch.previewMode === true : prev.previewMode,
    updatedAt: Date.now(),
  };
  const file = path.join(stateDir, ONBOARDING_STATE_NAME);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  return next;
}

export function isAlreadyConfigured({ cfg = {}, status = {}, detected = null } = {}) {
  if (Boolean(status?.dshReady)) return true;
  if (Boolean(status?.snowluma?.connected)) return true;
  if (Boolean(cfg?.dsh?.baseUrl || cfg?.dsh?.apiKey || cfg?.dsh?.authToken || cfg?.dsh?.model)) return true;
  if (Boolean(cfg?.ownerQQ || cfg?.owner?.qq)) return true;
  if (cfg?.pkm?.enabled === true) return true;
  if (Array.isArray(cfg?.providers) && cfg.providers.some((p) => p && (p.baseUrl || p.apiKeyEnv))) return true;
  if (Boolean(detected?.hasReadyLlm)) return true;
  const life = cfg?.simulation?.lifeButler || {};
  const modules = life?.modules || {};
  if (Object.values(modules).some((m) => m && m.enabled === true)) return true;
  if (Boolean(life?.adapters?.['calendar-ics']?.url)) return true;
  if (Array.isArray(modules.github?.repos) && modules.github.repos.length > 0) return true;
  if (cfg?.calendarWrite?.enabled === true || cfg?.mailSend?.enabled === true) return true;
  return false;
}

async function assertPublicDns(hostname) {
  const clean = String(hostname || '').replace(/^\[|\]$/g, '');
  if (!clean) throw new Error('dns-empty');
  if (net.isIP(clean)) {
    if (isPrivateCalendarHost(clean)) throw new Error('dns-private-ip');
    return;
  }
  const records = await dns.promises.lookup(clean, { all: true, verbatim: true });
  if (!Array.isArray(records) || records.length === 0) throw new Error('dns-empty');
  for (const r of records) {
    if (isPrivateCalendarHost(r?.address)) throw new Error('dns-private-ip');
  }
}

async function readResponseTextCapped(res, maxBytes) {
  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new Error('response-too-large');
        }
        chunks.push(buf);
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('response-too-large');
  return text;
}

export function sanitizePublicHttpsUrl(raw) {
  let parsed;
  try { parsed = new URL(String(raw || '').trim()); } catch {
    return { ok: false, code: 'url-invalid', error: '请填写合法的 https:// 公网主页地址' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, code: 'url-scheme-blocked', error: '仅允许 https:// 公网地址' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'url-credentials-blocked', error: '地址不能包含用户名或密码' };
  }
  if (isPrivateCalendarHost(parsed.hostname)) {
    return { ok: false, code: 'url-private-host', error: '禁止访问本机回环、内网或链路本地地址' };
  }
  return { ok: true, url: parsed.toString(), host: parsed.hostname.toLowerCase() };
}

export function extractInterestsFromHtml(html, maxKeywords = 12) {
  const source = String(html || '');
  if (!source) return [];
  const metaMatches = [...source.matchAll(/<meta[^>]+name=["']keywords["'][^>]+content=["']([^"']{1,400})["']/gi)];
  const stripped = source
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ');
  const found = [];
  const seen = new Set();
  const push = (term) => {
    const clean = String(term || '').trim().slice(0, 40);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push(clean);
  };
  for (const m of metaMatches) {
    for (const part of String(m[1]).split(/[,;，；]/)) push(part);
  }
  const lower = stripped.toLowerCase();
  for (const term of CURATED_INTEREST_TERMS) {
    const needle = term.toLowerCase();
    if (lower.includes(needle)) push(term);
  }
  return found.slice(0, Math.max(1, Math.min(20, Number(maxKeywords) || 12)));
}

export async function detectLocalModels({
  cfg = {},
  fetchImpl = globalThis.fetch,
  timeoutMs = 1500,
  ollamaBaseUrl = 'http://127.0.0.1:11434',
} = {}) {
  const safeOllama = (() => {
    try {
      const u = new URL(String(ollamaBaseUrl || 'http://127.0.0.1:11434'));
      const h = u.hostname.toLowerCase();
      if (u.protocol !== 'http:' || (h !== '127.0.0.1' && h !== 'localhost' && h !== '[::1]' && h !== '::1')) {
        return 'http://127.0.0.1:11434';
      }
      return u.origin;
    } catch {
      return 'http://127.0.0.1:11434';
    }
  })();

  const ollama = { reachable: false, baseUrl: safeOllama, models: [] };
  if (typeof fetchImpl === 'function') {
    try {
      const res = await fetchImpl(`${safeOllama}/api/tags`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(Math.max(300, Math.min(5000, Number(timeoutMs) || 1500))),
      });
      if (res.ok) {
        const data = JSON.parse(await res.text());
        const list = Array.isArray(data?.models) ? data.models : [];
        ollama.reachable = true;
        ollama.models = list
          .map((m) => String(m?.name || m?.model || '').trim())
          .filter(Boolean)
          .slice(0, 32);
      }
    } catch { /* Ollama 未运行属于正常状态 */ }
  }

  // 全部脱敏：绝不回传 apiKey / token / header 值
  const providers = [];
  if (cfg?.dsh?.provider || cfg?.dsh?.model) {
    providers.push({
      id: String(cfg.dsh.provider || 'dsh'),
      kind: 'dsh',
      model: String(cfg.dsh.model || ''),
      local: false,
      configured: Boolean(cfg.dsh.baseUrl || cfg.dsh.authToken || cfg.dsh.model),
    });
  }
  for (const p of Array.isArray(cfg?.providers) ? cfg.providers : []) {
    if (!p || typeof p !== 'object') continue;
    let host = '';
    try { if (p.baseUrl) host = new URL(String(p.baseUrl)).hostname; } catch { host = ''; }
    providers.push({
      id: String(p.id || 'provider'),
      kind: String(p.kind || 'openai-compat'),
      host,
      local: p.kind === 'ollama' || p.local === true || host === '127.0.0.1' || host === 'localhost',
      modelsCount: Array.isArray(p.models) ? p.models.length : 0,
      configured: Boolean(p.baseUrl || p.apiKeyEnv),
    });
  }

  const hasReadyLlm = (ollama.reachable && ollama.models.length > 0) || providers.some((p) => p.configured);
  return {
    ok: true,
    ollama,
    providers,
    hasReadyLlm,
    previewModeAvailable: true,
  };
}

export async function buildQuickValuePreview({
  homepageUrl = '',
  interests = [],
  githubOwner = '',
  mode = 'preview',
  fetchImpl = globalThis.fetch,
} = {}) {
  const effectiveMode = mode === 'live' ? 'live' : 'preview';
  const merged = [];
  const seen = new Set();
  const addInterest = (x) => {
    const clean = String(x || '').trim().slice(0, 60);
    if (!clean) return;
    const k = clean.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    merged.push(clean);
  };
  const extractedKeywords = [];
  let homepageStatus = 'skipped';

  if (homepageUrl && String(homepageUrl).trim()) {
    const urlCheck = sanitizePublicHttpsUrl(homepageUrl);
    if (!urlCheck.ok) {
      return { ok: false, code: urlCheck.code, error: urlCheck.error };
    }
    if (effectiveMode === 'live' && typeof fetchImpl === 'function') {
      try {
        if (fetchImpl === globalThis.fetch) await assertPublicDns(urlCheck.host);
        const res = await fetchImpl(urlCheck.url, {
          method: 'GET',
          headers: { accept: 'text/html,text/plain' },
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const html = await readResponseTextCapped(res, 256 * 1024);
          for (const kw of extractInterestsFromHtml(html, 10)) {
            extractedKeywords.push(kw);
            addInterest(kw);
          }
          homepageStatus = 'extracted';
        } else {
          homepageStatus = `http-${res.status}`;
        }
      } catch (err) {
        homepageStatus = err?.message === 'dns-private-ip' ? 'blocked-dns' : (err?.message === 'response-too-large' ? 'too-large' : 'unreachable');
      }
    } else {
      homepageStatus = 'preview-skipped';
    }
  }

  for (const item of Array.isArray(interests) ? interests : []) addInterest(item);
  const finalKeywords = merged.slice(0, 20);
  const queryTopics = finalKeywords.length ? finalKeywords : ['LLM', 'Agent'];

  let papers = [];
  let paperSource = 'preview';
  if (effectiveMode === 'live' && typeof fetchImpl === 'function') {
    try {
      const q = queryTopics.slice(0, 3).map((t) => `all:"${encodeURIComponent(t)}"`).join('+OR+');
      const arxivUrl = `https://export.arxiv.org/api/query?search_query=${q}&sortBy=submittedDate&sortOrder=descending&max_results=3`;
      const res = await fetchImpl(arxivUrl, {
        method: 'GET',
        headers: { accept: 'application/atom+xml,text/xml' },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const xml = await readResponseTextCapped(res, 512 * 1024);
        const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gi)].slice(0, 3);
        papers = entries.map((e) => {
          const title = (/<title>([\s\S]*?)<\/title>/i.exec(e[1])?.[1] || '').replace(/\s+/g, ' ').trim();
          const summaryRaw = (/<summary>([\s\S]*?)<\/summary>/i.exec(e[1])?.[1] || '').replace(/\s+/g, ' ').trim();
          const summary = summaryRaw.slice(0, 140);
          const id = (/<id>([\s\S]*?)<\/id>/i.exec(e[1])?.[1] || '').trim();
          return title ? {
            title: title.slice(0, 140),
            topic: queryTopics[0],
            summary,
            tldr: summary,
            url: id.startsWith('http://arxiv.org/') ? id.replace('http://', 'https://') : id,
            preview: false,
          } : null;
        }).filter(Boolean);
        if (papers.length) paperSource = 'arxiv-live';
      }
    } catch { /* fallback below */ }
  }
  if (!papers.length) {
    papers = DEFAULT_PREVIEW_PAPERS.map((p, idx) => ({
      ...p,
      topic: queryTopics[idx % queryTopics.length] || p.topic,
    }));
  }

  let repos = [];
  let repoSource = 'preview';
  const cleanOwner = String(githubOwner || '').trim();
  if (cleanOwner && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(cleanOwner)) {
    return { ok: false, code: 'github-owner-invalid', error: 'GitHub 用户名格式无效' };
  }
  if (effectiveMode === 'live' && cleanOwner && typeof fetchImpl === 'function') {
    try {
      const ghUrl = `https://api.github.com/users/${encodeURIComponent(cleanOwner)}/repos?sort=pushed&per_page=3`;
      const res = await fetchImpl(ghUrl, {
        method: 'GET',
        headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const list = JSON.parse(await readResponseTextCapped(res, 256 * 1024));
        if (Array.isArray(list)) {
          repos = list.slice(0, 3).map((r) => ({
            name: String(r?.full_name || ''),
            stars: Number(r?.stargazers_count) || 0,
            description: String(r?.description || '').slice(0, 120),
            url: String(r?.html_url || ''),
            preview: false,
          })).filter((r) => r.name);
          if (repos.length) repoSource = 'github-live';
        }
      }
    } catch { /* fallback below */ }
  }
  if (!repos.length) repos = [...DEFAULT_PREVIEW_REPOS];

  return {
    ok: true,
    mode: effectiveMode,
    homepageStatus,
    extractedKeywords,
    keywords: finalKeywords,
    paperSource,
    papers,
    repoSource,
    repos,
    note: paperSource === 'preview'
      ? '已生成免 QQ 离线速递预览（可随时填入主页/兴趣并切换 live 模式实时抓取）。'
      : '已免 QQ 实时抓取最新研究速递。',
  };
}
