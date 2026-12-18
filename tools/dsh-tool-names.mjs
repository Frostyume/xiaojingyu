// DSH 工具名抽取：**唯一实现**，供
//   · `tools/scan-tool-names.mjs`（人工/升级时对账，打印清单）
//   · `tests/preset-local-tools.test.mjs`（登记期断言，防拼错假名）
// 共同使用。
//
// 为什么要抽成模块：这两处过去各有一份实现，而测试那份是**模糊**的
// （`\bname:\s*['"]x['"]` 全文件乱扫 + 只认少数包名前缀 + 只读包根目录的
// cordis.patch.yml）。结果 0.2.0 对账时把 10 个**真实存在**的工具名误判成
// 「假名」——`dsh-mcp-resources` 与 `dsh-experimental-tool-agent-team` 不匹配它
// 的包名白名单，`subagent_codex` 写在 `dsh-web-app/presets/*.patch.yml` 而不是
// 包根。误判方向是危险的：它会逼人把真名字从守卫名单里删掉。
//
// 抽取规则（都要求**就近锚定**，不把 `systemPrompt.section({ name: 'tool:read' })`
// 这类非工具名当工具）：
//   ① `.register(defineTool({ … name: "X" … }))` —— DSH 所有工具包的注册形状
//   ② `toolName: "X"` / `toolName: z.string().default("X")` —— 配置化工具名
//      （dsh-tool-subagent 的 subagent / subagent_fork 就是这样声明的）
//   ③ YAML patch 里的 `toolName: X` 行（任意层级 *.patch.yml，含 presets/ 子目录）
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { dshModulesDir } from './dsh-modules.mjs';

/** 名字形态：小写字母开头，允许下划线与连字符，长度合理。 */
export const TOOL_NAME_RE = /^[a-z][a-z0-9_-]{1,40}$/;

/** DSH 自带包所在目录（`<node_modules>/@deepseek-ai`）。 */
export function dshPackagesDir() {
  return process.env.DSH_TOOL_PACKAGES || path.join(dshModulesDir(), '@deepseek-ai');
}

/** 用户安装的第三方插件目录（也会注册工具：plugin-guard / 超级注入器等）。 */
export function dshPluginDirs() {
  const home = process.env.DSH_HOME
    || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.dsh') : null);
  return [home ? path.join(home, 'plugins') : null].filter((p) => p && fs.existsSync(p));
}

// Desktop stores most declarations inside app.asar. Read only the bundled JS,
// types and patches. Do not extract files, follow links, or load package code.
function scanDesktopCatalog(pkgRoot, packages, add) {
  const unpacked = path.resolve(pkgRoot, '../../..');
  if (path.basename(unpacked) !== 'app.asar.unpacked' ||
      path.resolve(pkgRoot) !== path.join(unpacked, 'dsh', 'node_modules', '@deepseek-ai')) return null;
  const archive = path.join(path.dirname(unpacked), 'app.asar');
  if (!fs.existsSync(archive)) return null;
  const fd = fs.openSync(archive, 'r');
  try {
    const length = fs.fstatSync(fd).size;
    let remaining = 256 * 1024 * 1024;
    function read(start, size) {
      if (!Number.isSafeInteger(size) || size < 0 || size > 32 * 1024 * 1024 ||
          !Number.isSafeInteger(start) || start < 0 || start + size > length || (remaining -= size) < 0) {
        throw new Error('DSH Desktop archive exceeds bounds');
      }
      const buf = Buffer.alloc(size);
      if (fs.readSync(fd, buf, 0, size, start) !== size) throw new Error('Incomplete DSH Desktop archive');
      return buf;
    }
    const header = read(0, 16);
    const payload = 8 + header.readUInt32LE(4);
    const size = header.readUInt32LE(12);
    if (header.readUInt32LE(0) !== 4 || payload !== header.readUInt32LE(8) + 12 ||
        payload < size + 16 || payload > size + 19 || payload > length) throw new Error('Invalid DSH Desktop archive');
    const root = JSON.parse(read(16, size).toString('utf8'));
    const scope = root.files?.dsh?.files?.node_modules?.files?.['@deepseek-ai']?.files;
    if (!scope) throw new Error('Missing DSH Desktop catalog');
    let version = null;
    function visit(files, pkg, depth) {
      for (const [key, entry] of Object.entries(files)) {
        if (key === 'node_modules' || key === '.git' || entry.link || entry.unpacked) continue;
        if (entry.files) {
          if (depth < 5) visit(entry.files, pkg, depth + 1);
          continue;
        }
        const manifest = depth === 0 && pkg === 'dsh-web-app' && key === 'package.json';
        if (!manifest && !/\.(?:js|mjs|cjs|d\.ts|patch\.ya?ml)$/.test(key)) continue;
        if (!/^\d+$/.test(entry.offset)) throw new Error('Invalid DSH Desktop offset');
        const buffer = read(payload + Number(entry.offset), entry.size);
        if (entry.integrity?.algorithm === 'SHA256' &&
            createHash('sha256').update(buffer).digest('hex') !== entry.integrity.hash) {
          throw new Error('DSH Desktop catalog checksum mismatch');
        }
        const text = buffer.toString('utf8');
        if (manifest) {
          const meta = JSON.parse(text);
          if (meta.name === '@deepseek-ai/dsh-web-app') version = meta.version ?? null;
        } else if (/\.patch\.ya?ml$/.test(key)) extractFromPatch(text, pkg, add);
        else extractFromSource(text, pkg, add);
      }
    }
    for (const [pkg, entry] of Object.entries(scope)) {
      if (!/^dsh-/.test(pkg) || !entry.files || entry.link) continue;
      packages.push(pkg);
      visit(entry.files, pkg, 0);
    }
    return version;
  } finally {
    fs.closeSync(fd);
  }
}

