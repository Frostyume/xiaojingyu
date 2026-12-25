# whale-workspace DSH 插件（`integrations/dsh/whale-workspace/`）

小鲸鱼 Personal Agent 工作台插件：在 DSH 左侧提供「与我对话」「今日概览」「任务中心」「实时状态」「运行中心（13 视图）」与「系统设置」。`lib/client.js` 是唯一 UI 源，独立工作台 `/app` 与 Tauri 桌面壳复用同一份文件；`lib/console-transport.js` 负责与本机桥接控制台通信。

## 双仓方言配对（严禁混拷）

本插件存在两套互不兼容的「方言」副本，各自**只能**配对同方言的桥接，严禁跨仓混拷 `lib/` 文件：

| 方言 | 插件位置 | 社交/陪伴 API | 模式标识 | DSH preset | 立绘资源 | 只能配对 |
| --- | --- | --- | --- | --- | --- | --- |
| 公开版（本仓） | `integrations/dsh/whale-workspace/lib/` | `/api/simulation/*` | `simulation` | `qq-chat` | `portraitAssets = {}`（不内嵌立绘，静态图走 `/live-assets/` 白名单） | 公开仓桥接（`console/`） |
| 私有 Alpha 包 | `plugins/whale-workspace/lib/` | `/api/socialV2/*` | `reserved2` | `qq-chat-v2` | 内嵌立绘（随包分发，不进公开仓） | 私有桥接（`src/console/`） |

混拷的典型后果：

- 社交/陪伴接口 404：公开桥接没有 `/api/socialV2/*`，私有桥接没有 `/api/simulation/*`；
- 模式芯片与状态快照失配：`simulation` 与 `reserved2` 两套模式枚举互不相认；
- preset 挂载失败：`qq-chat` 与 `qq-chat-v2` 的工具面与路由不同；
- 立绘加载失败或隐私泄露：公开版不内嵌立绘，私有版内嵌资源绝不允许进入公开仓。

## 如何鉴别手中副本

在 `lib/client.js` 与 `lib/console-transport.js` 中检索：

- 出现 `socialV2` / `social-v2` / `qq-chat-v2` 或内嵌 base64 立绘 → **私有 Alpha 副本**，只能配私有桥接；
- 只有 `simulation` / `qq-chat` 且 `portraitAssets = {}` → **公开版副本**，只能配公开桥接。

公开仓测试与隐私扫描会拒绝 `socialV2` / `social-v2` 残留进入 `client.js` / `console-transport.js`；从私有仓镜像同步时按公开方言归一化（`socialV2 → simulation`、`qq-chat-v2 → qq-chat`），并保留公仓既有基线差异，不做整文件盲覆盖。

## 版本与离线验证

- 版本口径与仓库 `package.json` 一致：`2.0.0-alpha.1`。
- 在仓库根目录执行：`node --test tests/whale-workspace.test.mjs tests/console-transport.test.mjs tests/standalone-e2e.test.mjs tests/memory-panel.test.mjs`。
