<p align="center">
  <img src="assets/banner.png" alt="WhaleOS · XiaoJingYu v2.0.0 — Local-First, Proactive & Self-Evolving Personal AI Agent OS" width="100%">
</p>

<h1 align="center">WhaleOS · XiaoJingYu (小鲸鱼)</h1>

<p align="center">

**v2.0.0** · A local-first, proactive, and self-evolving Personal AI Agent OS — zero cloud lock-in, zero subscription, 100% local SQLite sovereignty.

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
    <a href="https://frostyume.github.io/xiaojingyu/">Interactive Handbook (58 Features)</a>
  </b>
</p>

<p align="center">
  <a href="https://github.com/Frostyume/xiaojingyu">GitHub</a> ·
  <a href="https://gitee.com/frostyume/xiaojingyu">Gitee Mirror</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="docs/guides/WHALE-WORKSPACE.md">Workspace Guide</a> ·
  <a href="RULES.md">Rules</a> ·
  <a href="SECURITY.md">Security</a>
</p>

---

## Why WhaleOS · XiaoJingYu?

Most AI assistants stay reactive, forgetful, and locked in someone else's cloud. **WhaleOS · XiaoJingYu v2.0.0** unifies a native desktop hub, an always-on IM companion, incremental life sensing, and self-evolving memory into a single Personal Agent OS running entirely on your machine:

### 1. All-in-One Native Desktop + Dual Visual Themes
A razor-thin **Tauri 2** native Windows shell (`Alt+Space` global summon with automatic `Ctrl+Alt+Space` fallback, system tray, frameless deep-sea titlebar, and an embedded **SnowLuma QQ gateway window**). Works out of the box with your logged-in local model or any OpenAI-compatible, DeepSeek, or loopback Ollama provider. Switch instantly between **Standard Mode (DeepSeek star-chart stage & animated whale persona)** and **Minimal Mode (zero-repaint crisp paper UI)**, alongside full DSH workspace integration and a `/mobile` PWA sidecar.

### 2. Dual-Surface 0-Token Universal Control Plane
Whether typing in desktop **Talk to Me** or messaging your **owner QQ DM**, a single sentence executes **0-token deterministic** toggles across all **9 boards / 50 configurable feature cards**, adjusts fine-grained parameters, or pulls any live source on demand. Every reminder is **guaranteed to reach your private QQ**—no hand-editing `config.json`, no wasted LLM calls.

### 3. All-Day Incremental Life Sensing (Timely, Deduplicated, Noise-Free)
- **QQ Mail IMAP Incremental Alerts**: Zero-dependency read-only IMAPS with a **high-water baseline** to prevent historical floods and **hard OTP/verification-code/password redaction** (sanitized headers only).
- **Read-Only Feishu CalDAV / ICS Calendar Sync**: Safe read-only sync delivering **upcoming-meeting and change alerts** with same-day deduplication and `VALARM` sanitization (zero remote writes).
- **GitHub Watch & Native Repo Discovery**: Optionally reuses local `gh` CLI auth strictly in memory (token-free, never written to disk) to track repo deltas and CI failures, plus daily deduped open-source recommendations.
- **Personalized Paper Ranking & Chinese `TL;DR`**: Ranks daily papers by your research profile, generates batched **Chinese `TL;DR`** digests with strict push deduplication, and pairs with an optional read-only **SQLite FTS5** local knowledge index.

### 4. Self-Evolving Memory & Proactive Cognition (Claude Dream + OpenAI Dot)
- **Claude Dream 4-Stage Consolidation**: Nightly idle runs execute **`1. NREM Replay & Clustering`** → **`2. Pattern Distillation`** → **`3. Proposal-Gated Safe Pruning` (pinned memories hard-protected; deletes always await approval)** → **`4. REM Cross-Source Association & Dream Log`**.
- **OpenAI Dot-Style Proactive Follow-Up**: When encountering mail anomalies, schedule conflicts, or ambiguous tasks, WhaleOS **proactively asks for clarification**—and remembers unanswered items to follow up later. Group chats stay strictly isolated with zero cross-boundary leaks.

### 5. Deterministic Token-Saving Governor
Local deterministic routines handle filtering, deduplication, and everyday toggles first (**0 tokens**). When idle with no new events, background reflection **short-circuits automatically**, and unchanged cursors burn zero LLM tokens. Live savings and Beijing peak/off-peak cost analytics sit right inside the UI.

