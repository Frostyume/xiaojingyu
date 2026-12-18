#!/usr/bin/env node
// install-dsh.mjs — 在目标设备上安装 qq-bridge 的 DSH 端配置
//
// 功能：
//   1. 安装内置 agent preset：qq-chat（若磁盘上存在旧版 qq-chat-legacy 也会一并安装）
//      （DSH 0.1.7 机制：作为 agent-presets bundle 的 patch 层插入
//        @deepseek-ai/dsh-agent-preset 行；~/.dsh/.agent-presets/ 目录已不再被读取）
//   2. 在 DSH profile 的 cordis.patch.yml 中挂载三个 MCP server：
//      mcp-snowluma / mcp-snowluma-host / mcp-web-search-safe
//   3. 在 profile package.json 中注册两个 bundle：mode-console、agent-presets
//
// 用法：
//   node tools/install-dsh.mjs [profile]
//   node tools/install-dsh.mjs --workspace-only [profile]   仅向已初始化的 profile 添加原生面板
//
// 默认 profile 为 web；可用环境变量 DSH_HOME 指定 DSH 根目录。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import yaml from 'js-yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const args = process.argv.slice(2);
const workspaceOnly = args.includes('--workspace-only');
const positional = args.filter(arg => arg !== '--workspace-only');
if (args.some(arg => arg.startsWith('--') && arg !== '--workspace-only')
    || (workspaceOnly && (args.length !== positional.length + 1 || positional.length > 1 || positional[0] === ''))) {
  fatal('用法：node tools/install-dsh.mjs [profile] [--workspace-only]');
}
const PROFILE = positional[0] || 'web';
const { BUNDLE_DIR, PRESETS, buildPatches, patchFileFor } =
  workspaceOnly ? {} : await import('./gen-preset-patches.mjs');

