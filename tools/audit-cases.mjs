// Shared by the audit runner and the release inventory. No case is executed on import.
export const auditCases = [
  'audit-bridge.test.mjs', 'audit-protocol.test.mjs', 'audit-protocol-helpers.test.mjs',
  'audit-security.test.mjs', 'audit-security-mcp.test.mjs',
  'audit-setup.test.mjs', 'audit-setup-guards.test.mjs',
  // DSH 会话队列（inbox 投影）解析：0.2.0 把队列从 control baseline 的
  // `value.queues[<id>]` 挪进了 `value.projections[<id>].values.inbox`。
  // 认错形状的后果不是"少清几条"，而是**每一次退役会话都抛错**、旧任务继续跑，
  // 且只留下一行日志 —— 必须有登记期断言钉住（活 DSH 侧的实测见
  // tests/dsh-session-retire.test.mjs）。
  'dsh-inbox-projection.test.mjs',
  'md-to-plain.test.mjs', 'slang-learn.test.mjs', 'mux-reconnect.test.mjs',
  // Stage 1 可靠性底座：SQLite 迁移/outbox 幂等与重放/jobs/inbox/配置 schema/结构化日志，
  // 以及 doctor 的端口解析与 DSH 识别（纯离线，不碰生产 state）。
  'core-storage.test.mjs', 'doctor.test.mjs',
  // 提醒存储：key/时间校验、按会话隔离、取消归属、到期排序与损坏文件不清库。
  'reminders.test.mjs',
  // Stage 2：prompt 预算、价值评分、模型路由、分层记忆、会话映射影子副本；
  // 桥接层集成（评分接入唤醒、上下文旋转/摘要、预算、tier 路由、FTS 记忆注入）。
  'stage2.test.mjs', 'stage2-bridge.test.mjs',
  // Stage 3：关系模型、富媒体卡片（JSON/XML/音乐）、结构化人格包、群日报、TTS 情绪映射。
  'stage3.test.mjs', 'relationship-v2.test.mjs', 'signature.test.mjs',
  // Stage 4：事件总线、feature loader、传输适配器（SnowLuma/OneBot）、预算账本。
  'stage4.test.mjs', 'web-search-chatanywhere.test.mjs',
  'token-economy.test.mjs', 'qq-model-view.test.mjs', 'qq-preset-contract.test.mjs',
  'reply-wait.test.mjs', 'preset-prompt.test.mjs', 'role-card.test.mjs',
  // 体检修复回归：无令牌智能体调用面、send-burst 失败回滚、唤醒限频重试、
  // 定时器类暂存唤醒补发、collector 生命周期、ownerQQ 覆盖语义、预设名校验、
  // wake triggers 白名单、memory-update 边界、wait 租约归一化、md/黑话/表情/账本；
  // 本轮新增：/api/send/* 失败路径的作用域错误（R15）、simulation 落库丢表情识别字段（R16）。
  'audit-regressions.test.mjs',
  // 控制面分层（群内低风险直连 / 私聊全能 / 高危二次确认）：授权判定纯函数 +
  // 假网关 + 回环控制台的端到端验收，含关闭开关后的旧行为回归。
  'control-tiers.test.mjs',
  // 图片/表情链路（动图/表情包字段、CDN 优先与 emoji_id 兜底）+ 联网搜索
  // （DSH 同一路 DeepSeek 搜索、Bing RSS 兜底、凭据优先级与端点安全；
  //  本轮新增：空结果 note 必须在写缓存之前生成，否则缓存命中丢掉提示）。
  'media-search.test.mjs',
  // GitHub issue 回归：#22 模式 user 层优先 / #11/#19 回合判忙租约 / #29 机器人身份注入。
  'issue-regressions.test.mjs',
  // 仿真「会话初始提示词」：只在首次唤醒注入、管理面隔离、损坏文件只读降级、
  // 以及控制台「立即唤醒」不得顶掉首次 bootstrap（否则初始提示词永远发不出去）。
  'simulation-initial-prompt.test.mjs',
  // 令牌账本 / 价目表 与 体检修复回归（纯函数，无外部依赖）
  'token-usage.test.mjs', 'hardening.test.mjs',
  // 语音发送（纯函数 + 端点存在性；真发语音只在 --live 或 CLI 里做）
  'voice.test.mjs',
  // 音量：参数校验 + 真的调用 ffmpeg 调音量 + 自算 RMS 验证增益
  'voice-volume.test.mjs',
  // 边界：并发/异常输入/上传限额/越权（纯函数段 + 可选的 live 段）
  'voice-edge.test.mjs',
  // 语音图形界面（参数解析/鉴权/路径穿越/文件名净化；live 段需普通终端）
  'voice-gui.test.mjs',
  // 控制台静态契约（跑不了 Playwright 的环境下的替代回归）
  'console-static.test.mjs',
  // 语音系统整体结构检查（入口/依赖/端点/开关/文档一致性）
  'voice-system.test.mjs',
  // SnowLuma 账号/token 自发现（换 QQ 账号后 token 会变，写死的工具会 401）
  'snowluma-conn.test.mjs',
  // 启动器与编码（乱码根因：.cmd 里的非 ASCII 会被 cmd 按 ANSI 解码）
  'encoding.test.mjs',
  // 控制台乱码机制（UTF-8 字节被按 GBK 解码）+ chcp 修复
  'console-encoding.test.mjs',
  // 🔴 铁律 L7（仿真会话不得拥有本地执行能力）：注册期断言——
  //    preset 挂了守卫、守卫的 restrict 名单覆盖全部已知本地工具、且执行期一律拒绝。
  //    这是唯一挡住"绕过桥接直连 OneBot HTTP"的东西（见 docs/guides/SECURITY_BASELINE.md），
  //    所以必须在每次回归里跑，而不是一次性验收。
  'preset-local-tools.test.mjs',
  'whale-workspace.test.mjs',
  'commitments.test.mjs',
  'commitment-race.test.mjs',
  'owner-mail.test.mjs',
  'qq-mail-reader.test.mjs',
  'owner-qq-mail.test.mjs',
  'qq-mail.test.mjs',
  'today-plan.test.mjs',
  'today-brief.test.mjs',
  'owner-brief.test.mjs',
  'brief-panel.test.mjs',
  'brief-host.test.mjs',
  'notification-policy.test.mjs',
  'owner-notifications.test.mjs',
  'notification-panel.test.mjs',
  'workspace-quiet.test.mjs',
  'owner-quiet.test.mjs',
  'quiet-transport.test.mjs',
  'quiet-panel.test.mjs',
  'workspace-quota.test.mjs',
  'owner-quota.test.mjs',
  'quota-transport.test.mjs',
  'quota-panel.test.mjs',
  'workspace-pause.test.mjs',
  'owner-pause.test.mjs',
  'pause-transport.test.mjs',
  'pause-panel.test.mjs',
  'workspace-companion.test.mjs',
  'owner-companion.test.mjs',
  'companion-transport.test.mjs',
  'companion-panel.test.mjs',
  'document-library.test.mjs',
  'owner-documents.test.mjs',
  'owner-reading.test.mjs',
  'workspace-reading.test.mjs',
  'github-pulls.test.mjs',
  'owner-pulls.test.mjs',
  'github-builds.test.mjs',
  'owner-builds.test.mjs',
  'today-digest.test.mjs',
  'owner-digest.test.mjs',
  'schedule-receipt.test.mjs',
  'owner-approvals.test.mjs',
  'approval-panel.test.mjs',
  'calendar-slots.test.mjs',
  'owner-slots.test.mjs',
  'slots-panel.test.mjs',
  'goal-steps.test.mjs',
  'owner-goal-steps.test.mjs',
  'goal-panel.test.mjs',
  'tomorrow-plan.test.mjs',
  'owner-tomorrow.test.mjs',
  'tomorrow-panel.test.mjs',
  'desktop-dialog.test.mjs',
  'desk-panel.test.mjs',
  'desktop-tools.test.mjs',
  'desk-tools-panel.test.mjs',
  'overview-refresh.test.mjs',
  'desk-history-panel.test.mjs',
  'desktop-resume.test.mjs',
  'desk-archive.test.mjs',
  'handoff-panel.test.mjs',
  'desk-file.test.mjs',
  'desktop-attachment.test.mjs',
  'desk-math.test.mjs',
  'desk-attachment-panel.test.mjs',
  'dialog-watch.test.mjs',
  'dialog-transport.test.mjs',
  'dialog-watch-panel.test.mjs',
  'sync-weather-panel.test.mjs',
  'diagnostics-panel.test.mjs',
  'dialog-return.test.mjs',
  'dialog-return-panel.test.mjs',
  'native-navigation-panel.test.mjs',
  'day-agenda.test.mjs',
  'day-transport.test.mjs',
  'day-panel.test.mjs',
  'approved-task-panel.test.mjs',
  'paper-recall-panel.test.mjs',
  'dialog-sync.test.mjs',
  'agent-panel.test.mjs',
  'whale-tools.test.mjs',
  'managed-web.test.mjs',
  'private-session.test.mjs',
  'owner-repository.test.mjs',
  'whale-trial.test.mjs',
  'task-card-actions.test.mjs',
  'dialog-natural-reminder.test.mjs',
  'task-management-panel.test.mjs',
  'dialog-markdown.test.mjs',
  'paper-continuation.test.mjs',
  'workspace-keep-connected.test.mjs',
  'dialog-panel.test.mjs',
  'mail-panel.test.mjs',
  'mail-brief-panel.test.mjs',
  'workspace-mail.test.mjs',
  'desktop-mail.test.mjs',
  'proposal-panel.test.mjs',
  'workspace-proposal.test.mjs',
  'desktop-approval.test.mjs',
  'workspace-restart.test.mjs',
  'owner-restart.test.mjs',
  'restart-panel.test.mjs',
  'private-screen.test.mjs',
  'workspace-only.test.mjs',
  'dialog-persona.test.mjs',
  'dialog-resume.test.mjs',
  'dialog-dual.test.mjs',
  'owner-resume.test.mjs',
  'resume-panel.test.mjs',
  'context-panel.test.mjs',
  'dialog-inspect.test.mjs',
  'persona-input.test.mjs',
  'workspace-preference.test.mjs',
  'owner-preference.test.mjs',
  'preference-panel.test.mjs',
  'preference-transport.test.mjs',
  'workspace-memory.test.mjs',
  'owner-memory.test.mjs',
  'memory-panel.test.mjs',
  'memory-transport.test.mjs',
  'memory-init.test.mjs',
  'dialog-context.test.mjs',
  'dialog-calendar.test.mjs',
  'dialog-slot-reminder.test.mjs',
  'owner-dialog.test.mjs',
  'workspace-dialog-model.test.mjs',
  'workspace-dialog-actions.test.mjs',
  'paper-selection.test.mjs',
  'owner-papers.test.mjs',
  'project-schedule.test.mjs',
  'owner-project.test.mjs',
  'paper-settings.test.mjs',
  'project-policy.test.mjs',
  'page-target.test.mjs',
  'page-preview.test.mjs',
  'owner-web.test.mjs',
  // mode-console 的 settings 契约：0.2.0 删除了 ctx.settings.register()，
  // 命名空间改为由 loader entry id + 导出的 Config 推导。断言三点前提都在，
  // 并且那条已删除的 API 不会被照旧注释加回来。
  'qq-mode-plugin.test.mjs',
  // SnowLuma 上游健康（被误诊成「qq-bridge 注入失败」的那个失败形态）：
  //   · good 必须取自心跳 status.good / get_status —— 取自 get_login_info 会**静默失效**
  //     （SDK 不校验 data 载荷，good 会永远停在 null，整条权威信号变成死分支）；
  //   · 静默检测不得冒充 hook 检测（心跳是 SnowLuma 本地定时器无条件发的）；
  //   · 客户端库版本不得低于 bot_status 出现的版本。
  'snowluma-upstream-health.test.mjs',
  // 桥接不变量：内部符号导出面、会话状态按 key 隔离、白名单硬边界、
  // 未知会话退役不抛错。重构（P4 起）不能悄悄改掉这些前提。
  'bridge-invariants.test.mjs',
  // 控制台闸门：Host → 令牌 → 智能体调用隔离 → CSRF 的判定表，外加真起一个
  // 回环服务验证接线（401/403/415 与安全头）。名单外提到 console/policy.js 后，
  // 这里锁的是「权限边界不许漂移」。
  'console-gate.test.mjs',
  'console-parity-routes.test.mjs',
  'console-transport.test.mjs',
  'workspace-trust.test.mjs',
  'workspace-live.test.mjs',
  'workspace-center-insights-a.test.mjs',
  'workspace-center-insights-b.test.mjs',
  'workspace-center-library-slang.test.mjs',
  'workspace-center-live.test.mjs',
  'workspace-center-ops.test.mjs',
  'workspace-center-overview.test.mjs',
  'workspace-center-parity.test.mjs',
  'workspace-center-persona.test.mjs',
  'workspace-center-theatre.test.mjs',
  'pkm-index.test.mjs',
  'calendar-write.test.mjs',
  'mail-send.test.mjs',
  'mail-api.test.mjs',
  // 局域网访问（consoleLanAccess）安全不变量：默认只回环；开启后 bind 0.0.0.0
  // 且强制令牌，Host 只额外放行本机真实网卡 IP，evil 域名/DNS-rebinding 仍拒。
  'console-lan.test.mjs',
  // Stage 1 (V2.5): 开箱向导 / 跨源主动简报 / 文档与图片净化 / 零显卡轻量语音。
  'onboarding.test.mjs',
  'workspace-onboarding.test.mjs',
  'proactive-brief.test.mjs',
  'workspace-brief.test.mjs',
  'doc-image-ingest.test.mjs',
  'workspace-multimodal.test.mjs',
  'tts-lite.test.mjs',
  'workspace-voice-lite.test.mjs',
  'console-routes-modular.test.mjs',
  'feishu-channel.test.mjs',
  'cli-bridges.test.mjs',
  'calendar-caldav-read.test.mjs',
  'providers.test.mjs',
  'mobile-pwa.test.mjs',
  'memory-sovereignty.test.mjs',
  'action-envelope.test.mjs',
  'skill-studio.test.mjs',
  'governance-integration.test.mjs',
  'workspace-governance-panel.test.mjs',
  'standalone-llm-ctx.test.mjs',
  'standalone-app.test.mjs',
  'standalone-e2e.test.mjs',
  'standalone-launcher.test.mjs',
  'services-integration.test.mjs',
  'universal-control.test.mjs',
  'incremental-watch-and-token-governor.test.mjs',
  'curiosity-and-dream.test.mjs',
  'round1-github-mail.test.mjs',
  'round2-pending-intent.test.mjs',
  'round3-universal-control.test.mjs',
  'round4-cognition.test.mjs',
  'v2-differentiation.test.mjs',
  'desktop-tauri-contract.test.mjs',
];