### 6. Hardware-Grade Local Data Sovereignty & L0–L3 Human Gates
Every memory, commitment, action receipt, and cost ledger lives in loopback **SQLite (WAL)** with `0600` isolated secret vaults, supporting `scrypt + AES-256-GCM` **`.whale` encrypted archives** and a persistent kill switch. External writes (CalDAV write, allowlisted mail drafts, memory pruning, triple-locked Feishu adapter) always pass through **120-second single-use replay-locked confirmation cards**.

---

## Real Desktop Showcase (v2.0.0)

| Standard Mode · Talk to Me & Token-Saving Governor | Standard Mode · Today Brief & Cross-Source Actions |
| :---: | :---: |
| <img src="assets/screenshots/v2-chat-standard.png" alt="WhaleOS Standard Mode: Talk to Me and Token-Saving Governor" width="100%"> | <img src="assets/screenshots/v2-brief-standard.png" alt="WhaleOS Standard Mode: Today Brief and Cross-Source Actions" width="100%"> |
| **Standard Mode · Claude Dream 4-Stage Memory Engine** | **Minimal Mode · App Center & Default Proactive Helpers** |
| <img src="assets/screenshots/v2-dream-standard.png" alt="WhaleOS Standard Mode: Claude Dream 4-Stage Memory Engine" width="100%"> | <img src="assets/screenshots/v2-apps-minimal.png" alt="WhaleOS Minimal Mode: App Center and Default Proactive Helpers" width="100%"> |

---

## Architecture at a Glance

```mermaid
flowchart TB
  subgraph Surfaces["Surfaces (Shared UI & Strict Loopback Auth)"]
    Tauri["Tauri 2 Native Desktop<br/>Alt+Space · Tray · Embedded SnowLuma"]
    DSH["DSH Workspace Plugin<br/>whale-workspace"]
    QQ["QQ Owner DM / Groups<br/>SnowLuma OneBot v11"]
    PWA["Mobile PWA Sidecar<br/>/mobile"]
  end

  subgraph Control["0-Token Control & Governor Layer"]
    UC["Universal Control Plane<br/>9 Boards · 50 Cards · Guaranteed Alerts"]
    GOV["Token-Saving Governor<br/>Deterministic-First · Idle Short-Circuit"]
  end

  subgraph Cognition["Incremental Sensing & Dream / Dot Cognition"]
    Watch["All-Day Incremental Watchers<br/>IMAPS · CalDAV · gh CLI · Paper TL;DR"]
    Dream["Claude Dream 4-Stage Cycle<br/>NREM → Distill → Proposal Prune → REM"]
    Dot["OpenAI Dot Follow-Up Loop<br/>Clarify · Follow Up · Strict Isolation"]
  end

  subgraph Sovereignty["Local Sovereignty & Guarded Execution"]
    DB["100% Local SQLite (WAL)<br/>0600 Vaults · .whale Encrypted Bundles"]
    MCP["4 Restricted MCP Servers · 84 Tools<br/>L0–L3 Policy · 120s Confirmation Cards"]
  end

  Surfaces --> Control
  Control --> Cognition
  Cognition --> Sovereignty
  Control --> Sovereignty
```

<details>
<summary>Expand full two-layer runtime architecture diagram</summary>
<br>
<p align="center">
  <img src="assets/diagrams/architecture.en.png" width="100%" alt="WhaleOS two-layer local architecture">
</p>
</details>

---

## 3-Minute Quickstart

### Path 1 (Recommended): Standalone Desktop Hub in 30 Seconds

Zero DSH and zero QQ required:

```powershell
git clone https://github.com/Frostyume/xiaojingyu.git
cd xiaojingyu
npm ci
npm run standalone
```

Visit `http://127.0.0.1:3100/app` and unlock with the token from `state/console-token`. For the native Windows window, build `apps/desktop-tauri/` ([apps/desktop-tauri/README.md](apps/desktop-tauri/README.md)). Want a zero-risk sandbox first? Run:

```powershell
node .\tools\whale-trial.mjs "<your-dsh-runtime-dir>"
```

Launches an isolated demo workspace in a temp directory without touching real accounts or configs.

### Path 2: Dual-Surface QQ Companion Setup