// A profile is a directory name, never a path (same boundary as DSH itself).
if (PROFILE === '.' || PROFILE === '..' || PROFILE === 'node_modules'
    || /[\\/\x00-\x1f<>:"|?*]/.test(PROFILE) || /[. ]$/.test(PROFILE)) {
  fatal(`invalid profile name: ${JSON.stringify(PROFILE)}`);
}

function log(msg) {
  console.log(`[setup-dsh] ${msg}`);
}

function fatal(msg) {
  console.error(`[setup-dsh] ERROR: ${msg}`);
  process.exit(1);
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

/**
 * 备份一个即将被覆盖的文件。
 *
 * 为什么不用 `flag: 'wx'`（写一次就永不更新）：那样第一次安装会留下一个备份，
 * 之后每次 setup 都静默跳过 —— 用户后来手工改过的内容再被覆盖时，桌上那份备份
 * 早已过期，等于「有备份但救不回来」。改为每次覆盖前打时间戳快照，只保留最近 N 份。
 */
function backupBeforeOverwrite(file, keep = 5) {
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = `${file}.bak-${stamp}`;
  try {
    fs.copyFileSync(file, dest);
  } catch (error) {
    log(`⚠️ 备份失败（${file}）：${error?.message ?? error}；继续但请自行确认原内容`);
    return null;
  }
  try {
    const dir = path.dirname(file);
    const prefix = `${path.basename(file)}.bak-`;
    const snaps = fs.readdirSync(dir).filter((f) => f.startsWith(prefix)).sort();
    // 时间戳升序 ⇒ 前面的是最旧的，只保留最后 keep 份
    for (const f of snaps.slice(0, Math.max(0, snaps.length - keep))) {
      fs.rmSync(path.join(dir, f), { force: true });
    }
  } catch {}
  return dest;
}

// ── agent preset：DSH 0.1.7 机制 ─────────────────────────────────────────────
//
// 0.1.5：preset 是 ~/.dsh/.agent-presets/<preset>/ 下的目录，DSH 启动时扫目录装载。
// 0.1.7：注册表既不扫目录也不接受 preset 路径；preset 是一条普通 loader 行
//        （@deepseek-ai/dsh-agent-preset，config.plugins 内联子行列表），
//        由 bundle 的 patch 文件插入。因此这里做两件事：
//          ① 把 agent-presets bundle 注册进 profile（link: 依赖 + bundles + junction）；
//          ② 从仓库权威源（integrations/dsh/presets/<preset>/）重新生成 patch 文件。
//        旧目录不再写入、也不删除（见 reportLegacyPresetDir）。
const BUNDLE_NAMES = ['mode-console', 'agent-presets'];
// Opt in on a DSH 0.3 profile. Leave the original profile layout unchanged by default.
if (process.env.QQ_BRIDGE_INSTALL_WORKSPACE === '1') BUNDLE_NAMES.push('whale-workspace');

/** 从仓库源重新生成 bundle 里的 patch 文件（人格正文/工具面改了就必须重跑）。 */
function regeneratePresetPatches() {
  const results = buildPatches({ log: () => {} });
  for (const { file, changed } of results) {
    log(`preset patch ${changed ? '已生成' : '已是最新'}: ${path.relative(REPO_ROOT, file)}`);
  }
  for (const name of PRESETS) {
    const file = patchFileFor(name);
    if (!fs.existsSync(file)) fatal(`preset patch 未生成：${file}`);
  }
}

/**
 * 旧机制的安装目录：0.1.7 起 DSH 完全不再读它。
 *
 * 这里**只报告、不删除**——里面可能是用户手改过的人设（仓库源文件救不回来）。
 * 顺带对比仓库源：一致说明没丢东西，不一致说明用户改的那份已不再生效，需要人工合并。
 */
function reportLegacyPresetDir() {
  const legacy = path.join(DSH_HOME, '.agent-presets');
  if (!fs.existsSync(legacy)) return;
  log(`注意：${legacy} 是 DSH 0.1.5 的 preset 安装目录，0.1.7 起不再被读取（保留未删，可自行备份后清理）`);
  for (const name of PRESETS) {
    const installed = path.join(legacy, name, 'agent.cordis.yml');
    if (!fs.existsSync(installed)) continue;
    const source = path.join(REPO_ROOT, 'integrations', 'dsh', 'presets', name, 'agent.cordis.yml');
    const same = fs.existsSync(source) && fs.readFileSync(installed, 'utf8') === fs.readFileSync(source, 'utf8');
    log(same
      ? `  · ${name}：旧目录副本与仓库源一致（无内容丢失）`
      : `  ⚠️ ${name}：旧目录副本与仓库源**不一致**——那份手改内容不会再生效，请人工合并到 integrations/dsh/presets/${name}/agent.cordis.yml`);
  }
}

function yamlSingleQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

// 由桥接托管的 MCP 条目 id：脚本对这三个 id 拥有所有权，可安全地按 id 增删。
const MANAGED_MCP_IDS = ['mcp-snowluma', 'mcp-snowluma-host', 'mcp-web-search-safe', 'mcp-life-safe'];

function mcpEntries() {
  const node = process.execPath;
  const servers = {
    'mcp-snowluma': { serverName: 'snowluma', script: path.join(REPO_ROOT, 'mcp', 'qq-actions.js'), toolCallTimeoutMs: 725000 },
    'mcp-snowluma-host': { serverName: 'snowluma-host', script: path.join(REPO_ROOT, 'mcp', 'host.js') },
    'mcp-web-search-safe': { serverName: 'web-search-safe', script: path.join(REPO_ROOT, 'mcp', 'web-search.js') },
    'mcp-life-safe': { serverName: 'life-safe', script: path.join(REPO_ROOT, 'mcp', 'life-safe.js') },
  };
  let out = '# === qq-bridge MCP BEGIN ===\n';
  out += '# 由 tools/install-dsh.mjs 维护；这段区块会被整体替换，请勿手工编辑内部条目。\n';
  for (const [id, s] of Object.entries(servers)) {
    out += `- insert:\n`;
    out += `    - id: ${id}\n`;
    out += `      name: '@deepseek-ai/dsh-mcp-client'\n`;
    out += `      config:\n`;
    out += `        serverName: ${s.serverName}\n`;
    out += `        transport: stdio\n`;
    out += `        command: ${yamlSingleQuote(node)}\n`;
    out += `        args:\n`;
    out += `          - ${yamlSingleQuote(s.script)}\n`;
    // qq_wait_for_messages 最长可等 10 分钟；DSH 默认 60s 会提前掐断工具调用。
    if (s.toolCallTimeoutMs) out += `        toolCallTimeoutMs: ${s.toolCallTimeoutMs}\n`;
  }
  out += '# === qq-bridge MCP END ===\n';
  return out;
}

function prepareCordisPatch() {
  const profileDir = path.join(DSH_HOME, 'profiles', PROFILE);
  const patchFile = path.join(profileDir, 'cordis.patch.yml');
  const original = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : '';
  const lines = original.replace(/^\uFEFF/, '').split(/\r?\n/);
  // Repair only the historical invalid *root* [] followed by block operations.
  // A nested [] or a line inside a literal scalar is user data and must survive.
  const first = lines.findIndex((line) => line.trim() && !line.trimStart().startsWith('#'));
  if (first >= 0 && lines[first].trim() === '[]'
      && lines.slice(first + 1).some((line) => /^-\s/.test(line))) {
    lines.splice(first, 1);
  }
  let doc;
  try { doc = yaml.load(lines.join('\n')) ?? []; }
  catch (error) { fatal(`failed to parse ${patchFile}; file unchanged: ${error.message}`); }
  if (!Array.isArray(doc)) fatal(`${patchFile} must contain a YAML array; file unchanged`);
  let removed = 0;
  const kept = [];
  for (const operation of doc) {
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
      fatal(`invalid patch operation in ${patchFile}; file unchanged`);
    }
    if (!Object.hasOwn(operation, 'insert')) { kept.push(operation); continue; }
    if (!Array.isArray(operation.insert)) fatal(`insert must be an array in ${patchFile}; file unchanged`);
    const entries = operation.insert.filter((entry) => {
      if (!MANAGED_MCP_IDS.includes(entry?.id)) return true;
      removed++;
      return false;
    });
    // Retain shared insert parents and their selectors/other operation fields.
    if (entries.length || Object.keys(operation).length > 1) kept.push({ ...operation, insert: entries });
  }
  const text = (kept.length ? `${yaml.dump(kept, { lineWidth: -1, noRefs: true })}\n` : '') + mcpEntries();
  return { patchFile, original, text, removed };
}

function patchCordis({ patchFile, original, text, removed }) {
  ensureDir(path.dirname(patchFile));
  // Parsing/serialization normalizes formatting; keep the original text (including comments).
  if (original && original !== text) {
    backupBeforeOverwrite(patchFile);
  }
  const temporary = `${patchFile}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, text, 'utf8');
    fs.renameSync(temporary, patchFile);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  log(`cordis.patch.yml: MCP 条目已同步（清理旧条目 ${removed} 条，写入 ${MANAGED_MCP_IDS.length} 条）`);
}

/**
 * 建一个指向本仓库的目录链接（Windows 用 junction，免管理员权限）。
 *
 * 链接已存在时校验指向：指向本仓库 ⇒ 跳过（幂等）；指向别处/悬空 ⇒ 重建。
 * 指向别处说明用户手工挪过文件，这里按"重装"处理并明确打印。
 */
function ensureDirLink(linkPath, targetDir, label) {
  if (!fs.existsSync(targetDir)) fatal(`${label} 源目录不存在: ${targetDir}`);
  ensureDir(path.dirname(linkPath));

  let existing = null;
  try {
    existing = fs.lstatSync(linkPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') fatal(`failed to inspect ${label}: ${error?.message ?? error}`);
  }

  if (existing) {
    if (!existing.isSymbolicLink()) {
      fatal(`${label} 已存在且不是符号链接/junction: ${linkPath}。请先手工移走或删除，然后重跑。`);
    }
    let sameTarget = false;
    try {
      const target = fs.realpathSync(linkPath);
      const expected = fs.realpathSync(targetDir);
      sameTarget = process.platform === 'win32'
        ? String(target).toLowerCase() === String(expected).toLowerCase()
        : String(target) === String(expected);
    } catch {}
    if (sameTarget) {
      log(`${label} 已存在且指向本仓库: ${linkPath}`);
      return linkPath;
    }
    log(`${label} 存在但指向别处/失效，重建: ${linkPath}`);
    fs.rmSync(linkPath, { recursive: true, force: true });
  }

  try {
    if (process.platform === 'win32') {
      fs.symlinkSync(targetDir, linkPath, 'junction');
    } else {
      fs.symlinkSync(targetDir, linkPath, 'dir');
    }
    log(`${label} 已创建: ${linkPath}`);
  } catch (e) {
    fatal(`failed to create ${label}: ${e.message}`);
  }
  return linkPath;
}

/**
 * 把仓库里的 bundle 包接进 profile。
 *
 * 两层链接，与 `dsh plugin install`（pnpm）物化出的形态一致：
 *   ~/.dsh/plugins/<name>  → 仓库目录（人工可读的"安装位"）
 *   <profile>/node_modules/<name> → ~/.dsh/plugins/<name>（Node 解析路径）
 * 第二层必须自己建：preset 子行按 profile 目录解析裸说明符
 * （agent-presets/qq-tool-restrict.mjs），缺了它 preset 会整条挂载失败。
 */
function ensureBundle(name) {
  const repoDir = name === 'agent-presets' ? BUNDLE_DIR : path.join(REPO_ROOT, 'integrations', 'dsh', name);
  const linkDir = ensureDirLink(path.join(DSH_HOME, 'plugins', name), repoDir, `bundle ${name} link`);
  ensureDirLink(path.join(DSH_HOME, 'profiles', PROFILE, 'node_modules', name), linkDir, `bundle ${name} node_modules link`);
  return linkDir;
}

function patchProfilePackage(links) {
  const profileDir = path.join(DSH_HOME, 'profiles', PROFILE);
  const pkgFile = path.join(profileDir, 'package.json');
  ensureDir(profileDir);
  let pkg = { name: `dsh-profile-${PROFILE}`, private: true, dependencies: {}, dsh: { profile: { bundles: [] } } };
  if (fs.existsSync(pkgFile)) {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    } catch (e) {
      fatal(`failed to parse ${pkgFile}: ${e.message}`);
    }
  }
  pkg.name = pkg.name || `dsh-profile-${PROFILE}`;
  pkg.private = pkg.private !== false;
  if (!pkg.dependencies || typeof pkg.dependencies !== 'object' || Array.isArray(pkg.dependencies)) pkg.dependencies = {};
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  if (!Array.isArray(pkg.dsh.profile.bundles)) pkg.dsh.profile.bundles = [];
  for (const [name, linkDir] of Object.entries(links)) {
    const linkVal = `link:${linkDir.replace(/\\/g, '/')}`;
    if (pkg.dependencies[name] !== linkVal) {
      pkg.dependencies[name] = linkVal;
      log(`package.json dependency ${name} -> ${linkVal}`);
    }
    if (!pkg.dsh.profile.bundles.includes(name)) {
      pkg.dsh.profile.bundles.push(name);
      log(`package.json bundle added: ${name}`);
    }
  }
  fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  log(`profile package.json ensured: ${pkgFile}`);
}

function ensureLocalModeFile() {
  const stateDir = path.join(REPO_ROOT, 'state');
  const modeFile = path.join(stateDir, 'mode.json');
  if (fs.existsSync(modeFile)) {
    log(`state/mode.json already exists; leave as-is (current mode may be user-configured)`);
    return;
  }
  ensureDir(stateDir);
  // DSH 0.1.5 起不再有 'router-standard' preset；留空表示「用 DSH 自己声明的默认 preset」，
  // 由 bridge.js 的 resolvePresetName() 兜底（硬编码已下线的名字只会换来每次启动的误导性告警）。
  fs.writeFileSync(modeFile, `${JSON.stringify({ mode: 'simulation', closedAgentPreset: '' }, null, 2)}\n`, 'utf8');
  log(`state/mode.json created with mode=simulation (fallback if DSH settings are not available)`);
}

// mode-console / agent-presets 以 link: 依赖注册进 profile package.json 后，DSH 首次启动
// 需要先安装一次才能解析这些 bundle（否则 cold start 报 "cannot resolve profile bundle"）。
// dsh CLI 可用时自动执行。
function autoInstallProfileBundles() {
  if (process.env.QQ_BRIDGE_SKIP_DSH_INSTALL === '1') {
    log('auto-install skipped: QQ_BRIDGE_SKIP_DSH_INSTALL=1');
    return;
  }
  const windows = process.platform === 'win32';
  // Node cannot spawn npm's .cmd shim directly. Keep the shell command constant;
  // the validated (no quotes/control chars) profile travels through one quoted
  // environment expansion, with delayed expansion disabled to preserve '!'.
  const cmd = windows ? (process.env.ComSpec || 'cmd.exe') : 'dsh';
  const args = windows
    ? ['/d', '/v:off', '/s', '/c', 'dsh.cmd plugin --profile "%QQ_BRIDGE_SETUP_PROFILE%" install']
    : ['plugin', '--profile', PROFILE, 'install'];
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
    windowsVerbatimArguments: windows,
    ...(windows ? { env: { ...process.env, QQ_BRIDGE_SETUP_PROFILE: PROFILE } } : {}),
  });
  if (r.error) {
    log(`auto-install failed to start/complete（${r.error.code || r.error.message}）。`);
    log(`若 DSH 启动报“cannot resolve profile bundle”，请手动执行：dsh plugin --profile ${PROFILE} install`);
    return;
  }
  if (r.status === 0) {
    log(`dsh plugin --profile ${PROFILE} install: OK`);
  } else {
    log(`dsh plugin --profile ${PROFILE} install 返回退出码 ${r.status}（若 DSH 启动报 bundle 解析失败，请手动重跑该命令）`);
  }
}

// DSH 0.3 loads both the profile patch and DSH_HOME/cordis.patch.yml.
// Inspect registered QQ bundles, tool rows and renamed MCP launchers, not other profiles.
const QQ_BUNDLES = ['qq-mode-console', 'qq-agent-presets', 'mode-console', 'agent-presets'];
function checkWorkspaceLayer(layer) {
  const seen = new Set();
  function visit(value) {
    if (typeof value === 'string') {
      const text = value.replace(/\\/g, '/').toLowerCase();
      if (QQ_BUNDLES.includes(text) || MANAGED_MCP_IDS.includes(text)
          || /(?:^|[^a-z0-9])(?:snowluma|web-search-safe|life-safe|qq-chat|qq-tool-restrict|qq-agent-presets|qq-mode-console|mcp-qq|mcp-host-server)(?:[^a-z0-9]|$)/.test(text)
          || /(?:^|[/:])(?:agent-presets|mode-console)(?:\/|$)|(?:^|\/)mcp\/(?:qq-actions|host|web-search|life-safe)\.js\b/.test(text)
          || /^(?:qq|qq-bridge|qq_[a-z0-9_]+)$/.test(text)) {
        throw Error('检测到 QQ 预设、工具或 MCP。请改用独立 profile（全局配置请使用独立 DSH_HOME），或先手动迁移。');
      }
    } else if (value && typeof value === 'object' && !seen.has(value)) {
      seen.add(value);
      for (const [key, item] of Object.entries(value)) { visit(key); visit(item); }
    }
  }
  visit(layer);
}

// Keep this path independent of preset generation, state files and package-manager hooks.
function installWorkspaceOnly() {
  const name = 'whale-workspace';
  const home = path.normalize(DSH_HOME);
  const profile = path.join(home, 'profiles', PROFILE);
  const modules = path.join(profile, 'node_modules');
  const plugins = path.join(home, 'plugins');
  const source = path.join(REPO_ROOT, 'integrations/dsh/whale-workspace');
  const link = path.join(plugins, name);
  const local = path.join(modules, name);
  const pkgFile = path.join(profile, 'package.json');
  const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
  const same = (a, b) => path.relative(a, b) === '';
  function directory(dir, optional = false) {
    const entry = stat(dir);
    if (!entry && optional) return false;
    if (!entry?.isDirectory() || entry.isSymbolicLink()) throw Error('需要真实的本地目录，不能使用重定向目录。');
    return true;
  }
  function regular(file) {
    const entry = stat(file);
    if (!entry?.isFile() || entry.nlink !== 1) throw Error('缺少文件或出现文件链接，请检查工作台来源和目标 profile。');
  }
  function read(file) {
    regular(file);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
  }
  function existingLink(file) {
    const entry = stat(file);
    if (!entry) return false;
    if (entry.isSymbolicLink()) {
      const target = path.resolve(path.dirname(file), fs.readlinkSync(file));
      if (same(target, source) || (file === local && same(target, link) && existingLink(link))) return true;
    }
    throw Error('whale-workspace 同名目录或链接冲突，请检查安装来源并手动迁移。');
  }

  if (!path.isAbsolute(home) || (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(home)) || /^[\\/]{2}/.test(home) || !PROFILE.trim()
      || /^(?:node_modules|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(PROFILE)) {
    throw Error('请指定本地绝对路径 DSH_HOME 和有效的 profile 名。');
  }
  for (const dir of [profile, source]) {
    const chain = [];
    for (let at = dir; at !== path.dirname(at); at = path.dirname(at)) chain.push(at);
    for (const part of chain.reverse()) directory(part);
  }
  directory(path.join(source, 'lib'));
  for (const file of ['index.js', 'client.js']) regular(path.join(source, 'lib', file));
  const plugin = JSON.parse(read(path.join(source, 'package.json')));
  const layer = yaml.load(read(path.join(source, 'cordis.patch.yml')));
  const row = layer?.[0]?.insert?.[0];
  if (plugin?.name !== name || plugin.dsh?.bundle?.patch !== './cordis.patch.yml'
      || plugin.exports?.['.'] !== './lib/index.js' || plugin.exports?.['./client'] !== './lib/client.js'
      || !Array.isArray(layer) || layer.length !== 1 || !Array.isArray(layer[0]?.insert)
      || layer[0].insert.length !== 1 || row?.id !== name || row.name !== name
      || Object.keys(layer[0]).length !== 1 || Object.keys(row.config ?? {}).length !== 0) {
    throw Error('工作台来源校验失败。');
  }
  checkWorkspaceLayer(layer);

  const original = read(pkgFile);
  const pkg = JSON.parse(original.replace(/^\uFEFF/, ''));
  const bundles = pkg?.dsh?.profile?.bundles;
  if (!Array.isArray(bundles) || !bundles.every(item => typeof item === 'string' && item)
      || (Object.hasOwn(pkg, 'dependencies') && (!pkg.dependencies
        || typeof pkg.dependencies !== 'object' || Array.isArray(pkg.dependencies)))) {
    throw Error('需要已初始化的 DSH profile，原配置未迁移。');
  }
  checkWorkspaceLayer(pkg);
  for (const dir of [home, profile]) {
    const patch = path.join(dir, 'cordis.patch.yml');
    if (!stat(patch)) continue;
    const doc = yaml.load(read(patch)) ?? [];
    if (!Array.isArray(doc)) throw Error('DSH 补丁格式无效。');
    checkWorkspaceLayer(doc);
    for (const op of doc) {
      if (!op || typeof op !== 'object' || Array.isArray(op)
          || (Object.hasOwn(op, 'insert') && !Array.isArray(op.insert))) throw Error('DSH 补丁格式无效。');
      if (op.insert?.some(entry => entry?.id === name || entry?.name === name)) {
        throw Error('配置已有手工插入的 whale-workspace，请先手动迁移，以免重复注册。');
      }
    }
  }
  const needsPlugins = !directory(plugins, true);
  const needsModules = !directory(modules, true);
  for (const bundle of QQ_BUNDLES) {
    if (stat(path.join(modules, bundle))) checkWorkspaceLayer(bundle);
  }
  const needsLink = !existingLink(link);
  const needsLocal = !existingLink(local);
  const dependency = 'link:' + link.replace(/\\/g, '/');
  pkg.dependencies ??= {};
  const registered = bundles.filter(value => value === name).length;
  if (registered > 1 || (Object.hasOwn(pkg.dependencies, name) && pkg.dependencies[name] !== dependency)) {
    throw Error('whale-workspace 注册冲突，请检查现有依赖并手动迁移。');
  }

  // Publish the manifest last. Roll back only paths created by this attempt.
  const undo = [];
  function addDir(dir) {
    fs.mkdirSync(dir);
    undo.push(() => fs.rmdirSync(dir));
  }
  function addLink(file, target) {
    fs.symlinkSync(target, file, process.platform === 'win32' ? 'junction' : 'dir');
    undo.push(() => { if (existingLink(file)) fs.unlinkSync(file); });
  }
  function create(file, data) {
    const fd = fs.openSync(file, 'wx', 0o600);
    undo.push(() => fs.unlinkSync(file));
    try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
  }
  try {
    if (needsPlugins) addDir(plugins);
    if (needsModules) addDir(modules);
    if (needsLink) addLink(link, source);
    if (needsLocal) addLink(local, link);
    if (!existingLink(link) || !existingLink(local)) throw Error('工作台链接校验失败。');
    if (!registered || !Object.hasOwn(pkg.dependencies, name)) {
      if (!registered) bundles.push(name);
      pkg.dependencies[name] = dependency;
      const tag = randomUUID();
      const temp = pkgFile + '.tmp-' + tag;
      create(pkgFile + '.bak-workspace-' + tag, original);
      create(temp, JSON.stringify(pkg, null, 2) + '\n');
      if (read(pkgFile) !== original) throw Error('安装期间 profile 已变更，请重新核对。');
      fs.renameSync(temp, pkgFile);
    }
  } catch (error) {
    let failed = false;
    for (const revert of undo.reverse()) {
      try { revert(); } catch { failed = true; }
    }
    if (failed) throw Error('安装未完成，部分新增路径无法回退，请手动核对。');
    throw error;
  }
}

if (workspaceOnly) {
  try { installWorkspaceOnly(); }
  catch (error) {
    fatal(error?.constructor === Error && !error.code ? error.message : '安装失败，请核对已初始化的 profile、来源、补丁格式及目录权限。');
  }
  log('已注册小鲸鱼原生工作台。请重新加载目标 profile。未添加 QQ 预设、工具或 MCP。');
} else {
  // Validate the existing YAML before changing any presets or configuration.
  const cordisPatch = prepareCordisPatch();
  regeneratePresetPatches();
  patchCordis(cordisPatch);
  const links = {};
  for (const name of BUNDLE_NAMES) links[name] = ensureBundle(name);
  patchProfilePackage(links);
  reportLegacyPresetDir();
  ensureLocalModeFile();
  autoInstallProfileBundles();
  log('Done. Restart DSH (or reload the profile) so the new presets/MCP take effect.');
}
