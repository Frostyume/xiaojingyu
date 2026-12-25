<p align="center">
  <img src="assets/banner.png" alt="Xiaojingyu 2.2 · Local-first Personal Agent and QQ companion AI" width="100%">
</p>

<h1 align="center">Xiaojingyu 2.2</h1>

<p align="center">
  <b>A local-first, human-gated Personal Agent: manage schedules, notes, drafts and approvals inside DeepSeek Harness on desktop, and live in QQ as a long-term companion with persistent memory and a life of her own.</b>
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
  <a href="https://frostyume.github.io/xiaojingyu/">Feature Handbook</a> ·
  <a href="https://gitee.com/frostyume/xiaojingyu">Gitee mirror</a> ·
  <a href="README.md">中文</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="docs/guides/WHALE-WORKSPACE.md">Workspace Guide</a> ·
  <a href="RULES.md">Rules</a> ·
  <a href="SECURITY.md">Security</a>
</p>

---

> **v2.0.0-alpha.1** is the **preview iteration build toward 2.0.0 (the formal 2.0.0 release is still pending)**: it introduces the **Dual Appearance Mode** — `Standard Mode (DeepSeek Deep-Sea Star Chart)` (dynamic deep-sea starfield canvas, whale constellation, nautical astrolabe chart, frosted-glass cards, and a bottom-right hero mascot halo) and `Minimal Mode (clean paper)` — switchable live from the top-right pill or System Settings → Appearance & Theme and persisted in `config.json`. It also consolidates the **All-in-One desktop shell (`npm run standalone` → `/app` and the Tauri 2.0 native shell)**, **default reuse and alignment with the signed-in DSH model** plus the DSH-style two-level model switcher, the **native embedded zero-IPC SnowLuma QQ gateway sub-window**, and **direct local pairing** for the workspace panels (Memory / Preferences / Quiet Hours / Quota / Pause / Companion connect directly without prior authorization; the three Memory-Management sub-resources run serially to avoid the "busy connecting" prompt). Standard Mode cutout assets — the main silhouette `web/assets/whale-theme-hero.png` (an adult-proportioned faceless DeepSeek whale-girl cutout, 714×828 transparent PNG) plus five soft twilight prop PNGs under `web/assets/` (`ribbon` 363×340, `pendant` 304×360, `hourglass` 220×320, `whale` 320×340 and `lantern` 174×280, all transparent PNGs) — can all be replaced by same-named files to customize the look, and users can freely swap `whale-theme-hero.png` to customize the hero silhouette.

