<p align="center">
  <img src="assets/banner.png" alt="Xiaojingyu · a companion AI that lives in QQ" width="100%">
</p>

<h1 align="center">Xiaojingyu</h1>

<p align="center"><b>A companion AI that lives in your QQ — more like a long-time group member than a chat window.</b></p>

Hundreds of messages scroll past each day, and most of the time she just watches, looking up only when called or when the topic is one she can join. She remembers what you mentioned last week and where she stands with each friend, and all of it feeds a relationship graph laid out by how deep each bond runs.

When the room is quiet she lives a life of her own: reading novels, collecting sights, reflecting on a schedule, her mood drifting with real time. Complain in a DM that something is broken and she turns it into a proposal with acceptance criteria, handed to your own coding agent — nothing merges until you approve.

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-1.8.1-5B8DEF?style=flat-square">
  <img alt="node" src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022.13-339933?style=flat-square&logo=nodedotjs&logoColor=white">
  <img alt="platform" src="https://img.shields.io/badge/Windows-10%20%2F%2011-0078D4?style=flat-square&logo=windows&logoColor=white">
  <img alt="dsh" src="https://img.shields.io/badge/DSH-0.2.0--rc.2-1B1F3B?style=flat-square">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-3DA639?style=flat-square">
</p>

<p align="center">
  <a href="https://github.com/Frostyume/xiaojingyu">GitHub</a> ·
  <a href="https://gitee.com/frostyume/xiaojingyu">Gitee mirror</a> ·
  <a href="README.md">中文</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="RULES.md">Rules</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="UPSTREAM.md">Upstream</a>
</p>

**Contents**

