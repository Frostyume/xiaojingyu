<p align="center">
  <img src="assets/banner.png" alt="WhaleOS · 小鲸鱼" width="100%">
</p>

<h1 align="center">WhaleOS · 小鲸鱼</h1>

<p align="center">

住在本机桌面与 QQ 里的个人 AI 伙伴 · **v2.0.0**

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

## 介绍

WhaleOS · 小鲸鱼是一个跑在你自己电脑上的个人 AI 伙伴。它不太像那种只有打开网页才能用一下的聊天框，也不只是挂在群里的 QQ 机器人。

平时它安静待在桌面和系统托盘里，按 `Alt+Space` 就能叫出来；出门不方便开电脑，在 QQ 私聊里也能直接找到它。它会帮你盯邮箱、飞书日程、GitHub 仓库和论文，晚上空闲时自己整理一遍记忆写成日志，碰到含糊的事会主动问你确认。所有数据都留在你本机的 SQLite 里，不传云端，也没有月租。

- **桌面和 QQ，在哪都能使唤**：有独立的 Windows 原生桌面端，也支持装成 DSH 插件或在手机浏览器里看简化页，自带深海星图和清爽纸面两套外观。不管你在桌面还是 QQ 私聊，发一句话就能开关功能、改参数、查日程或定提醒，这类日常控制走本地规则，不额外花模型额度。
- **帮你看邮箱、日程、仓库和论文**：只读接入 QQ 邮箱（自动过滤验证码，不翻历史旧账）、飞书日程（临近提醒和变更通知，不会往回写）、GitHub 仓库动态（可直接复用本机 `gh` 登录）和每日论文中文速递。有新变化才提醒，没动静就安静待着。
- **真的会记事，也会自己整理记忆**：平时聊过的事情会长期存下来，夜里没消息的时候把零碎记录归类、提炼并写成梦境日志；如果打算清理旧记忆，必须等你点确认才会动。遇到邮件异常或没说清的待办它会主动问你，当时没空回，之后还会记起来再问。
- **省着点花 Token**：能靠本地规则和增量游标做完的事，就不调用大模型。后台没新事件时会自动跳过多余的自我反思，界面里能直接看到省下了多少额度，以及按时段折算的花费。
- **数据全在本地，外部动作你说了算**：记忆、委托、账单和密钥只存在你电脑上，支持打包成 `.whale` 加密归档随时带走。发邮件、写日历、删记忆这些外部写操作出厂默认关闭，打开之后也必须弹确认卡或私聊回 `/确认` 才会执行。
- **也能在 QQ 里自然聊天**：通过 SnowLuma 连上 QQ 后，可以聊日常、发像素或二次元贴纸，也能按需发语音。群聊和私人上下文严格分开，不会把你的私事说漏到群里。

## 界面预览

| 标准模式 · 对话与省流统计 | 标准模式 · 今日概览 |
| :---: | :---: |
| <img src="assets/screenshots/v2-chat-standard.png" alt="标准模式 · 对话与省流统计" width="100%"> | <img src="assets/screenshots/v2-brief-standard.png" alt="标准模式 · 今日概览" width="100%"> |
| **标准模式 · 梦境记忆日志** | **简约模式 · 应用中心** |
| <img src="assets/screenshots/v2-dream-standard.png" alt="标准模式 · 梦境记忆日志" width="100%"> | <img src="assets/screenshots/v2-apps-minimal.png" alt="简约模式 · 应用中心" width="100%"> |

## 安装与运行

### 直接下载 Windows 安装包