> [!TIP]
> **Explore every feature → [Interactive Feature Handbook](https://frostyume.github.io/xiaojingyu/)**  
> Browse all **10 categories / 58 entries** right on the homepage (including the new Standalone `/app` & Desktop Shell entry), press `/` in the top-right header to search **84 MCP tools** and **9 boards / 48 switches**, toggle light/dark & `中文 / EN`, and follow quickstart paths with screenshots.

## Surfaces at a Glance

| Surface | What it does | Default safety boundary |
| --- | --- | --- |
| **Standalone Web / Desktop Shell**<br>(`npm run standalone` · `apps/desktop-tauri/`) | **Zero DSH / zero QQ required**: open `http://127.0.0.1:3100/app` or run the native Windows desktop shell (system tray + `Alt+Space` hotkey, auto-falling back to `Ctrl+Alt+Space` if occupied); shares the exact `client.js` UI and connects directly to your OpenAI-compatible, DeepSeek or Ollama provider | Token stays in closure memory & private stdin/stdout pipe — never in URL, `localStorage` or CLI args; CSP locked to `127.0.0.1` |
| **DSH Desktop Workspace**<br>(`whale-workspace`) | Sidebar hub (**Talk to Me / Today / Tasks / Live Status / 13-view Control Center**) with a 3-step onboarding wizard, proactive daily brief, local document extraction, opt-in EXIF-stripped vision, and zero-GPU lite TTS | Direct local owner pairing; **strict read/write split** (writes render 120s-TTL, single-use confirmation cards); console token stays host-side |
| **QQ Groups & DMs**<br>(SnowLuma OneBot v11) | Deterministic rules filter chatter before waking the model; tracks cross-session threads, person dossiers and mood/energy; turns owner DM feedback into testable coding-agent proposals | `qq-chat` strips bash/file/sub-agent tools; empty allowlist ignores everyone; every send passes allowlist + secret audit |
| **Mobile PWA & Optional Core**<br>(`/mobile` · `/api/governance/*`) | 390px 3-tab companion shell (Today Brief / Approvals & Checks / Live Status); optional Feishu adapter, loopback Ollama routing and the **Trust Governance & Sovereignty** panel | `/mobile` bypasses auth for 3 static GET shell files only; `/api/*` requires token; Feishu ships triple-locked off |

<p align="center">
  <img src="assets/screenshots/dsh-workspace-chat.png" width="860" alt="DSH Desktop Talk to Me view: read-only lookups and pending confirmation card">
  <br>
  <sub>"Talk to Me" (offline demo data): read-only tool queries paired with explicit confirmation cards</sub>
</p>

<p align="center">
  <img src="assets/screenshots/dsh-workspace-live.png" width="860" alt="DSH embedded Live Status: pixel portrait, metrics, traffic and mood compass">
  <br>
  <sub>Embedded Live Status (1.5s polling, offline demo data); standalone Web view lives at <code>/live</code></sub>
</p>

<p align="center">
  <img src="assets/screenshots/dsh-workspace-center.png" width="860" alt="DSH embedded 13-view Control Center overview">
  <br>
  <sub>Embedded 13-view Control Center (offline demo data); standalone console runs at <code>http://127.0.0.1:3100</code></sub>
</p>

<details>
<summary>More screenshots & architecture diagram (relationship graph / reading / two-layer design)</summary>
<br>
<p align="center">
  <img src="assets/screenshots/graph.png" width="800" alt="Relationship graph">
  <br><sub>Relationship graph (offline demo data)</sub>
</p>
<p align="center">
  <img src="assets/screenshots/reading.png" width="800" alt="Currently reading">
  <br><sub>"Currently reading" progress & daily notes (offline demo data)</sub>
</p>
<p align="center">
  <img src="assets/diagrams/architecture.en.png" width="100%" alt="Two-layer local architecture">
  <br><sub>Two-layer local architecture: wiring layer (events/memory/outbox/auth) ↔ thinking layer (isolated DSH contexts)</sub>
</p>
</details>

---

## Core Capabilities

### 1. Desktop Personal Agent (Strict Read / Write Split)

Drive **11 built-in tools** in natural language inside **Talk to Me**:

| Channel | Tools | Guardrail |
| --- | --- | --- |
| **Read-only** (6) | `query_agenda` · `query_commitments` · `search_memory` · `search_papers` · `list_mail_headers` · `search_pkm` | Zero side effects; `search_pkm` ships disabled and allowlist-scoped |
| **Proposal cards** (5) | `propose_commitment` · `propose_memory_save` · `propose_reading_save` · `propose_calendar_event` · `propose_mail_draft` | Requires explicit click (120s TTL, replay-locked); calendar write & mail send ship disabled |

- **Everyday workflow**: 3-step onboarding wizard & simple/expert sidebar modes (all 11 items by default); read-only cross-source proactive daily brief (preview drafts only); local document section extraction and explicit opt-in EXIF-stripped image vision; on-demand zero-GPU desktop TTS preview.
- **13-view Control Center**: Overview, Features, Sessions & Approvals, Persona & Roles, Group Theatre (35 QQ tool toggles, sleep-consolidation proposals, inline memory edit/delete), Group Insights (dossiers & Qzone comment check), Library, Slang, Token Usage & Cost, Access & Security, Operations, Reliability & Config (with the embedded **Trust Governance & Sovereignty** panel), and Tool Reference.

### 2. Controlled Extensions & Trust Governance (Disabled by Default)

- **Controlled extensions**: Read-only PKM FTS5 index ([pkm-index.js](runtime/kernel/pkm-index.js), symlink & secret-path guards), CalDAV calendar write ([calendar-write.js](runtime/kernel/calendar-write.js), HTTPS/SSRF/ETag/`uncertain` freeze lock), and allowlisted plain-text mail send ([mail-send.js](runtime/kernel/mail-send.js), SHA256 `revision` lock & daily caps).
- **Multi-channel & local inference**: Keeps QQ intact and adds an official Feishu adapter ([channels/feishu/index.js](channels/feishu/index.js), default `enabled: false`, `dryRun: true`, `outboundArmed: false`, `allowRealEndpoint: false`), plus a provider router ([providers.js](runtime/kernel/providers.js)) with loopback-only Ollama and strict `local-only` isolation (never falls back to cloud).
- **Memory sovereignty & governance (`/api/governance/*`)**: Three-domain privacy isolation (`L-Private` / `L-DM` / `L-Social:<id>`) and `scrypt + AES-256-GCM` `.whale` encrypted bundles ([memory-sovereignty.js](runtime/kernel/memory-sovereignty.js)); L0–L3 trust policy, persistent emergency stop and SQLite daily receipt/CSV ([action-envelope.js](runtime/kernel/action-envelope.js)); code-eval-free declarative skill dry-run sandbox and atomic instance lock ([skill-studio.js](runtime/kernel/skill-studio.js), [instance-lock.js](runtime/kernel/instance-lock.js)).

### 3. QQ Companion, Inner Life & Code Proposals

- **Two-stage wake & audited exit**: Deterministic gate (0 tokens) → 8s coalesced window wakes the model to reply, wait or lurk → single audited exit re-checks allowlist and sanitizes errors before splitting into natural turns.
- **Inner life & two-layer personas**: Scheduled reflection updates mood/energy inertia, curiosity reading (RSS/arXiv/GitHub/books) and relationship graphs; persona cards stay decoupled from simulation protocols with per-group tuning and owner DM `/role <name>` ([INNER_LIFE.md](docs/guides/INNER_LIFE.md), [personas/README.md](personas/README.md)).
- **DM code proposal loop**: Describe an issue in an owner DM → generates a content-hashed proposal for your coding agent (built-in Qoder adapter; works with Codex, Claude Code, Cursor, etc.) in an isolated worktree → reply `合并 <id>` to back up, apply and verify with automatic rollback on failure ([CODE_PROPOSAL.md](docs/guides/CODE_PROPOSAL.md)).

---

## Quick Trial and Deploy

### Option 0: Standalone Workspace (Zero DSH / Zero QQ Needed)

```powershell
npm run standalone
```

Starts a self-contained local server (zero DSH, zero QQ) serving the exact same `client.js` workspace at `http://127.0.0.1:3100/app` (unlock with the token from `state/console-token`). For a native Windows window with system tray and `Alt+Space` global toggle (auto-falling back to `Ctrl+Alt+Space` if occupied), build `apps/desktop-tauri/` locally or via the `desktop-build.yml` workflow ([apps/desktop-tauri/README.md](apps/desktop-tauri/README.md)).

### Option A: Try the Desktop Workspace First (No QQ Needed)

```powershell
node .\tools\whale-trial.mjs "D:\DSH-runtime"
```

Launches an isolated sandbox DSH Web, `whale-workspace` and simulated owner DM window in a temp folder — no real credentials or messages touched ([WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md)).

### Option B: Full Dual-Surface Deploy (Windows 10/11 + DSH + QQ + SnowLuma)

1. **Prerequisites**: A QQ account, **DeepSeek Harness (DSH 0.3.0-rc.2)** at `http://127.0.0.1:3080`, and any CLI coding agent (Codex, Claude Code, Qoder, DSH).
2. **Send this prompt to your coding agent**:
   > Deploy <https://github.com/Frostyume/xiaojingyu> for me on Windows (use <https://gitee.com/frostyume/xiaojingyu> if GitHub is slow). Read `docs/guides/AGENT_DEPLOY.md` first and follow it strictly: install dependencies, prepare `config.json`, run `install-dsh` (including `whale-workspace`) and `npm run doctor`. Ask me only for SnowLuma QR sign-in, my owner/allowed QQ IDs and DSH model name. Never print or upload tokens, cookies or real IDs from `config.json` or `state/`.
3. **Sign in to SnowLuma & verify**: Unzip [SnowLuma Releases](https://github.com/SnowLuma/SnowLuma/releases/latest), run `launcher.bat`, scan the QQ QR code, enable WebSocket (`3001`) and HTTP API (`3000`), save config and restart DSH.

**Acceptance checklist:**
- [ ] `npm run doctor` reports zero `[FAIL]`;
- [ ] Logs show `SnowLuma 已连接` and a whitelisted DM receives a reply (never test in a public group first);
- [ ] `whale-workspace` opens in DSH with working **Talk to Me**, **Live Status** and **Control Center** (including the Governance panel);
- [ ] `http://127.0.0.1:3100`, `/live` and `/mobile` load cleanly (`/api/*` stays token-gated).

> Manual deployment and troubleshooting: [MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) · [TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md).

---

## Security & Known Limitations

- **Privilege isolation**: `qq-chat` forbids bash, arbitrary file I/O and sub-agents; desktop read/write paths stay split with explicit confirmation cards.
- **Privacy & loopback defaults**: Console binds to `127.0.0.1` with host-side token checks; `config.json`, `state/` and `audio/` never enter Git ([PRIVACY.md](docs/guides/PRIVACY.md), [RULES.md](RULES.md), [SECURITY.md](SECURITY.md)).
- **Fail-closed extensions**: PKM indexing, CalDAV write, mail send and Feishu ship `enabled: false` and degrade safely until configured.
- **Current limitations**:
  - **Windows 10 / 11** single-machine runtime (no cloud cross-device state sync);
  - QQ replies dispatch at the end of a turn (not token-by-token streaming), and multiple topics in a group share one context;
  - Desktop image vision requires **explicit opt-in EXIF stripping and confirmation**, plus a vision-capable model;
  - Text, workspace tools and lite TTS need no dedicated GPU; optional high-quality local TTS (GPT-SoVITS / BreezeTTS2) recommends an NVIDIA GPU (6 GB+ VRAM).

---

## Docs & License

| Document | Summary |
| --- | --- |
| **[Interactive Feature Handbook (GitHub Pages)](https://frostyume.github.io/xiaojingyu/)** | **All 10 categories / 58 features, 84 MCP tools & `/` instant search (start here)** |
| [CHANGELOG.md](CHANGELOG.md) | Version changelog (`2.0.0-alpha.1` details included) |
| [docs/README.md](docs/README.md) · [docs/FOLDER_MAP.md](docs/FOLDER_MAP.md) | Full docs index & directory/script map |
| [docs/guides/WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md) | DSH desktop workspace & owner delegation guide |
| [docs/guides/AGENT_DEPLOY.md](docs/guides/AGENT_DEPLOY.md) · [MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) | Agent-driven & manual 6-step deployment |
| [docs/guides/CAPABILITIES.md](docs/guides/CAPABILITIES.md) · [CONSOLE.md](docs/guides/CONSOLE.md) | Tool list & `/live` + 13-view Control Center guide |
| [docs/guides/INNER_LIFE.md](docs/guides/INNER_LIFE.md) · [CODE_PROPOSAL.md](docs/guides/CODE_PROPOSAL.md) | Inner life, DM commands & code proposal loop |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [RELIABILITY.md](docs/guides/RELIABILITY.md) · [EXTENDING.md](docs/guides/EXTENDING.md) | Architecture, reliability & extending guide |
| [docs/guides/SECURITY_BASELINE.md](docs/guides/SECURITY_BASELINE.md) · [PRIVACY.md](docs/guides/PRIVACY.md) · [TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md) | Security baseline, data-egress list & troubleshooting |

### Upstream and License

Forked from MIT-licensed [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) (`v0.2.0-r4`, attribution preserved in [UPSTREAM.md](UPSTREAM.md)) and released under the **MIT License**. Thanks to [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge), [SnowLuma](https://github.com/SnowLuma/SnowLuma) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) ([NOTICE](NOTICE)).

SnowLuma is an independent third-party project unrelated to Tencent / QQ; please review its EULA and the QQ Terms of Service before use. `postinstall` runs `tools/patch-snowluma-sdk.mjs` solely against your local `node_modules/@snowluma/sdk` installation to fix an upstream ESM extension issue and never redistributes patched code.
