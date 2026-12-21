<p align="center">
  <img src="assets/banner.png" alt="Xiaojingyu 2.1 · Local-first Personal Agent and QQ companion AI" width="100%">
</p>

<h1 align="center">Xiaojingyu 2.1</h1>

<p align="center">
  <b>A local-first, human-gated Personal Agent: manage your schedule, notes, drafts and approvals inside DeepSeek Harness on desktop, and live in QQ as a long-term companion with persistent memory and a life of her own.</b>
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
  <a href="https://gitee.com/frostyume/xiaojingyu">Gitee mirror</a> ·
  <a href="README.md">中文</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="docs/guides/WHALE-WORKSPACE.md">Workspace Guide</a> ·
  <a href="RULES.md">Rules</a> ·
  <a href="SECURITY.md">Security</a>
</p>

---

> **v2.1.0** builds on the dual-surface Personal Agent architecture with a 3-step onboarding wizard and layered sidebar, cross-source proactive daily brief, local document extraction and opt-in EXIF-stripped image vision, zero-GPU lite TTS, a mobile PWA companion shell, optional Feishu (default-off with triple outbound lock) and loopback Ollama adapters, `.whale` encrypted memory sovereignty bundles, and a trust governance panel (`/api/governance/*`). All data stays local in SQLite, with external writes and PKM indexing disabled by default.

### Dual-Surface Overview in 30 Seconds

| Surface | What it does | Built-in safety boundary |
| --- | --- | --- |
| **DSH Desktop Workspace**<br>(`whale-workspace` plugin) | Talk directly in the DeepSeek Harness sidebar (**"Talk to Me"**): look up busy agenda slots, delegations, encrypted private memory, saved papers, mail headers and controlled local notes; turn any change into a **preview confirmation card**; open **Live Status** and the full **13-view Control Center** right inside DSH | Zero-code owner pairing; **strict read/write separation** (writes create 120s-TTL, single-use confirmation cards); CalDAV write, mail send & PKM indexing all ship disabled by default |
| **QQ Groups & DMs**<br>(via SnowLuma OneBot v11) | Acts like a long-term friend rather than an auto-responder: deterministic rules filter noise before waking the model, tracks cross-session threads and relationship graphs, reads/reflects on her own schedule, and converts owner DM feedback into testable coding-agent proposals | `qq-chat` preset mounts zero bash/file/sub-agent tools; empty allowlist ignores everyone; every send passes allowlist + secret audit; raw errors never enter chat |

