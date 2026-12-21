// V2.5 开箱向导内核：3 套场景预设 + 数据源只读试检 + 运行自检摘要。
// 全部为纯函数 / 同步只读检测：不发起网络请求、不写入任何文件、不回显物理路径、URL 凭据或完整邮箱。
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';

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
    const [a, b] = host.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  if (family === 6) {
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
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
