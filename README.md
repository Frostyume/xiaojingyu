<p align="center">
  <img src="assets/banner.png" alt="小鲸鱼 2.1 · 本地优先 Personal Agent 与 QQ 陪伴 AI" width="100%">
</p>

<h1 align="center">小鲸鱼 Xiaojingyu 2.1</h1>

<p align="center">
  <b>本地优先、可控安全的双端 Personal Agent：在 DeepSeek Harness 桌面工作台里管日程、查笔记、起草与审批，也在 QQ 里做有长期记忆与自己生活的陪伴伙伴。</b>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-2.1.0-5B8DEF?style=flat-square">
  <img alt="node" src="https://img.shields.io/badge/Node.js-%E2%89%A5%2024-339933?style=flat-square&logo=nodedotjs&logoColor=white">
  <img alt="platform" src="https://img.shields.io/badge/Windows-10%20%2F%2011-0078D4?style=flat-square&logo=windows&logoColor=white">
  <img alt="dsh" src="https://img.shields.io/badge/DSH-0.3.0--rc.2-1B1F3B?style=flat-square">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-3DA639?style=flat-square">
</p>

<p align="center">
  <a href="https://github.com/Frostyume/xiaojingyu">GitHub</a> ·
  <a href="https://gitee.com/frostyume/xiaojingyu">Gitee 镜像</a> ·
  <a href="README.en.md">English</a> ·
  <a href="docs/README.md">文档索引</a> ·
  <a href="docs/guides/WHALE-WORKSPACE.md">桌面工作台指南</a> ·
  <a href="RULES.md">权限规则</a> ·
  <a href="SECURITY.md">安全</a>
</p>

---

> **v2.1.0** 在双端 Personal Agent 架构之上补齐开箱向导与分层导航、跨源今日主动简报、本地文档抽取与去 EXIF 图片入模确认、零显卡轻量语音、手机端轻量 PWA 伴侣壳，以及可选的飞书官方渠道适配器（默认关闭与三重防误发硬锁）、Ollama 本地隐私路由、`.whale` 加密主权包与信任治理面板（`/api/governance/*`）。全部数据保存在本机 SQLite 与受控状态目录中，外部写入与个人知识库检索默认全部关闭。

### 30 秒看懂双端体验

| 入口 | 你能用她做什么 | 默认安全边界 |
| --- | --- | --- |
| **DSH 桌面工作台**<br>(`whale-workspace` 插件) | 在 DeepSeek Harness 左侧直接「与我对话」：查日程忙段、委托待办、私人加密记忆、追踪论文、未读邮件头与受控本地笔记；新建/修改一律生成**待确认卡片**；同屏直达实时状态与 13 视图运行中心 | 免授权本地主身份直连；**严格读写分离**（写操作生成 120s 过期、一次消费确认卡片）；日历写、邮件发与 PKM 索引默认全部 `enabled: false` |
| **QQ 群聊与私聊**<br>(经 SnowLuma OneBot v11) | 像长期在线的真人群友：规则初筛后才唤醒，记得跨会话话题、人物志关系图谱与心情精力；没消息时自己读见闻、写反思；私聊一句话可生成带验收标准的开发提案交给你的 coding agent | `qq-chat` 无 bash/文件/子代理权限；空白名单不响应；所有对外发送再过一遍白名单与脱敏审计；原始报错只进日志 |

