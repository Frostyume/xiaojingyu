<p align="center">
  <img src="assets/banner.png" alt="XiaoJingYu (小鲸鱼)" width="100%">
</p>

<h1 align="center">小鲸鱼 · XiaoJingYu</h1>

<p align="center">

Local-first personal AI assistant for Windows desktop and IM · **v2.0.0**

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
  <a href="https://github.com/Frostyume/xiaojingyu/releases/latest">Download</a> |
  <a href="https://frostyume.github.io/xiaojingyu/">Feature Handbook</a> |
  <a href="CHANGELOG.md">Changelog</a>
</p>

---

## Overview

**XiaoJingYu** is a local-first personal AI assistant designed for Windows desktop and IM workflows.

Built for continuous daily and research use, it monitors email, calendars, GitHub repositories, and academic papers via local watchers, surfacing concise summaries only when changes occur. Routine toggles, parameter adjustments, and status checks execute through deterministic local rules at zero token cost. During idle hours, recent conversations are consolidated into structured long-term memory, with automatic follow-ups for unresolved items.

All data, memories, and credentials remain on your device in local SQLite storage and encrypted `.whale` archives. External sources are read-only by default with local filtering for sensitive content such as verification codes, and any external write or deletion requires explicit user confirmation.

<p align="center">
  <img src="assets/demo-walkthrough.gif" alt="XiaoJingYu 20-second sanitized walkthrough" width="100%">
</p>

## Key Capabilities

- **First-run onboarding & QQ-free quickstart**: A 3-step setup wizard gets the desktop workspace and a first radar source running within 30 seconds without QQ. Preset **Research / Developer / Daily** radar packs map cleanly to validated configuration switches without enabling write actions.
- **Read-only monitoring with delta digests**: Local incremental watchers cover QQ Mail IMAP (`PEEK` read-only, OTP/password filtering, 14-day summary cache), read-only Feishu CalDAV calendars, GitHub repositories (local `gh` auth reuse and repo discovery), and arXiv / OpenAlex paper digests. Initial runs only establish baselines.
- **Deterministic 0-token controls**: The desktop workspace and owner QQ DM share a deterministic control plane for feature toggles, 8 editable list parameters (e.g., `paper.keywords`, `github.repos`), and on-demand checks returning structured receipts.
- **Memory consolidation & weekly growth report**: Quiet-hour consolidation groups fragments, distills patterns, and proposes deletions for manual approval. A read-only **weekly growth report** summarizes the last 7 days alongside a lightweight SVG **memory-cluster graph**.
- **Lightweight mobile push with triple safety locks**: In addition to optional QQ (SnowLuma) pairing, one-way alerts support Feishu custom bot webhooks and Telegram Bot API behind three hard locks (`enabled: false`, `dryRun: true`, `outboundArmed: false`), strict HTTPS host allowlists, `redirect: 'error'`, and outbound secret filtering.
- **Diagnostics & allowlisted self-healing**: Six read-only health checks (port, SQLite, LLM reachability, etc.) pair with allowlisted recovery actions (state directories, stale `*.tmp` cleanup older than 24 h, config migration, schedule resync, mail cache flush) without deleting databases/credentials or killing external processes.
- **Dual appearance modes & thin Tauri 2.0 shell**: Native tray app with `Alt+Space` global summon, an isolated zero-IPC SnowLuma child window, and live switching between Standard (deep-sea star chart) and Minimal (soft pale-blue) themes.

## Token-Saving Telemetry (Sanitized Local Snapshot)

The local governor tracks rule-handled commands and silent background syncs separately from calls routed to an LLM provider. The snapshot below comes from a sanitized local aggregate and illustrates accounting boundaries (**estimated savings are distinct from billed provider API `usage`**):

| Metric | Sample Count | Accounting Definition |
| --- | :---: | --- |
| Deterministic control commands (`deterministicCommands`) | 12 | Feature toggles, status queries, list edits, and manual triggers executed locally with **zero LLM calls** |
| Silent syncs / deterministic passes (`zeroTokenSyncs`) | 132 | 130 quiet mailbox polls (no new non-sensitive mail) + 2 deterministic memory passes with **zero LLM calls** |
| LLM calls allowed (`llmCallsAllowed`) | 5 | Semantic reflection/summarization calls routed to the provider and billed under real API `usage` |
| Estimated tokens saved (`estimatedTokensSaved`) | ~92,000 | Conservative local estimate from rule/cache short-circuits, tracked separately from provider billing |

## Screenshots

| Standard Mode · Chat & Token Stats | Standard Mode · Today Brief |
| :---: | :---: |
| <img src="assets/screenshots/v2-chat-standard.png" alt="Standard Mode: Chat and Token Stats" width="100%"> | <img src="assets/screenshots/v2-brief-standard.png" alt="Standard Mode: Today Brief" width="100%"> |
| **Standard Mode · Dream Memory Log** | **Minimal Mode · App Center** |
| <img src="assets/screenshots/v2-dream-standard.png" alt="Standard Mode: Dream Memory Log" width="100%"> | <img src="assets/screenshots/v2-apps-minimal.png" alt="Minimal Mode: App Center" width="100%"> |

