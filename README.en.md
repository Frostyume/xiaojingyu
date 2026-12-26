<p align="center">
  <img src="assets/banner.png" alt="WhaleOS · 小鲸鱼" width="100%">
</p>

<h1 align="center">WhaleOS · XiaoJingYu</h1>

<p align="center">

A personal AI companion that lives on your desktop and in QQ · **v2.0.0**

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

## About

WhaleOS · XiaoJingYu (小鲸鱼) is a personal AI companion that runs on your own Windows machine. It sits somewhere between a desktop workspace and a QQ bot: summon it from the system tray with `Alt+Space` when you're at your desk, or message it privately on QQ when you're away.

In the background it keeps an eye on your mailbox, Feishu calendar, GitHub repos, and new papers, sorts through recent notes at night to write a dream log, and asks you when something looks ambiguous. Everything stays in a local SQLite database on your disk—nothing gets uploaded to a managed cloud, and there's no monthly fee.

- **Use it from desktop or QQ**: Ships as a native Windows app (and also works as a DSH plugin or a mobile browser view), with both a deep-sea star-chart theme and a plain paper theme. Toggle features, change settings, check your schedule, or set reminders in one sentence from either side—everyday controls run locally without spending model tokens.
- **Keeps track of mail, calendar, repos, and papers**: Read-only QQ Mail polling (skips OTP codes and won't flood you with old mail), read-only Feishu calendar sync for upcoming events and changes, GitHub repo watching (can reuse your local `gh` login), and daily paper digests with Chinese summaries. It only pings you when something actually changed.
- **Remembers things and tidies up its own notes**: Conversations turn into long-term memory. During quiet hours it groups recent fragments, distills patterns, and writes a dream log; if it wants to drop old memories, it waits for you to approve. When a mail looks odd or a task is vague, it asks you—and follows up later if you didn't have time to answer.
- **Tries not to waste tokens**: Anything that can be handled by plain rules and incremental cursors skips the LLM completely. Idle reflection pauses when nothing new has happened, and the console shows how many tokens you saved alongside peak/off-peak cost estimates.
- **Your files stay yours, and writes wait for you**: Memories, commitments, ledgers, and secrets live strictly on your machine and can be exported as an encrypted `.whale` archive. Sending mail, editing calendars, and deleting memories ship disabled by default; even after you turn them on, they require a confirmation card or a `/确认` reply in DM.
- **Still good at normal QQ chat**: Once paired through SnowLuma, it chats casually, sends pixel or anime stickers, and supports optional voice replies. Group chats and private contexts stay separated so personal notes don't leak into groups.

## Screenshots

| Standard Mode · Chat & Token Stats | Standard Mode · Today Brief |
| :---: | :---: |
| <img src="assets/screenshots/v2-chat-standard.png" alt="Standard Mode: Chat and Token Stats" width="100%"> | <img src="assets/screenshots/v2-brief-standard.png" alt="Standard Mode: Today Brief" width="100%"> |
| **Standard Mode · Dream Memory Log** | **Minimal Mode · App Center** |
| <img src="assets/screenshots/v2-dream-standard.png" alt="Standard Mode: Dream Memory Log" width="100%"> | <img src="assets/screenshots/v2-apps-minimal.png" alt="Minimal Mode: App Center" width="100%"> |

## Install & Run

### Download the Windows installer

Grab `WhaleOS-Xiaojingyu_2.0.0_x64-setup.exe` from the [latest release](https://github.com/Frostyume/xiaojingyu/releases/latest) to launch the desktop app directly. If GitHub is slow where you are, you can also clone the [Gitee mirror](https://gitee.com/frostyume/xiaojingyu).

### Run from source (desktop only, no QQ needed)

```powershell
git clone https://github.com/Frostyume/xiaojingyu.git
cd xiaojingyu
npm ci
npm run standalone
```

Open `http://127.0.0.1:3100/app` and paste the token from `state/console-token`. If you want to poke around in a temp sandbox without touching any real config:

```powershell
node .\tools\whale-trial.mjs "<your-dsh-runtime-dir>"
```

### Connect QQ

1. Copy `config.example.json` to `config.json` and fill in your QQ ID and model settings (`allow.groups` starts empty).
2. Click **QQ Gateway** in the desktop sidebar to sign in to SnowLuma inside the embedded window and turn on OneBot WS (`3001`) and HTTP (`3000`).
3. Run `npm run doctor` to check everything looks healthy, then start the guarded instance with `bin\boot.cmd`. If you also use DeepSeek Harness desktop, run `node tools/install-dsh.mjs`.

<details>
<summary>Let a coding assistant set it up</summary>

Paste this prompt into your local coding assistant (such as DSH or Qoder):

> Set up <https://github.com/Frostyume/xiaojingyu> for me on Windows (use <https://gitee.com/frostyume/xiaojingyu> if GitHub is slow). Read `docs/guides/AGENT_DEPLOY.md` first and follow it step by step: install dependencies, prepare `config.json`, run `install-dsh` (including `whale-workspace`), and run `npm run doctor`. Leave SnowLuma QR login, my QQ IDs, allowlist, and model name for me to fill in. Do not print or upload tokens, cookies, or real IDs from `config.json` or `state/`.

</details>

## Docs & Handbook

For the full list of features and tools, check the **[Interactive Feature Handbook](https://frostyume.github.io/xiaojingyu/)** (58 features, 84 MCP tools, `/` instant search, bilingual, light/dark themes).

| Doc | What's inside |
| --- | --- |
| [docs/guides/WHALE-WORKSPACE.md](docs/guides/WHALE-WORKSPACE.md) | Desktop workspace, commitments, and encrypted backups |
| [docs/guides/MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) · [TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md) | Manual setup steps and common fixes |
| [docs/guides/CAPABILITIES.md](docs/guides/CAPABILITIES.md) · [INNER_LIFE.md](docs/guides/INNER_LIFE.md) | Tool list, inner life, and dream memory |
| [docs/guides/SECURITY_BASELINE.md](docs/guides/SECURITY_BASELINE.md) · [PRIVACY.md](docs/guides/PRIVACY.md) | Security model, permissions, and privacy scanning |
| [docs/README.md](docs/README.md) · [FOLDER_MAP.md](docs/FOLDER_MAP.md) | Full docs index and repo layout |

<details>
<summary>Show runtime architecture diagram</summary>
<br>
<p align="center">
  <img src="assets/diagrams/architecture.en.png" width="100%" alt="Runtime architecture diagram">
</p>
</details>

## Design Notes

> Personal data should sit on your own disk instead of being scattered across rented cloud tools. So state, memory, ledgers, and secrets all stay local from day one—no accounts, no subscriptions.

> A companion ought to be useful and still easy to talk to. When you want mail filtered, papers summarized, or schedules watched, it handles them quietly; when you just want to chat or trade stickers, it plays along.

> Clear boundaries beat grand promises. Calendar writes, outgoing mail, and memory deletions default to off, and group chats never get shell or file access. Plain rules handle the boring work so tokens aren't burned just to look clever.

## Notes & License

- Built for single-machine **Windows 10 / 11**. Text chat, controls, and lightweight local TTS need no dedicated GPU; if you want local neural voice synthesis, plan on an NVIDIA GPU with 6 GB+ VRAM.
- Originally evolved from the MIT-licensed [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) (`v0.2.0-r4`). Thanks to upstream and to [SnowLuma](https://github.com/SnowLuma/SnowLuma) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). See [UPSTREAM.md](UPSTREAM.md) and [NOTICE](NOTICE).
- SnowLuma is an independent third-party project not affiliated with Tencent or QQ. Please follow its EULA and QQ's terms of service.
- Released under the **MIT License**.