function walkFiles(dir, out = [], depth = 0, maxDepth = 5) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < maxDepth) walkFiles(full, out, depth + 1, maxDepth); }
    else out.push(full);
  }
  return out;
}

/** 从一个 JS/TS 源文件里抽取工具名。 */
function extractFromSource(text, source, add) {
  for (const m of text.matchAll(/\.register\(\s*defineTool\(\{[\s\S]{0,400}?\bname:\s*["']([^"']+)["']/g)) {
    add(m[1], source);
  }
  for (const m of text.matchAll(/\btoolName:\s*["']([^"']+)["']/g)) add(m[1], source);
  for (const m of text.matchAll(/\btoolName:\s*[^;\n]*?\.default\(\s*["']([^"']+)["']/g)) add(m[1], source);
  // 独立的一次性工具文件（defineTool 不挂在 .register( 上时的兜底）
  for (const m of text.matchAll(/defineTool\(\{[\s\S]{0,200}?\bname:\s*["']([^"']+)["']/g)) {
    add(m[1], source);
  }
}

/** 从 YAML patch 里抽取配置化的工具名。 */
function extractFromPatch(text, source, add) {
  for (const m of text.matchAll(/^\s*(?:-\s*)?toolName:\s*([^\s#]+)\s*$/gm)) {
    add(m[1].replace(/^['"]|['"]$/g, ''), source);
  }
}

/**
 * 抽取已安装 DSH（及其插件）里出现的全部工具名。
 *
 * @param options.packagesDir - `@deepseek-ai` 目录；缺省按 {@link dshPackagesDir} 解析。
 * @param options.pluginDirs - 第三方插件目录列表；缺省按 {@link dshPluginDirs} 解析。
 * @returns `{ names: Map<name, Set<source>>, packages: string[] }`。
 *          `packages` 是实际扫过的包/插件名，便于诊断「一个都没扫到」。
 */
export function collectDshToolNames({ packagesDir, pluginDirs } = {}) {
  const names = new Map();
  const packages = [];
  const add = (name, source) => {
    if (!TOOL_NAME_RE.test(name)) return;
    if (!names.has(name)) names.set(name, new Set());
    names.get(name).add(source);
  };

  const roots = [];
  const pkgRoot = packagesDir ?? dshPackagesDir();
  let version = scanDesktopCatalog(pkgRoot, packages, add);
  if (fs.existsSync(pkgRoot)) roots.push({ dir: pkgRoot, filter: /^dsh-/ });
  for (const dir of pluginDirs ?? dshPluginDirs()) {
    // 用户的插件目录里全是插件包（含 .bak-* 备份，也一起扫：备份里的旧名字
    // 仍然说明这个名字曾经真实存在）。
    roots.push({ dir, filter: null });
  }

  for (const { dir, filter } of roots) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (filter && !filter.test(e.name)) continue;
      const pkgDir = path.join(dir, e.name);
      packages.push(e.name);
      for (const f of walkFiles(pkgDir)) {
        let text = '';
        try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
        if (/\.(js|mjs|cjs)$/.test(f) || f.endsWith('.d.ts')) extractFromSource(text, e.name, add);
        else if (/\.patch\.ya?ml$/.test(f)) extractFromPatch(text, e.name, add);
      }
    }
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'dsh-web-app', 'package.json'), 'utf8'));
    if (manifest.name === '@deepseek-ai/dsh-web-app') version ??= manifest.version ?? null;
  } catch { /* A partial or unversioned catalog gets strict checks. */ }
  return { names, packages: [...new Set(packages)], version };
}

/** 便利包装：只要名字集合。 */
export function dshToolNameSet(options) {
  return new Set(collectDshToolNames(options).names.keys());
}

/**
 * 「危险语义」判定：与本地执行 / 文件 / 进程 / 派生 agent / 宿主运行期相关的名字。
 * 守卫**必须**覆盖它们。纯模型侧无害工具由 {@link SAFE_MODEL_TOOLS} 显式排除。
 *
 * 这是**发现用**的启发式（宁可多报，人工再判），不是安全边界本身；
 * 边界是守卫的 restrict 名单 + 执行期白名单。
 */
export const DANGER_TOOL_RE = /(pwsh|bash|shell|exec|spawn|process|terminal|pty|read|write|edit|file|fs_|glob|grep|patch|str_replace|subagent|agent_|teammate|workflow|ralph|job|skill|present|goal|plan|todo|memory|snapshot|rollback|incident|plugin|cordis|dsh_|dev_|import|install|reload|inject|stage|config|workspace|session|export|office|slash|command|schedule|voice|speech|team|mcp_resource|worktree|timeline_|document_|list_host|wait_agent)/;

/** 明确无害、允许出现在仿真会话 schema 里的模型侧工具。 */
export const SAFE_MODEL_TOOLS = new Set(['ask_user_question', 'todo_write']);

// Keep both generations denied at runtime. Only classify an absent name as
// version-specific for a known catalog. Unknown versions and typos fail closed.
const desktopNames = [
  // DSH Desktop 0.3.0-rc.2. Older names remain denied for mixed installations.
  'enter_worktree', 'exit_worktree', 'user_terminal_list', 'user_terminal_read',
  'timeline_tree', 'timeline_pull', 'timeline_read', 'timeline_reply', 'timeline_tasks',
  'cordis_inspect', 'document_render', 'document_convert', 'document_recalculate',
  'list_host', 'apply_patch', 'schedule_view', 'schedule_edit', 'session_send_message', 'wait_agent',
];
const optionalByVersion = new Map([
  ['0.3.0-rc.2', new Set([
    'cordis_inspect_list', 'cordis_inspect_query', 'dsh_snapshot', 'dsh_rollback', 'incident_resolved',
    'subagent_codex', 'subagent_claude_code', 'spawn_teammate', 'schedule_update', 'schedule_delete',
  ])],
  ['0.2.1-rc.2', new Set([
    ...desktopNames,
    'dsh_snapshot', 'dsh_rollback', 'incident_resolved', 'subagent_codex', 'subagent_claude_code',
  ])],
  ['0.2.0-rc.2', new Set([
    ...desktopNames,
    'plugin_market',
    'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read',
    'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
  ])],
]);

export function compareRestrictedNames(restricted, { names, version }) {
  const unavailable = [], unknown = [];
  const optional = optionalByVersion.get(version);
  for (const name of restricted) {
    if (name.startsWith('dev_') || names.has(name)) continue;
    if (optional?.has(name)) unavailable.push(name);
    else unknown.push(name);
  }
  return { unavailable, unknown };
}
