# 小鲸鱼桌面壳（`apps/desktop-tauri/`）

方案 2：极薄 Tauri 2.0 桌面壳（Windows WebView2 + 系统托盘 + `Alt+Space` 全局呼出，被占用时自动回退 `Ctrl+Alt+Space`，均被占用仅告警）。
**不写第二套 UI** —— WebView 只加载本机回环 `http://127.0.0.1:<port>/app`，与独立 Web 工作台（方案 1）、DSH 插件共用同一份 `integrations/dsh/whale-workspace/lib/client.js`。

## 目录结构

| 文件 | 作用 |
| --- | --- |
| `Cargo.toml` | Tauri 2 依赖：`tray-icon`、`image-png`、`tauri-plugin-single-instance`、`tauri-plugin-global-shortcut`、`serde`、`serde_json` |
| `build.rs` | `tauri-build` + `AppManifest::new().commands(&["take_launch_token", "open_snowluma_webui", "window_control"])`，为三条应用命令生成最小 ACL 权限 `allow-take-launch-token`、`allow-open-snowluma-webui`、`allow-window-control` |
| `tauri.conf.json` | 产品名 `小鲸鱼`、标识 `io.frostyume.xiaojingyu`、主窗口 1280×820（最小 720×540、`decorations: false` + `shadow: true` 自绘标题栏保留阴影）、CSP 仅放行 `127.0.0.1`（含 `frame-src http://127.0.0.1:*`）、`bundle.targets: ["nsis"]`、`frontendDist: "dist"` |
| `capabilities/default.json` | 最小权限：`core:default` + 主窗口 show/hide/set-focus/close + `allow-take-launch-token` + `allow-open-snowluma-webui` + `allow-window-control`；`windows` 仅 `["main"]`，`remote.urls` 仅 `http://127.0.0.1:*`；**不含** `fs` / `shell` / `http` 等插件权限 |
| `icons/icon.png` | 256×256 RGBA 像素鲸图标（取自仓内 `web/assets/whale-pixel-idle.png`） |
| `icons/icon.ico` | 由同一像素鲸生成的 16/32/48/256 多尺寸 Windows 图标（`tauri-build` 生成 Windows 资源必需） |
| `dist/index.html` | 极简本地启动过渡页（`tauri::generate_context!()` 编译期嵌入，运行时立即导航到 `/app`） |
| `src/bridge.rs` | `BridgeHandle`：拉起启动器、硬校验 `http://127.0.0.1:<port>/app`、私有管道取一次性令牌、`shutdown()` / `Drop` 兜底 |
| `src/main.rs` | 托盘菜单（显示小鲸鱼 / 隐藏到托盘 / 打开 QQ 网关 (SnowLuma) / 退出小鲸鱼）、`is_trusted_main_window` 回环守卫、`take_launch_token` / `window_control` / `async fn open_snowluma_webui` 命令、原生 SnowLuma 子窗口（零 IPC 权限）、单实例聚焦、`Alt+Space` 切换显隐（被占用自动回退 `Ctrl+Alt+Space`，均被占用仅告警）、关闭按钮隐藏到托盘（仅 `main`） |
| `../../.github/workflows/desktop-build.yml` | GitHub Actions `windows-latest` 免费构建 NSIS `.exe` 安装包并上传 artifact |

## 启动流程（零命令行/零 URL 令牌）

1. Rust 壳用 `node tools/standalone-launcher.mjs --json-handshake` 拉起启动器；
   Windows 下带 `CREATE_NO_WINDOW`（`0x08000000`），无控制台黑框闪烁。
2. 从 stdout 首行读取 `{"event":"ready",...}`，**硬校验** `url` 必须以 `http://127.0.0.1:` 开头、端口 `1..65535`、`scheme/host/port/path(/app)` 完全一致，否则立即终止子进程并报错退出。
3. 向 stdin 写入 `{"cmd":"get-token"}`，把返回的 `{"event":"token","token":"..."}` 存入 `Mutex<Option<String>>`。
4. 主窗口从过渡页 `dist/index.html` 导航到 `http://127.0.0.1:<port>/app`；`/app/host-bridge.js` 通过 `window.__TAURI_INTERNALS__.invoke('take_launch_token')` 一次性取走令牌（取出即清空，二次调用返回 `null`）。
5. 托盘菜单：`显示小鲸鱼`（显示并聚焦）、`隐藏到托盘`、`打开 QQ 网关 (SnowLuma)`、`退出小鲸鱼`（`bridge.shutdown()` 后 `app.exit(0)`）。
   `打开 QQ 网关 (SnowLuma)` 复用/创建 label 为 `snowluma` 的原生子窗口，导航到 SnowLuma WebUI；关闭 `snowluma` 仅关闭该子窗口，不影响主窗口与桥接。
   关闭按钮只隐藏主窗口到托盘，不杀进程；`RunEvent::Exit` 与 `Drop for BridgeHandle` 双重兜底 `shutdown()`。