**Quick Navigation**: [Desktop Personal Agent Workspace](#desktop-personal-agent-workspace) · [QQ Companion & Everyday Scenes](#qq-companion-and-everyday-scenes) · [Life of a Message](#life-of-a-message) · [A Life of Her Own](#a-life-of-her-own) · [Code Proposals](#code-proposals) · [Capability Map](#capability-map) · [Quick Trial & Deploy](#quick-trial-and-deploy) · [Make Her Yours](#make-her-yours) · [Observability & Control Center](#observability-and-control-center) · [Architecture & Security](#architecture-and-security) · [Docs & License](#docs-and-license)

---

## Desktop Personal Agent Workspace

> Step-by-step instructions and isolated trial mode: [Desktop Workspace & Owner Delegations Guide](docs/guides/WHALE-WORKSPACE.md).

With `integrations/dsh/whale-workspace` installed into **DeepSeek Harness (DSH 0.3.0-rc.2)**, a native workspace lives directly in the DSH sidebar with **Talk to Me / Today Overview / Task Center / Live Status / Control Center (13 views)**, encrypted conversation export, and a loopback host RPC proxy that never exposes the console token to UI code.

<p align="center">
  <img src="assets/screenshots/dsh-workspace-chat.png" width="860" alt="DSH Desktop Talk to Me view: read-only agenda lookup and pending CalDAV confirmation card">
  <br>
  <sub>DSH <code>whale-workspace</code> plugin · "Talk to Me" (offline demo data): read-only tool queries paired with explicit confirmation cards</sub>
</p>

### 11 Built-in Personal Assistant Tools (Strict Read / Write Split)

| Kind | Tool | Purpose | Guardrail |
| --- | --- | --- | --- |
| **Read-only lookups**<br>(zero side effects) | `query_agenda` | Check busy windows and free blocks over a date range | Schedules only; strips sensitive titles unless authorized |
| | `query_commitments` | List owner delegations, deadlines and reminder states | Scoped strictly to verified owner identity |
| | `search_memory` | Search cross-session & encrypted personal memory | Restricted rows stay hidden without explicit scope |
| | `search_papers` | Search tracked arXiv / OpenAlex papers and digests | Local read-only store |
| | `list_mail_headers` | Inspect recent unread email headers & senders | Header summary only — no silent full-body/attachment fetch |
| | `search_pkm` | Full-text search across configured local notes | **Disabled by default**; allowlisted roots only |
| **Preview write proposals**<br>(explicit user click required) | `propose_commitment` | Create, reschedule or complete a scheduled reminder | Renders confirmation card; 120s TTL, replay-locked |
| | `propose_memory_save` | Stage a personal memory write or revision | Previewed & confirmed before DB commit |
| | `propose_reading_save` | Add or update reading list / chapter progress | Previewed & confirmed before state write |
| | `propose_calendar_event` | Create, reschedule or cancel a CalDAV event | **Disabled by default**; previews conflicts first |
| | `propose_mail_draft` | Draft and send an allowlisted plain-text email | **Disabled by default**; recipient allowlist enforced |

### Three Controlled Extensions (Disabled by Default)

Every extension touching local note directories or external writes ships `enabled: false` in `config.example.json` and degrades safely when unconfigured:

- **Controlled Read-only PKM ([pkm-index.js](runtime/kernel/pkm-index.js))**: Uses `node:sqlite` FTS5 (`trigram`) with safe tokenization/substring fallback, Markdown heading chunks and incremental sync. Ships with `enabled: false` and `allowlist: []`; blocks symlinks outside canonical roots and sensitive paths (`.git`, `.env`, keys), returning sanitized relative excerpts only with zero write paths.
- **Controlled CalDAV Calendar Write ([calendar-write.js](runtime/kernel/calendar-write.js) + [calendar-caldav](services/social/life/adapters/calendar-caldav/))**: HTTPS-only with SSRF & RFC 5545 CRLF injection guards, busy-interval conflict previews, `If-None-Match` / `If-Match` conditional ETags, post-write `getEvent` readback verification, daily caps, no bulk deletion, and `uncertain` timeout freeze locks to prevent duplicate events.
- **Allowlisted Mail Send ([mail-send.js](runtime/kernel/mail-send.js))**: Enforces exact / `@domain` recipient allowlists, plain text only (zero attachments/HTML/header injection), SHA256 draft `revision` locks, daily caps, `consume-before-send` accounting, and `uncertain` freeze locks.

---

## QQ Companion and Everyday Scenes

Most AI chats reset when you close a tab. In QQ, Xiaojingyu behaves like a long-time group regular: a topic you started in a group today continues naturally in a DM tomorrow without recap, and most chatter stays quietly in her unread buffer until something truly calls for her.

<p align="center">
  <img src="assets/diagrams/scenes.en.png" width="100%" alt="Three scenes: in a group, in a DM, and actually getting things done">
  <br>
  <sub>Everyday QQ scenes (illustrative): picking her moment, remembering you, getting work done</sub>
</p>

| Everyday scene | What she does |
| --- | --- |
| **Knowing when to speak** | Deterministic rules filter hundreds of messages first; she only wakes on @mentions, name calls, keywords, questions or matching topics |
| **Cross-session continuity** | Tracks personal reminders, pending thoughts and member impressions; inspect, edit or delete any memory entry from the center |
| **Schedules & utilities** | Personal scheduled reminders written in her own voice (respecting quiet hours), weather, fortunes and group digests |
| **Multimodal, slang & voice** | Understands images and sticker libraries; new slang requires your confirmation before use; optional TTS voice & ASR (off by default) |
| **Self-improvement proposals** | Describe a bug or idea in an owner DM and she converts it into a structured proposal for your coding agent |

---

## Life of a Message

In the default `simulation` mode, incoming QQ messages go through five deterministic-and-semantic steps rather than firing an LLM call on every line:

<p align="center">
  <img src="assets/diagrams/message-flow.en.png" width="100%" alt="Life of a message: trigger, think, act">
  <br>
  <sub>Trigger → think → act: decide whether to speak before deciding what to say</sub>
</p>

1. **Deterministic gate (0 tokens)**: Check allowlist and wake rules (@, name, keyword, question, poke, probability); commands like `/reset` or `/status` take a fast path while regular chat lands in the unread queue.
2. **Coalesced wake & semantic call**: Messages inside an 8-second merge window coalesce into one snapshot (up to 12 unread messages / 6,000 chars); she decides whether to reply, wait, mark read, or keep diving.
3. **Single audited exit**: Replies return through the wiring layer to re-check allowlist + secret/error sanitization, split into natural short turns, and queue reliably in SQLite/outbox.

---

## A Life of Her Own

Between conversations, she runs an autonomous local rhythm:

- **Scheduled reflection & mood inertia**: Mood decays smoothly over real time and energy follows Beijing time so single messages never whip-saw her state.
- **Curious browsing & "Currently reading"**: Follows configured RSS / arXiv / GitHub / book sources and tracks chapter/character progress visible in **Live Status**.
- **Social memory & person dossiers**: Builds a local relationship graph (nicknames, stages, short impressions, shared episodes); group prompts only include a brief summary of the active speaker — never raw scores, QQ IDs or owner secrets.
- **Capped sharing**: Group shares, Qzone posts and 9 share modules obey daily caps, cooldowns, quiet hours and optional owner pre-approval.

<p align="center">
  <img src="assets/screenshots/graph.png" width="860" alt="Relationship graph: deeper bonds draw larger, closer nodes">
  <br>
  <sub>Relationship graph (offline demo data): node size and distance evolve with interaction depth</sub>
</p>

<p align="center">
  <img src="assets/screenshots/reading.png" width="860" alt="Currently reading: progress bars for books and videos">
  <br>
  <sub>"Currently reading" (offline demo data): chapter/character progress bars and daily reading notes</sub>
</p>

<details>
<summary>Voice / GPU compute requirements & owner DM commands</summary>

- **No dedicated GPU required for text or Personal Agent**: Chat, desktop workspace tools, SQLite PKM search and console panels all run smoothly on CPU.
- **Optional local voice**: Running local TTS (GPT-SoVITS / BreezeTTS2) recommends an NVIDIA GPU (6 GB+ VRAM for speech, 12 GB+ for singing/SVC; CPU works with higher latency). Inbound voice transcription uses SnowLuma's endpoint.
- **Owner DM controls**: `内心状态`, `跑一次分享`, `反思一下`, `发` / `不发`, `验证通过 <id>` (see [INNER_LIFE.md](docs/guides/INNER_LIFE.md)).

</details>

---

## Code Proposals

She never edits application files directly. Instead, complain about an issue in an owner DM and she compiles a content-hashed proposal (`state/dev-proposals/` + `state/orchestrator/`), wakes your coding agent to implement and run `npm run verify` in an isolated worktree, and waits for your **`合并 <id>`** command — backing up every file, verifying again, and rolling back automatically on any failure.

![Code proposal loop](assets/diagrams/proposal.en.png)
<p align="center"><sub>Four steps: owner request → structured proposal → isolated agent build & verify → owner-approved merge</sub></p>

Ships with a Qoder adapter out of the box and supports Codex, Claude Code, Cursor, Aider or custom scripts ([CODE_PROPOSAL.md](docs/guides/CODE_PROPOSAL.md)).

---

## Capability Map

| Area | Highlights | Reference |
| --- | --- | --- |
| **Desktop Personal Agent** | DSH `whale-workspace` plugin, direct pairing, 6 read-only lookups + 5 proposal cards, encrypted chat copies, controlled PKM / CalDAV / Mail | [WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md) |
| **QQ Companion & Controls** | 35 toggleable tools, two-layer personas, relationship graph, sleep-consolidation proposals, slang learner & group digests | [CAPABILITIES.md](docs/guides/CAPABILITIES.md) |
| **Inner Life & Sharing** | Reflections, mood/energy curve, arXiv/GitHub/RSS/book tracking, 9 share modules with probation mode | [INNER_LIFE.md](docs/guides/INNER_LIFE.md) |
| **Reliability & Extending** | SQLite/WAL, idempotent outbox + `uncertain` locks, guarded restarts, persona cards, plugins & MCP hooks | [RELIABILITY.md](docs/guides/RELIABILITY.md) · [EXTENDING.md](docs/guides/EXTENDING.md) |

---

## Quick Trial and Deploy

### Option A: Try the Desktop Personal Agent Workspace First (No QQ Needed)

Test the DSH desktop workspace in a disposable sandbox with simulated owner DMs — no real QQ credentials, reminders or files touched:

```powershell
node .\tools\whale-trial.mjs "D:\DSH-runtime"
```

### Option B: Full Dual-Surface Deployment (DSH + QQ + SnowLuma)

<p align="center">
  <img src="assets/diagrams/deploy.en.png" width="100%" alt="Quick deploy: prepare → hand to an agent → sign in & verify">
  <br>
  <sub>Three steps: prepare prerequisites → let your coding agent wire everything → scan QR & verify</sub>
</p>

1. **Prerequisites (Windows 10 / 11)**: A QQ account, **DeepSeek Harness (DSH 0.3.0-rc.2)** running at `http://127.0.0.1:3080`, and any CLI coding agent (Codex, Claude Code, Qoder, DSH).
2. **Send this prompt to your coding agent**:
   > Deploy <https://github.com/Frostyume/xiaojingyu> for me on Windows (use <https://gitee.com/frostyume/xiaojingyu> if GitHub is slow). Read `docs/guides/AGENT_DEPLOY.md` first and follow it strictly: check prerequisites, install dependencies, configure `config.json`, run `install-dsh` (including `whale-workspace`) and `npm run doctor`. Ask me only for SnowLuma QR sign-in, my owner/allowed QQ IDs and DSH model name. Never print or upload tokens, cookies or real account IDs from `config.json` or `state/`.
3. **Sign in to SnowLuma & verify**: Download `SnowLuma-v<version>-win-x64.zip` from [SnowLuma Releases](https://github.com/SnowLuma/SnowLuma/releases/latest), run `launcher.bat`, scan the QQ QR code in WebUI, enable **WebSocket Server** (`3001`) and **HTTP API** (`3000`), let the agent save config and restart DSH cleanly.

**Acceptance checklist:**
- [ ] `npm run doctor` reports zero `[FAIL]`;
- [ ] Logs show `SnowLuma 已连接` and a whitelisted DM receives a reply (never test in a public group first);
- [ ] **Xiaojingyu (`whale-workspace`)** appears in the DSH sidebar with working **Talk to Me**, **Live Status** and **Control Center**;
- [ ] Standalone Web UIs `http://127.0.0.1:3100` and `http://127.0.0.1:3100/live` open cleanly.

> Prefer manual setup or recovery docs? See [MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) and [TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md).

---

## Make Her Yours

Xiaojingyu is just the bundled default persona:

1. Keep **persona prompts** (personality, tone, story) separate from **simulation prompts** (tool protocols & pacing).
2. Copy [personas/小鲸鱼.md](personas/小鲸鱼.md) to `personas/<new-name>.md` (or create one in **Persona & roles**) and click **Enable**; owners can also DM `/role <name>` or `/role clear` (group text cannot trigger role switches).
3. Tune per-group initial prompts and style notes inside **Group Theatre** — changes apply on the next message without restarting DSH. See [personas/README.md](personas/README.md).

---

## Observability and Control Center

Every monitoring and operational screen is available both **natively inside the DSH `whale-workspace` plugin** and via the **standalone localhost console (`http://127.0.0.1:3100`)**:

<p align="center">
  <img src="assets/screenshots/dsh-workspace-live.png" width="860" alt="DSH embedded Live Status view: pixel portrait, health pills, traffic and mood">
  <br>
  <sub>DSH embedded Live Status (1.5s polling, offline demo data); standalone Web <code>/live</code> preview at <a href="assets/screenshots/live.png">live.png</a></sub>
</p>

- **Live Status**: Read-only mood compass, 7-day curves, bond graph, interests, inner life and reading progress. Enabling `consoleLanAccess` exposes `/live` to verified local-NIC IPs on your WiFi behind mandatory `state/console-token` auth.
- **13-View Control Center**: **Overview, Features, Sessions & Approvals, Persona & Roles, Group Theatre** (35 tool switches, sleep-consolidation pending proposals, inline group memory edit/delete), **Group Insights** (person dossiers & Qzone comment check), **Library, Slang, Token Usage & Cost, Access & Security, Operations, Reliability & Config, Tool Reference** — with light/dark themes and unsaved-draft protection.

<p align="center">
  <img src="assets/screenshots/dsh-workspace-center.png" width="860" alt="DSH embedded Control Center 13-view hub: overview and mode switches">
  <br>
  <sub>DSH embedded Control Center · 13 views (offline demo data); standalone Web console at <a href="assets/screenshots/console-overview.png">console-overview.png</a> · <a href="assets/screenshots/console-dark.png">dark theme</a></sub>
</p>

<p align="center">
  <img src="assets/screenshots/console-features.png" width="860" alt="Control center feature gates and module switches">
  <br>
  <sub>Feature control · board gates and module switches (offline demo data)</sub>
</p>

---

## Architecture and Security

<p align="center">
  <img src="assets/diagrams/architecture.en.png" width="100%" alt="Xiaojingyu architecture: QQ/SnowLuma + DSH whale-workspace ↔ local bridge ↔ DSH thinking layer">
  <br>
  <sub>Two-layer architecture running entirely on your Windows machine</sub>
</p>

The **wiring layer** handles SnowLuma OneBot events, allowlists, wake admission, 8s message coalescing, SQLite/WAL memory and idempotent outbox delivery, while the **thinking layer** (DSH agent) reasons inside isolated per-chat contexts or the desktop workspace channel ([ARCHITECTURE.md](docs/ARCHITECTURE.md)).

### Security Highlights

- **Zero local privileges in group chats**: `qq-chat` strips bash, file I/O, sub-agents and workflows so prompt injection cannot reach your machine.
- **Strict read/write split on desktop**: Read tools never mutate state; writes produce 120s-TTL, single-use confirmation cards checked against revision hashes.
- **Fail-closed extensions**: Local PKM indexing (canonical allowlisted roots, no escaping symlinks), CalDAV calendar writes (HTTPS/SSRF/ETag/`uncertain` freeze locks) and allowlisted mail sends ship `enabled: false`.
- **Localhost-only & secret-free repo**: Loopback `127.0.0.1` binding with host-side token checks; raw errors stay out of QQ; real `config.json`, `state/` and `audio/` never enter Git ([PRIVACY.md](docs/guides/PRIVACY.md), [RULES.md](RULES.md), [SECURITY.md](SECURITY.md)).

---

## Limitations

- **Windows 10 / 11** single-machine runtime (no cloud cross-device state sync);
- **QQ replies** dispatch at the end of a model turn rather than streaming token-by-token, and multiple topics in the same group share one session context;
- **Desktop workspace** supports local text-snippet and image previews in-session without uploading images to remote chat models or persisting unsent drafts across host restarts;
- High-risk extensions (`pkm-index`, `calendar-write`, `mail-send`) ship disabled by default and require explicit configuration ([TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md#limitations)).

---

## Docs and License

| Document | Summary |
| --- | --- |
| [docs/README.md](docs/README.md) | Documentation index |
| [CHANGELOG.md](CHANGELOG.md) | Version changelog (`2.0.0` details included) |
| [docs/guides/WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md) | DSH 2.0 `whale-workspace` desktop & delegation guide |
| [docs/guides/AGENT_DEPLOY.md](docs/guides/AGENT_DEPLOY.md) | Agent-driven installation & acceptance steps |
| [docs/guides/MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) | Manual 6-step deployment, run modes & recovery |
| [docs/guides/CAPABILITIES.md](docs/guides/CAPABILITIES.md) | Full 11 desktop + 35 QQ tool capabilities & defaults |
| [docs/guides/CONSOLE.md](docs/guides/CONSOLE.md) | `/live` & 13-view Control Center guide |
| [docs/guides/CODE_PROPOSAL.md](docs/guides/CODE_PROPOSAL.md) | DM code proposal loop & agent contract |
| [docs/guides/INNER_LIFE.md](docs/guides/INNER_LIFE.md) | Inner life cadence, sharing & DM commands |
| [docs/guides/TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md) | Diagnostics & full limitations list |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/FOLDER_MAP.md](docs/FOLDER_MAP.md) | Architecture trade-offs, folder map & scripts |
| [docs/guides/SECURITY_BASELINE.md](docs/guides/SECURITY_BASELINE.md) · [PRIVACY.md](docs/guides/PRIVACY.md) | Threat model, Windows ACLs & data-egress list |
| [docs/guides/RELIABILITY.md](docs/guides/RELIABILITY.md) · [EXTENDING.md](docs/guides/EXTENDING.md) | Outbox/queue reliability & extending guide |

### Upstream and License

Forked from MIT-licensed [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) (`v0.2.0-r4`, attribution preserved in [UPSTREAM.md](UPSTREAM.md)) and released under the **MIT License**. Thanks to [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge), [SnowLuma](https://github.com/SnowLuma/SnowLuma) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) ([NOTICE](NOTICE)).

SnowLuma is an independent third-party project unrelated to Tencent / QQ; please review its EULA and the QQ Terms of Service before use. `postinstall` runs `tools/patch-snowluma-sdk.mjs` solely against your local `node_modules/@snowluma/sdk` installation to fix an upstream ESM extension issue and never redistributes patched code.
