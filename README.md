<p align="center">
  <img src="assets/banner.png" alt="小鲸鱼 · XiaoJingYu" width="100%">
</p>

<h1 align="center">小鲸鱼 · XiaoJingYu</h1>

<p align="center">

本地优先的桌面与 IM 个人 AI 助手 · **v2.0.0**

</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-2.0.0-0A66C2?style=flat-square">
  <img alt="node" src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022.13-339933?style=flat-square&logo=nodedotjs&logoColor=white">
  <img alt="platform" src="https://img.shields.io/badge/Windows-Tauri_2-24C8DB?style=flat-square&logo=tauri&logoColor=white">
  <img alt="stars" src="https://img.shields.io/github/stars/Frostyume/xiaojingyu?style=flat-square">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-3DA639?style=flat-square">
</p>

<p align="center">
  <a href="README.md">简体中文</a> |
  <a href="README.en.md">English</a> |
  <a href="https://github.com/Frostyume/xiaojingyu/releases/latest">下载安装包</a> |
  <a href="https://frostyume.github.io/xiaojingyu/">在线功能手册</a> |
  <a href="CHANGELOG.md">更新日志</a>
</p>

---

## 简介

**小鲸鱼（XiaoJingYu）** 是一款本地优先（Local-First）的个人 AI 助手，提供 Windows 原生桌面端与 QQ/IM 双端交互。

它面向持续性的日常与科研协作场景：通过本地监听追踪邮箱、日历、GitHub 仓库与学术论文，仅在内容变化时推送精简摘要；常用功能开关、参数调整与状态查询由本地规则直接执行，不消耗大模型 Token；系统会在空闲时段自动归类与提炼对话记录，沉淀为长期记忆，并对未决事项持续跟进。

全部记忆、配置与凭据均存储在本地 SQLite 与加密 `.whale` 归档中，无需云端中转。外部信息源默认只读并自动过滤验证码等敏感内容，任何外发或删除类写操作均需人工确认后执行。

<p align="center">
  <img src="assets/demo-walkthrough.gif" alt="小鲸鱼实操演示（20 秒脱敏录屏）" width="100%">
</p>

## 核心能力

- **首次引导与免 QQ 速递**：首次启动提供 3 步配置引导，可在不接入 QQ 的情况下于 30 秒内完成桌面工作台体验与首个雷达源试检；支持按场景启用**科研 / 开发者 / 日常**雷达包（只读映射到合法配置开关，不触碰高风险写操作）。
- **只读信息监听与变更摘要**：本地增量监听 QQ 邮箱 IMAP（`PEEK` 只读不标已读、过滤 OTP/验证码、14 天摘要缓存）、飞书只读 CalDAV 日程、GitHub 仓库（可复用本机 `gh` 登录与自动发现主力仓库）及 arXiv / OpenAlex 学术论文中文速递。仅在出现新变化时推送，首次同步仅建立基线。
- **双端 0-Token 规则控制**：桌面端工作台与 QQ 主人私聊共享同一套确定性控制平面，支持自然语言开关功能、维护 8 个配置列表（如 `paper.keywords`、`github.repos`）、即时触发检查并回传富内容回执。
- **长期记忆整理与认知周报**：空闲时段执行碎片归类、规律蒸馏与提案制安全清理，并生成**认知成长周报**与轻量 SVG **记忆簇图谱**（只读汇总近 7 天本地数据，删除提案需人工确认）。对邮件异常与模糊待办维持持续追问。
- **轻量手机推送与安全边界**：除可选 QQ（SnowLuma）双端外，支持飞书自定义机器人 Webhook 与 Telegram Bot 单向提醒，内置三重硬锁（`enabled: false`、`dryRun: true`、`outboundArmed: false`）、HTTPS 官方域名白名单、`redirect: 'error'` 与敏感内容拦截。
- **一键诊断与白名单自愈**：提供 6 项只读运行健康检测（端口、SQLite、模型连通性等）与严格白名单安全修复动作（补齐目录、清理超 24h 临时文件、配置平滑补齐、重排调度、刷新摘要缓存），不删除数据库或凭据，不终止外部进程。
- **双外观模式与原生桌面壳**：极薄 Tauri 2.0 桌面壳支持系统托盘、`Alt+Space` 全局呼出及零 IPC 权限隔离的 SnowLuma 子窗口；界面提供「标准模式（深海星图）」与「简约模式（淡蓝清爽）」实时切换。

## 实测省流账单口径（脱敏样本）

本地调控器记录了实际运行中由确定性规则拦截或静默同步的次数，并与允许调用大模型的次数严格分开统计（下表取自本机脱敏聚合快照，仅作机制说明，**估算节省量不等同于厂商真实计费账单**）：

| 统计维度 | 样本计数 | 统计口径说明 |
| --- | :---: | --- |
| 确定性控制指令（`deterministicCommands`） | 12 | 功能开关、状态查询、列表增删与手动触发等走本地规则直接完成，**未调用大模型** |
| 静默同步 / 确定性整理（`zeroTokenSyncs`） | 132 | 含 130 次邮箱静默轮询（无新非敏感邮件）与 2 次确定性记忆整理，**未调用大模型** |
| 放行大模型调用（`llmCallsAllowed`） | 5 | 仅针对需要语义理解的反思/摘要任务放行，对应真实服务商 API `usage` 计费 |
| 估算节省 Token（`estimatedTokensSaved`） | ~92,000 | 基于本地规则与缓存命中的保守估算值，与厂商实际账单 `usage` 独立统计 |

## 界面预览