**快速导航**：[桌面 Personal Agent 工作台](#桌面-personal-agent-工作台) · [QQ 陪伴与日常场景](#qq-陪伴与日常场景) · [一条消息的一生](#一条消息的一生) · [她有自己的生活](#她有自己的生活) · [代码提案闭环](#代码提案闭环) · [能力地图](#能力地图) · [快速试用与部署](#快速试用与部署) · [设计你自己的她](#设计你自己的她) · [监控与运行中心](#监控与运行中心) · [架构与安全边界](#架构与安全边界) · [文档与许可](#文档与许可)

---

## 桌面 Personal Agent 工作台

> 完整图文与沙箱试用说明见 [小鲸鱼工作台与主人委托指南](docs/guides/WHALE-WORKSPACE.md)。

在 **DeepSeek Harness（DSH 0.3.0-rc.2）** 中安装 `integrations/dsh/whale-workspace` 后，侧边栏即出现集成工作台，涵盖 **与我对话 / 今日概览 / 任务中心 / 实时状态 / 运行中心（13 视图）**，工作区直接配对本地主人身份、支持加密对话副本导出，并通过宿主回环代理转发控制台操作（不把控制台令牌暴露给前端）。

<p align="center">
  <img src="assets/screenshots/dsh-workspace-chat.png" width="860" alt="DSH 桌面插件「与我对话」：只读日程/待办查询与待确认 CalDAV 日历提案卡片">
  <br>
  <sub>DSH <code>whale-workspace</code> 插件 ·「与我对话」（离线演示数据）：只读查证工具 + 需人手点击才执行的「待确认卡片」</sub>
</p>

### 内置 11 项个人助手工具（读写严格分离）

在「与我对话」里直接用自然语言指挥她，所有内部工具分属两类通道：

| 类型 | 工具名 | 用途 | 约束与生效门槛 |
| --- | --- | --- | --- |
| **只读查证**<br>（无副作用，可直接回答） | `query_agenda` | 查询指定时间窗日程忙段与空余时段 | 只看日程范围，遵循脱敏字段映射 |
| | `query_commitments` | 查询委托待办、截止时间与提醒进度 | 仅当前授权主人作用域 |
| | `search_memory` | 检索跨会话个人记忆与长期记忆库 | 私密记录严格作用域隔离 |
| | `search_papers` | 检索已追踪论文、摘要与阅读状态 | 仅读本地追踪库 |
| | `list_mail_headers` | 列出已授权邮箱的未读邮件头与发件人 | 默认仅头摘要，不擅自读正文/附件 |
| | `search_pkm` | 检索本地受控 Markdown/文本笔记片段 | **默认关闭**；仅读配置白名单内目录 |
| **预览写提案**<br>（必须人手点头才执行） | `propose_commitment` | 创建、改期或完成定时提醒/委托 | 先出确认卡片；120 秒过期、防重放 |
| | `propose_memory_save` | 写入或修订长期个人记忆条目 | 预览改动内容，确认后落库 |
| | `propose_reading_save` | 收藏或更新待读清单/章节进度 | 预览确认后写入 `outer-world` 状态 |
| | `propose_calendar_event` | 在 CalDAV 日历新建/改期/取消单条日程 | **默认关闭**；先查忙段冲突、确认后写 |
| | `propose_mail_draft` | 起草邮件并在审批后发送纯文本邮件 | **默认关闭**；仅限收件白名单成员 |

### 三项受控外部扩展（默认全部关闭）

所有触及本地知识目录或外部日历/邮箱写入的能力，在 `config.example.json` 中默认均处于关闭态（`enabled: false`），不配置即自动安全降级：

- **受控只读 PKM 检索（[pkm-index.js](runtime/kernel/pkm-index.js)）**：基于 Node 内置 `node:sqlite` FTS5（`trigram`）+ 安全词元化/子串回退、Markdown 标题分段与增量事务同步；默认空 `allowlist`，拒绝相对路径、符号链接越界、`.git` / `.env` / 密钥等敏感路径，检索仅返回脱敏后的相对路径与匹配片段，零写入接口。
- **受控 CalDAV 日历写（[calendar-write.js](runtime/kernel/calendar-write.js) + [calendar-caldav](services/social/life/adapters/calendar-caldav/)）**：仅允许公网 HTTPS、自带 SSRF 与 RFC 5545 CRLF 注入防护；写前生成忙段冲突预览，使用 `If-None-Match` / `If-Match` ETag 条件写与幂等台账，写入后执行 `getEvent` 回读一致性校验，网络超时进入 `uncertain` 锁绝不自动重发，禁止批量删除。
- **白名单邮件发送（[mail-send.js](runtime/kernel/mail-send.js)）**：强制收件人精确邮箱或 `@domain` 白名单、只发纯文本（拒绝 HTML/附件/头注入）、SHA256 草稿 `revision` 版本锁（审批后篡改草稿即失效）、每日发送配额、`consume-before-send` 台账及 `uncertain` 冻结锁。

---

## QQ 陪伴与日常场景

大多数 AI 聊天窗口是「一问一答，关页归零」。在 QQ 端，小鲸鱼更像一个长期在线、知道分寸的同伴：今天在群里聊了一半的事，明天在私聊里不用重新解释前因就能接着讲；没有艾特或合适切入点时，她安静读完未读然后继续潜水，所以你感受到的是「她刚好在场」，而不是刷屏机器人。

<p align="center">
  <img src="assets/diagrams/scenes.png" width="100%" alt="常见日常场景：群聊接话、私聊连续记忆、主动动手干活">
  <br>
  <sub>日常使用场景（示意）：分场合接话、跨会话记忆与受控执行</sub>
</p>

| 场景 | 她会怎么做 |
| --- | --- |
| **群聊接话与分寸** | 几百条群消息先经确定性规则初筛；命中 @、称呼、关键词、提问或话题相符时才唤醒；没话接就标记已读继续潜水 |
| **跨会话记得你** | 私聊与群聊记住待办挂念、话题与群友印象，可在控制台或桌面运行中心随时翻看、编辑或单条删除 |
| **定时提醒与日常工具** | 用她自己的人设语气按时私聊叫醒你（受夜间静默规则顺延）；支持查天气、今日运势、整理列表、定时巡检 |
| **多模态与黑话/语音** | 看懂图片与收藏表情；群内新黑话先入候选池等你填义确认才启用；可选本地 TTS 情绪语音与入站语音转写（默认关） |
| **提需求自我进化** | 主人在私聊说一句「不好用 / 想加个功能」，她直接整理为带验收标准的开发提案交给你的 coding agent 实现 |

---

## 一条消息的一生

在默认 `simulation`（仿真）模式下，QQ 来一条消息并不会马上烧 token，而是依次走过**接入、两级判断、合并、执行、统一出口**：

<p align="center">
  <img src="assets/diagrams/message-flow.png" width="100%" alt="一条消息的一生：触发、判断、行动三个阶段">
  <br>
  <sub>触发 → 判断 → 行动：先确定「值不值得醒」，再决定「说什么」</sub>
</p>

1. **规则初筛（零 token）**：先核对白名单，再匹配 @ / 叫名字 / 关键词 / 提问 / 拍一拍 / 概率等唤醒条件；`/reset`、`/status` 与审批命令走快路径，普通闲聊只进未读队列。
2. **合并与语义决策**：短时间内（8 秒合并窗口）的消息合并成一次唤醒，单次最多带 12 条未读 / 6000 字；她在隔离上下文里自主决定回复、等下一波、标已读或继续潜水。
3. **统一安全出口**：回复回到接线层再次核验白名单与敏感词审计，打散成真人节奏的短句分段发出；所有底层的模型、端口与网关异常只写日志，绝不吐进群里。

---

## 她有自己的生活

没有收到消息的时候，小鲸鱼也在后台按真实时间节奏生活：

- **定时反思与情绪惯性**：每隔一段时间回顾近期聊天更新心情、精力与口癖；心情有半衰期、精力跟随北京时间作息，不会因为一句话突然崩溃或亢奋。
- **好奇浏览与她正在读**：按你配置的 RSS / arXiv / GitHub / 书单来源形成候选见闻，读书进度按章节或字数持续累积（可在实时状态页展示）。
- **社会记忆与人物志**：本地关系图谱记录群友昵称、关系阶段、印象与共同经历；群聊 prompt 仅按当前发言人注入短短几句摘要，不泄露 QQ 号、原始打分或主人私密。
- **分享有配额与审核**：群分享、QQ 空间说说与自定义分享模块严格遵守每日上限、冷却间隔与夜间静默，支持先发草稿给主人审核确认再发。

<p align="center">
  <img src="assets/screenshots/graph.png" width="860" alt="关系图谱：羁绊越深节点越大、离中心越近">
  <br>
  <sub>关系图谱（离线演示数据）：节点大小与距离随互动与羁绊动态演化</sub>
</p>

<p align="center">
  <img src="assets/screenshots/reading.png" width="860" alt="她在读：书与视频进度以及今日见闻汇总">
  <br>
  <sub>「她在读」（离线演示数据）：书按章节或字数累计，视频标记进度并汇总每日见闻</sub>
</p>

<details>
<summary>语音与算力需求 + 私聊控制指令</summary>

- **纯文字与 Personal Agent 不需要独立显卡**：日常 QQ 对话与 DSH 桌面工作台在普通集显/无卡机器上流畅运行。
- **可选本地语音**：若自行启用本地 TTS（GPT-SoVITS / BreezeTTS2），推荐 NVIDIA GPU（语音 6GB 显存起步，唱歌 / SVC 建议 12GB+；CPU 也可运行但延迟明显）。入站语音识别经由 SnowLuma 接口完成，不占本地显存。
- **主人私聊快捷指令**：`内心状态`、`跑一次分享`、`反思一下`、`发` / `不发`、`验证通过 <id>`（完整指令集见 [INNER_LIFE.md](docs/guides/INNER_LIFE.md)）。

</details>

---

## 代码提案闭环

她自己不会直接改你的仓库代码，但能充当产品经理兼监工：在主人私聊里说清现状和痛点，她会生成带内容哈希 ID 与验收标准的任务单写入 `state/dev-proposals/` 与 `state/orchestrator/`，唤醒你接入的 coding agent 在隔离副本修改并跑通 `npm run verify`，等你回一句 **`合并 <id>`**，桥接自动逐文件备份、合入并复测，失败即自动回滚。

![代码提案闭环](assets/diagrams/proposal.png)
<p align="center"><sub>四步闭环：口头提需求 → 生成提案 → Coding Agent 隔离实现与测试 → 主人确认合并</sub></p>

仓库默认内置 Qoder 唤醒适配器，同时开放标准契约接入 Codex、Claude Code、Cursor、Aider 或自定义脚本，详见 [CODE_PROPOSAL.md](docs/guides/CODE_PROPOSAL.md)。

---

## 能力地图

| 维度 | 核心能力 | 详情文档 |
| --- | --- | --- |
| **桌面 Personal Agent** | DSH `whale-workspace` 插件、免授权直连、6 项只读查证 + 5 项待确认写提案、加密对话副本、受控 PKM / CalDAV / 白名单邮件 | [WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md) |
| **QQ 陪伴与工具面** | 35 项逐个可关的 QQ/生活工具、双层人设卡、关系图谱、睡眠巩固待审提案、黑话研究、群日报与生活分享 | [CAPABILITIES.md](docs/guides/CAPABILITIES.md) |
| **内心生活与分享** | 定时反思、情绪/精力演化、arXiv/GitHub/RSS/书籍追更、9 种定时分享模块与主人审核期 | [INNER_LIFE.md](docs/guides/INNER_LIFE.md) |
| **工程可靠与拓展** | SQLite/WAL、outbox 幂等重放与 `uncertain` 锁、心跳与受控重启、代码提案闭环、人格卡/插件/MCP 扩展点 | [RELIABILITY.md](docs/guides/RELIABILITY.md) · [EXTENDING.md](docs/guides/EXTENDING.md) |

---

## 快速试用与部署

### 路径 A：只想先试 DSH 桌面工作台（无需 QQ / 零风险沙箱）

如果你主要想先体验 **DSH Personal Agent 桌面工作台**，或还不想立刻配置 QQ 与 SnowLuma，只需提前解包本地 DSH 运行时并执行：

```powershell
node .\tools\whale-trial.mjs "D:\DSH-runtime"
```

试用脚本会拉起隔离的临时 DSH Web、当前 `whale-workspace` 工作台和内置「模拟私聊」窗口——所有日程、委托与加密记忆均在临时目录内独立运行，不碰真实账号、不发真 QQ 消息，退出后自动清理。更多桌面端玩法见 [WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md)。

### 路径 B：完整部署双端（DSH + QQ + SnowLuma，不懂编程也能装）

<p align="center">
  <img src="assets/diagrams/deploy.png" width="100%" alt="快速部署：准备环境 → 交给 Agent → 扫码登录与验收">
  <br>
  <sub>三步上线：准备环境 → 把提示词交给 Agent → 扫码登录并对照勾选验收</sub>
</p>

1. **准备三样东西（Windows 10 / 11）**：
   - 一个正常登录的 QQ 号；
   - 安装并启动 **DeepSeek Harness（DSH 0.3.0-rc.2）**，确保 `http://127.0.0.1:3080` 可打开；
   - 任意一个可执行命令的 coding agent（Codex、Claude Code、Qoder、DSH 等）。
2. **把下面这段话直接发给你的 coding agent**：
   > 帮我在 Windows 上部署 <https://github.com/Frostyume/xiaojingyu>（国内访问慢可用 Gitee 镜像 <https://gitee.com/frostyume/xiaojingyu>）：先完整阅读仓库中的 `docs/guides/AGENT_DEPLOY.md` 并严格照做，完成环境检查、依赖安装、配置模板填好、`install-dsh`（含 `whale-workspace` 插件）及 `npm run doctor`；除 SnowLuma 扫码登录及由我提供主人 QQ 号、白名单群/好友和模型名外，其余全部自行完成；严禁打印或上传 `config.json` 与 `state/` 下的任何令牌、Cookie 或真实号码。
3. **亲手完成 SnowLuma 登录与验收**：
   - 从 [SnowLuma Releases](https://github.com/SnowLuma/SnowLuma/releases/latest) 下载 `SnowLuma-v<版本>-win-x64.zip` 解压运行 `launcher.bat`，在 WebUI 扫码登录并开启 **WebSocket 服务端**（默认 `3001`）与 **HTTP API**（默认 `3000`）；
   - 把号段、端口和 DSH 可用模型名告诉 agent 写入 `config.json`，**完整重启 DSH** 后启动桥接。

**验收清单（全部打勾再拉入大群）：**
- [ ] `npm run doctor` 全项通过、无 `[FAIL]`；
- [ ] 日志确认 `SnowLuma 已连接`，先用白名单私聊测试收到正常回复（勿向真群发测试消息）；
- [ ] DSH 左侧可打开 **小鲸鱼（`whale-workspace`）**，「与我对话」可查工具与生卡，工作台内嵌「实时状态」与「运行中心」正常载入；
- [ ] Web 控制台 `http://127.0.0.1:3100` 与 `http://127.0.0.1:3100/live` 可正常访问并双健康。

> 需要一步步手动安装、升级或了解故障恢复步骤？请看 [手动部署指南](docs/guides/MANUAL_DEPLOY.md) 与 [排查手册](docs/guides/TROUBLESHOOTING.md)。

---

## 设计你自己的她

小鲸鱼只是仓库自带的默认角色，她的名字、语气与边界都可以按群聊定制：

1. **分清两层提示词**：「人格提示词」管性格、说话习惯与背景故事；「仿真提示词」管工具协议与唤醒/潜水规矩。改人设只动前者。
2. **新建或切换角色卡**：复制 [personas/小鲸鱼.md](personas/小鲸鱼.md) 为 `personas/<新名字>.md`（或直接在控制台/运行中心「人格与角色」新建）并点「启用」；直接修改原 `小鲸鱼.md` 不会绕开默认内核。主人也可在私聊用 `/role <名字>` 切换或 `/role clear` 清除（群内不可通过口头文本触发换角）。
3. **分群设置语气**：在「群聊剧场」为每个群独立设置初始提示词、群画像和风格备注，即时生效无需重启 DSH。更多细节见 [personas/README.md](personas/README.md)。

---

## 监控与运行中心

v2.0.0 同时提供 **DSH 插件原生内嵌面板** 与 **独立 Web 服务（`http://127.0.0.1:3100`）** 两种观看与管理入口：

<p align="center">
  <img src="assets/screenshots/dsh-workspace-live.png" width="860" alt="DSH 桌面插件内嵌「实时状态」：像素立绘、在线指标、流量与心情罗盘">
  <br>
  <sub>DSH 内嵌「实时状态」（1.5s 自动轮询，离线演示数据）；独立浏览器版 <code>/live</code> 预览见 <a href="assets/screenshots/live.png">live.png</a></sub>
</p>

- **实时状态（插件直达 + `/live`）**：展示心情罗盘、7 天心情/精力变化、关系图谱、兴趣成长、内心反思与「她在读」摘要，只读无副作用；打开 `consoleLanAccess` 后支持同一 WiFi 下手机浏览（仅放行真实本机网卡 IP 且强制要求 `state/console-token` 鉴权）。
- **13 视图运行中心（插件直达 + `127.0.0.1:3100`）**：包含 **运行总览、功能控制、会话与审批、人格与角色、群聊剧场**（含 35 工具开关、睡眠巩固待审删除提案、群聊记忆单条改删）、**群聊洞察**（含人物志编辑与空间评论检查）、**资源库、黑话词库、令牌与花费、访问与安全、调试与运维、可靠性与配置、工具参考**；支持深浅主题切换、表格滚动与表单防误丢草稿保护。

<p align="center">
  <img src="assets/screenshots/dsh-workspace-center.png" width="860" alt="DSH 桌面插件内嵌「运行中心」13 视图：运行总览与模式切换">
  <br>
  <sub>DSH 内嵌「运行中心 · 13 视图」（离线演示数据）；独立 Web 控制台预览见 <a href="assets/screenshots/console-overview.png">console-overview.png</a> · <a href="assets/screenshots/console-dark.png">深色主题</a></sub>
</p>

<p align="center">
  <img src="assets/screenshots/console-features.png" width="860" alt="控制台功能控制页：板块总闸与模块开关">
  <br>
  <sub>功能控制 · 板块总闸与模块开关（离线演示数据）</sub>
</p>

---

## 架构与安全边界

<p align="center">
  <img src="assets/diagrams/architecture.png" width="100%" alt="小鲸鱼运行架构：QQ / SnowLuma + DSH whale-workspace ↔ 本机桥接 ↔ DSH 思考层">
  <br>
  <sub>双层架构：全部核心进程、存储与队列均运行于你自己的 Windows 本机</sub>
</p>

整条链路分成**接线层**（事件收发、白名单与规则门控、8s 消息合并、会话映射、SQLite/WAL 记忆与 outbox 幂等发送）与**思考层**（DSH agent 在严格隔离的上下文中决策或调用受限工具）。所有上下文按「索引常驻 + 正文按需」编排，细节见 [ARCHITECTURE.md](docs/ARCHITECTURE.md)。

### 安全与隐私基线

- **QQ 群友零本机权限**：`qq-chat` preset 严禁挂载 bash、任意文件读写、子代理与 workflow；群友任何诱导话术都无法触及宿主机。
- **桌面工作台严格读写隔离**：只读与写提案走两套接口；写动作必须先经用户点亮确认卡片（120s 过期 + 单次消费锁定 + 修订哈希校验），禁止隐式落盘或重放。
- **外扩能力默认安全降级**：PKM FTS5 索引（仅读白名单目录、防越界软链）、CalDAV 日历写（仅 HTTPS/防私网/`uncertain` 锁）与邮件发送（精确/域名白名单与日配额）默认均为 `enabled: false`。
- **防泄漏与本地托管**：控制台与 RPC 代理默认仅监听 `127.0.0.1` 并经宿主侧校验令牌；内部错误绝不入群；真实 `config.json`、`state/` 与 `audio/` 永不提交入库（详见 [PRIVACY.md](docs/guides/PRIVACY.md)、[RULES.md](RULES.md)）。如发现安全隐患请按 [SECURITY.md](SECURITY.md) 私下报告。

---

## 已知限制

- 仅支持 **Windows 10 / 11** 单机常驻部署，不做跨设备云端实时同步；
- **QQ 会话**的回复在单轮思考结束后统一经过审核再分段发出（不做流式逐字转发），同群多个话题共享一条上下文；
- **DSH 桌面工作台**支持预览单张图片与文本片段附件，暂不向远程对话模型上传图片也不提供跨重启自动接续未保存的草稿；
- `pkm-index`、`calendar-write`、`mail-send` 等高风险扩展在出厂默认配置中全部关闭，需按需核验白名单后再开启。更多详见 [TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md#已知限制)。

---

## 文档与许可

| 文档 | 内容说明 |
| --- | --- |
| [docs/README.md](docs/README.md) | 全量文档索引（每篇一句话导航） |
| [CHANGELOG.md](CHANGELOG.md) | 历史变更日志（含 `2.0.0` 完整升级记录） |
| [docs/guides/WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md) | DSH 2.0 `whale-workspace` 桌面工作台与主人委托全指南 |
| [docs/guides/AGENT_DEPLOY.md](docs/guides/AGENT_DEPLOY.md) | 交给 coding agent 全自动部署的标准契约与验收 |
| [docs/guides/MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) | 手动部署六步、运行模式与升级回滚 |
| [docs/guides/CAPABILITIES.md](docs/guides/CAPABILITIES.md) | Personal Agent 11 工具与 QQ 35 工具完整能力清单 |
| [docs/guides/CONSOLE.md](docs/guides/CONSOLE.md) | `/live` 状态页与 13 视图运行中心逐页说明 |
| [docs/guides/CODE_PROPOSAL.md](docs/guides/CODE_PROPOSAL.md) | 私聊代码提案闭环与多种 agent 接入说明 |
| [docs/guides/INNER_LIFE.md](docs/guides/INNER_LIFE.md) | 内心生活作息、主动分享与主人指令表 |
| [docs/guides/TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md) | 体检排查手册与已知限制 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/FOLDER_MAP.md](docs/FOLDER_MAP.md) | 系统架构拆解、目录地图与脚本命名约定 |
| [docs/guides/SECURITY_BASELINE.md](docs/guides/SECURITY_BASELINE.md) · [PRIVACY.md](docs/guides/PRIVACY.md) | 安全基线、Windows ACL 与数据出机清单 |
| [docs/guides/RELIABILITY.md](docs/guides/RELIABILITY.md) · [EXTENDING.md](docs/guides/EXTENDING.md) | outbox/队列可靠性、二次开发与测试命令 |

### 上游与许可声明

本仓库起点为 MIT 许可的 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)（基线 `v0.2.0-r4`），完整保留上游版权与分叉说明（详见 [UPSTREAM.md](UPSTREAM.md)）；当前仓库与核心代码同样以 **MIT License** 发布，感谢 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)、[SnowLuma](https://github.com/SnowLuma/SnowLuma) 与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，第三方许可清单见 [NOTICE](NOTICE)。

SnowLuma 为独立第三方项目，与腾讯 / QQ 无隶属关系；本项目仅供学习与技术研究，使用前请遵守 SnowLuma EULA 与《QQ 用户协议》。`@snowluma/sdk` 存在的 ESM 扩展名缺陷由 `postinstall`（`tools/patch-snowluma-sdk.mjs`）仅修补本机 `node_modules` 安装副本，不参与打包或再分发。
