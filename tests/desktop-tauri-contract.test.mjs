// PKG-SA-5：方案 2 — 极薄 Tauri 2.0 桌面壳（apps/desktop-tauri/）+ Windows NSIS 免费构建工作流契约。
// 100% 离线：不调用 cargo/rustc/tauri CLI，仅用 Node 断言工程文件、配置、Rust 壳源码与工作流。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditCases } from '../tools/audit-cases.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_DIR = path.join(REPO_ROOT, 'apps', 'desktop-tauri');
const WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'desktop-build.yml');
const CONTRACT_CASE = 'desktop-tauri-contract.test.mjs';

function appPath(rel) {
  return path.join(APP_DIR, rel);
}

function readApp(rel) {
  return fs.readFileSync(appPath(rel), 'utf8');
}

function readWorkflow() {
  return fs.readFileSync(WORKFLOW_PATH, 'utf8');
}

function countLines(text) {
  if (!text) return 0;
  const lines = text.split(/\r?\n/);
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

const CORE_FILES = [
  'Cargo.toml',
  'build.rs',
  'tauri.conf.json',
  'capabilities/default.json',
  'src/bridge.rs',
  'src/main.rs',
  'icons/icon.png',
  'README.md',
];
const EXTRA_FILES = ['dist/index.html', 'icons/icon.ico'];

test('1. 全部 10 个桌面壳文件与工作流均存在且非空', () => {
  for (const rel of [...CORE_FILES, ...EXTRA_FILES]) {
    const abs = appPath(rel);
    assert.ok(fs.existsSync(abs), `缺少文件 apps/desktop-tauri/${rel}`);
    const stat = fs.statSync(abs);
    assert.ok(stat.isFile(), `apps/desktop-tauri/${rel} 必须是普通文件`);
    assert.ok(stat.size > 0, `apps/desktop-tauri/${rel} 不能为空`);
  }
  assert.ok(fs.existsSync(WORKFLOW_PATH), '缺少 .github/workflows/desktop-build.yml');
  assert.ok(fs.statSync(WORKFLOW_PATH).size > 0, '工作流文件不能为空');
});

test('1b. dist/index.html 是极简本地过渡页，不引用任何外部资源', () => {
  const html = readApp('dist/index.html');
  assert.ok(html.length <= 2048, '过渡页应保持极简（<= 2KB）');
  assert.match(html, /<html/i);
  assert.match(html, /<!doctype html>/i);
  assert.ok(!/https?:\/\//i.test(html), '过渡页不得包含任何 http(s) 外链');
  assert.ok(!/<script\b[^>]*\bsrc=/i.test(html), '过渡页不得加载外部脚本');
  assert.ok(!/<link\b[^>]*\bhref=/i.test(html), '过渡页不得加载外部样式');
});

test('2a. tauri.conf.json：产品名/标识/默认主窗口/NSIS/frontendDist 契约', () => {
  const raw = readApp('tauri.conf.json');
  const conf = JSON.parse(raw);
  assert.equal(conf.productName, '小鲸鱼');
  assert.equal(conf.identifier, 'io.frostyume.xiaojingyu');
  assert.equal(conf.build?.frontendDist, 'dist');
  assert.deepEqual(conf.bundle?.targets, ['nsis']);
  const icons = conf.bundle?.icon ?? [];
  assert.ok(icons.includes('icons/icon.png'), 'bundle.icon 必须包含 icons/icon.png');
  assert.ok(icons.includes('icons/icon.ico'), 'bundle.icon 必须包含 icons/icon.ico（tauri-build 生成 Windows 资源必需）');

  const windows = conf.app?.windows ?? [];
  assert.ok(Array.isArray(windows) && windows.length >= 1, '必须声明默认主窗口');
  const main = windows[0];
  assert.equal(main.label, 'main');
  assert.equal(main.title, '小鲸鱼');
  assert.equal(main.width, 1280);
  assert.equal(main.height, 820);
  assert.equal(main.minWidth, 720);
  assert.equal(main.minHeight, 540);
  assert.equal(main.resizable, true);
  assert.equal(main.decorations, false, '主窗口必须启用 decorations: false 以使用自绘标题栏');
  assert.equal(main.shadow, true, '主窗口必须保留 shadow: true 窗口阴影');
});

test('2b. tauri.conf.json：CSP 仅放行 127.0.0.1，无危险来源', () => {
  const conf = JSON.parse(readApp('tauri.conf.json'));
  const csp = conf.app?.security?.csp;
  assert.equal(typeof csp, 'string');
  const directives = csp.split(';').map((part) => part.trim()).filter(Boolean);
  const map = new Map();
  for (const directive of directives) {
    const [name, ...sources] = directive.split(/\s+/);
    map.set(name, sources);
  }
  assert.deepEqual(map.get('default-src'), ["'self'", 'http://127.0.0.1:*']);
  assert.deepEqual(map.get('img-src'), ["'self'", 'data:', 'http://127.0.0.1:*']);
  assert.deepEqual(map.get('connect-src'), ["'self'", 'http://127.0.0.1:*']);
  assert.deepEqual(map.get('style-src'), ["'self'", "'unsafe-inline'"]);
  assert.deepEqual(map.get('script-src'), ["'self'", "'unsafe-inline'"]);
  assert.deepEqual(map.get('frame-src'), ['http://127.0.0.1:*']);

  // 任何 http(s) 来源都必须是 127.0.0.1:<port> 回环，不得出现通配主机、0.0.0.0、https 或 file:。
  const urls = csp.match(/[a-z][a-z0-9+.-]*:\/\/[^\s;]+/gi) ?? [];
  assert.ok(urls.length >= 4, 'CSP 应显式列出回环来源（含 frame-src）');
  for (const url of urls) {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\*$/, `CSP 出现非回环来源：${url}`);
  }
  assert.ok(!/https:\/\//i.test(csp), 'CSP 不得放行 https 来源');
  assert.ok(!/0\.0\.0\.0/.test(csp), 'CSP 不得放行 0.0.0.0');
  assert.ok(!/localhost/i.test(csp), 'CSP 不得放行 localhost 别名');
  assert.ok(!/file:/i.test(csp), 'CSP 不得放行 file: 协议');
  assert.ok(!/\s\*(?:\s|;|$)/.test(csp), 'CSP 不得使用裸 * 通配来源');
});

test('2c. capabilities/default.json：最小权限，无 fs/shell/http 等危险插件权限', () => {
  const cap = JSON.parse(readApp('capabilities/default.json'));
  assert.equal(cap.identifier, 'default');
  assert.ok(Array.isArray(cap.windows) && cap.windows.length === 1 && cap.windows[0] === 'main',
    'capabilities.windows 必须严格仅含 ["main"]');
  assert.equal(cap.windows.includes('snowluma'), false, 'snowluma 子窗口不得获得任何 Tauri IPC 权限');
  assert.ok(Array.isArray(cap.permissions));
  for (const required of [
    'core:default',
    'core:window:allow-show',
    'core:window:allow-hide',
    'core:window:allow-set-focus',
    'core:window:allow-close',
    'allow-take-launch-token',
    'allow-open-snowluma-webui',
    'allow-window-control',
  ]) {
    assert.ok(cap.permissions.includes(required), `capabilities 缺少 ${required}`);
  }
  const allowlist = new Set([
    'core:default',
    'core:window:allow-show',
    'core:window:allow-hide',
    'core:window:allow-set-focus',
    'core:window:allow-close',
    'allow-take-launch-token',
    'allow-open-snowluma-webui',
    'allow-window-control',
  ]);
  assert.equal(cap.permissions.length, allowlist.size, 'capabilities 只能包含最小必要权限，不得夹带插件权限');
  for (const permission of cap.permissions) {
    assert.equal(typeof permission, 'string', '权限项必须是字符串标识符');
    assert.ok(allowlist.has(permission), `capabilities 出现未授权的最小权限清单外条目：${permission}`);
    assert.ok(
      !/(^|:)(fs|shell|http|path|process|dialog|clipboard|global-shortcut|opener|upload|sql|store)(:|$)/.test(permission),
      `capabilities 不得启用危险权限：${permission}`,
    );
  }
  // remote 只允许本机回环 /app 页面使用这套最小权限（/app 页面是外部来源，Tauri 2 IPC 需要显式 remote）。
  const remoteUrls = cap.remote?.urls ?? [];
  assert.ok(Array.isArray(remoteUrls) && remoteUrls.length === 1 && remoteUrls[0] === 'http://127.0.0.1:*');
  for (const url of remoteUrls) {
    assert.ok(url.startsWith('http://127.0.0.1:'), `remote.urls 只允许 127.0.0.1：${url}`);
  }
  assert.ok(!/tauri-plugin-(fs|shell|http)/.test(readApp('Cargo.toml')), 'Cargo.toml 不得引入 fs/shell/http 插件');
});

test('2d. Cargo.toml：Tauri 2 依赖与特性契约', () => {
  const cargo = readApp('Cargo.toml');
  assert.match(cargo, /tauri-build\s*=\s*\{\s*version\s*=\s*"2"/);
  assert.match(cargo, /tauri\s*=\s*\{[^}]*version\s*=\s*"2"[^}]*\}/);
  const tauriLine = cargo.split(/\r?\n/).find((line) => /^tauri\s*=/.test(line)) ?? '';
  assert.match(tauriLine, /features\s*=\s*\[[^\]]*"tray-icon"[^\]]*\]/);
  assert.match(tauriLine, /features\s*=\s*\[[^\]]*"image-png"[^\]]*\]/);
  assert.match(cargo, /tauri-plugin-single-instance\s*=\s*"2"/);
  assert.match(cargo, /tauri-plugin-global-shortcut\s*=\s*"2"/);
  assert.match(cargo, /serde\s*=\s*\{[^}]*version\s*=\s*"1"[^}]*features\s*=\s*\[[^\]]*"derive"[^\]]*\]/);
  assert.match(cargo, /serde_json\s*=\s*"1"/);
});