- **Meet her**: [Who she is](#who-she-is) · [Why she is not just a chat window](#why-she-is-not-just-a-chat-window) · [Scenes](#scenes) · [Life of a message](#life-of-a-message) · [A life of her own](#a-life-of-her-own)
- **Install her**: [Quick deploy](#quick-deploy-no-coding-required) · [Manual deployment](docs/guides/MANUAL_DEPLOY.md) · [Run modes](docs/guides/MANUAL_DEPLOY.md#run-modes) · [Make her yours](#make-her-yours)
- **Watch her**: [Live status page /live](#live-status-page-live) · [Local console](#local-console) · [Architecture](#architecture)
- **Capabilities and boundaries**: [Code proposals](#code-proposals-ask-her-to-fix-or-build-something-in-a-dm) · [Capability map](#capability-map) · [Full capability list](docs/guides/CAPABILITIES.md) · [Security notes](#security-notes) · [Limitations](#limitations)
- **Going deeper**: [Troubleshooting](docs/guides/TROUBLESHOOTING.md) · [Compatibility and extending](docs/guides/EXTENDING.md) · [Documentation](#documentation) · [Repository layout](docs/FOLDER_MAP.md) · [Upstream and license](#upstream-and-license)

## Who she is

Xiaojingyu lives in a QQ account, in both group chats and DMs. She does not answer every message; most of the time she is just watching who is talking, what the mood is, and whether she has anything worth adding. When she does speak she remembers what you mentioned last week, and when you say "kind of falling apart today" she asks whether the project is still due Friday.

There is no new app to install and no habit to change. Your friends keep chatting as usual; she is the member who occasionally surfaces and sounds like a person.

| Capability | Boundary |
| --- | --- |
| A persona: two prompt layers, one for behaviour boundaries and one for character and tone, both editable in the console | Take over the account: she is an ordinary member with no admin powers |
| Memory: topics, pending thoughts, member impressions, cross-session memory, all viewable and deletable | Flood the chat: wake rate, night silence and clingy follow-ups all have hard caps |
| Pacing: she decides whether to look, wait, speak or keep diving | Reach your machine: no amount of prompting gives group members local tools |
| A toolbox: read, speak, stickers, search, reminders, each switchable | Run its own cloud: local components stay on `127.0.0.1`; messages still go through DSH to the model you choose (see the data-egress list in [NOTICE](NOTICE)) |

A few boundaries always hold:

- QQ injection and SnowLuma deployment are SnowLuma's own business; she only talks to its OneBot
  endpoints;
- messages only go to people on the allowlist, and there are no mute, kick, upload or download actions;
- when something breaks the group gets one plain sentence; the raw error stays in the logs;
- voice is off by default; turn it on in the console.

## Why she is not just a chat window

Most AI chats are disposable — one message in, one reply out, and everything resets when you close the tab. Xiaojingyu lives inside QQ, closer to a member who has been in the group for a long time: a thread you started in a group today can continue in a DM tomorrow, with no recap. She does not pop up for every message either; rules first discard what is not worth waking her for, then she decides whether to look up, so what you see is "she happened to be there" and what you do not see is that most of the time she stays quiet.

She keeps a schedule of her own, too — reflecting, browsing out of curiosity, settling down late at night and setting her own next wake-up. With the supervisor window open she stays online: crashes restart her, drops reconnect, and undelivered messages replay in order, all on your machine.

| What you see | Under the hood |
| --- | --- |
| One her, in one group | One isolated context per group and per DM, so nothing bleeds across |
| A sentence in plain language | Deterministic rules first, semantic judgement second |
| She remembers you | Cross-chat memory, topics and summaries fetched by relevance |
| She is always there | Process supervision, reconnects, queued replay |

> [!NOTE]
> Local candidate **v1.8.1** is awaiting release. New configurations use native QQ emoji with reply and scene stickers disabled. Existing settings stay in place. Enable either sticker library to use the pixel style or switch to anime. Approved life shares use the sticker file selected in the draft and report unconfirmed image delivery separately.
> (`npm run verify:adaptation`). The first stable release, `v1.0.0`, shipped on 2026-11-03;
> the `v0.1.x` / `v0.2.x` tags belong to upstream
> [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) and are unrelated to this project.

## Quick deploy (no coding required)

<p align="center">
  <img src="assets/diagrams/deploy.en.png" width="100%" alt="Quick deploy: three phases, only two steps are yours">
  <br>
  <sub>Three phases: prepare the environment → hand it to an agent → sign in and accept</sub>
</p>

You do not need to understand Node, DSH or OneBot. Deployment has just three phases:
**prepare an agent, hand it one sentence, then scan the QR code and accept.** Follow the order below;
every step has a clear success marker.

### Phase 1: prepare three things

| What | How | Success marker |
| --- | --- | --- |
| **A Windows PC + a QQ account** | Windows 10 / 11; QQ can log in normally | — |
| **DeepSeek Harness (DSH)** | Install it from the official channel and start it. DSH is her actual "brain" | `http://127.0.0.1:3080` opens in a browser |
| **An agent that can run commands** | Codex, Claude Code, Qoder or DSH — anything that can read/write files and run commands | You can create a project in it and have it run a command |

> Only DSH needs to be installed by you; Node.js, Git, dependencies, config and presets are the agent's job.
> If DSH is not running yet, finish that first — every later step depends on it.

### Phase 2: send this sentence to the agent

> Deploy <https://github.com/Frostyume/xiaojingyu> for me on Windows (use the Gitee mirror
> <https://gitee.com/frostyume/xiaojingyu> if GitHub is slow). Read
> `docs/guides/AGENT_DEPLOY.md` in the repository first and follow it exactly: check the environment,
> install dependencies, write the config, run `install-dsh` and `doctor` until everything passes.
> Except for signing in to SnowLuma by QR code and providing my QQ number / group numbers, do
> everything yourself. Do not print or upload anything from `config.json` or `state/` — no tokens,
> cookies or account numbers.

It will check the environment, clone the repository and install dependencies, then **ask you four
questions in order**:

| # | Question | What to answer | Example |
| --- | --- | --- | --- |
| 1 | What is the owner QQ number? | The single owner the bot recognises | `12345678` |
| 2 | Which QQ accounts and groups are allowed? | At least one of each; an empty whitelist means she **answers nobody** | DM `12345678`, group `87654321` |
| 3 | SnowLuma ports and token? | Defaults are WS `3001`, HTTP `3000`; leave the token empty if unset | `ws://127.0.0.1:3001` |
| 4 | Which model? | A model name that actually exists in your DSH | Check your DSH model list |

The only part it will hand back to you is SnowLuma — that is phase 3.

### Phase 3: sign in yourself, then accept

**Only two things require your own hands**, because SnowLuma's licence does not allow scripts to
install, sign in or start it:

1. **Install SnowLuma and sign in by QR code.** Download
   `SnowLuma-v<version>-win-x64.zip` from [SnowLuma Releases](https://github.com/SnowLuma/SnowLuma/releases/latest),
   unzip it, run `launcher.bat`, open the WebUI address from the launch log, accept the terms, set a
   password, scan the QQ QR code, then enable **WebSocket server** and **HTTP API** in the WebUI.
2. **Tell the agent your QQ number / group numbers / ports / token** so it can write `config.json`.

The agent then installs the DSH preset and MCP servers, **fully restarts DSH** (not a page refresh),
starts the bridge and runs the health check. When you see `SnowLuma 已连接` in the log, send a private
message to the bot from a whitelisted QQ account.

**Acceptance checklist (all boxes must be ticked):**

- [ ] `npm run doctor` has no `[FAIL]`; DSH / SnowLuma / preset / ports are all OK;
- [ ] the log says `SnowLuma 已连接`;
- [ ] a whitelisted private chat gets a reply;
- [ ] `http://127.0.0.1:3100` opens and the overview shows both services healthy;
- [ ] `http://127.0.0.1:3100/live` shows her status page;
- [ ] no test message was sent to any group (a private chat is enough).

### The first hour after deployment

1. Open **Persona & roles** in the console and confirm the card is Xiaojingyu (it is enabled by
   default on first start; if not, click **Enable** at the bottom-right of the card), then read both prompt layers;
2. Open **Group Theatre** and tune wake rate, night silence and tool switches;
3. **Allow only one group and one friend first**, observe for a day, then widen the whitelist;
4. Try `内心状态` and `跑一次分享` in a private chat to sample her inner-life features;
5. Back up `config.json`, `state/` and `personas/` — take them with you when changing machines.

### If it gets stuck

A foreground launch checks the permissions on configuration files, their backups and the state directory. If checks fail, review the account and paths before running `npm run harden-acl` during an authorized maintenance window. It changes permissions.

For a guarded instance, use `bin/reboot.cmd` or the console. The current process stays up if saving state fails. Stop older or foreground instances normally before upgrading. A confirmed replacement means the new console has bound its port. Use `npm run doctor` to check instance identity, runtime fingerprint, QQ reception, DSH and storage separately. The diagnostic contacts local services.

The restart command compares the new launch with the package version and source fingerprint on disk at request time. Exit 0 confirms replacement and matching files. Exit 1 means the request failed, was refused or timed out. Exit 2 means replacement was confirmed but the target build could not be verified. Check the launch directory and deployed files before taking further action. Do not retry automatically.

The runtime fingerprint covers the entry point and local JavaScript sources selected by the bridge. Configuration, installed dependencies and live data require separate checks.

SQLite inbox recording is enabled by default. Ordinary chat prompts wait in order within each conversation while DSH is offline, a connection could not be established, or DSH returns a retryable refusal. Stored input can survive a bridge restart within `storage.inboxReplayMaxAgeMs` (two minutes by default). Check the reliability panel for buffered, expired and uncertain events. Expired input and ambiguous submissions are never replayed automatically.

Both queues retry a refused prompt only for `retryable=true` or a legacy `busy` receipt without the flag. A refusal with a false or malformed flag, or another code without retry permission, ends that request. Later messages keep their order and go through independent policy checks.

The reliability panel counts terminal DSH refusals in this process and retained ordinary chat refusals in the SQLite inbox. The two counts overlap. Compare the latter with `rejectedInbound` when reviewing an offline snapshot. Record the counts and check DSH before downgrading to versions that do not distinguish these outcomes.

Failed inbox writes use a volatile buffer capped at 256 entries and 8 MiB in total. Overflow drops the new input. A guarded restart waits for this buffer to drain. With inbox recording disabled, ordinary chat uses a 50-item memory queue per conversation during DSH outages and drops the oldest item on overflow. Process exit loses volatile items. Input replay cannot recover every reply completed during a disconnection.

Configuration backups rotate by purpose and UTC day. After a clock rollback, future copies remain outside reuse and rotation until time catches up. The count may temporarily exceed the retention limit. If the source or recovery copy changes during a write, reload and compare before retrying. The port repair and configuration migration each back up the latest configuration. Repeat discovery if the DSH address changed during a probe. To undo both repairs, inspect both backups since the later one can already contain the updated port.

Daily and migration snapshots carry a source identifier based on the original database path and first migration time. A checksum covers the source, purpose, timestamp, random identifier and file contents. It detects accidental substitution. Anyone with write access can recompute it. Allow space for a new snapshot after upgrading. Review older formats, other sources, damaged copies and copies with SQLite sidecars separately. Automatic rotation leaves them untouched.

Before restoring, keep the original filename and run `node tools/check-backup.mjs "<daily snapshot>" "<absolute original database path>"` from the repository root. Match the original drive, spelling and case. The path is only used for comparison and the original database can be absent. This check accepts the current schema and checksummed daily snapshots. On failure, preserve the existing data.

Exit code 0 confirms the database snapshot passed verification. The report counts unfinished inbox, outbox and job work, pending read updates and session resets. Reminder parts overlap with outbox counts. Even when all counts are zero, `receiptReviewRequired` stays true. Check the matching state files and independent delivery records before resuming traffic.

The `shareReview.openParts` count covers pending, in-flight and uncertain share text segments within the outbox totals. The report distinguishes legacy shares without approval evidence (`legacy`), invalid markers or batches (`invalid`) and segments awaiting draft comparison (`unchecked`). Review `unclassifiedText` separately. These ordinary texts have no reliable evidence of whether they came from older shares.

To compare an isolated copy of the state directory from the same recovery point, append `--share-state "<absolute path to isolated state directory>"`. The check reads only the required `inner-life.json` and `share-modules.json` files and rejects linked files. It compares the target, delivery ID and draft fingerprint. Counts distinguish matching drafts (`matched`), missing or different drafts (`mismatch`) and unavailable files (`unavailable`).

With comparison enabled, exit code 3 means some open shares lack matching evidence. Preserve the copies and review receipts. Exit code 1 means verification failed and 2 means incorrect arguments. Even when every draft matches, verify expiry, permissions, assets, settled and failed segments, and actual delivery receipts before restoring outbound traffic. The check never sends, cancels or settles messages.

To check sessions, reminders, shares and usage together, use `--check-state "<absolute path to isolated state directory>"` in place of `--share-state`. The tool reads `sessions.json`, `simulation.json`, `reminders.json` and `token-usage.jsonl`, checks for a pending `session-reset.json` and compares share drafts. It does not load configuration, restore data or contact QQ or DSH.

Check `restoreReview.usage` for pending charges and unverified receipts. Either condition, a damaged journal or a missing journal with existing budget entries results in exit code 3. Keep both copies from the same recovery point. Compaction can remove past receipts, so this check cannot certify the entire billing history.

The combined check also examines `inner-life.json`, `share-modules.json` and `qzone-comments.json` even with an empty outbox. In `restoreReview.approvals.files`, a `missing` optional file alone prompts a warning. Check whether the feature was in use and the backup included that file. An `unavailable` file or a nonzero `pendingDeliveries` count returns 3. The `byKind` counts for posts, replies, group shares, life shares and module shares can overlap with the outbox. Check attachments and external receipts even when the text matches. `unsubmittedDrafts` counts drafts without a delivery marker and can include expired drafts.

- `restoreReview.sessions` checks the map revision, mirror contents and policies, reset checkpoint, delivery epochs and unread positions. Review missing or unversioned maps. A reset status of `none` is expected without a reset history. Preserve all copies and check the original storage mode if a reset is pending.
- `restoreReview.replies` counts conversations. `matched` means both positions agree. `databaseAhead` means later attempts are recorded in SQLite with the file's last saved position as their base. Neither count proves QQ delivery. Legacy copies without positions cannot count as matches.
- `conflicts` counts inconsistent conversations. `invalid` means the positions could not be checked. `invalidBatches` counts broken segments, receipts or reconciliation pointers. `legacyBatches` counts older batches without a content fingerprint. Any of these issues makes `--check-state` return 3.
- `restoreReview.reminders` groups open parts by matching, legacy and unmatched evidence. `inFlightParts` overlaps those counts. Check `missingReceipts`, `unconfirmedDirect`, `conflicts` and `unmatchedJobs` for lost receipts, uncertain direct attempts, batch or attempt conflicts and jobs without a corresponding reminder. For `settledPending`, reconcile the terminal queue outcome before any resend.
- `restoreReview.reminders.heldByJob` counts reminders held by damaged, conflicting or explicitly stopped jobs. A held reminder may have matching outbox parts. Unresolved conflicts cause `--check-state` to return 3. A reviewed stop alone remains visible without changing the exit code. With SQLite available, turning off the worker cannot bypass a stop, a running claim or the scheduled retry time. Verify external receipts before releasing a task. Reload the console if its reminder or queued parts have changed.
- `unconfirmedDirectReminders` counts direct reminders in SQLite that are in flight, unresolved or damaged. This may overlap with `restoreReview.reminders.unconfirmedDirect`. Wait for outstanding sends to finish and check the QQ history. Unresolved records cause `--check-state` to exit with code 3.
- With SQLite enabled, direct reminders record intent in both `reminders.json` and the database before dispatch, even with both workers disabled. The database marker contains only hashes, a timestamp, a random identifier and state. Matching receipts for every part can settle a stale file. A legacy job marked only as `done`, a destination mismatch or an ambiguous result requires review and blocks automatic replay. Discarding a matched part in the console stops the remaining reminder. It cannot retract delivered content.
- Keep the current database and reminder file together. Before rollback, review an isolated copy with a version that understands these records. If a stop was saved on only one side, retain the copy named in the warning. Unsettled records and receipts needed by pending reminders survive cleanup. Other completed records expire under the retention policy. With SQLite disabled only the file protects delivery. Check QQ history before resuming if both copies predate the send, receipts have expired or an older version cannot read these records.
- `--check-state` also returns 3 for in-progress inbound submissions (`restoreReview.dispatchingInbound`, included in `openInbound`), uncertain inbound, sending or uncertain outbound, unresolved direct replies or life notices, running jobs without results, and unclassified texts. Queued work with a known origin and explicit refusals alone do not trigger this status.
- With `--check-state`, a conflict, missing evidence or unsettled attempt sets `restoreReview.reviewRequired` and returns 3. A never-used reminder ledger may be absent. Investigate before proceeding and do not invent an empty file. Exit code 0 establishes consistency only for the checks performed. Matching records cannot establish a common capture time or prove subsequent external deliveries.

Startup memory and history cleanup waits for a verified daily snapshot. Failed checks retry hourly. A pre-migration copy can retain gaps in the old migration history. Test its upgrade on an isolated copy before restoring.

Group, Qzone and life share approvals apply to the specific draft and destination displayed in the console. Regenerate Qzone drafts with missing, changed or unverifiable images before approval. Refresh on HTTP 409. The owner's private approval command acts on the current draft. Group, life and module share text is checked against its approval, destination and current settings again at dispatch and on retry. Check the outbound queue, gateway receipt and destination before closing a review. A queued part can still arrive after reconnection. Wait for an in-flight request to finish. Closing cancels only the pending text linked to that delivery. It does not retract sent messages, resend or record success. A late text receipt alone cannot confirm a whole share.

Before upgrading or rolling back, keep matching state and outbox snapshots and resolve outstanding deliveries. Legacy `lifeShare:` entries without approval evidence are blocked. Older unmarked text rows cannot be reliably attributed to a share. Review those rows before enabling delivery. Older versions cannot enforce the new limits.

Before rollback, preserve current data and check schema compatibility. Restore configuration, state and SQLite from a consistent recovery point on an isolated copy. Reconcile outgoing receipts and reminders before resuming delivery.

A chat reset cancels pending chat messages in its scope. Independent reminders and uncertain delivery records are retained. If the reset reports a partial save, preserve the current files, check storage and permissions, and test recovery on an isolated copy.

Keep `state/sessions.json`, `state/simulation.json` and the configured SQLite database from the same recovery point. Daily database snapshots omit both JSON files. For JSON-only storage, also preserve `state/session-reset.json` if present. Keep the original storage mode and database path during recovery.

Startup checks reset revisions. An interrupted reset only rewrites files matching their pre-reset fingerprints and preserves messages recorded after the reset. On a conflict, recover matching copies without editing revision IDs or deleting the recovery record. Check subsequent receipts and DSH archival separately. Older builds may clear unread messages on startup. Verify downgrades offline first.

Keep `state/reminders.json` from the same recovery point. With outstanding reminder deliveries, a missing file pauses reminder writes and delivery. Storage diagnostics report `reminder-ledger-missing`. Check actual delivery on QQ if an entry or segment is missing, the attempt IDs disagree, or a legacy pending reminder has only an attempt timestamp.

Rolling every file back to a time before delivery also rolls back local evidence. Check receipts for the intervening period independently before allowing outbound traffic, especially for multi-part reminders. Never retry an unresolved message on the strength of a snapshot alone.

Paste the agent's full "where it stopped / the raw error / what it already tried" back to it and let
it continue from the troubleshooting table in [AGENT_DEPLOY.md](docs/guides/AGENT_DEPLOY.md).
**Do not** let it delete `state/`, disable the whitelist or turn off authentication to get past a
problem — that is not a fix, it is just opening the door.

> Prefer to do it yourself? [Manual deployment](docs/guides/MANUAL_DEPLOY.md) runs the same flow step by step.

**Text receipts and conversation history**

All five text tools report delivery per segment. If the bridge cannot read a committed queue entry, it counts the result as `uncertain`. The durable row may still be `pending` and eligible for automatic delivery. A conflicting delivery ID returns `deliveryPending: true`. Check the outbox and QQ before taking action. Do not resend with a new ID.

With `localUpdateFailed: true`, the confirmed `sent` count still holds. With the outbox enabled, new text batches and their foreground repair markers are committed together. When storage recovers and the session still matches, the worker can restore confirmed text and account for reservations in their original time window. This repair never resends text, schedules follow-ups or acknowledges unread messages. Foreground automatic acknowledgement still requires a matching tool result and the original read position.

The worker records each confirmed background segment. It advances the original unread cursor only after the full batch succeeds and the session and cursor still match. Older receipts without a dispatch marker cannot backfill history. Retain gateway receipts and review direct sends made without the outbox manually.

The reliability console, diagnostics and daily snapshot check report pending foreground batches in `pendingHistoryUpdates` and pending read or background updates in `pendingReadUpdates`. Counts may include work in progress. If they persist, check conversation storage, the outbox setting and segment receipts. Disabling the outbox suspends automatic repair.

Before a downgrade, reconcile outstanding receipts and preserve matching SQLite and conversation snapshots. Older versions ignore history checkpoints. Mixing versions can omit or duplicate history entries. Check history, rate limits and unread cursors in an isolated copy before resuming outbound traffic.

**Release checks**

Run `npm run test:release` during development. Run `npm run release:check` from a clean checkout of the candidate commit to check the required files, index consistency and privacy rules. See the [release guide](docs/guides/PRIVACY.md).

**Reusing a text delivery ID**

- Text routes normalize leading zeros in group and private IDs. Each group or private chat has its own ID scope. Keep both the destination and `x-delivery-id` unchanged when retrying. Use 8 to 80 ASCII letters, digits, underscores or hyphens. Invalid IDs return HTTP 400. Omitting the header creates independent requests.
- Check the outbox and QQ history if the message, quoted target or session changed, or if both direct and queued receipts exist. Do not retry with a fresh ID. New segmented replies check their destination, text and read position before delivery or local recovery. Older batches without these fingerprints only support structural checks. Review and discard old queued chat text with padded IDs.
- Disabling the worker keeps existing SQLite receipts in effect. Direct text sends with an ID store fingerprints, times, a temporary claim ID and segment outcomes in `meta`, without message text. Repeated requests look up the receipt. Partial or unknown direct deliveries with an ID return `deliveryPending=true` and never retry automatically. The reliability panel, diagnostics and daily backup inspection count active and unresolved batches as `unconfirmedDirectReplies`. Confirmed successes and definite failures expire under the storage retention policy. Unresolved entries remain.
- Scheduled group reports share one delivery ID per group and Shanghai date. Late jobs cannot substitute today's content for a missed day. Before each queued release the bridge checks current settings, the destination and the date. A blocked automatic report produces only a local diagnostic. Unresolved direct reports are included in `unconfirmedDirectReplies`. Keep the database and check actual group history before restoring an older snapshot or rolling back to a version that cannot read these receipts.
- With SQLite enabled, queued text replies and numbered direct requests keep one position per target. The chat file stores a target digest and an opaque position without extra message text. SQLite retains the latest position across receipt pruning. The bridge records an attempt before transport and updates the chat file on its next successful save.
- Removing a local history repair marker and advancing the reply position share one SQLite transaction. Discarding a queued text reply also updates its position and requests an immediate chat save. A warning means the current database retains the cancellation but the chat file could not confirm it. Keep that database. Restoring two copies from before the decision, or replacing the database after a failed chat save, can reopen discarded replies.
- Restoring an older database, combining divergent copies or disabling SQLite while retaining positions can pause affected replies. The API returns HTTP 409 for those targets and the worker holds replay and local reconciliation. Invalid position data in the chat file pauses all such replies. Check the reliability panel and `reply.checkpoints` in diagnostics. Preserve the originals, select matching copies and reconcile QQ and DSH receipts. Never clear positions or change delivery IDs to bypass a conflict.
- Duplicate delivery remains possible if both copies predate the attempt, the chat file never saved the position, or an older client ignores it. Before downgrading, keep the database and chat file together and review open deliveries on isolated copies. Positions do not extend ID retention.
- With SQLite disabled, the process remembers at most 4096 direct IDs. It evicts settled entries first and refuses new numbered sends if all slots are unresolved. Check actual receipts before resuming after a downgrade, database switch, old snapshot restore, retention expiry or loss of memory records. Earlier versions cannot recognize the new direct receipts.

**Checking send receipts**

- MCP and OneBot HTTP send requests do not follow redirects. Configure the final bridge and gateway addresses. A confirmed OneBot HTTP send requires a successful HTTP response, `status=ok`, `retcode=0` and a nonzero integer message ID. Negative IDs are valid.
- If the gateway receipt is missing or contradictory, the outbox marks an attempted text delivery as `uncertain` and suspends automatic retries. If MCP loses the bridge response, delivery may still be in progress. Check the outbox and QQ chat before acting.
- Images, stickers and voice messages bypass the text retry queue. For an unconfirmed gateway send the bridge returns HTTP 409 with `deliveryPending=true`. Check QQ before sending again. The sticker reservation lasts for the current window unless the gateway explicitly rejects the send.
- Wait for a console voice send to finish. Updating credentials after an authentication failure does not replay the send. A rejected CLI preview returns an error. A local-only check cannot confirm delivery permissions.
- A disconnected or superseded long poll cannot record new messages as seen or complete the observation period before sleep. Fetch unread messages again after reconnecting.
- Upgrade or roll back the bridge, console, voice CLI and MCP together. An older `pending` row may have been attempted already. Upgrading leaves its classification unchanged. Before resuming delivery, reconcile those attempts and unresolved receipts against timestamps and QQ history.

**Reviewing queue items**

- In the storage and queues panel, select the review filter to page through older deliveries and tasks independently. Retry and discard require the console credential. A successful retry request puts the item back in the queue. Verify the outcome separately. Check chat history before retrying an `uncertain` message because the recipient may already have received it.
- Discard marks the selected row and its contiguous unattempted dependants as `cancelled`. It cannot recall a delivered message. Check the original receipt and reminder list before replacing a finished reminder.
- Custom clients should read `GET /api/reliability?review=1` first. Use the last id as `outboxBefore` or `jobBefore` for older rows. Authenticated POSTs to `/api/reliability/outbox/retry`, `/api/reliability/outbox/discard` and `/api/reliability/jobs/retry` require a numeric `id` and the row's `revision`. Retrying an uncertain outcome also requires explicit `confirmUncertain: true`. On HTTP 409 fetch a fresh view and review it again. Never resubmit automatically.
- Upgrade or roll back the console and bridge together. A restart, changed record or successful manual action can invalidate an older view. Reconcile outstanding deliveries and tasks first. Close stale tabs before reverting to a version without revision checks.

**Job completion and rollback**

- If the queue cannot update a finished job, it tries to journal the transition, timing, attempt count and claim identifier in SQLite `meta`. The journal excludes task bodies and exception details. Recovery applies recorded outcomes before reclaiming expired jobs. Damaged results are held for manual review.
- The console shows outstanding results in `jobs.pendingSettlements`. If `jobs.volatileSettlements` is 1, one result exists only in memory. The heartbeat also flags this condition. Keep the original process running, restore SQLite write access and let the queue reconcile the result.
- A guarded restart first tries to persist that result. If both writes fail, the request is refused. Submit a fresh request after recovery. A normal exit signal also triggers a final write attempt. If the only copy is still in memory on exit, code 3 stops the supplied launcher loop. Check the actual effects before restarting.
- `pendingJobSettlements` counts valid journaled outcomes. `unconfirmedRunningJobs` includes running tasks with missing or invalid evidence. `invalidJobSettlements` is a subset of that count. `stoppedJobSettlements` counts tasks already stopped for review. Disabling the queue pauses reconciliation.
- An unresolved running task or a task awaiting review after recovery makes `--check-state` return 3. Verify the external result first. If no retry is needed, select “已核对，保持停止” in the console. The job stays `dead`. Acknowledgment starts its retention period without recording success. Re-registering the same key cannot revive the job while that row exists. A retry requires fresh review, explicit confirmation and the original business checks.
- A forced termination, power loss or interruption before recording the outcome can still cause replay after lease expiry. Before restoring or downgrading, preserve matching database and configuration copies and reconcile running jobs, outstanding results, outbox entries and external receipts. Older workers cannot process the journal.

**Life Butler digests and module notifications**

- Paper, GitHub and RSS updates for the same recipient and module share a 10-minute window by default. A window starts with the first accepted summary. The control panel shows the interval in minutes and the number of outstanding batches. The file uses milliseconds (`simulation.lifeButler.notify.coalesceMs`). Set it to 0 to skip batching for new updates. Existing deadlines stay in place. Quiet hours and hourly limits can still delay delivery. Calendar alerts, weekly reviews and scheduled digests keep their own schedules.
- Within a batch, identical summaries appear once. A new batch starts before exceeding 64 source jobs or 4,000 formatted characters. SQLite jobs of type `life.notify` store summary text even with the outbox off. Settled jobs follow normal job retention. Protect the database and its backups. Reloading settings preserves deferred text. Disabling Life Butler cancels pending jobs. Older workers cannot process these batches. Reconcile them before downgrading.
- A sync cursor tracks source ingestion. A notification returns `delivered: true` only after all parts are confirmed. Check outbox entries of kind `notice` for pending or uncertain transfers. Verify uncertain outcomes in QQ before attempting any resend.
- Deferred deliveries keep their notification identity. The bridge rechecks the owner, feature switches, quiet hours and hourly limit on dispatch. A split message consumes one slot. Zero keeps the existing unlimited behavior. Stored `life.push` text with a missing or mismatched recipient marker stops with an error. Review older unmarked text entries before upgrading.
- With the outbox disabled, direct sends record fingerprints, a timestamp and confirmation status in SQLite `meta` without copying message text. The console, diagnostics and snapshot checks report in-flight and unresolved sends in `unconfirmedLifeNotices`. Confirmed markers age out with the storage retention policy. Unconfirmed markers remain for review. A restored or pruned database cannot prove the outcome of sends whose records are missing.
- Before downgrading, preserve the database and configuration from the same point in time. Reconcile outstanding jobs, outbox parts and direct sends first. Older workers cannot enforce the new recipient and quota checks.

**Esports feed controls**

The feed requires `features.shareModule`, `features.esportsFeed` and `simulation.esportsFeed.enabled`. With any switch off, schedule keywords cannot start a fetch. Queued broadcasts recheck the switches at dispatch. Requests already sent may still finish. For manual refresh, HTTP 403 means you should check the switches. HTTP 409 indicates a refresh is already in progress. When `started=true`, check the update time and errors in the console to confirm the result.

**Results subscriptions and rollback**

- Dispatch checks the target chat's current `s16` subscription, topic, switches, quota and original draft. A revoked subscription, replacement draft or new Shanghai calendar day cancels the stale request. After restart, only a fresh feed check can authorize a result.
- Today's counts use Shanghai time. DSH acceptance confirms that the model service accepted the prompt. Verify delivery separately in the outbox and QQ history. Legacy decisions, outstanding requests and lost receipts hold quota until reviewed or aged out. Definite rejection or a failed connection before submission releases the reservation. A terminal refusal adds a `rejected` record to prevent repeat submissions of that summary or match while the record is retained. Other matches remain eligible.
- The bridge writes and reads back a reservation in `state/esports-broadcast-audit.jsonl` before submission. If the journal is unreadable, damaged or inconsistent with today's quota in `state/subscriptions.json`, preserve both files and compare backups from the same recovery point. Do not delete the journal to reset a limit.
- Older versions cannot recognize unsettled reservations. Disable the feed before downgrading. Check all requests since the recovery point against DSH receipts and QQ history before enabling subscriptions again.

**Message images, library recovery and deletion receipts**

- New incoming messages pass the blocklist check first. Simulation conversations publish media handles after the unread write succeeds. A gateway sequence can locate an image but cannot replace a message ID when quoting. A reset or revoked access can return `403` during a read or save. Reauthorize before trying again. An upgrade neither purges old records nor reconstructs missing sequences.
- `qq_save_image` stores the original bytes of the first decodable image or sticker in the message. Duplicates must match the indexed file byte for byte. The limit is 5,000 entries. Check `state/images.json` and the configured image directory together after an index error, external edit, file conflict or failed write. Keep imports and bridge writes separate.
- Files and the index are written in two steps. An index failure can leave an unlisted file. A retry can reuse identical bytes. Sharing only cleans up newly created temporary images that have not been saved again. Back up and restore the directory and index together. Verify sizes and digests on a private copy. Prevent older versions from writing to a damaged library during rollback.
- Deletion requires the owner's private chat or a group with the owner as the last confirmed speaker. Select a unique ID if several entries match. If `remoteDeleted: true` appears with `retryable: false`, QQ confirmed the sticker deletion but the local cache write failed. Check QQ favorites and restore synchronization. Do not repeat the delete. Rolling back code or cache files cannot undo a completed QQ deletion.

**Recovery after a timed sleep**

- A terminal DSH refusal ends that timeout. A refusal of an unrelated wake preserves any future sleep deadline. For an expired deadline with a retryable refusal or a connection failure before submission, the bridge waits 1 minute, then 2, 4, 8, 16 and finally 30 minutes between attempts. Quiet hours may extend the wait. Conversation state stores the next deadline. The backoff multiplier resets on process restart.
- Cancelling a subscription during batching or before offline replay restores the previous timed sleep. Newer settings take precedence. Deferred timeout wakes check the schedule again before dispatch. Transient errors while replaying the offline queue follow the queue’s own retry policy.
- If the DSH receipt is missing, check the session and QQ outbox before any manual retry. Before a downgrade, check DSH readiness and overdue sleeps. Older versions may retry immediately on refusal.

**Proactive chat timers**

Turning proactive chat off in the feature card or the legacy settings page cancels pending checks. Turning it back on schedules one check per eligible conversation. Changing the effective interval reschedules the check. Saving the same interval preserves the deadline. Long waits run in segments. Quiet hours, idle time and probability still apply when a check is due, so a check can finish without sending a message.

**Share limits and memory recall after an upgrade**

The effective daily limit per share module is the smaller of `simulation.shareModules.limits.moduleMaxPerDay` (default 3) and the module's own `limits.maxPerDay`. The daily total and each group's daily and hourly limits also apply. A zero limit prevents the corresponding sends while allowing previews. A manual trigger may override a lower scheduling target but still respects these ceilings. Queued text is checked again before dispatch. Requests already submitted cannot be recalled. Check unresolved receipts separately because counters rely on recorded deliveries.

The dashboard separates completed shares from additional quota usage. The first confirmed text part of a module or group share consumes one unit. Later parts and the completed post count toward that same unit. Closing a review leaves confirmed usage in place for its applicable period. A text receipt cannot prove that media or the whole post arrived. In-flight or uncertain text holds capacity while its matching draft is under review.

Automatic group shares recheck the target list, recent conversation activity and the applicable sending interval on reconnect. Removing a group from the automatic targets blocks its queued text even when the chat allowlist still includes that group.

Restore SQLite, `state/share-modules.json` and `state/inner-life.json` from the same point in time. The offline check rejects quota references that do not match outbox receipts. Check older unmarked deliveries manually. Older versions ignore additional usage, so keep outbound traffic paused during a rollback until receipts are reconciled.

`simulation.memory.minConfidence` defaults to 0.5 and accepts 0 through 1. It filters long-term and personal facts in wake prompts without deleting stored facts. `simulation.memory.maxChars` limits the long-term block to complete lines within a total character budget (default 800). The personal block has a separate `personalMaxChars` setting.

`simulation.socialMemory.prompt.maxChars` covers the entire social context, including the profile card, tiers, headings and line breaks. Explicit boundaries get priority. Set `maxEpisodes` to 0 to omit episode summaries from both plain and tiered prompts.

When a person belongs to several groups, consolidated status and relationship evidence are checked against the source chat. Older group summaries with no source reference are visible only to the owner. Turning off graph or episode recording suspends consolidation. A dry run only counts candidates.

No table migration or profile reset is needed. Before downgrading, disable social memory and verify the older version keeps them off. It cannot enforce source checks on consolidated group summaries.

## Make her yours

Xiaojingyu is just the default card that ships with the repository. Her name, temperament, way of
speaking and how she carries herself in each group are yours to change.

1. **Know the two layers first.** The *persona prompt* defines who she is — identity, character,
   tone, sore spots. The *simulation prompt* defines how she works — tools, message splitting,
   diving and waking. When changing the character, edit only the former.
2. **Change the character.** Copy `personas/小鲸鱼.md` to `personas/<new-name>.md` and rewrite it,
   or create a card in the console under **Persona & roles**. Then click **Enable** at the bottom-right
   of that card. Editing the default `personas/小鲸鱼.md` in place is not treated as a custom role and
   the built-in persona kernel still applies; save it under a new name and switch to that card instead.
   The owner can also send `/role <name>` in a private chat, and `/role clear` to go
   back to no character. `进入角色扮演：<name>` in a group does **not** work — persona switching is
   owner-only and console-side.
3. **Give each group its own manners.** In **Group Theatre**, write a per-group initial prompt,
   group profile and style note, so she does not sound the same everywhere.
4. **Verify in small steps.** Talk to her in a DM first, then put her in one group for a day. Edit
   the file or save in the console and the next message picks it up — no DSH restart needed.

Keep the persona card about character only, not tool usage; and keep the behaviour boundaries
(no overreach, no flooding, no impersonation). Templates, per-mode injection and character limits
are in [personas/README.md](personas/README.md); the mechanics are in the
[full capability list](docs/guides/CAPABILITIES.md).

## Scenes

<p align="center">
  <img src="assets/diagrams/scenes.en.png" width="100%" alt="Three scenes: in a group, in a DM, and when something actually needs doing">
  <br>
  <sub>Three everyday scenes (illustrative dialogue): picking her moment, remembering you, getting things done</sub>
</p>

In a group, she does not steal the floor. Out of a few hundred messages a day she only looks up when called, asked, or when the topic lands somewhere she knows; seven unread and one line back is enough, and if she has nothing to add she keeps diving. She knows who jokes around in this group and who is busy this week, so her reply does not read like a weather report.

In a DM, she remembers you. "Kind of falling apart today" needs no recap — she knows the project is due Friday and that you wanted two days by the sea afterwards. That is not re-asked every time; it is memory kept across sessions, and you can browse, edit or delete any of it in the console.

When asked, she actually does it. Duty rosters, research, reminders, tidying up chat logs: she reads group history, checks members, searches when needed, then sends the result as a few short messages. Anything private or out of bounds gets a question first, not an action.

If something is off, just tell her in a DM. "Voice clips cut off the last word, fix it." "Can you add a Monday-morning group digest?" She turns the request into a code proposal and queues it for development; your own coding agent implements and tests it, reports the diff back, and only merges after your explicit confirmation. Full flow and how to connect any agent: [Code proposals](#code-proposals-ask-her-to-fix-or-build-something-in-a-dm).

More everyday jobs:

| Everyday need | What she does |
| --- | --- |
| A wake-up call | A scheduled reminder in her own voice, not a system notification |
| The group goes quiet | After a long idle period a probability decides whether to start a topic, not a fixed push |
| Someone posts an image or sticker | Images enter the multimodal context; the sticker library has notes and tags |
| You want to hear her | Voice library + TTS emotion; she can only speak clips in `audio/` (off by default) |
| New slang appears | Candidates are extracted; she only uses an entry after you confirm meaning, usage and risk |
| You want to see what she is up to | `/live` on a second monitor: mood, energy, bonds, inner life, current activity |
| You want her to remember something | Say it once — it goes into cross-session memory, and you can delete it any time |

## Life of a message

In `simulation` mode (the default), an incoming message does not immediately become a model call. It
passes two very different gates.

The first gate is deterministic and costs no tokens. The allowlist decides whether it may be seen at all; wake conditions decide whether it is worth waking her — @, name, keyword, question, poke, probability. Explicit commands such as `/reset` or a pending approval take a fast path and never reach the model. Most group chatter simply lands in the unread queue.

The second gate is semantic. Only a matching message wakes her, and even then she does not process messages one by one: messages within an 8-second window merge into a single wake, and a busy session carries at most one batch of 12 unread messages / 6,000 characters. She reads a snapshot, then decides to reply, wait, mark as read, or keep diving.

Only then comes speech. Her reply does not go straight out; it returns to the shared exit, passes the allowlist and audit again, is split, rate-limited and paced like a person, and only then appears in QQ.

<p align="center">
  <img src="assets/diagrams/message-flow.en.png" width="100%" alt="The life of a message: trigger, think, act">
  <br>
  <sub>Trigger → think → act: before deciding what to say, she decides whether to speak at all</sub>
</p>

So a message goes through five steps here: receive, two gates, merge, act, one exit. Whether she speaks
at all, and how much, is still her call.

Her 35 tools, wake rules and send limits are listed in the
[full capability list](docs/guides/CAPABILITIES.md).

## A life of her own

She is there when the room is quiet, too, living a life of her own: reflecting on recent chats, browsing out of curiosity, finding something worth sharing, and settling down late at night.

- **Scheduled reflection**: looks back over recent chats and relationships, then updates mood, energy,
  interests and verbal tics;
- **Curious browsing**: forms candidate findings from the sources you configure; whether to share them
  is a separate decision;
- **Mood has inertia**: mood decays against real time and energy follows Beijing time, so one sentence
  cannot flip her from happy to broken;
- **Social memory**: people she knows enter a local relationship graph with every nickname/group card,
  relationship stage, a short impression, shared episodes and boundaries; memories are linked per
  person and never copy the raw chat;
- **Person dossiers**: the console's **Person dossiers** view lets you read and edit each person's
  impression and owner note; group prompts only receive the current speaker's short card, never a QQ
  number, raw scores or owner-private facts;
- **Sharing has caps**: group shares, Qzone posts and share modules all obey daily counts, intervals
  and night silence.

<p align="center">
  <img src="assets/screenshots/graph.png" width="860" alt="Relationship graph: deeper bonds draw bigger, closer nodes">
  <br>
  <sub>Relationship graph (offline demo data): node size and distance follow the bond; hover for relationship stage and interaction count</sub>
</p>

<p align="center">
  <img src="assets/screenshots/reading.png" width="860" alt="Currently reading: progress bars for books and video">
  <br>
  <sub>"Currently reading" (offline demo data): books advance by chapter or character count, videos are marked watched, and today's findings are summed up</sub>
</p>

> The social-memory and person-dossier kernel currently ships in the runtime build; the open-source
> package syncs the console and docs first, with the backend following by release.

### Voice and compute

Text chat needs no local GPU. Voice is optional: a local TTS service (GPT-SoVITS / BreezeTTS2) usually
wants an NVIDIA GPU with about 6 GB of VRAM, and singing / SVC wants 12 GB or more. CPU inference works
but the first sentence and longer lines will be noticeably slower. Without a GPU, keep voice and
singing off — text chat is unaffected. Inbound voice transcription goes through SnowLuma's endpoint
and needs no local GPU.

You can steer all of it from a DM: `内心状态`, `跑一次分享`, `反思一下`, `发` / `不发`,
`验证通过 <id>`. The full command table, example frequencies and probation rules are in
[Inner life and proactive sharing](docs/guides/INNER_LIFE.md).

## Code proposals: ask her to fix or build something in a DM

She does not write code herself, but she can turn a complaint into an actionable development task, hand it to **your own coding agent**, and follow the whole chain from implementation and testing through your confirmation and merge, with rollback on failure.

![Code proposal loop](assets/diagrams/proposal.en.png)
<p align="center"><sub>Four steps: you state the need → she files a proposal → an agent implements in an isolated copy → you confirm the merge</sub></p>

She first breaks the request into a proposal with symptom, expected result, evidence and acceptance
criteria, derives a stable id from a content hash, and writes it into `state/dev-proposals/` and
`state/orchestrator/`. Your agent implements it in an isolated copy and runs `npm run verify`. When you
reply "merge `<id>`", the bridge backs up each file, copies, runs `verify` again, and rolls back
automatically on failure. She only records, queues and reports: she does not create development
sessions, write application code or merge, and nobody in a group chat can trigger it.

The repository ships a Qoder wake-up adapter, but Codex, Claude Code, Cursor, Aider or your own script
can run the same loop. Full flow, three sample DM receipts, the agent contract and common traps are in
[the code proposal guide](docs/guides/CODE_PROPOSAL.md).

## Capability map

### Say it once, she files the improvement

She does not edit code directly. She turns your sentence into a **proposal with symptom, expected
result, evidence and acceptance criteria** and queues it for development; your own coding agent does
the implementation, and the merge stays in your hands.

### She decides whether to speak

There is no "message in, reply out" loop. Every message enters an unread queue, and she weighs wake
triggers, night silence, rate caps and current energy to decide: look now or not, speak or not, how
many lines, or keep diving. All 35 tools can be switched off one by one; a disabled tool disappears
from her tool list instead of being rejected at call time.

### Memory, and a schedule of her own

She keeps topics, pending thoughts, member impressions and cross-session personal memory — all
viewable, editable and deletable in the console. When the room is quiet she does not stop existing:
scheduled reflection, curious browsing, and mood / energy that evolve in real time, with daily caps,
intervals and quiet hours governing what she shares.

The tool list, pacing boundaries, capability tables and secure defaults are in the
[full capability list](docs/guides/CAPABILITIES.md).

## Live status page `/live`

<p align="center">
  <img src="assets/screenshots/live.png" width="860" alt="Live status page: whale, bonds, mood and inner life">
  <br>
  <sub>Read-only live status page (offline demo data); no real account is shown</sub>
</p>

Put it on a second monitor to watch her mood, energy, bonds, interests, inner life and current activity, plus unread counts and activity for every session. The page is read-only, refreshed over SSE, guarded by its own token, and listens on `127.0.0.1` by default. It is phone-friendly too: on narrow screens it collapses to a single column with larger body text, bigger touch targets and secondary panels folded by default (data stays in the DOM), while the desktop layout is unchanged. To watch from a phone on the same WiFi, turn on `consoleLanAccess` and restart the bridge, then open `http://<your-LAN-IP>:3100/live` — LAN access always enforces the token, the Host allowlist only admits the machine's real NIC IPs (domains are still rejected), and the token lives in `state/console-token` and is never logged. Panel-by-panel details are in [the console guide](docs/guides/CONSOLE.md).

## Local console

<p align="center">
  <img src="assets/screenshots/console-overview.png" width="860" alt="Console overview (light theme)">
  <br>
  <sub>Overview · light theme (offline demo data; the dark theme is in <a href="assets/screenshots/console-dark.png">console-dark.png</a>)</sub>
</p>

<p align="center">
  <img src="assets/screenshots/console-features.png" width="860" alt="Console feature control page: board gates and module switches">
  <br>
  <sub>Feature control · board gates and module switches (offline demo data)</sub>
</p>

It runs at `http://127.0.0.1:3100` and has 13 task pages: overview, features, sessions and approvals, persona and roles, Group Theatre, group insights, library, slang, usage and cost, access and security, debug and operations, reliability and config, and tool reference. It supports light and dark themes, a responsive layout and draft protection, with no external fonts or analytics. Page-by-page details are in [the console guide](docs/guides/CONSOLE.md).

## Architecture

<p align="center">
  <img src="assets/diagrams/architecture.en.png" width="100%" alt="Xiaojingyu architecture: QQ ↔ SnowLuma ↔ local bridge ↔ DeepSeek Harness">
  <br>
  <sub>Where she lives: every hop stays on your own machine</sub>
</p>

The whole path has just two roles. **The wiring layer** receives QQ events, applies the allowlist and
wake admission, merges messages that arrive close together, keeps the session map and memory, and owns
every outgoing message. **The thinking layer** (the DSH agent) wakes inside an isolated context, reads
messages, queries memory and decides what to say; its result returns to the wiring layer and leaves
through the same exit.

So sessions are an implementation detail: you deal with "her, in this group". Why it is split this way
and how context is spent as a budget are covered in
[architecture and design trade-offs](docs/ARCHITECTURE.md).

## Security notes

- **Group members have no local power**: the `qq-chat` preset mounts no bash / file access /
  sub-agents / workflows, so no amount of prompting reaches the machine;
- **QQ actions are a safe subset**: only three MCP namespaces plus `ask_user_question` /
  `todo_write`; every send must match the allowlist, and voice can only use files in the library;
- **Risky actions need confirmation**: cross-session sends and sensitive operations require
  `/确认 <6-digit code>` in the owner DM;
- **Persona is injected bridge-side**: the card comes from `personas/` and the console, so a group
  member asking her to change persona has no effect;
- **Internal errors never reach the group**: raw DSH / SnowLuma / QQ errors stay in logs and
  `GET /api/status`;
- **No secrets in the repository**: real `config.json`, `state/` and `audio/` are never committed;
  only a sanitised template ships.

The data-egress list and privacy switches (for example, slang learning sends candidates to a search
backend and can be turned off) are in [docs/guides/PRIVACY.md](docs/guides/PRIVACY.md); permission
boundaries are in [RULES.md](RULES.md). Found a security issue? Report it privately per
[SECURITY.md](SECURITY.md) — please do not open a public issue.

## Limitations

- Windows 10 / 11 only; single-machine deployment with no cross-device sync;
- agent replies are sent once at the end of a turn, not streamed token by token;
- there are no topic-level execution sessions, so several topics in one group share a single context;
- there is no task-level progress supervision — only process / port / lease probes and a "no action"
  counter.

The full list (inbound voice, video messages, voice defaults, Markdown to plain text and more) is in
[troubleshooting and limitations](docs/guides/TROUBLESHOOTING.md#limitations).

## Documentation

| Doc | What it covers |
| --- | --- |
| [docs/README.md](docs/README.md) | Documentation index (one line per page) |
| [CHANGELOG.md](CHANGELOG.md) | Development log: what changed in each release, and why |
| [docs/guides/AGENT_DEPLOY.md](docs/guides/AGENT_DEPLOY.md) | Quick deploy: the agent's steps, boundaries, acceptance and rollback |
| [docs/guides/MANUAL_DEPLOY.md](docs/guides/MANUAL_DEPLOY.md) | Manual deployment in six steps, and run modes |
| [docs/guides/TROUBLESHOOTING.md](docs/guides/TROUBLESHOOTING.md) | Troubleshooting and limitations |
| [docs/guides/CAPABILITIES.md](docs/guides/CAPABILITIES.md) | Full capability list, tools and pacing boundaries |
| [docs/guides/CODE_PROPOSAL.md](docs/guides/CODE_PROPOSAL.md) | Code proposal loop and connecting any agent |
| [docs/guides/INNER_LIFE.md](docs/guides/INNER_LIFE.md) | Inner life, proactive sharing and DM commands |
| [docs/guides/CONSOLE.md](docs/guides/CONSOLE.md) | `/live` and the console, page by page |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Architecture, design trade-offs and context budget |
| [docs/guides/EXTENDING.md](docs/guides/EXTENDING.md) | Compatibility matrix, extension points and development loop |
| [docs/guides/DSH_SETUP.md](docs/guides/DSH_SETUP.md) | DSH-side install: preset, MCP, restart |
| [docs/guides/DSH_ADAPTATION.md](docs/guides/DSH_ADAPTATION.md) | DSH 0.2.0-rc.2 adaptation notes |
| [docs/guides/SECURITY_BASELINE.md](docs/guides/SECURITY_BASELINE.md) | Security baseline and Windows ACL |
| [docs/guides/RELIABILITY.md](docs/guides/RELIABILITY.md) | outbox / queue / retry mechanics |
| [docs/guides/TOKEN_USAGE_CONSOLE.md](docs/guides/TOKEN_USAGE_CONSOLE.md) | Cost dashboard pricing and method |
| [docs/guides/CONSOLE-UI-TESTING.md](docs/guides/CONSOLE-UI-TESTING.md) | Console offline regression and preview |
| [docs/guides/PRIVACY.md](docs/guides/PRIVACY.md) | What leaves the machine, privacy switches |
| [docs/FOLDER_MAP.md](docs/FOLDER_MAP.md) | Folder layout and script naming conventions |
| [RULES.md](RULES.md) | Permission boundaries for QQ sessions |
| [SECURITY.md](SECURITY.md) | Vulnerability reporting |
| [UPSTREAM.md](UPSTREAM.md) | Fork point and sync rules |
| [NOTICE](NOTICE) | Third-party components and licenses |

## Upstream and license

This project started from the MIT-licensed [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)
(baseline `v0.2.0-r4`). The upstream name, copyright lines and MIT license are preserved; see
[UPSTREAM.md](UPSTREAM.md) for the fork point and sync rules.

Both this repository and upstream are released under MIT. Thanks to
[Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge),
[SnowLuma](https://github.com/SnowLuma/SnowLuma) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness);
third-party components and licenses are listed in [NOTICE](NOTICE).

SnowLuma is an independent third-party project and is not affiliated with Tencent/QQ. This project is
for learning and technical research only; please read SnowLuma's EULA and the QQ User Agreement before
use.