前往 [最新 Release](https://github.com/Frostyume/xiaojingyu/releases/latest) 下载 `WhaleOS-Xiaojingyu_2.0.0_x64-setup.exe`，安装后即可打开桌面端。国内如果下载较慢，也可以从 [Gitee 镜像](https://gitee.com/frostyume/xiaojingyu) 克隆源码。

### 从源码运行（仅桌面端，无需 QQ）

```powershell
git clone https://github.com/Frostyume/xiaojingyu.git
cd xiaojingyu
npm ci
npm run standalone
```

启动后打开 `http://127.0.0.1:3100/app`，输入 `state/console-token` 里的令牌就能进工作台。想先在临时目录里试一下、不想动任何现有配置，可以跑：

```powershell
node .\tools\whale-trial.mjs "<你的 DSH 运行时目录>"
```

### 接入 QQ 双端

1. 复制 `config.example.json` 为 `config.json`，填好你的 QQ 号和模型信息（`allow.groups` 默认留空）。
2. 在桌面端侧栏点「QQ 网关」，直接用内嵌窗口登录 SnowLuma，开启 OneBot WS（`3001`）和 HTTP（`3000`）。
3. 跑 `npm run doctor` 确认没报错，再用 `bin\boot.cmd` 启动常驻进程；如果也用 DeepSeek Harness 桌面端，可以再跑一次 `node tools/install-dsh.mjs`。

<details>
<summary>让代码助手帮你部署</summary>

把下面这段话发给你的本地代码助手（如 DSH、Qoder 等）：

> 帮我在 Windows 上部署 <https://github.com/Frostyume/xiaojingyu>（国内可用 <https://gitee.com/frostyume/xiaojingyu>）。先完整看一遍 `docs/guides/AGENT_DEPLOY.md` 并照着做，完成依赖安装、`config.json` 模板、`install-dsh`（含 `whale-workspace`）和 `npm run doctor`。除了 SnowLuma 扫码登录以及由我填 QQ 号、白名单和模型名之外，其余你自己做；不要打印或上传 `config.json` 与 `state/` 里的令牌、Cookie 或真实号码。

</details>

## 文档与手册

想看所有功能和工具的完整说明，直接打开 **[在线交互功能手册](https://frostyume.github.io/xiaojingyu/)**（含 58 项功能、84 个 MCP 工具和 `/` 即时搜索，支持中英切换和深浅色）。

| 文档 | 内容 |
| --- | --- |
| [docs/guides/WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md) | 桌面工作台、任务委托与本地加密副本 |
| [docs/guides/MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) · [TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md) | 手动部署步骤与常见报错排查 |
| [docs/guides/CAPABILITIES.md](docs/guides/CAPABILITIES.md) · [INNER_LIFE.md](docs/guides/INNER_LIFE.md) | 工具清单、内心生活与梦境记忆机制 |
| [docs/guides/SECURITY_BASELINE.md](docs/guides/SECURITY_BASELINE.md) · [PRIVACY.md](docs/guides/PRIVACY.md) | 安全边界、权限隔离与隐私扫描说明 |
| [docs/README.md](docs/README.md) · [FOLDER_MAP.md](docs/FOLDER_MAP.md) | 全部文档索引与目录说明 |

<details>
<summary>展开查看运行架构图</summary>
<br>
<p align="center">
  <img src="assets/diagrams/architecture.png" width="100%" alt="运行架构图">
</p>
</details>

## 一些设计想法

> 我更希望私人数据确实归自己管，而不是散在各个云端 SaaS 里。所以从第一天起就把状态、记忆、账单和密钥都放在本机，不设账号体系，也不收月租。

> 它应该同时能干活，也能说两句话。平时帮你筛邮件、盯论文、记日程，不需要存在感的时候安静待着；你想聊点没用的或者发张贴纸，它也接得住。

> 边界比口号重要。写日历、发邮件、删旧记忆这些事默认都关着；群聊会话也没有本地命令和文件权限。能确定性做完的事就写规则，不为了显得聪明去空烧 Token。

## 说明与开源协议

- 当前主要面向 **Windows 10 / 11** 单机运行；纯文字、控制和轻量本机朗读不需要独显，如果想跑本地高质量语音合成，建议准备 6GB 以上显存的 NVIDIA 显卡。
- 本项目基于 MIT 协议的 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)（`v0.2.0-r4`）演进而来，感谢上游作者以及 [SnowLuma](https://github.com/SnowLuma/SnowLuma)、[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，详见 [UPSTREAM.md](UPSTREAM.md) 与 [NOTICE](NOTICE)。
- SnowLuma 是独立第三方项目，与腾讯及 QQ 无隶属关系，使用时请遵守相关协议。
- 代码以 **MIT License** 开源。