test('3a. src/main.rs + src/bridge.rs 生产代码总行数 <= 620 且覆盖关键契约', () => {
  const mainRs = readApp('src/main.rs');
  const bridgeRs = readApp('src/bridge.rs');
  const prodOnly = (src) => src.split(/\r?\n#\[cfg\(test\)\]\r?\n/)[0];
  const total = countLines(prodOnly(mainRs)) + countLines(prodOnly(bridgeRs));
  assert.ok(total > 80, `Rust 壳生产源码过短（${total} 行），疑似被截断`);
  assert.ok(total <= 620, `src/main.rs + src/bridge.rs 生产代码共 ${total} 行，超过 620 行上限`);

  const combined = `${mainRs}\n${bridgeRs}`;
  for (const marker of [
    'take_launch_token',
    'open_snowluma_webui',
    'window_control',
    'single_instance',
    'CREATE_NO_WINDOW',
    '0x08000000',
    'http://127.0.0.1:',
    'shutdown',
    'Alt+Space',
    'Stdio::piped()',
    'get-token',
    '--json-handshake',
    'stdin',
    'stdout',
  ]) {
    assert.ok(combined.includes(marker), `Rust 壳缺少关键契约标识：${marker}`);
  }
  assert.match(combined, /Alt\+Space|Modifiers::ALT[\s\S]{0,80}Code::Space|Code::SPACE/, '必须注册 Alt+Space 全局快捷键');
  assert.ok(
    /commands\(&\[\s*"take_launch_token"\s*,\s*"open_snowluma_webui"\s*,\s*"window_control"\s*\]\)/.test(readApp('build.rs')),
    'build.rs 必须为 take_launch_token、open_snowluma_webui 与 window_control 生成最小应用 ACL',
  );
});

test('3b. main.rs：托盘菜单、单实例、一次性 IPC、关闭拦截与优雅退出', () => {
  const mainRs = readApp('src/main.rs');
  assert.ok(mainRs.includes('fn is_trusted_main_window(window: &tauri::WebviewWindow, port: u16) -> bool'),
    'main.rs 必须提取 is_trusted_main_window 共享回环守卫');
  assert.ok(mainRs.includes('if window.label() != "main"'), 'is_trusted_main_window 必须拒绝非 main 窗口调用');
  for (const marker of [
    'window.url()',
    'url.scheme() == "http"',
    'url.host_str() == Some("127.0.0.1")',
    'url.port() == Some(port)',
  ]) {
    assert.ok(mainRs.includes(marker), 'is_trusted_main_window 缺少本机回环来源校验：' + marker);
  }
  assert.match(mainRs, /#\[tauri::command\][\s\S]{0,120}fn take_launch_token\(window: tauri::WebviewWindow, state: State<'_, AppState>\) -> Option<String>[\s\S]{0,200}is_trusted_main_window\(&window, state\.bridge\.port\(\)\)/);
  assert.ok(mainRs.includes('state.bridge.take_token()'), 'take_launch_token 必须委托 BridgeHandle::take_token');
  assert.match(mainRs, /#\[tauri::command\][\s\S]{0,120}fn window_control\(window: tauri::WebviewWindow, state: State<'_, AppState>, action: String\) -> Result<bool, String>[\s\S]{0,200}is_trusted_main_window\(&window, state\.bridge\.port\(\)\)/);
  for (const action of ['"drag"', '"minimize"', '"toggle-maximize"', '"is-maximized"', '"hide"']) {
    assert.ok(mainRs.includes(`${action} =>`), `window_control 缺少受控动作 ${action}`);
  }
  assert.ok(mainRs.includes('BridgeHandle::launch()'), 'setup 必须捕获 BridgeHandle::launch() 错误');
  assert.ok(mainRs.includes('show_fatal_dialog("小鲸鱼启动失败", &body)'), 'launch 失败必须弹出友好中文错误提示');
  assert.ok(mainRs.includes('MessageBoxW'), 'Windows 下必须使用原生 MessageBoxW 提示启动失败');
  assert.ok(mainRs.includes('std::process::exit(1)'), 'launch 失败必须以退出码 1 友好退出而非 panic');
  assert.ok(mainRs.includes('tauri_plugin_single_instance::init'), '必须挂载 tauri-plugin-single-instance');
  assert.ok(mainRs.includes('get_webview_window("main")'), '单实例回调必须聚焦已有主窗口');
  assert.ok(mainRs.includes('TrayIconBuilder'), '必须创建系统托盘');
  assert.ok(mainRs.includes('显示小鲸鱼') && mainRs.includes('隐藏到托盘') && mainRs.includes('退出小鲸鱼'), '托盘菜单三项文案必须齐全');
  assert.ok(mainRs.includes('Menu::with_items') && mainRs.includes('MenuItem::with_id'), '托盘菜单必须使用 Tauri 2 Menu/MenuItem API');
  assert.ok(mainRs.includes('TrayIconEvent') && mainRs.includes('MouseButton') && mainRs.includes('MouseButtonState'));
  assert.ok(mainRs.includes('GlobalShortcutExt') && mainRs.includes('Shortcut') && mainRs.includes('ShortcutState'));
  assert.ok(mainRs.includes('WindowEvent::CloseRequested') && mainRs.includes('api.prevent_close()'), '关闭按钮必须拦截并隐藏到托盘');
  assert.ok(mainRs.includes('shutdown_bridge(app)') && mainRs.includes('app.exit(0)'), '退出菜单必须先 shutdown 桥接再 exit');
  assert.ok(mainRs.includes('RunEvent::Exit'), 'RunEvent::Exit 必须兜底关闭桥接');
  assert.ok(mainRs.includes('window.navigate('), '必须把主窗口运行时导航到本机 /app');
  assert.ok(mainRs.includes('tauri::Url'), '必须使用 tauri::Url 解析握手 URL');
  assert.ok(mainRs.includes('tauri::generate_context!()'), '必须使用 tauri::generate_context!()');

  // v233：SnowLuma 子窗口入口、托盘菜单与 invoke_handler 注册契约。
  assert.ok(mainRs.includes('MenuItem::with_id(app, "snowluma", "打开 QQ 网关 (SnowLuma)"'),
    '托盘菜单必须包含「打开 QQ 网关 (SnowLuma)」入口');
  assert.match(mainRs, /"snowluma"\s*=>\s*\{[\s\S]{0,120}std::thread::spawn\(move \|\| \{ let _ = open_snowluma_window\(&handle, None\); \}\);/,
    '托盘 snowluma 菜单项必须在独立线程调用 open_snowluma_window 防止 WebView2 STA 死锁');
  assert.ok(mainRs.includes('#[tauri::command]') && mainRs.includes('async fn open_snowluma_webui(app: AppHandle, url: Option<String>) -> Result<String, String>'),
    'main.rs 必须定义 async fn open_snowluma_webui 命令防止 WebView2 STA 死锁');
  assert.ok(mainRs.includes('tauri::async_runtime::spawn_blocking'),
    'open_snowluma_webui 必须使用 tauri::async_runtime::spawn_blocking 执行窗口构建');
  assert.ok(mainRs.includes('generate_handler![take_launch_token, open_snowluma_webui, window_control]'),
    'invoke_handler 必须同时注册 take_launch_token、open_snowluma_webui 与 window_control');
  assert.ok(mainRs.includes('fn validate_snowluma_url(raw: &str) -> Result<tauri::Url, String>'),
    'main.rs 必须提供 validate_snowluma_url 回环硬校验');
  for (const marker of [
    'raw.starts_with("http://127.0.0.1:")',
    'url.scheme() == "http"',
    'url.host_str() == Some("127.0.0.1")',
    'url.username().is_empty()',
    'url.password().is_none()',
    'matches!(url.port(), Some(1..=65535))',
    'matches!(url.path(), "/" | "")',
    'url.query().is_none()',
    'url.fragment().is_none()',
  ]) {
    assert.ok(mainRs.includes(marker), 'validate_snowluma_url 缺少回环校验：' + marker);
  }
  assert.ok(mainRs.includes('get_webview_window("snowluma")') && mainRs.includes('WebviewWindowBuilder::new(app, "snowluma", tauri::WebviewUrl::External(url.clone()))'),
    'snowluma 子窗口必须按 label 复用或以 External URL 新建');
  assert.ok(mainRs.includes('if window.label() == "main"'), '关闭到托盘拦截必须仅作用于 main 窗口');
});

test('3c. bridge.rs：CREATE_NO_WINDOW、回环 URL 硬校验、一次性令牌与 shutdown', () => {
  const bridgeRs = readApp('src/bridge.rs');
  assert.ok(bridgeRs.includes('const CREATE_NO_WINDOW: u32 = 0x08000000;'), '必须保留 CREATE_NO_WINDOW 常量');
  assert.ok(bridgeRs.includes('creation_flags(CREATE_NO_WINDOW)'), 'Windows 子进程必须设置 CREATE_NO_WINDOW');
  assert.ok(bridgeRs.includes('#[cfg(windows)]'), 'CREATE_NO_WINDOW 必须仅在 Windows 下启用');
  assert.ok(bridgeRs.includes('http://127.0.0.1:'), '必须硬校验回环前缀');
  assert.ok(bridgeRs.includes('.starts_with(LOOPBACK_PREFIX)'), '必须 starts_with 校验 url 以 http://127.0.0.1: 开头');
  assert.ok(bridgeRs.includes('port == 0') && bridgeRs.includes('u16::MAX'), '必须校验端口 1..65535');
  assert.ok(bridgeRs.includes('host_str() != Some("127.0.0.1")'), '必须校验 URL host 为 127.0.0.1');
  assert.ok(bridgeRs.includes('parsed.path() != "/app"'), '必须校验 URL path 为 /app');
  assert.ok(bridgeRs.includes('terminate(&mut child)'), '握手被拒绝时必须立即终止子进程');
  assert.ok(bridgeRs.includes('stderr(Stdio::piped())'), '启动器 stderr 必须改为 Stdio::piped() 收集尾部');
  assert.ok(bridgeRs.includes('recv_timeout'), 'stdout 握手必须使用 recv_timeout 实现超时保护');
  assert.ok(bridgeRs.includes('Duration::from_secs(25)'), 'stdout 握手总超时应为 25s');
  assert.ok(bridgeRs.includes('Some("error") =>'), '必须识别启动器 event=="error" 事件');
  assert.ok(bridgeRs.includes('启动失败（{code}）：{message}'), 'error 事件必须透传「启动失败（code）：message」格式');
  assert.ok(bridgeRs.includes('启动器未完成握手（进程已退出或 25 秒超时）'), 'EOF/超时必须返回明确的握手未完成提示');

  // 令牌只经 stdin 写入 get-token 并从 stdout 读回，绝不拼进命令行参数或 URL。
  assert.ok(bridgeRs.includes('"tools/standalone-launcher.mjs"') && bridgeRs.includes('"scripts/standalone-launcher.mjs"'), '必须优先查找 tools/standalone-launcher.mjs 并兼容回退');
  assert.ok(bridgeRs.includes('.arg("--json-handshake")'), '必须启用 --json-handshake');
  assert.ok(bridgeRs.includes('get-token'), '必须经 stdin 请求 get-token');
  assert.match(bridgeRs, /writeln!\(stdin, "\{\{\\"cmd\\":\\"get-token\\"\}\}"\)|write_all\(b"\{\\"cmd\\":\\"get-token\\"\}\\n"\)/, '必须向 stdin 写 get-token');
  assert.ok(bridgeRs.includes('{\\"cmd\\":\\"shutdown\\"}'), '必须向 stdin 写 shutdown');
  assert.ok(!/\.arg\([^)]*token/i.test(bridgeRs), '不得把令牌作为命令行参数传给启动器');
  assert.ok(!/\?token=|&token=|token=\{\}/.test(bridgeRs), '不得把令牌拼进 URL');
  assert.ok(!/format!\([^)]*token/i.test(bridgeRs), '不得把令牌格式化进任何对外字符串');

  assert.ok(bridgeRs.includes('launch_token: Mutex<Option<String>>'), 'BridgeHandle 必须管理 launch_token: Mutex<Option<String>>');
  assert.match(bridgeRs, /pub fn take_token\(&self\) -> Option<String>[\s\S]{0,200}slot\.clone\(\)/, 'take_token 必须返回当前有效令牌的副本供主窗口刷新后重复使用');
  assert.ok(bridgeRs.includes('pub fn shutdown(&self)'), 'BridgeHandle 必须提供 shutdown(&self)');
  assert.ok(bridgeRs.includes('impl Drop for BridgeHandle'), 'BridgeHandle 必须实现 Drop 兜底清理');
  assert.ok(bridgeRs.includes('child.kill()') && bridgeRs.includes('child.wait()'), 'shutdown 超时必须兜底强杀并回收子进程');
  for (const field of ['child: Mutex<Child>', 'stdin: Mutex<Option<ChildStdin>>', 'port: u16', 'reused: bool']) {
    assert.ok(bridgeRs.includes(field), `BridgeHandle 必须持有字段 ${field}`);
  }
});

test('3d. 零后台监视 / 零遥测：Rust 壳不包含截屏、剪贴板、键盘钩子或遥测', () => {
  const combined = `${readApp('src/main.rs')}\n${readApp('src/bridge.rs')}`;
  for (const banned of [
    /screenshot/i,
    /clipboard/i,
    /SetWindowsHookEx/i,
    /GetAsyncKeyState/i,
    /keylog/i,
    /telemetry/i,
    /analytics/i,
    /remote-debugging/i,
  ]) {
    assert.ok(!banned.test(combined), `Rust 壳不得出现后台监视/遥测实现：${banned}`);
  }
});

test('4a. 图标合法性：icon.png 为 256x256 RGBA PNG，icon.ico 为多尺寸合法 ICO', () => {
  const png = fs.readFileSync(appPath('icons/icon.png'));
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'icon.png 必须是合法 PNG');
  assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  assert.equal(png.readUInt32BE(16), 256);
  assert.equal(png.readUInt32BE(20), 256);
  assert.equal(png[24], 8, 'PNG 位深必须为 8');
  assert.equal(png[25], 6, 'PNG 颜色类型必须为 6（RGBA）');
  const sourcePng = fs.readFileSync(path.join(REPO_ROOT, 'web', 'assets', 'whale-pixel-idle.png'));
  assert.ok(png.equals(sourcePng), 'icon.png 应直接取自仓内像素鲸图标（无版权风险）');

  const ico = fs.readFileSync(appPath('icons/icon.ico'));
  assert.equal(ico.readUInt16LE(0), 0, 'ICO reserved 必须为 0');
  assert.equal(ico.readUInt16LE(2), 1, 'ICO type 必须为 1');
  const count = ico.readUInt16LE(4);
  assert.ok(count >= 4, `icon.ico 应包含多尺寸（当前 ${count} 项）`);
  const sizes = new Set();
  for (let i = 0; i < count; i++) {
    const base = 6 + i * 16;
    const w = ico[base] === 0 ? 256 : ico[base];
    const h = ico[base + 1] === 0 ? 256 : ico[base + 1];
    assert.equal(w, h, 'ICO 条目必须为正方形');
    sizes.add(w);
    const bytes = ico.readUInt32LE(base + 8);
    const offset = ico.readUInt32LE(base + 12);
    assert.ok(bytes > 0 && offset + bytes <= ico.length, 'ICO 条目偏移/长度越界');
    const headerSize = ico.readUInt32LE(offset);
    assert.ok(headerSize === 40 || ico.readUInt32BE(offset) === 0x89504e47, 'ICO 条目必须是 BMP DIB 或 PNG');
  }
  for (const size of [16, 32, 48, 256]) {
    assert.ok(sizes.has(size), `icon.ico 缺少 ${size}x${size} 尺寸`);
  }
});

test('4b. .github/workflows/desktop-build.yml 契约', () => {
  const yml = readWorkflow();
  assert.match(yml, /^name:\s*Desktop Build \(Tauri 2\.0\)\s*$/m, '工作流 name 必须为 Desktop Build (Tauri 2.0)');
  assert.match(yml, /^on:\s*$/m, '工作流必须声明 on 触发器');
  assert.ok(yml.includes('workflow_dispatch'), '必须支持 workflow_dispatch');
  assert.ok(yml.includes('tags:'), '必须支持 tag 触发');
  assert.ok(yml.includes("'v*'") || yml.includes('"v*"') || /\bv\*\b/.test(yml), '必须匹配 v* 标签');
  assert.match(yml, /^permissions:\s*$/m, '必须声明顶层 permissions');
  assert.match(yml, /^permissions:\s*contents:\s*read\s*$/m, '必须声明最小权限 permissions: contents: read');
  assert.match(yml, /^  desktop-windows:\s*$/m, '必须声明 desktop-windows job');
  assert.match(yml, /^\s+runs-on:\s*windows-latest\s*$/m, 'job 必须运行在 windows-latest');
  assert.ok(yml.includes('actions/checkout@v4'));
  assert.ok(yml.includes('dtolnay/rust-toolchain@stable'));
  assert.ok(yml.includes('actions/setup-node@v4'));
  assert.match(yml, /node-version:\s*['"]?22['"]?/, 'setup-node 必须为 Node 22');
  assert.match(yml, /swatinem\/rust-cache@v2/i, '必须使用 swatinem/rust-cache@v2');
  assert.match(yml, /workspaces:\s*apps\/desktop-tauri/, 'rust-cache 必须指向 apps/desktop-tauri');
  assert.ok(yml.includes('npm install -g @tauri-apps/cli@2'), '必须安装 @tauri-apps/cli@2');
  assert.match(yml, /--bundles\s+nsis/, '必须使用 --bundles nsis 构建 NSIS 目标');
  assert.ok(yml.includes('apps/desktop-tauri'), '构建/上传必须限定在 apps/desktop-tauri');
  assert.ok(yml.includes('upload-artifact'), '必须使用 upload-artifact 上传安装包');
  assert.ok(yml.includes('actions/upload-artifact@v4'), '必须使用 actions/upload-artifact@v4');
  assert.ok(yml.includes('apps/desktop-tauri/target/release/bundle/nsis/*.exe'), '必须上传 NSIS 安装包通配路径');
  assert.ok(yml.includes('if-no-files-found: error'), '安装包缺失时上传必须失败');
  assert.ok(yml.includes('nsis'), '必须构建 NSIS 目标');
  assert.ok(yml.includes('*.exe'), '必须上传 .exe 安装包');
  assert.ok(!/pull_request_target/.test(yml), '不得使用 pull_request_target');
  assert.ok(!/contents:\s*write/.test(yml), '不得授予 contents: write');
  assert.ok(!/secrets\./.test(yml), '工作流不得引用任何 secrets');
  assert.ok(!/secrets:\s*\n/.test(yml) || !/secrets:\s*inherit/.test(yml), '工作流不得声明 secrets');
  assert.ok(!/secrets\.|SECRET|TOKEN|PASSWORD/i.test(yml.replace(/allow-take-launch-token/gi, '')), '工作流不得打印或写入任何密钥');
});

test('5. tools/audit-cases.mjs 末尾登记 test-desktop-tauri-contract.mjs', () => {
  const casesFile = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'audit-cases.mjs'), 'utf8');
  assert.ok(casesFile.includes(`'${CONTRACT_CASE}'`), 'audit-cases.mjs 必须登记契约测试');
  assert.equal(auditCases[auditCases.length - 1], CONTRACT_CASE, '契约测试必须登记在 audit-cases.mjs 末尾');
  const launcherIndex = auditCases.indexOf('standalone-launcher.test.mjs');
  assert.ok(launcherIndex >= 0, '应保留既有 test-standalone-launcher.mjs 登记');
  assert.ok(auditCases.indexOf(CONTRACT_CASE) > launcherIndex, '契约测试应追加在既有条目之后');
  assert.ok(new Set(auditCases).size === auditCases.length, 'audit-cases.mjs 不得出现重复登记');
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'tests', CONTRACT_CASE)));
});

test('6. README 说明桌面壳边界与构建方式', () => {
  const readme = readApp('README.md');
  for (const marker of ['take_launch_token', 'window_control', 'open_snowluma_webui', 'decorations', '127.0.0.1', 'Alt+Space', '托盘', 'nsis', 'windows-latest', 'CREATE_NO_WINDOW']) {
    assert.ok(readme.includes(marker), `README 缺少关键说明：${marker}`);
  }
  assert.ok(/零后台监视|无后台截屏|无遥测/.test(readme), 'README 应明确零后台监视/无遥测边界');
});