| 标准模式 · 对话与省流统计 | 标准模式 · 今日概览 |
| :---: | :---: |
| <img src="assets/screenshots/v2-chat-standard.png" alt="标准模式 · 对话与省流统计" width="100%"> | <img src="assets/screenshots/v2-brief-standard.png" alt="标准模式 · 今日概览" width="100%"> |
| **标准模式 · 梦境记忆日志** | **简约模式 · 应用中心** |
| <img src="assets/screenshots/v2-dream-standard.png" alt="标准模式 · 梦境记忆日志" width="100%"> | <img src="assets/screenshots/v2-apps-minimal.png" alt="简约模式 · 应用中心" width="100%"> |

## 安装与校验

### 下载 Windows 安装包

前往 [最新 Release](https://github.com/Frostyume/xiaojingyu/releases/latest) 下载 `XiaoJingYu_2.0.0_x64-setup.exe`（国内可克隆 [Gitee 镜像](https://gitee.com/frostyume/xiaojingyu)）。

仓库提供 `tools/gen-release-manifest.mjs` 与手动触发的 `.github/workflows/release-package.yml`，可产出 Tauri 2 兼容的 `latest.json` 与 `SHA256SUMS.txt` 校验文件：

```powershell
Get-FileHash .\XiaoJingYu_2.0.0_x64-setup.exe -Algorithm SHA256
```

> **Windows SmartScreen 说明**：未配置商业 Authenticode 代码签名证书或未上架 Microsoft Store 前，Windows 首次运行独立 `.exe` 安装包可能弹出 SmartScreen 未知发布者提示；Tauri 更新签名仅校验更新包来源，不能替代系统级 Authenticode 签名。详见 [docs/guides/DISTRIBUTION-SIGNING.md](docs/guides/DISTRIBUTION-SIGNING.md)。

### 从源码运行（仅桌面端，无需 QQ）

```powershell
git clone https://github.com/Frostyume/xiaojingyu.git
cd xiaojingyu
npm ci
npm run standalone
```

启动后访问 `http://127.0.0.1:3100/app`，使用 `state/console-token` 中的令牌登录工作台。如需在隔离临时目录试用而不影响既有配置：

```powershell
node .\tools\whale-trial.mjs "<DSH 运行时目录>"
```

### 接入 QQ 双端（可选）

1. 复制 `config.example.json` 为 `config.json`，填写主人 QQ 号与模型配置（`allow.groups` 默认留空）。
2. 在桌面端侧栏打开「QQ 网关」（独立零 IPC 权限子窗口），登录 SnowLuma 并启用 OneBot WS（`3001`）与 HTTP（`3000`）。
3. 执行 `npm run doctor` 自检，通过后运行 `bin\boot.cmd` 启动常驻进程；若同时使用 DeepSeek Harness 桌面端，可执行 `node tools/install-dsh.mjs`。

<details>
<summary>使用本地代码助手辅助部署</summary>

> 请在 Windows 上部署 <https://github.com/Frostyume/xiaojingyu>（国内可用 <https://gitee.com/frostyume/xiaojingyu>）。先阅读 `docs/guides/AGENT_DEPLOY.md` 并按步骤完成依赖安装、`config.json` 模板、`install-dsh`（含 `whale-workspace`）和 `npm run doctor`。SnowLuma 登录、QQ 号、白名单与模型名称由我本人填写；请勿打印或上传 `config.json` 与 `state/` 中的令牌、Cookie 或真实号码。

</details>

## 文档与手册

完整功能与工具检索请访问 **[在线交互功能手册](https://frostyume.github.io/xiaojingyu/)**（支持 `/` 即时搜索、中英切换与深浅主题）。

| 文档 | 内容 |
| --- | --- |
| [docs/guides/RADAR-PACKS.md](docs/guides/RADAR-PACKS.md) | 科研 / 开发者 / 日常场景雷达包与轻量手机推送（飞书 Webhook / Telegram） |
| [docs/guides/DISTRIBUTION-SIGNING.md](docs/guides/DISTRIBUTION-SIGNING.md) | `latest.json`、`SHA256SUMS.txt`、更新签名与 SmartScreen 说明 |
| [docs/guides/WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md) | 桌面工作台、任务委托与 `.whale` 加密归档 |
| [docs/guides/MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) · [TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md) | 手动部署步骤与常见报错排查 |
| [docs/guides/CAPABILITIES.md](docs/guides/CAPABILITIES.md) · [INNER_LIFE.md](docs/guides/INNER_LIFE.md) | 工具清单、内心生活与梦境记忆机制 |
| [docs/guides/SECURITY_BASELINE.md](docs/guides/SECURITY_BASELINE.md) · [PRIVACY.md](docs/guides/PRIVACY.md) | 安全边界、权限隔离与隐私扫描说明 |
| [docs/README.md](docs/README.md) · [FOLDER_MAP.md](docs/FOLDER_MAP.md) | 文档总索引与目录结构 |

<details>
<summary>展开查看运行架构图</summary>
<br>
<p align="center">
  <img src="assets/diagrams/architecture.png" width="100%" alt="运行架构图">
</p>
</details>

## 运行要求与开源协议

- 面向单机 **Windows 10 / 11**。纯文字、规则控制与轻量本机朗读无需独显；如需本地神经语音合成，建议配备 6 GB 以上显存的 NVIDIA 显卡。
- 基于 MIT 协议的 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)（`v0.2.0-r4`）演进，致谢上游作者以及 [SnowLuma](https://github.com/SnowLuma/SnowLuma) 与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，详见 [UPSTREAM.md](UPSTREAM.md) 与 [NOTICE](NOTICE)。
- SnowLuma 为独立第三方项目，与腾讯及 QQ 无隶属关系，使用前请遵守相关协议。
- 源代码采用 **MIT License** 开源。
