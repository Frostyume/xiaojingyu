// 发布前隐私与敏感信息扫描（**离线、只读、不联网**）。
//
// 为什么需要它：这个项目在一台真实机器上跑过，工作树里散落着真实 QQ 号、群号、本机绝对路径、
// 令牌、以及个人化的人格卡内容。任何一次"忘了 gitignore 就直接推"都会把这些永久写进公开仓库历史
// ——而 Git 历史里的东西删提交是删不掉的（还会被 fork 保留）。
//
// 检查工作树文件。退出码 1 表示命中，2 表示检查未完成。发布还需运行 release:check。
//
// 用法：
//   node tools/privacy-scan.mjs                # 扫描当前工作树（推荐：提交前/发布前）
//   node tools/privacy-scan.mjs --tracked-only # 只扫 git 已跟踪文件
//   node tools/privacy-scan.mjs --json         # 机读输出
//
// 规则来源：`tools/privacy-rules.json`（可自己加；里面的值是**你机器上的真实标识**，不入库）。

import fs from 'node:fs';
import path from 'node:path';
import { gitRecords, otherFiles, regularFile, isLink, forbiddenPath } from './release-files.mjs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// 默认规则：即使没有 privacy-rules.json 也能挡住最常见的一类泄漏。
const DEFAULT_RULES = {
  comment: '默认规则。请把 privacy-rules.json 加进 .gitignore（它含你的真实 QQ 号/路径），本文件是脱敏模板。',
  deny: [
    { name: '本机绝对路径（Windows 用户目录）', pattern: '[A-Za-z]:\\\\Users\\\\[^\\\\\\s"\'`]{2,}', flags: 'i' },
    // 字符类里额外排除 `/*?()[]{}^$+=`：这些是正则字面量的符号。实测误报来自
    // `file:\/\/`（e:\ + // + \）与 `I:\s*(…)\s`（s* 后接 \s），它们不是路径；
    // 真实盘符路径不会在盘符后紧跟 `/`、`*` 或括号，排除后不影响检出。
    { name: '本机绝对路径（非系统盘的顶层目录）', pattern: '(?<![A-Za-z0-9])(?!C:)[A-Za-z]:\\\\[^\\\\\\s"\'`|<>/*?()\\[\\]{}^$+=]{2,}\\\\', flags: 'i' },
    // 边界收紧：QQ/群号是**独立数字**。前后紧贴字母/数字/下划线/点/连字符时
    // （版本号、日期、IP、小数、长 ID 片段）一律不算。
    // 注意**不能**把 `:` 也算进边界：最常见的泄漏形态正是 `group:123456789` /
    // `"ownerQQ":123456789`，排除冒号会让这类命中全部漏掉（实测踩过）。
    { name: 'QQ 号/群号（9-10 位连续数字）', pattern: '(?<![0-9A-Za-z_.-])[1-9][0-9]{8,9}(?![0-9A-Za-z_.-])', flags: '',
      // 这些值是项目里**固定**的占位符/上界常量，不是任何人的号：
      //   123456789（表单/测试占位）、104857600（100 MiB 字节上限）、100000000 / 1000000000（每日 token 上限）、
      //   2147483647（32 位有符号上限）。按**值**豁免，而不是按文件——
      //   这样同一个文件里新出现的真实 QQ 号照样会被报出来。
      placeholderValues: ['123456789', '104857600', '100000000', '1000000000', '2147483647', '2147483645', '2166136261', '4294967296'] },
    // Qoder/控制台会话 ID 也是 uuid 形态；真实会话 ID 会泄露工作区与主控身份（2026-10-30 实测漏过一处）。
    { name: '会话 ID（UUID）', pattern: '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', flags: 'i',
      placeholderValues: ['11111111-2222-3333-4444-555555555555', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'] },
    // 真实凭据是**高熵**的；`dea3ce8c408a...` 这种 40 位全 hex 是 git commit SHA，
    // 报它属于纯粹的噪音（会让整个扫描被无视）。所以只报"含非 hex 字符的长串"。
    { name: '疑似令牌/密钥（高熵串）', pattern: '(?<![0-9a-zA-Z])[0-9a-zA-Z_-]{32,}(?![0-9a-zA-Z])', flags: '', requireNonHex: true },
    // 凭据赋值：**空值/占位符不算**（`accessToken: ''` 是模板常态，报它只会制造噪音）。
    { name: '疑似凭据赋值（有实际值）', pattern: '(?:access[_-]?token|api[_-]?key|password|passwd|secret)["\']?\\s*[:=]\\s*["\']?[A-Za-z0-9_\\-./+=]{12,}', flags: 'i' },
    { name: '私钥头', pattern: '-----BEGIN [A-Z ]*PRIVATE KEY-----', flags: '' },
    { name: '带凭据的 URL', pattern: 'https?://[^/\\s:@]+:[^/\\s:@]+@', flags: 'i' },
  ],
  // 这些文件本来就不该进公开仓库；出现即失败（无论内容）。
  denyFiles: ['config.json', 'state/', 'audio/', '*.log', '*.bak', '*.bak-*', 'personas/*.md.bak*'],
  // Only these two files embed the detection patterns and examples themselves.
  allowPaths: ['tools/privacy-scan.mjs', 'docs/guides/PRIVACY.md'],
  // 「文件 + 规则名」粒度的误报白名单（比 allowPaths 细一级）。
  // 用途：文件本身必须被扫描，只有某条规则在它身上必然误报时才豁免。
  allowRulePaths: {
    // Embedded PNG fixture and runtime discovery lookup (disc.wsToken).
    'tests/bridge-harness.mjs': ['疑似令牌/密钥（高熵串）'],
    'tools/probes/snowluma-heartbeat.mjs': ['疑似凭据赋值（有实际值）'],
    // 扫描器/审计器的测试夹具：命中的就是「本应被拦下的样例值」本身，只豁免对应规则。
    // 文件里若出现真实 QQ 号，QQ 规则仍会报——这正是从"整文件放行"收紧到这里的意义。
    'tests/audit-security.test.mjs': ['本机绝对路径（Windows 用户目录）', '疑似凭据赋值（有实际值）', '带凭据的 URL'],
    'tests/dsh-auth.test.mjs': ['疑似凭据赋值（有实际值）'],
    'tests/media-search.test.mjs': ['疑似凭据赋值（有实际值）'],
    'tests/stage3.test.mjs': ['带凭据的 URL'],
    // 知乎文章 id 恰好 9 位，不是 QQ 号。
    'tests/ai-tips.test.mjs': ['QQ 号/群号（9-10 位连续数字）'],
    // 下面两处命中都是**运行时从配置/凭据文件读取赋值**与注释里的示例路径，源码里没有字面量；
    // 高熵串规则没有豁免，真写死一个令牌仍会被报。
    'app/whale.js': ['本机绝对路径（非系统盘的顶层目录）', '疑似凭据赋值（有实际值）'],
    'channels/dsh/client.js': ['疑似凭据赋值（有实际值）'],
    // Property forwarding (password: opts.password) with no literal credential.
    'runtime/kernel/calendar-write.js': ['疑似凭据赋值（有实际值）'],
    'services/social/life/adapters/calendar-caldav/index.js': ['疑似凭据赋值（有实际值）'],
    // Minimal 1x1 transparent PNG data-URL test fixtures & synthetic redaction/SSRF/injection vectors.
    'tests/doctor.test.mjs': ['QQ 号/群号（9-10 位连续数字）'],
    'tests/agent-panel.test.mjs': ['疑似令牌/密钥（高熵串）'],
    'tests/desk-archive.test.mjs': ['私钥头', '带凭据的 URL'],
    'tests/desk-file.test.mjs': ['疑似令牌/密钥（高熵串）', '带凭据的 URL'],
    'tests/desktop-attachment.test.mjs': ['疑似凭据赋值（有实际值）', '带凭据的 URL'],
    'tests/desktop-dialog.test.mjs': ['带凭据的 URL'],
    'tests/desktop-resume.test.mjs': ['带凭据的 URL'],
    'tests/dialog-sync.test.mjs': ['疑似凭据赋值（有实际值）', '带凭据的 URL'],
    'tests/whale-tools.test.mjs': ['带凭据的 URL'],
    'tests/calendar-write.test.mjs': ['QQ 号/群号（9-10 位连续数字）', '带凭据的 URL'],
    'tests/workspace-center-insights-b.test.mjs': ['疑似令牌/密钥（高熵串）'],
    'tests/workspace-center-live.test.mjs': ['疑似令牌/密钥（高熵串）'],
  },
};

function loadRules(root, io) {
  const file = 'tools/privacy-rules.json';
  let abs;
  try { abs = regularFile(root, file, io); }
  catch (err) {
    if (err.code === 'ENOENT') return { ...DEFAULT_RULES, fromFile: false };
    throw err;
  }
  const raw = JSON.parse(io.readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid-rules');
  for (const key of ['deny', 'denyFiles', 'allowPaths']) {
    if (key in raw && !Array.isArray(raw[key])) throw new Error('invalid-rules');
  }
  if ('allowRulePaths' in raw && (!raw.allowRulePaths || typeof raw.allowRulePaths !== 'object'
    || Array.isArray(raw.allowRulePaths) || Object.values(raw.allowRulePaths).some(v => !Array.isArray(v)))) {
    throw new Error('invalid-rules');
  }
  return {
    deny: [...(raw.deny ?? []), ...DEFAULT_RULES.deny],
    denyFiles: [...(raw.denyFiles ?? []), ...DEFAULT_RULES.denyFiles],
    allowPaths: [...(raw.allowPaths ?? []), ...DEFAULT_RULES.allowPaths],
    allowRulePaths: { ...DEFAULT_RULES.allowRulePaths, ...(raw.allowRulePaths ?? {}) },
    fromFile: true,
  };
}

function listFiles(root, trackedOnly, spawn, io, expected) {
  let tracked;
  try { tracked = gitRecords(root, ['ls-files'], spawn); }
  catch (err) {
    const denied = err.code === 'ERR_ACCESS_DENIED' && err.permission === 'ChildProcess';
    const archive = err.message === 'git-failed' && !io.existsSync(path.join(root, '.git'));
    if (!denied && !archive) throw err;
  }
  if (tracked) {
    if (expected && (expected.size !== tracked.length || new Set(tracked).size !== tracked.length
      || tracked.some(name => !expected.has(name)))) throw new Error('different-index');
    const others = trackedOnly ? [] : gitRecords(root, otherFiles, spawn);
    if (!others) throw new Error('incomplete-list');
    return { files: [...new Set([...tracked, ...others])], via: 'git ls-files' };
  }
  if (trackedOnly || expected) throw new Error('git-required');

  // Offline archives can still get a best-effort check. Never use it for a release.
  const ignores = readGitignorePatterns(root, io);
  const out = [];
  const seen = new Set();
  const walk = (dir, rel, depth) => {
    const real = io.realpathSync(dir);
    if (depth > 24 || seen.has(real)) throw new Error('unsafe-tree');
    seen.add(real);
    for (const e of io.readdirSync(dir, { withFileTypes: true })) {
      const name = rel ? rel + '/' + e.name : e.name;
      if (SKIP_DIRS.has(e.name) || SKIP_DIRS.has(name)) continue;
      if (ignores.some(re => re.test(name))) continue;
      const abs = path.join(dir, e.name);
      const st = io.lstatSync(abs);
      if (isLink(st)) throw new Error('unsafe-link');
      if (st.isDirectory()) walk(abs, name, depth + 1);
      else if (st.isFile() && st.size <= 8 * 1024 * 1024) out.push(name);
      else throw new Error('unsupported-file');
    }
  };
  walk(root, '', 0);
  return { files: out, via: '目录遍历（近似应用 .gitignore，仅供本地预检）' };
}

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.npm-cache', '.cache', 'dist', 'build', 'coverage',
  'state', 'audio', 'assets/vendor',
]);

/** 把 .gitignore 里"简单形态"的规则转成正则（够用即可：目录名、文件名、*.ext、/path）。 */
function readGitignorePatterns(root, io) {
  let text;
  try { text = io.readFileSync(regularFile(root, '.gitignore', io), 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  const out = [];
  for (let line of text.split('\n')) {
    line = line.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const p = line.replace(/^\//, '').replace(/\/$/, '');
    if (!p) continue;
    // 关键点：`*.log` 这类"只有 basename 通配"的规则要匹配**任意目录下**的同名文件，
    // 而不是拼成 `^*\.log`（那是个非法正则）。含 `/` 的规则按路径前缀匹配。
    const body = globToRe(p).source.slice(1, -1);
    out.push(new RegExp((p.includes('/') || line.startsWith('/') ? '^' : '(?:^|/)') + body + '(?:/|$)'));
  }
  return out;
}

const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.webm', '.wav', '.mp3', '.ico', '.zip', '.tgz', '.exe', '.dll', '.node', '.woff', '.woff2', '.ttf', '.zstd']);

function looksBinary(buf) {
  const n = Math.min(buf.length, 4096);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function globToRe(glob) {
  const esc = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '[\\s\\S]*');
  return new RegExp(`^${esc}$`);
}

function readText(name, buf) {
  const bom = buf.length >= 2 ? buf.readUInt16LE(0) : 0;
  const encoding = bom === 0xfeff ? 'utf-16le' : bom === 0xfffe ? 'utf-16be' : 'utf-8';
  const source = /\.(?:[cm]?js|tsx?|jsx|ps1|cmd|bat|py|md|txt|jsonc?|ya?ml|css|html?|ini|toml|xml|svg|sh)$/i.test(name);
  if (!source && encoding === 'utf-8' && looksBinary(buf)) return null;
  const text = new TextDecoder(encoding, { fatal: source }).decode(buf);
  if (source && text.includes('\0')) throw new Error('invalid-text');
  return text;
}

function compileRules(rules) {
  const pathRule = glob => {
    if (typeof glob !== 'string' || !glob) throw new Error('invalid-glob');
    return globToRe(glob.endsWith('/') ? glob + '**' : glob);
  };
  const allow = rules.allowPaths.map(p => {
    // Only explicit directory / stem prefixes get prefix matching. File names match exactly.
    if (p.endsWith('-') && !p.includes('*')) return { test: name => name.startsWith(p) };
    return pathRule(p);
  });
  const deny = rules.deny.map(rule => {
    if (typeof rule.name !== 'string' || !rule.name || typeof rule.pattern !== 'string' || !rule.pattern
      || (rule.placeholderValues != null && !Array.isArray(rule.placeholderValues))) throw new Error('invalid-rule');
    const flags = rule.flags ?? '';
    if (typeof flags !== 'string' || flags.includes('y')) throw new Error('invalid-flags');
    const re = new RegExp(rule.pattern, flags.includes('g') ? flags : flags + 'g');
    return { rule, re };
  });
  return { deny, allow, forbidden: rules.denyFiles.map(pathRule) };
}

// This template is copied to live installs. Neither a short value nor a
// hex-only token should pass because it looks harmless to generic text rules.
const personalFields = new Set([
  'ownerQQ', 'sessionCwd', 'snowluma.launcherPath', 'snowluma.homeDir',
  'simulation.innerLife.groupShare.target', 'simulation.innerLife.aiTips.target',
]);
const recipientLists = new Set([
  'allow.private', 'allow.groups', 'deny.private', 'deny.groups',
  'allow.privates', 'allow.group', 'deny.privates', 'deny.group',
  'simulation.dailyReport.groups', 'simulation.relationships.excludedGroups',
  'simulation.innerLife.groupShare.targets', 'simulation.moodVoice.targets',
]);

function credentialKey(key) {
  return /^(?:token|authToken|consoleToken|accessToken|svcToken|apiKey|secret|password|passwd|cookie)$/i
    .test(key.replace(/[_-]/g, ''));
}

function exampleRisk(text) {
  const config = JSON.parse(text);
  if (!config || typeof config !== 'object' || Array.isArray(config)) return '示例配置必须是对象';

  // JSON.parse keeps only the last duplicate. Count separators outside JSON
  // strings so an overwritten key (even an escaped parent key) cannot hide data.
  let keys = 0;
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|:/g)) {
    if (token[0] === ':') keys++;
  }
  function visit(obj, parent) {
    for (const [key, value] of Object.entries(obj)) {
      if (!Array.isArray(obj)) keys--;
      const field = parent ? parent + '.' + key : key;
      if (value == null || value === '') continue;
      if (credentialKey(key)) return '示例配置中的凭据应留空';
      if (personalFields.has(field)) return '示例配置中的账号与本机设置应留空';
      const moduleTarget = parent.startsWith('simulation.shareModules.modules.')
        && (key === 'target' || key === 'targets');
      if ((recipientLists.has(field) || moduleTarget) && (!Array.isArray(value) || value.length)) {
        return '示例配置中的名单应为空';
      }
      if (field === 'simulation.groupProfiles'
          && (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length)) {
        return '示例配置中的群资料应为空';
      }
      if (typeof value === 'string') {
        const str = value.trim();
        if (/^(?:(?:[a-z]:)?[\\/]users[\\/]|\/home\/)/i.test(str)) return '示例配置包含用户目录';
        if (/^(?:https?|wss?):\/\//i.test(str)) {
          const url = new URL(str);
          if (url.username || url.password || [...url.searchParams].some(([k, v]) => v && credentialKey(k))) {
            return '示例配置中的网址包含凭据';
          }
        }
      } else if (typeof value === 'object') {
        const risk = visit(value, field);
        if (risk) return risk;
      }
    }
  }
  return visit(config, '') || (keys ? '示例配置存在重复字段' : null);
}

function matchRules(text, name, rules, compiled, result) {
  for (const { rule, re } of compiled.deny) {
    if (Object.hasOwn(rules.allowRulePaths, name) && rules.allowRulePaths[name].includes(rule.name)) continue;
    // npm SRI digests are intentionally high entropy. Keep all other lockfile fields in scope.
    const content = name === 'package-lock.json' && rule.requireNonHex
      ? text.replace(/^[ \t]*"integrity":[ \t]*"sha(?:1|256|384|512)-[A-Za-z0-9+/]+={0,2}",?[ \t]*$/gm, '')
      : text;
    re.lastIndex = 0;
    const started = Date.now();
    let hits = 0;
    let attempts = 0;
    while (hits < 3) {
      const m = re.exec(content);
      if (Date.now() - started >= 3000 || (m && ++attempts > 5000)) throw new Error('rule-budget');
      if (!m) break;
      if (!m[0].length) throw new Error('empty-match');
      if (isNoise(m[0], rule)) continue;
      hits++;
      const line = content.slice(0, m.index).split('\n').length;
      result.findings.push({ kind: 'content', rule: rule.name, file: name, line, masked: '***' });
    }
  }
}

export function scanWorkspace(root, { trackedOnly = false, spawn, io = fs, localRules = true, expected } = {}) {
  const result = {
    rulesFromFile: false, source: null, candidates: 0, scanned: 0, binary: 0, allowed: 0,
    forbidden: 0, incomplete: [], findings: [],
  };
  let phase = 'rules';
  try {
    const rules = localRules ? loadRules(root, io) : { ...DEFAULT_RULES, fromFile: false };
    result.rulesFromFile = rules.fromFile;
    const compiled = compileRules(rules);
    phase = 'inventory';
    const { files, via } = listFiles(root, trackedOnly, spawn, io, expected);
    result.source = via;
    result.candidates = files.length;
    if (!files.length) throw new Error('empty');
    for (const name of files) {
      if (forbiddenPath(name) || compiled.forbidden.some(re => re.test(name))) {
        result.forbidden++;
        result.findings.push({ kind: 'file', rule: '不应入库的文件', file: name, masked: '' });
        continue;
      }
      let step = 'read';
      try {
        const abs = regularFile(root, name, io);
        if (compiled.allow.some(re => re.test(name))) { result.allowed++; continue; }
        if (BINARY_EXT.has(path.extname(name).toLowerCase())) { result.binary++; continue; }
        const buf = io.readFileSync(abs);
        const text = readText(name, buf);
        if (text === null) { result.binary++; continue; }
        step = 'match';
        if (name === 'config.example.json') {
          const risk = exampleRisk(text);
          if (risk) result.findings.push({ kind: 'content', file: name, rule: risk, masked: '***' });
        }
        matchRules(text, name, rules, compiled, result);
        result.scanned++;
      } catch {
        result.incomplete.push({ stage: step, file: name });
      }
    }
  } catch {
    result.incomplete.push({ stage: phase });
  }
  result.exitCode = result.incomplete.length ? 2 : result.findings.length ? 1 : 0;
  return result;
}

/**
 * 噪音过滤：把**明显不是秘密**的命中挡掉。
 *
 * 为什么必须做：一个"什么都报"的扫描器等于没有扫描器——用户看两眼就不看了。
 * 这里挡掉的三类是实测出来的主要噪音源：
 *   - 全 hex 的长串：git commit SHA（`dea3ce8c408a…`）而不是密钥；
 *   - 全大写下划线的长串：环境变量名 / 常量名（`PLAYWRIGHT_MODULE`）；
 *   - 连字符/点号分隔的小写长串：文件名/包名/路径片段（`bridge.js.bak-20260821-1722-currentRoleHint`）。
 * 真凭据是**混合大小写 + 数字**的高熵串，因此下面要求"同时含小写与大写与数字"。
 */
function isNoise(value, rule) {
  // 值级占位符豁免：只对规则里显式列出的固定常量生效（见 QQ 规则的 placeholderValues）。
  if (rule.placeholderValues && rule.placeholderValues.includes(value)) return true;
  // 只有「高熵串」规则才套用下面这些形态启发式。它们的前提是"命中值里应当同时出现
  // 大小写与数字"；QQ 号/群号是纯数字，套用后会被 `/^[A-Z0-9_]+$/` 全部吃掉——
  // 实测旧版规则因此从未报出过任何一条 QQ 号。规则是否适用由规则自己声明。
  if (!rule.requireNonHex) return false;
  if (/^[0-9a-f]+$/i.test(value)) return true;
  if (/^[A-Z0-9_]+$/.test(value)) return true;                       // 环境变量名/常量
  if (/^[a-z0-9._-]+$/.test(value)) return true;                     // 文件名/包名/路径片段
  if (/^[A-Za-z0-9]+$/.test(value) && !(/[a-z]/.test(value) && /[A-Z]/.test(value) && /[0-9]/.test(value))) return true;
  return false;
}

function main(args) {
  const result = scanWorkspace(ROOT, { trackedOnly: args.includes('--tracked-only') });
  if (args.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const { source, candidates, scanned, binary, allowed, forbidden, findings, incomplete } = result;
    console.log('[privacy-scan] 规则来源：' + (result.rulesFromFile ? '本地与内置' : '内置'));
    console.log('[privacy-scan] 扫描文件数（文本）：' + scanned + '，候选 ' + candidates +
      '，二进制 ' + binary + '，白名单 ' + allowed + '，禁入 ' + forbidden + '，来源 ' + (source ?? '未知'));
    for (const item of incomplete) {
      console.error('[privacy-scan] 未完成 ' + item.stage + (item.file ? ' → ' + JSON.stringify(item.file) : ''));
    }
    if (findings.length) {
      console.error('[privacy-scan] 发现 ' + findings.length + ' 处问题，需逐项复核');
      for (const f of findings) {
        console.error('   - [' + f.kind + '] ' + JSON.stringify(f.rule) + ' → ' + JSON.stringify(f.file) +
          (f.line ? ' L' + f.line : ''));
      }
    }
    if (!result.exitCode) console.log('[privacy-scan] 已扫描范围内未发现敏感信息。');
  }
  process.exitCode = result.exitCode;
}

if (import.meta.main ?? (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2));
}