6. `async fn open_snowluma_webui` 命令接收可选 `url`（缺省回退 `http://127.0.0.1:5099`），通过 `tauri::async_runtime::spawn_blocking`（托盘菜单通过 `std::thread::spawn`）在工作线程打开或复用 `"snowluma"` 子窗口，避免 Windows WebView2 主线程 STA 死锁；硬校验回环 `http://127.0.0.1:<port>`（`http` 协议、host 恰为 `127.0.0.1`、无用户名/密码、端口 `1..65535`、无子路径/查询/片段），窗口 1100×760，最小 720×520，居中，标题 `SnowLuma · QQ 网关`。
   `window_control` 命令经 `is_trusted_main_window` 校验后，为 `decorations: false` 自绘标题栏提供受控动作白名单：`drag`、`minimize`、`toggle-maximize`、`is-maximized`、`hide`（前端无需额外的 `core:window:*` 拖拽/最大化权限）。
7. 全局快捷键默认 `Alt+Space`（仅响应按下事件）切换主窗口显隐与聚焦；被占用时自动回退 `Ctrl+Alt+Space`，均被占用仅告警不崩溃（仍可通过系统托盘显隐）；重复启动会由 `tauri-plugin-single-instance` 聚焦已有窗口。

## 安全边界

- WebView 仅加载本机回环 `http://127.0.0.1:<port>/app`；CSP 仅放行 `'self'`、`data:`（图片）与 `http://127.0.0.1:*`。
- 令牌只走私有 stdin/stdout 管道 + 一次性 IPC 命令，不落命令行参数、不落 URL、不落 localStorage。
- ACL 的 `remote.urls` 只放行 `http://127.0.0.1:*`，`windows` 仅绑定 `main`，只多授 `allow-take-launch-token`、`allow-open-snowluma-webui` 与 `allow-window-control`；未引入 `tauri-plugin-fs` / `shell` / `http` 等危险插件。
- `snowluma` 子窗口不在 capabilities 的 `windows` 列表中，**零 Tauri IPC 权限**；它直接从本机回环加载 SnowLuma WebUI，壳不剥离或绕过 SnowLuma 的任何 `X-Frame-Options` / CSP 响应头。
- 无后台截屏、无剪贴板监听、无键盘钩子、无遥测；`Alt+Space`（被占用时回退 `Ctrl+Alt+Space`，均被占用仅告警）只在用户显式按键时切换窗口显隐。

## 环境变量（可选）

| 变量 | 说明 |
| --- | --- |
| `XIAOJINGYU_ROOT` / `QQ_BRIDGE_ROOT` | 仓库根目录（含 `tools/standalone-launcher.mjs`）；默认从当前 exe 向上查找，找不到再回退当前目录 |
| `XIAOJINGYU_STATE_DIR` | 透传 `--state-dir` 给启动器（自定义 `state/` 目录） |
| `XIAOJINGYU_NODE` | 指定 node 可执行文件；默认使用 `PATH` 上的 `node` |

## 本地验证与构建

离线契约测试（不需要 Rust）：

```powershell
node --check tests/desktop-tauri-contract.test.mjs tools/audit-cases.mjs
node --test tests/desktop-tauri-contract.test.mjs
```

本机真实编译（需 Rust stable + VS 2022 MSVC Build Tools + Windows SDK + WebView2 Runtime，本机已具备时）：

```powershell
cd apps/desktop-tauri
cargo check
```

开发运行（本机已安装 `@tauri-apps/cli@2` 时）：在仓库根可先用 `npm run standalone` 启动独立 Web 工作台 `/app`，或在 `apps/desktop-tauri` 执行 `tauri dev`；需 `node` 在 `PATH` 上且仓库内存在 `tools/standalone-launcher.mjs`。

## GitHub Actions 免费构建

`.github/workflows/desktop-build.yml` 在 `workflow_dispatch` 或推送 `v*` 标签时触发：
`windows-latest` + `dtolnay/rust-toolchain@stable` + `actions/setup-node@v4`（Node 22）+ `swatinem/rust-cache@v2`（`workspaces: apps/desktop-tauri`）+ `npm install -g @tauri-apps/cli@2`，
在 `apps/desktop-tauri` 执行 `tauri build --bundles nsis`，并通过 `actions/upload-artifact@v4` 上传 `apps/desktop-tauri/target/release/bundle/nsis/*.exe`。
工作流仅声明 `permissions: contents: read`，不读取也不写入任何密钥。
