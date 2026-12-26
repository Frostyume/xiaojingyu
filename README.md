<p align="center">
  <img src="assets/banner.png" alt="WhaleOS · 小鲸鱼 v2.0.0 — Local-First, Proactive & Self-Evolving Personal AI Agent OS" width="100%">
</p>

<h1 align="center">WhaleOS · 小鲸鱼</h1>

<p align="center">

**v2.0.0** · 本地优先、全天候主动感知且能自我进化的 Personal AI Agent OS —— 零云端托管、零月租订阅、100% 本机 SQLite 数据主权。

</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-2.0.0-0A66C2?style=flat-square">
  <img alt="node" src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022.13-339933?style=flat-square&logo=nodedotjs&logoColor=white">
  <img alt="tauri" src="https://img.shields.io/badge/Tauri_2-Native_Desktop-24C8DB?style=flat-square&logo=tauri&logoColor=white">
  <img alt="sqlite" src="https://img.shields.io/badge/Data-100%25_Local_SQLite-003B57?style=flat-square&logo=sqlite&logoColor=white">
  <img alt="mcp" src="https://img.shields.io/badge/MCP-84_Tools-6E56CF?style=flat-square">
  <a href="https://frostyume.github.io/xiaojingyu/"><img alt="handbook" src="https://img.shields.io/badge/Handbook-58_Features-115AD1?style=flat-square"></a>
  <img alt="license" src="https://img.shields.io/badge/license-MIT-3DA639?style=flat-square">
</p>

<p align="center">
  <b>
    <a href="README.md">简体中文</a> ·
    <a href="README.en.md">English</a> ·
    <a href="https://frostyume.github.io/xiaojingyu/">在线交互功能手册（58 项能力全解）</a>
  </b>
</p>

<p align="center">
  <a href="https://github.com/Frostyume/xiaojingyu">GitHub</a> ·
  <a href="https://gitee.com/frostyume/xiaojingyu">Gitee 镜像</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="docs/README.md">文档索引</a> ·
  <a href="docs/guides/WHALE-WORKSPACE.md">工作台指南</a> ·
  <a href="RULES.md">权限规则</a> ·
  <a href="SECURITY.md">安全声明</a>
</p>

---

## Why WhaleOS · 小鲸鱼？

大多数 AI 助手停留在“打开对话框才思考、关掉窗口就遗忘、数据锁在云端”的形态。**WhaleOS · 小鲸鱼 v2.0.0** 把桌面工作台、移动聊天伴侣、增量生活感知与自我进化记忆整合进一套完全运行在你本机上的操作系统级 Personal Agent：

### ① All-in-One 原生桌面端 + 双视觉主题
极薄 **Tauri 2** 原生 Windows 桌面壳（`Alt+Space` 全局呼出，冲突自动回退 `Ctrl+Alt+Space`；系统托盘常驻、无边框自绘深海顶栏、原生内嵌 **SnowLuma QQ 网关子窗口**）。开箱即用，自动直连本机已登录模型，也可自由切换 OpenAI 兼容 / DeepSeek / Ollama 本地推理；右上角一键在 **标准模式（DeepSeek 深海星图与成人鲸鱼娘动态舞台）** 与 **简约模式（零重绘清爽纸面）** 间切换，并同步支持 DSH 工作区插件与手机 `/mobile` PWA 副屏。

### ② 桌面 ⇄ QQ 私聊 0-Token 万能控制平面
无论在桌面端 **「与我对话」** 还是手机 **QQ 主人私聊**，自然语言一句话即可 **0-Token 确定性** 开关全部 **9 大板块 / 50 张全配置功能卡**、调整细粒度高级参数、即时调用任意数据源；所有提醒均 **必达主人私人 QQ**，无需手动翻改 `config.json`，也不为日常开关浪费一次模型调用。

### ③ 全天候增量生活感知（及时捕捉、绝不漏报、零历史刷屏）
- **QQ 邮箱 IMAP 增量巡检**：零依赖只读 IMAPS，首次建立**高水位基线**绝不刷屏历史邮件；内置 **OTP / 验证码 / 口令 / 密码硬过滤**，仅推脱敏标题摘要。
- **飞书只读 CalDAV / ICS 日程同步**：安全只读同步，提供**临近会议提醒与事件变更提醒**，内置同日防重与 `VALARM` 净化（零远端写入）。
- **GitHub 仓库监控与兴趣发现**：可选内存态复用本机 `gh` CLI 登录（免填 Token、不落盘），持续盯住仓库更新与 CI 失败，并每日去重推荐高相关开源项目。
- **个性化论文精排与中文速递**：按主题与关键词每日精选，批量生成 **`中文 TL;DR`** 与相关度精排，严格已推去重；辅以 **SQLite FTS5** 只读本地知识库索引。