1. Copy `config.example.json` to `config.json`, fill in your owner QQ ID, allowlist, and model provider (`allow.groups` ships empty).
2. Click **QQ Gateway** in the desktop sidebar to sign in to SnowLuma inside the embedded window and enable OneBot WS (`3001`) / HTTP (`3000`).
3. If using DeepSeek Harness desktop, run `node tools/install-dsh.mjs` to install `whale-workspace` and the restricted `qq-chat` preset.
4. Confirm `npm run doctor` reports zero `[FAIL]`, then start the guarded runtime via `bin\boot.cmd`.

### Path 3: One-Prompt Coding-Agent Deployment

Send this prompt to Codex, Claude Code, Qoder, or DSH:

> Deploy <https://github.com/Frostyume/xiaojingyu> for me on Windows (use <https://gitee.com/frostyume/xiaojingyu> if GitHub is slow). Read `docs/guides/AGENT_DEPLOY.md` first and follow it strictly: install dependencies, prepare `config.json`, run `install-dsh` (including `whale-workspace`) and `npm run doctor`. Ask me only for SnowLuma QR sign-in, my owner/allowed QQ IDs and model name. Never print or upload tokens, cookies or real IDs from `config.json` or `state/`.

---

## Interactive Handbook & Documentation Map

| Resource | Description |
| --- | --- |
| **[Interactive Feature Handbook (GitHub Pages)](https://frostyume.github.io/xiaojingyu/)** | **WhaleOS · XiaoJingYu: 58 features, 84 MCP tools, `/` instant search (bilingual, light/dark)** |
| [CHANGELOG.md](CHANGELOG.md) | Release changelog (full `2.0.0` notes) |
| [docs/README.md](docs/README.md) · [docs/FOLDER_MAP.md](docs/FOLDER_MAP.md) | Full docs index, directory layers, and tool conventions |
| [docs/guides/WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md) | Desktop workspace, owner commitments, and encrypted vaults |
| [docs/guides/AGENT_DEPLOY.md](docs/guides/AGENT_DEPLOY.md) · [MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) | One-prompt agent deploy & manual 6-step guide |
| [docs/guides/CAPABILITIES.md](docs/guides/CAPABILITIES.md) · [CONSOLE.md](docs/guides/CONSOLE.md) | Tool inventory, 13-view Control Center & `/live` |
| [docs/guides/INNER_LIFE.md](docs/guides/INNER_LIFE.md) · [TOKEN_USAGE_CONSOLE.md](docs/guides/TOKEN_USAGE_CONSOLE.md) | Inner life, Dream/Dot cognition & Token-Saving Governor |
| [docs/guides/CODE_PROPOSAL.md](docs/guides/CODE_PROPOSAL.md) · [SNOWLUMA_PROXY.md](docs/guides/SNOWLUMA_PROXY.md) | DM code-proposal loop & SnowLuma loopback proxy |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [RELIABILITY.md](docs/guides/RELIABILITY.md) · [EXTENDING.md](docs/guides/EXTENDING.md) | Architecture, SQLite/WAL reliability & extensions |
| [docs/guides/SECURITY_BASELINE.md](docs/guides/SECURITY_BASELINE.md) · [PRIVACY.md](docs/guides/PRIVACY.md) · [TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md) | Security baseline, privacy scanner & troubleshooting |

---

## Default Safety Boundaries

- **Loopback Auth & Zero Secrets in Git**: Console binds strictly to `127.0.0.1` with host-side token checks. `config.json`, `state/`, and `audio/` never enter Git, gated by `npm run privacy-scan` (`0` findings).
- **Hard Privilege Isolation**: `qq-chat` strips bash, arbitrary file I/O, and sub-agents. Empty allowlists ignore everyone. Feishu messaging, CalDAV writes, mail sends, and PKM indexing ship disabled by default.
- **Human-in-the-Loop**: External writes, sensitive config changes, and Dream memory pruning require confirmation cards or `/确认 <6-digit code>`, backed by a persistent emergency kill switch.
- **Platform Scope**: Targets **Windows 10 / 11** single-machine local runtime; text, control plane, and lite TTS need no dedicated GPU (optional high-quality local TTS recommends 6 GB+ NVIDIA VRAM).

---

## License & Acknowledgments

Released under the **MIT License**. Originally forked from the MIT-licensed [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) (`v0.2.0-r4` baseline), preserving full upstream attribution ([UPSTREAM.md](UPSTREAM.md), [NOTICE](NOTICE)). Thanks to [SnowLuma](https://github.com/SnowLuma/SnowLuma) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

SnowLuma is an independent third-party project not affiliated with Tencent / QQ. Use responsibly in accordance with the SnowLuma EULA and QQ Terms of Service.
