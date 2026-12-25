<p align="center">
  <img src="assets/banner.png" alt="小鲸鱼 2.0 · 本地优先 Personal Agent 与 QQ 陪伴 AI" width="100%">
</p>

<h1 align="center">小鲸鱼 Xiaojingyu 2.0</h1>

<p align="center">
  <b>本地优先、可控安全的双端 Personal Agent：在 DeepSeek Harness 桌面工作台管日程、查笔记、起草与审批，也在 QQ 里做有长期记忆与自己生活的陪伴伙伴。</b>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-2.0.0--alpha.1-5B8DEF?style=flat-square">
  <a href="https://frostyume.github.io/xiaojingyu/"><img alt="handbook" src="https://img.shields.io/badge/Handbook-58_Features_%C2%B7_84_MCP_Tools-115AD1?style=flat-square"></a>
  <img alt="node" src="https://img.shields.io/badge/Node.js-%E2%89%A5%2024-339933?style=flat-square&logo=nodedotjs&logoColor=white">
  <img alt="platform" src="https://img.shields.io/badge/Windows-10%20%2F%2011-0078D4?style=flat-square&logo=windows&logoColor=white">
  <img alt="dsh" src="https://img.shields.io/badge/DSH-0.3.0--rc.2-1B1F3B?style=flat-square">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-3DA639?style=flat-square">
</p>

<p align="center">
  <a href="https://github.com/Frostyume/xiaojingyu">GitHub</a> ·
  <a href="https://frostyume.github.io/xiaojingyu/">功能手册 (Pages)</a> ·
  <a href="https://gitee.com/frostyume/xiaojingyu">Gitee 镜像</a> ·
  <a href="README.en.md">English</a> ·
  <a href="docs/README.md">文档索引</a> ·
  <a href="docs/guides/WHALE-WORKSPACE.md">桌面工作台指南</a> ·
  <a href="RULES.md">权限规则</a> ·
  <a href="SECURITY.md">安全</a>
</p>

---

> **v2.0.0-alpha.1** 是 **2.0.0 的预览迭代版本（正式 2.0.0 尚未发布）**：本轮新增 **4 项默认开启的温和主动助手能力**——`每日邮箱巡检`（`09:15`，零依赖只读 IMAPS + 验证码/口令/密码硬过滤 + `alias:uid` 去重）、`论文推送`（`09:00`，OpenAlex/arXiv 近 7 天 5 篇）、`GitHub 仓库监控`（`09:30`，首次建基线、`notifyNoChanges: false`、`repos: []` 静默降级）与原生 `GitHub 兴趣发现`（`10:00`，按主题/语言/关键词/最低 Star 每日去重推荐 4 个项目）；同时补齐 **全功能独立详细配置界面**（**9 大板块 / 50 张开关卡，0 裸开关**，覆盖 `应用中心` 直连面板与 `运行中心 → 功能控制`）、**默认开启 `本轮联网`**、升级版 **对话历史弹窗**、按重要性重排的 **11 项侧栏** 与直连 **邮件中心 / 应用中心**。此前已整合 **双外观模式**（`标准模式（DeepSeek 深海星图）` 与 `简约模式（清爽纸面）`）、**All-in-One 独立桌面壳（`npm run standalone` → `/app` 与 Tauri 2.0 原生壳）**、默认**复用并对齐 DSH 已登录模型**、**原生内嵌 SnowLuma QQ 网关子窗口**与直接本地配对。标准模式的切图素材（`web/assets/whale-theme-hero.png` 与五款 props PNG）均可直接替换同名文件自定义外观。