### ④ 自我进化记忆与主动认知（Claude Dream + OpenAI Dot 机制）
- **Claude Dream 四阶段梦境巩固**：夜间空闲期自动执行 **`1. NREM 碎片重放聚类`** → **`2. 规律蒸馏`** → **`3. 提案制安全清理（置顶记忆硬保护，删改必审）`** → **`4. REM 跨源联想与梦境日志`**，让长期记忆越用越凝练。
- **OpenAI Dot 式持续认知追问**：面对异常邮件、日程冲突或模糊待办时**主动向主人提问确认**；若暂时未获答复，会自己记住悬而未决的事项并在合适时机后续跟进。群聊与私人上下文严格物理隔离，零隐私穿透。

### ⑤ 确定性省 Token 调控器（Token-Saving Governor）
确定性本地程序优先处理规则筛选、增量去重与日常开关；后台空闲且无新事件时**自动短路无意义反思调用**，游标无变化零 LLM 消耗；界面内置省流统计与北京时间峰谷花费可视化，每一分 Token 都花在刀刃上。

### ⑥ 硬件级本地数据主权与 L0–L3 人类确认闸门
全部记忆、委托、行动回执与账单存于本机回环 **SQLite（WAL）** 与 `0600` 隔离密钥库，支持 `scrypt + AES-256-GCM` **`.whale` 主权加密归档**与一键急停；任何外部写操作（CalDAV 写入、白名单邮件草稿、记忆清理、飞书三重锁适配）均强制通过 **120 秒单次防重放预览确认卡**，由你亲自拍板。

---

## 2.0 实机界面一览（Real Desktop Showcase）

| 标准模式 · 与我对话 & 0-Token 省流调控器 | 标准模式 · 今日概览 & 跨源行动简报 |
| :---: | :---: |
| <img src="assets/screenshots/v2-chat-standard.png" alt="WhaleOS 标准模式：与我对话与 0-Token 省流调控器" width="100%"> | <img src="assets/screenshots/v2-brief-standard.png" alt="WhaleOS 标准模式：今日概览与跨源行动简报" width="100%"> |
| **标准模式 · Claude Dream 四阶段梦境记忆引擎** | **简约模式 · 应用中心与默认主动助手** |
| <img src="assets/screenshots/v2-dream-standard.png" alt="WhaleOS 标准模式：Claude Dream 四阶段梦境记忆引擎" width="100%"> | <img src="assets/screenshots/v2-apps-minimal.png" alt="WhaleOS 简约模式：应用中心与默认主动助手" width="100%"> |

---

## 架构与安全主权一图看懂

```mermaid
flowchart TB
  subgraph Surfaces["端面层（同一套前端与严格回环鉴权）"]
    Tauri["Tauri 2 原生桌面壳<br/>Alt+Space · 托盘 · 内嵌 SnowLuma"]
    DSH["DSH 工作区插件<br/>whale-workspace"]
    QQ["QQ 主人私聊 / 群聊<br/>SnowLuma OneBot v11"]
    PWA["手机 PWA 副屏<br/>/mobile"]
  end

  subgraph Control["0-Token 万能控制与省流层"]
    UC["双端万能控制平面<br/>9 板块 · 50 张全配置卡 · 必达提醒"]
    GOV["Token-Saving Governor<br/>确定性优先 · 空闲短路 · 省流统计"]
  end

  subgraph Cognition["主动感知与 Dream / Dot 认知层"]
    Watch["全天候增量感知<br/>IMAPS · CalDAV · gh CLI · 论文中文速递"]
    Dream["Claude Dream 4 阶段巩固<br/>NREM 聚类 → 蒸馏 → 提案清理 → REM 联想"]
    Dot["OpenAI Dot 主动认知追问<br/>异常澄清 · 未决跟进 · 群私严格隔离"]
  end

  subgraph Sovereignty["本机主权与安全执行底座"]
    DB["100% Local SQLite (WAL)<br/>0600 密钥库 · .whale 加密归档"]
    MCP["4 个受限 MCP Server · 84 工具<br/>L0–L3 权限闸门 · 120s 预览确认卡"]
  end

  Surfaces --> Control
  Control --> Cognition
  Cognition --> Sovereignty
  Control --> Sovereignty
```

<details>
<summary>展开查看完整双层运行架构图</summary>
<br>
<p align="center">
  <img src="assets/diagrams/architecture.png" width="100%" alt="WhaleOS 双层本机运行架构">
</p>
</details>

---

## 3 分钟快速上手

### 路径 1（推荐）：独立桌面工作台 30 秒开箱

无需安装 DSH，也无需先连接 QQ：

```powershell
git clone https://github.com/Frostyume/xiaojingyu.git
cd xiaojingyu
npm ci
npm run standalone
```

打开浏览器访问 `http://127.0.0.1:3100/app`，填入 `state/console-token` 中的令牌即可使用完整桌面工作台；也可以编译运行 `apps/desktop-tauri/` 原生 Windows 客户端（详见 [apps/desktop-tauri/README.md](apps/desktop-tauri/README.md)）。只想零配置先体验？运行：

```powershell
node .\tools\whale-trial.mjs "<你的 DSH 运行时目录>"
```

在临时沙箱目录内启动隔离演示环境，不触碰任何真实账号与配置。

### 路径 2：接入 QQ 长期伴生双端联动