## Install & Verify

### Download the Windows installer

Download `XiaoJingYu_2.0.0_x64-setup.exe` from the [latest release](https://github.com/Frostyume/xiaojingyu/releases/latest) (or clone the [Gitee mirror](https://gitee.com/frostyume/xiaojingyu)).

`tools/gen-release-manifest.mjs` and the manual `.github/workflows/release-package.yml` workflow produce a Tauri 2 compatible `latest.json` and `SHA256SUMS.txt` for integrity checks:

```powershell
Get-FileHash .\XiaoJingYu_2.0.0_x64-setup.exe -Algorithm SHA256
```

> **Windows SmartScreen note**: Without a commercial Authenticode code-signing certificate or Microsoft Store distribution, Windows may display an unknown-publisher SmartScreen warning on first launch. Tauri updater signatures verify update provenance only and do not suppress SmartScreen prompts. See [docs/guides/DISTRIBUTION-SIGNING.md](docs/guides/DISTRIBUTION-SIGNING.md).

### Run from source (desktop only, no QQ required)

```powershell
git clone https://github.com/Frostyume/xiaojingyu.git
cd xiaojingyu
npm ci
npm run standalone
```

Open `http://127.0.0.1:3100/app` and authenticate with the token in `state/console-token`. To evaluate in an isolated temporary directory without touching existing state:

```powershell
node .\tools\whale-trial.mjs "<dsh-runtime-dir>"
```

### Connect QQ (optional)

1. Copy `config.example.json` to `config.json` and fill in your owner QQ ID and model settings (`allow.groups` defaults to empty).
2. Open **QQ Gateway** in the desktop sidebar (isolated zero-IPC child window), sign in to SnowLuma, and enable OneBot WS (`3001`) and HTTP (`3000`).
3. Run `npm run doctor`, then start the guarded process via `bin\boot.cmd`. If you also use DeepSeek Harness desktop, run `node tools/install-dsh.mjs`.

<details>
<summary>Assisted setup via a local coding agent</summary>

> Set up <https://github.com/Frostyume/xiaojingyu> on Windows (use <https://gitee.com/frostyume/xiaojingyu> if GitHub is slow). Read `docs/guides/AGENT_DEPLOY.md` first and complete dependency installation, `config.json` setup, `install-dsh` (including `whale-workspace`), and `npm run doctor`. Leave SnowLuma login, QQ IDs, allowlist, and model name for me to enter. Do not print or upload tokens, cookies, or real IDs from `config.json` or `state/`.

</details>

## Documentation

Browse the **[Interactive Feature Handbook](https://frostyume.github.io/xiaojingyu/)** for searchable documentation (`/` instant search, bilingual, light/dark themes).

| Document | Contents |
| --- | --- |
| [docs/guides/RADAR-PACKS.md](docs/guides/RADAR-PACKS.md) | Research / Developer / Daily radar packs and lightweight mobile push (Feishu Webhook / Telegram) |
| [docs/guides/DISTRIBUTION-SIGNING.md](docs/guides/DISTRIBUTION-SIGNING.md) | `latest.json`, `SHA256SUMS.txt`, updater signing, and SmartScreen notes |
| [docs/guides/WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md) | Desktop workspace, commitments, and encrypted `.whale` archives |
| [docs/guides/MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) · [TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md) | Manual setup and troubleshooting |
| [docs/guides/CAPABILITIES.md](docs/guides/CAPABILITIES.md) · [INNER_LIFE.md](docs/guides/INNER_LIFE.md) | Tool inventory, inner life, and dream memory |
| [docs/guides/SECURITY_BASELINE.md](docs/guides/SECURITY_BASELINE.md) · [PRIVACY.md](docs/guides/PRIVACY.md) | Security boundaries, isolation, and privacy scanning |
| [docs/README.md](docs/README.md) · [FOLDER_MAP.md](docs/FOLDER_MAP.md) | Full docs index and repository layout |

<details>
<summary>Show runtime architecture diagram</summary>
<br>
<p align="center">
  <img src="assets/diagrams/architecture.en.png" width="100%" alt="Runtime architecture diagram">
</p>
</details>

## Requirements & License

- Targets single-machine **Windows 10 / 11**. Text chat, rule controls, and lightweight local TTS need no dedicated GPU; local neural voice synthesis recommends an NVIDIA GPU with 6 GB+ VRAM.
- Evolved from MIT-licensed [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) (`v0.2.0-r4`), with thanks to [SnowLuma](https://github.com/SnowLuma/SnowLuma) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). See [UPSTREAM.md](UPSTREAM.md) and [NOTICE](NOTICE).
- SnowLuma is an independent third-party project not affiliated with Tencent or QQ. Review its EULA and QQ terms of service before use.
- Licensed under the **MIT License**.