> [!TIP]
> **快速了解全部功能 → [在线交互式功能手册](https://frostyume.github.io/xiaojingyu/)**  
> 首页直览 **10 大分类 / 58 项功能**（含 4 项默认开启主动助手与独立工作台 `/app`），右上角按 `/` 即时搜索 **84 个 MCP 工具** 与 **9 大板块 50 张开关卡**（全部附独立详细配置界面），支持浅深主题、`中文 / EN` 双语切换、上手路径与真实界面图览。

## 四端一览

| 入口 | 你能用她做什么 | 默认安全边界 |
| --- | --- | --- |
| **独立工作台 / 桌面壳**<br>(`npm run standalone` · `apps/desktop-tauri/`) | **无需安装 DSH 或 QQ**，直接打开 `http://127.0.0.1:3100/app` 或原生 Windows 桌面壳（托盘 + `Alt+Space` 全局呼出，被占用自动回退 `Ctrl+Alt+Space`）；复用同一份 `client.js`，直连你配置的 OpenAI 兼容 / DeepSeek / Ollama 模型 | 令牌仅存内存闭包与私有管道，绝不进 URL / `localStorage` / 命令行；CSP 仅放行 `127.0.0.1` |
| **DSH 桌面工作台**<br>(`whale-workspace`) | 侧边栏「与我对话 / 今日概览 / 任务中心 / 实时状态 / 运行中心（13 视图）」；3 步开箱向导、跨源今日简报、文档摘录与图片去 EXIF 入模、零显卡按需朗读 | 本地主身份直连；**读写严格分离**（写操作生成 120s 过期、单次消费确认卡）；令牌不出宿主 |
| **QQ 群聊与私聊**<br>(SnowLuma OneBot v11) | 规则初筛后再唤醒，记得跨会话话题、人物志与心情精力；没消息时自主阅读与反思；私聊一句话生成开发提案交给 coding agent | `qq-chat` 无 bash/文件/子代理权限；空白名单不响应；所有外发过白名单与脱敏审计 |
| **手机 PWA 与可选底座**<br>(`/mobile` · `/api/governance/*`) | 390px 三页签伴侣页（今日简报 / 待审与自检 / 实时状态）；可选飞书官方适配器、Ollama 本地隐私路由与「信任治理与主权工具」面板 | `/mobile` 仅放行 3 个 GET 静态外壳，`/api/*` 强令牌鉴权；飞书默认关闭且三重防误发锁定 |

<p align="center">
  <img src="assets/screenshots/dsh-workspace-chat.png" width="860" alt="DSH 桌面插件「与我对话」：只读日程/待办查询与待确认提案卡片">
  <br>
  <sub>「与我对话」（离线演示数据）：只读查证工具 + 需人手点击才执行的待确认卡片</sub>
</p>

<p align="center">
  <img src="assets/screenshots/dsh-workspace-live.png" width="860" alt="DSH 内嵌「实时状态」：像素立绘、在线指标、流量与心情罗盘">
  <br>
  <sub>内嵌「实时状态」（1.5s 自动轮询，离线演示数据）；独立浏览器版为 <code>/live</code></sub>
</p>

<p align="center">
  <img src="assets/screenshots/dsh-workspace-center.png" width="860" alt="DSH 内嵌「运行中心」13 视图总览">
  <br>
  <sub>内嵌「运行中心 · 13 视图」（离线演示数据）；独立控制台为 <code>http://127.0.0.1:3100</code></sub>
</p>

<details>
<summary>更多界面与架构图（关系图谱 / 她在读 / 双层架构）</summary>
<br>
<p align="center">
  <img src="assets/screenshots/graph.png" width="800" alt="关系图谱">
  <br><sub>关系图谱（离线演示数据）</sub>
</p>
<p align="center">
  <img src="assets/screenshots/reading.png" width="800" alt="她在读">
  <br><sub>「她在读」阅读与见闻进度（离线演示数据）</sub>
</p>
<p align="center">
  <img src="assets/diagrams/architecture.png" width="100%" alt="双层运行架构">
  <br><sub>双层本机架构：接线层（事件/记忆/队列/鉴权）↔ 思考层（DSH 隔离上下文）</sub>
</p>
</details>

---

## 核心能力

### 1. 桌面 Personal Agent（读写严格分离）

在 DSH「与我对话」里直接用自然语言调用 **11 项个人助手工具**：

| 通道 | 工具 | 约束 |
| --- | --- | --- |
| **只读查证**（6 项） | `query_agenda` · `query_commitments` · `search_memory` · `search_papers` · `list_mail_headers` · `search_pkm` | 无副作用；`search_pkm` 默认关闭，仅读白名单目录 |
| **预览写提案**（5 项） | `propose_commitment` · `propose_memory_save` · `propose_reading_save` · `propose_calendar_event` · `propose_mail_draft` | 必须点击确认卡片（120s 过期、防重放）；日历写与邮件发送默认关闭 |

- **日常体验闭环**：内置 **3 步开箱向导**与简洁/专家双模式侧栏（默认 11 项完整视图）；**跨源今日主动简报**聚合日程、待办、记忆、邮件与论文（仅生成预览草稿）；支持**本地文档分段摘录**与**显式去 EXIF 图片入模**；桌面助手回复支持**零显卡按需本机朗读**。
- **13 视图运行中心**：覆盖运行总览、功能控制、会话与审批、人格与角色、群聊剧场（含 35 项 QQ 工具开关、睡眠巩固待审提案、记忆单条改删）、群聊洞察（人物志与空间评论检查）、资源库、黑话词库、令牌与花费、访问与安全、调试与运维、可靠性与配置（底部内嵌「信任治理与主权工具」）、工具参考。

### 2. 可控扩展与信任治理（高风险项默认全部关闭）

- **受控外部扩展**：只读 PKM FTS5 索引（[pkm-index.js](runtime/kernel/pkm-index.js)，防软链越界与敏感路径）、CalDAV 日历写入（[calendar-write.js](runtime/kernel/calendar-write.js)，HTTPS/SSRF/ETag/`uncertain` 锁）、白名单纯文本邮件发送（[mail-send.js](runtime/kernel/mail-send.js)，SHA256 `revision` 锁与日配额）。
- **多渠道与本地推理底座**：保留 QQ 渠道不变，新增飞书官方适配器（[channels/feishu/index.js](channels/feishu/index.js)，默认 `enabled: false`、`dryRun: true`、`outboundArmed: false`、`allowRealEndpoint: false`）；新增 Provider 抽象与回环 Ollama 路由（[providers.js](runtime/kernel/providers.js)，`local-only` 模式下硬隔离绝不回退云端）。
- **记忆主权与治理工具（`/api/governance/*`）**：三域隐私隔离（`L-Private` / `L-DM` / `L-Social:<id>`）与 `scrypt + AES-256-GCM` `.whale` 加密迁移包（[memory-sovereignty.js](runtime/kernel/memory-sovereignty.js)）；L0–L3 分级信任策略、持久化紧急急停与 SQLite 每日账单/CSV（[action-envelope.js](runtime/kernel/action-envelope.js)）；零代码求值的微技能干跑沙箱与单实例状态锁（[skill-studio.js](runtime/kernel/skill-studio.js)、[instance-lock.js](runtime/kernel/instance-lock.js)）。

### 3. QQ 陪伴、生活引擎与代码提案

- **两级唤醒与统一安全出口**：确定性规则先筛（0 token）→ 8s 合并窗口唤醒模型自主决定回复/等待/潜水 → 出口复检白名单并脱敏拆句发送；原始报错只写日志绝不入群。
- **内心生活与双层人设**：定时反思更新心情/精力曲线、好奇阅读（RSS/arXiv/GitHub/书单）与人物志关系图谱；人格卡与仿真协议分离，支持按群定制与 `/role <名字>` 切换（见 [INNER_LIFE.md](docs/guides/INNER_LIFE.md)、[personas/README.md](personas/README.md)）。
- **私聊代码提案闭环**：主人私聊描述需求 → 生成带验收标准的提案交给 coding agent（内置 Qoder 适配器，兼容 Codex/Claude Code/Cursor 等）在隔离副本修改并验证 → 回复 `合并 <id>` 自动备份合入、失败回滚（见 [CODE_PROPOSAL.md](docs/guides/CODE_PROPOSAL.md)）。

### 4. 2.0 核心体验升级（Local-First Personal Agent）

- **双端万能控制平面（有什么用 / 怎么用）**：无论在桌面端 **「与我对话」** 还是 **QQ 主人私聊**，都可以直接用一句话 **0-Token 确定性** 开关任意功能、调整高级参数、即时调用外部数据源或设置 **必达主人私人 QQ** 的定时提醒——不用翻 `config.json`，也不用为日常开关消耗模型额度（高危与跨会话修改仍走预览与确认闸门）。
- **全天候增量变化感知与防打扰推送**：
  - **QQ 邮箱 IMAP 增量新邮件提醒**：零依赖只读 IMAPS，首次建立**高水位基线**防历史邮件刷屏，内置 **OTP / 验证码 / 登录码 / 密码硬过滤**（仅提醒标题摘要，绝不泄露敏感正文）。
  - **飞书只读 CalDAV 日程同步**：安全只读拉取飞书日历，提供**临近会议提醒与变更提醒**（零远端写入，未配置即静默跳过）。
  - **GitHub CLI 免 Token 仓库动态监听**：可选复用本机 `gh` 登录态（仅内存读取、不落盘）盯住仓库更新与 CI 失败变化，默认有真变化才推。
  - **学术论文个性化增量速递**：按主题与关键词每日精选，统一展示模板 **`原生标题【来源】第一单位 通讯作者` + `中文 TL;DR`**，并做**已推去重**，不重复轰炸。
- **省 Token 确定性调控器（Token-Saving Governor）**：规则过滤、状态查询与常用开关一律**确定性程序优先**（0 token）；夜间或长时间空闲时自动**短路无意义反思调用**；在「运行中心 → 令牌与花费」提供**省流统计可视化**，让你清楚看到省了多少轮与多少费用。
- **Claude Dream 4 阶段梦境记忆引擎 & OpenAI Dot 主动认知追问**：
  - **4 阶段梦境记忆**：夜间空闲期执行 **NREM 碎片重放与聚类** → **规律蒸馏** → **提案制安全清理**（删除与合并永远先生成待审提案、需主人确认）→ **REM 跨源联想**，让记忆越用越清晰而非越堆越乱。
  - **主动认知追问**：当检测到邮件异常、日程冲突或模糊待办时，小鲸鱼会**主动向主人提问澄清**；若一时未收到明确答复，会记住悬而未决的事项并在合适时机**后续再追问**，不静默丢单。

---

## 快速试用与部署

### 路径 0：零 DSH / 零 QQ 独立工作台（推荐快速体验）

```powershell
npm run standalone
```

启动独立本机服务（无 DSH、无 QQ 依赖），浏览器打开 `http://127.0.0.1:3100/app` 并输入 `state/console-token` 中的令牌即可使用与 DSH 插件 **100% 同源**的完整桌面工作台；也可在 `apps/desktop-tauri/` 构建原生 Windows 桌面壳（托盘常驻 + `Alt+Space` 全局呼出（被占用自动回退 `Ctrl+Alt+Space`），或经 GitHub Actions `desktop-build.yml` 构建 NSIS 安装包，详见 [apps/desktop-tauri/README.md](apps/desktop-tauri/README.md)）。

### 路径 A：先试 DSH 桌面工作台（无需 QQ / 沙箱隔离）

```powershell
node .\tools\whale-trial.mjs "D:\DSH-runtime"
```

在临时目录启动隔离的 DSH Web、`whale-workspace` 与模拟私聊窗口，不碰真实账号、不发真消息，退出即清理（详情见 [WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md)）。

### 路径 B：完整双端部署（Windows 10/11 + DSH + QQ + SnowLuma）

1. **准备环境**：一个 QQ 号、已启动的 **DeepSeek Harness（DSH 0.3.0-rc.2）**（`http://127.0.0.1:3080`）、以及任意 CLI coding agent（Codex / Claude Code / Qoder / DSH）。
2. **把这段话交给你的 coding agent**：
   > 帮我在 Windows 上部署 <https://github.com/Frostyume/xiaojingyu>（国内可用 Gitee 镜像 <https://gitee.com/frostyume/xiaojingyu>）：先完整阅读 `docs/guides/AGENT_DEPLOY.md` 并照做，完成依赖安装、`config.json` 模板配置、`install-dsh`（含 `whale-workspace` 插件）与 `npm run doctor`；除 SnowLuma 扫码登录及由我提供主人 QQ 号、白名单和模型名外，其余自行完成；严禁打印或上传 `config.json` 与 `state/` 中的任何令牌、Cookie 或真实号码。
3. **扫码登录 SnowLuma 并验收**：从 [SnowLuma Releases](https://github.com/SnowLuma/SnowLuma/releases/latest) 解压运行 `launcher.bat`，扫码登录并开启 WebSocket（`3001`）与 HTTP API（`3000`），写入配置并重启 DSH。

**上线前验收清单：**
- [ ] `npm run doctor` 全项通过、无 `[FAIL]`；
- [ ] 日志确认 `SnowLuma 已连接`，白名单私聊正常回复（勿先向真群发测试消息）；
- [ ] DSH 侧边栏打开 `whale-workspace`，「与我对话 / 实时状态 / 运行中心（含信任治理面板）」均正常；
- [ ] `http://127.0.0.1:3100`、`/live` 与 `/mobile` 可正常访问（`/api/*` 需令牌）。

> 手动部署与排障请看 [MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) 与 [TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md)。

---

## 安全边界与已知限制

- **权限隔离**：`qq-chat` preset 严禁 bash、任意文件读写与子代理；桌面端读写分离且写操作强制二次确认。
- **隐私与本机托管**：控制台默认仅绑定 `127.0.0.1` 并经宿主校验令牌；`config.json`、`state/`、`audio/` 永不提交入库（见 [PRIVACY.md](docs/guides/PRIVACY.md)、[RULES.md](RULES.md)、[SECURITY.md](SECURITY.md)）。
- **默认安全降级**：PKM 索引、CalDAV 写、邮件发与飞书渠道出厂均为 `enabled: false`，不配置即安全降级。
- **当前限制**：
  - 仅支持 **Windows 10 / 11** 单机常驻部署（无云端跨设备实时同步）；
  - QQ 回复在单轮思考完成后统一审计再分段发出（非逐字流式），同群话题共享一条上下文；
  - 桌面端图片入模需**显式点击去 EXIF 清洗并确认发送**，且要求当前模型支持视觉模态；
  - 纯文字与桌面轻量朗读无需独显；可选本地高质量 TTS（GPT-SoVITS / BreezeTTS2）建议 NVIDIA GPU（6GB+ 显存）。

---

## 文档导航与开源许可

| 文档 | 说明 |
| --- | --- |
| **[在线交互式功能手册（GitHub Pages）](https://frostyume.github.io/xiaojingyu/)** | **10 大分类 / 58 项功能、84 个 MCP 工具与 `/` 即时搜索（推荐首选）** |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更日志（含 `2.0.0-alpha.1` 完整记录） |
| [docs/README.md](docs/README.md) · [docs/FOLDER_MAP.md](docs/FOLDER_MAP.md) | 全量文档索引与目录/脚本地图 |
| [docs/guides/WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md) | DSH 桌面工作台与主人委托指南 |
| [docs/guides/AGENT_DEPLOY.md](docs/guides/AGENT_DEPLOY.md) · [MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) | Agent 自动部署与手动六步部署 |
| [docs/guides/CAPABILITIES.md](docs/guides/CAPABILITIES.md) · [CONSOLE.md](docs/guides/CONSOLE.md) | 工具清单与 `/live` + 13 视图控制台说明 |
| [docs/guides/INNER_LIFE.md](docs/guides/INNER_LIFE.md) · [CODE_PROPOSAL.md](docs/guides/CODE_PROPOSAL.md) | 内心生活/主人指令与代码提案闭环 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [RELIABILITY.md](docs/guides/RELIABILITY.md) · [EXTENDING.md](docs/guides/EXTENDING.md) | 架构、可靠性与二次开发 |
| [docs/guides/SECURITY_BASELINE.md](docs/guides/SECURITY_BASELINE.md) · [PRIVACY.md](docs/guides/PRIVACY.md) · [TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md) | 安全基线、隐私出机清单与排查手册 |

### 上游与许可声明

本仓库起点为 MIT 许可的 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)（基线 `v0.2.0-r4`），完整保留上游版权与分叉说明（见 [UPSTREAM.md](UPSTREAM.md)）；当前仓库与核心代码同样以 **MIT License** 发布，感谢 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)、[SnowLuma](https://github.com/SnowLuma/SnowLuma) 与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，第三方许可清单见 [NOTICE](NOTICE)。

SnowLuma 为独立第三方项目，与腾讯 / QQ 无隶属关系；本项目仅供学习与技术研究，使用前请遵守 SnowLuma EULA 与《QQ 用户协议》。`@snowluma/sdk` 存在的 ESM 扩展名缺陷由 `postinstall`（`tools/patch-snowluma-sdk.mjs`）仅修补本机 `node_modules` 安装副本，不参与打包或再分发。