1. 复制 `config.example.json` 为 `config.json`，按需填入主人 QQ、白名单与模型配置（`allow.groups` 出厂默认留空）。
2. 在桌面端侧边栏点击 **「QQ 网关」**，直接在原生内嵌窗口中登录 SnowLuma 并开启 OneBot WS（`3001`）/ HTTP（`3000`）。
3. 如使用 DeepSeek Harness 桌面端，运行 `node tools/install-dsh.mjs` 同步 `whale-workspace` 插件与 `qq-chat` 安全 preset。
4. 运行 `npm run doctor` 确认无 `[FAIL]` 后，使用 `bin\boot.cmd` 启动受守护常驻实例。

### 路径 3：交给 Coding Agent 一键自动化部署

把下面这段话直接发给 Codex / Claude Code / Qoder / DSH：

> 请帮我在 Windows 上部署 <https://github.com/Frostyume/xiaojingyu>（国内加速可用 Gitee 镜像 <https://gitee.com/frostyume/xiaojingyu>）：先完整阅读 `docs/guides/AGENT_DEPLOY.md` 并照做，完成依赖安装、`config.json` 模板准备、`install-dsh`（含 `whale-workspace` 插件）与 `npm run doctor`。除 SnowLuma 扫码登录及由我提供主人 QQ 号、白名单和模型名外，其余自行完成；严禁打印或上传 `config.json` 与 `state/` 中的任何令牌、Cookie 或真实账号。

---

## 在线功能手册与文档地图

| 资源 | 说明 |
| --- | --- |
| **[在线交互式功能手册（GitHub Pages）](https://frostyume.github.io/xiaojingyu/)** | **WhaleOS · 小鲸鱼 58 项功能全解、84 个 MCP 工具与 `/` 即时搜索（中英双语 / 浅深主题）** |
| [CHANGELOG.md](CHANGELOG.md) | 正式版本变更日志（含 `2.0.0` 完整升级记录） |
| [docs/README.md](docs/README.md) · [docs/FOLDER_MAP.md](docs/FOLDER_MAP.md) | 全量文档索引、目录分层与脚本命名约定 |
| [docs/guides/WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md) | 桌面工作台、主人委托与加密副本指南 |
| [docs/guides/AGENT_DEPLOY.md](docs/guides/AGENT_DEPLOY.md) · [MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) | Agent 一键部署与手动六步部署手册 |
| [docs/guides/CAPABILITIES.md](docs/guides/CAPABILITIES.md) · [CONSOLE.md](docs/guides/CONSOLE.md) | 工具清单、13 视图运行中心与 `/live` 说明 |
| [docs/guides/INNER_LIFE.md](docs/guides/INNER_LIFE.md) · [TOKEN_USAGE_CONSOLE.md](docs/guides/TOKEN_USAGE_CONSOLE.md) | 内心生活、Dream/Dot 认知机制与省 Token 调控看板 |
| [docs/guides/CODE_PROPOSAL.md](docs/guides/CODE_PROPOSAL.md) · [SNOWLUMA_PROXY.md](docs/guides/SNOWLUMA_PROXY.md) | 私聊代码提案闭环与 SnowLuma 内嵌回环代理 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [RELIABILITY.md](docs/guides/RELIABILITY.md) · [EXTENDING.md](docs/guides/EXTENDING.md) | 架构取舍、SQLite/WAL 可靠性与二次开发 |
| [docs/guides/SECURITY_BASELINE.md](docs/guides/SECURITY_BASELINE.md) · [PRIVACY.md](docs/guides/PRIVACY.md) · [TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md) | 安全基线、隐私扫描门禁与排查指南 |

---

## 默认安全红线

- **回环鉴权与零密钥入库**：控制台默认仅绑定 `127.0.0.1` 并强校验宿主令牌；`config.json`、`state/`、`audio/` 永不进入 Git，发布前强制通过 `npm run privacy-scan`（`0` 发现）。
- **权限物理隔离**：`qq-chat` preset 彻底剥离 bash、任意文件读写与子代理权限；空白名单默认不响应任何人；飞书消息通道、CalDAV 写、邮件发与 PKM 索引出厂全部默认关闭。
- **人类最终拍板**：所有外部写操作、敏感配置修改与 Dream 记忆清理均走预览确认卡或主人私聊 `/确认 <6 位码>`；系统支持随时一键急停。
- **平台与运行边界**：当前面向 **Windows 10 / 11** 单机常驻部署；文字、控制平面与轻量本机朗读无需独显（可选高质量本地 TTS 建议 6GB+ 显存 NVIDIA GPU）。

---

## 开源许可与致谢

本项目以 **MIT License** 发布，起点为 MIT 许可的 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)（基线 `v0.2.0-r4`），完整保留上游版权与分叉说明（见 [UPSTREAM.md](UPSTREAM.md) 与 [NOTICE](NOTICE)）。感谢 [SnowLuma](https://github.com/SnowLuma/SnowLuma) 与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。

SnowLuma 为独立第三方项目，与腾讯 / QQ 无隶属关系；本项目仅供学习与技术研究，请遵守 SnowLuma EULA 与《QQ 用户协议》。
