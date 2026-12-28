# telegram-antigravity-bridge (`v2.21.0`) — Telegram-Only Workspace for Google Antigravity (`agy`)

> **Docs & Delivery:** [SRS.md](SRS.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [WBS.md](WBS.md) · [CHANGELOG.md](CHANGELOG.md) · [GitHub Project Board](https://github.com/users/meksico/projects/8)  
> **Naming Note:** Formerly known as **TgSync**. Runtime identifiers (`bin/tgsync.mjs`, `tgsync.service`, `TGSYNC_*` env vars, `[tgsync:send-file ...]`, and `/tmp/tgsync-media-*`) keep the `tgsync` prefix for backward compatibility.

Run your **full Google Antigravity (`agy`) engineering workflow exclusively inside Telegram** — no laptop, no SSH, and zero split-brain between terminal and Telegram.

Built on **Google Antigravity's native Agent Client Protocol (`agy acp`)** with **zero external npm dependencies** (pure Node.js 20+ built-ins).

## Why `v2.0.0` (ACP-First)?

- **100% Telegram-Only Permissions (Zero Split-Brain) + 3-Zone Autonomy:** `telegram-antigravity-bridge` acts as the native ACP host client. Permissions route to Telegram with inline buttons (`✅ Allow`, `🔓 Allow All Edits (This Session)`, `⚡ Allow Zone A Commands (This Session)`, `❌ Deny`) + reply-to-card instructions — with **no 300s hook timeout** and zero prompts leaking to an unreachable terminal. Enable **`/autonomy three-zone`** (or `TGSYNC_ACP_AUTONOMY_POLICY=three-zone`) to silently auto-approve Zone A/B dev commands, in-workspace edits, and non-sensitive reads while strictly prompting for **Zone C** guardrails (`sudo`, `rm -rf`, `git push --force`, direct push to `main`/`master`, `gh repo delete`, deletions, outside-workspace writes, `.env`/keys/`settings.json`/`hooks.json`, and bridge secrets).
- **Interactive Next-Action Options (`ask_question`):** Multiple-choice questions and next-action options render as clickable Telegram inline keyboards (single-select instant submit, multi-select checkboxes + Submit, multi-question stepping, and free-text replies) feeding directly back into the **same active session**.
- **True Multi-Turn Session Continuity:** Every chat or Forum Topic stays bound to a persistent ACP `sessionId` (`.state/acp_sessions.json`) that survives daemon restarts via `session/resume`.
- **Signal Over Noise:** Full Markdown-to-Telegram HTML replies with balanced code-fence chunking, paired with a single updating **`⏳ Working…`** compact status line (automatically cleaned up when the reply arrives) — switchable anytime via `/verbose` (`compact` / `quiet` / `verbose`).
- **Full Zero-SSH Session Control & Two-Way Media/Document Delivery:** Switch workspaces (`/project`), resume past sessions (`/sessions`), switch models/modes/effort (`/model`, `/mode`, `/effort`), abort turns (`/cancel`), send **photos**, **voice notes / audio files** (zero-dependency native ACP audio with verbatim transcript echo or optional local Whisper/STT CLI via `/voice`), **video files / round video notes (`video_note`) / video documents**, and **PDFs, uncompressed image documents, source code, logs, CSV/JSON/YAML/Markdown & other documents** (ephemerally staged privately in `/tmp/tgsync-media-*` up to Telegram's 20 MB cap with fail-closed executable blocking, exact-path `read_file` auto-approval, and automatic post-turn cleanup). **Outbound delivery (`v2.7.0`):** Antigravity can send generated documents, screenshots/images, audio, and videos (up to 50 MiB) directly back to your Telegram chat/topic via `[tgsync:send-file /abs/path caption="..."]` directives or `npm run send-file -- <path>`, strictly guarded against `.env`, private keys, credentials, bridge `.state/`, symlinks, and outside-workspace exfiltration. Install as a reboot-safe `systemd --user` service (`npm run install-service`).

---

## Quick Start

### 1. Configure Bot & Disable Legacy Hooks
```bash
npm run setup
```
Or if `.env` is already configured from `v1.x`, disable legacy hooks for zero split-brain:
```bash
npm run uninstall-hook
```

### 2. Start the ACP-First Telegram Host
```bash
npm run daemon
```

### 3. Install as a Reboot-Safe Background Service (Linux, Zero-SSH)
```bash
npm run install-service
# Optional (recommended so the service starts on boot without an active SSH session):
loginctl enable-linger $USER
```

---

## Telegram Commands

Telegram auto-populates `/` command autocomplete when the daemon starts:

| Command | Action |
| :--- | :--- |
| `/status` | Live ACP engine health, Node/`agy` info, active workspace, session ID, model, mode, verbosity, context window & compact quota summary |
| `/limits` | Live Antigravity model quota informer (Gemini & Claude/GPT 5h + weekly limits, progress bars, reset timers & inline **🔄 Refresh** button; zero LLM tokens spent) |
| `/project [name\|path]` | Interactive workspace picker (scans `TGSYNC_PROJECTS_ROOT`) or direct path switch |
| `/files [subpath\|mkdir <path>\|rmdir <path>]` | Programmatic zero-LLM VPS file navigator: browse configured allowed roots with inline buttons, toggle between 1-tap raw uncompressed file downloads (`application/octet-stream`, `disable_content_type_detection: true`, `>20 MiB` confirm) and 1-tap full absolute path copying (`📋 Tap: Copy` + `📋 Copy folder`), upload files directly into the browsed folder (armed `📤 Upload here` mode or reply-to-navigator with compressed `msg.photo` guard and Overwrite/Rename/Cancel; send PNGs via **📎 → File** to preserve transparency), and add/delete folders (`➕ New folder` / `🗑 Delete folder` + `/files mkdir` & `/files rmdir` with 2-step BFS count/size confirm and root/symlink/`.git`/secret hard blocks) |
| `/remind [time text\|list\|cancel\|status]` | Zero-LLM Telegram voice call reminder scheduler (`REQ-CALL-004`): schedule calls via EN/UK/RU relative durations (`5m`, `10хв`, `1h30m`) or wall-clock times (`18:30`), cancel via inline buttons, and inspect `tgsync-caller.service` health (fail-soft when stopped) |
| `/sessions` | List recent `agy` sessions with inline buttons to resume any session in the current chat/topic |
| `/new` | Start a fresh Antigravity session in the current workspace |
| `/fork [note]` | Branch a new chat (`<Topic>-<ID>`, inheriting parent topic icon) with full cloned history, same role/MCP profile, and bidirectional deep links — works **live mid-turn** in Forum Topics with automatic queue fallback for `/fork here` or non-forum chats (`/branch` alias) |
| `/cancel` | Abort an in-flight turn and cancel any pending permission cards |
| `/model` | Inline picker for available Antigravity models |
| `/mode` | Inline picker for permission mode (`default` / `accept-edits` / `auto` / `plan`); selecting `default` or `plan` also revokes active temporary session grants |
| `/autonomy` | Toggle 3-Zone Autonomy policy (`prompt` / `three-zone`) for this chat/topic |
| `/effort` | Inline picker for thinking effort (`low` / `medium` / `high` / `xhigh`) |
| `/verbose` | Switch tool activity display (`compact` / `quiet` / `verbose`) |
| `/voice` | Configure hybrid voice notes (`auto` / `acp` / `stt`), transcript echo (`ON` / `OFF`), and 2-step fast ACP pre-transcription per chat/topic |
| `/md [auto\|always\|off]` | Configure smart hybrid `.md` reply delivery (`auto`: long/table/structured replies arrive as native `.md` files with title + preview caption while short replies stay inline; `always`; `off`) |
| `/help` | Command reference |

> Native Antigravity slash commands and skills (`/plan`, `/compact`, `/goal`, `/grill-me`, `/boost`, and installed skills) are **dynamically synced** from ACP `available_commands_update` into Telegram's `/` autocomplete menu (`REQ-ACP-020`). Hyphenated names are normalized to underscores (`-` → `_`, e.g., `/grill_me` or compact `/grillme` → `/grill-me`), cached across restarts in `.state/acp_commands.json`, and transparently rewritten before forwarding to `agy acp`.

---

## Configuration (`.env` / `config.local.json`)

| Variable | Default | Description |
| :--- | :---: | :--- |
| `TELEGRAM_BOT_TOKEN` | — | Bot token from [@BotFather](https://t.me/BotFather) |
| `TELEGRAM_CHAT_ID` | — | Authorized private chat or Forum group ID |
| `TELEGRAM_ALLOWED_USER_IDS` | — | Required for groups/forums: comma-separated authorized Telegram User IDs |
| `TELEGRAM_API_BASE` | `https://api.telegram.org` | Custom/Local Telegram Bot API Server base URL (e.g. `http://127.0.0.1:8081`) — unlocks up to **2 GiB** uploads & **4 GiB** downloads |
| `TELEGRAM_API_LOCAL_MODE` | `false` | Enable zero-copy `--local` direct disk downloads and `file://` URI uploads (auto-falls back to streaming multipart if unreachable) |
| `TELEGRAM_API_LOCAL_FILE_ROOTS` | — | Optional comma-separated directory allowlist confining `--local` `getFile` reads (e.g. `/var/lib/telegram-bot-api`) |
| `TGSYNC_DOWNLOAD_TIMEOUT_MS` | `20000` (`300000` local) | File download timeout in milliseconds |
| `TGSYNC_UPLOAD_TIMEOUT_MS` | `60000` (`300000` local) | File upload timeout in milliseconds |
| `TGSYNC_ACP_MODE` | `default` | Starting permission mode (`default`, `accept-edits`, `auto`, `plan`) |
| `TGSYNC_ACP_AUTONOMY_POLICY` | `prompt` | Permission policy (`prompt` asks on commands; `three-zone` auto-approves Zone A/B commands, in-scope edits & safe reads while prompting on Zone C) |
| `TGSYNC_ACP_EDIT_SCOPE` | `workspace` | Tier-1 / Zone A file-edit scope (`workspace`: current topic workspace only; `projects-root`: all sibling workspaces under `TGSYNC_PROJECTS_ROOT`; Zone C secrets/deletions still prompt) (`REQ-ACP-025`) |
| `TGSYNC_ACP_VERBOSITY` | `compact` | Tool display (`compact`, `quiet`, `verbose`) |
| `TGSYNC_PROJECTS_ROOT` | parent of repo | Directory scanned by `/project` |
| `TGSYNC_DEFAULT_WORKSPACE` | repo root | Initial workspace for unbound chats |
| `TGSYNC_ACP_MODEL` | server default | Optional default model ID |
| `TGSYNC_ACP_THOUGHT_LEVEL` | server default | Optional default thinking effort (`low`, `medium`, `high`, `xhigh`) |
| `TGSYNC_AGY_BIN` | `agy` | Path to `agy` CLI executable |
| `TGSYNC_ACP_SANDBOX` | `false` | Pass `--sandbox` to `agy acp` |
| `TGSYNC_VOICE_ENABLED` | `true` | Enable Telegram voice note & audio message handling |
| `TGSYNC_VOICE_PROVIDER` | `auto` | Hybrid voice backend (`auto`: local STT if configured else native ACP audio; `acp`; `stt`/`whisper`) |
| `TGSYNC_VOICE_ECHO_TRANSCRIPT` | `true` | Echo verbatim transcript immediately as Message #1 (in 2-step ACP or local STT mode) or inline in single-turn ACP replies |
| `TGSYNC_VOICE_ACP_PRE_TRANSCRIBE` | `true` | Two-stage fast ACP voice pre-transcription: immediately send Message #1 via a fast zero-MCP Gemini session while Stage 2 generates Message #2 (`REQ-ACP-023`) |
| `TGSYNC_VOICE_TRANSCRIBE_MODEL` | auto | Optional ACP model ID/name override for Stage 1 fast pre-transcription (empty = auto-pick fastest Gemini model + lowest effort) |
| `TGSYNC_VOICE_TRANSCRIBE_TIMEOUT_SECONDS` | `45` | Stage 1 ACP pre-transcription timeout in seconds (`5..300`; falls back automatically to single-turn ACP audio on timeout) |
| `TGSYNC_VOICE_LANGUAGE` | auto-detect | Optional ISO-639-1 language hint (e.g., `uk`, `en`) |
| `TGSYNC_VOICE_STT_COMMAND` | — | Optional local STT CLI template (e.g., `whisper-cli -m ~/models/ggml-base.bin -f {input} --no-timestamps`) |
| `TGSYNC_VIDEO_ENABLED` | `true` | Enable Telegram `video`, `video_note` (round video), `animation`, and video `document` ingestion |
| `TGSYNC_VIDEO_MAX_BYTES` | `20971520` (`2000 MiB` local) | Max video payload size in bytes (`20 MiB` cap on cloud API; up to `4000 MiB` on Local Bot API) |
| `TGSYNC_VIDEO_MAX_DURATION_SECONDS` | `300` | Max accepted video duration in seconds |
| `TGSYNC_DOCUMENT_ENABLED` | `true` | Enable Telegram inbound `document` ingestion (PDF, uncompressed images, text/code/logs/CSV/JSON/MD, etc.) |
| `TGSYNC_DOCUMENT_MAX_BYTES` | `20971520` (`2000 MiB` local) | Max document payload size in bytes (`20 MiB` cap on cloud API; up to `4000 MiB` on Local Bot API) |
| `TGSYNC_DOCUMENT_ALLOWED_EXTENSIONS` | — | Optional comma-separated extension allowlist (empty = allow all non-blocked extensions, e.g. `.pdf,.md,.json,.png`) |
| `TGSYNC_DOCUMENT_BLOCKED_EXTENSIONS` | executables | Optional comma-separated extension blocklist override (defaults to `.exe`, `.dll`, `.bat`, `.msi`, `.dmg`, etc.) |
| `TGSYNC_OUTBOUND_ENABLED` | `true` | Enable outbound file, image, audio & video delivery from Antigravity back to Telegram (alpha-transparent `.png`/`.webp` auto-send via `sendDocument` with `disable_content_type_detection: true`) |
| `TGSYNC_OUTBOUND_MAX_BYTES` | `52428800` (`2000 MiB` local) | Max outbound upload size in bytes (`50 MiB` cap on cloud API; up to `2000 MiB` on Local Bot API) |
| `TGSYNC_OUTBOUND_MAX_FILES_PER_TURN` | `5` | Max outbound files delivered in a single agent turn (prevents accidental spam) |
| `TGSYNC_OUTBOUND_MD_MODE` | `auto` | Smart `.md` reply file delivery (`auto`: long/table/structured replies as `.md`, short replies inline; `always`; `off`) (`REQ-ACP-024`) |
| `TGSYNC_OUTBOUND_MD_MIN_CHARS` | `1800` | Character length threshold in `auto` mode before sending reply as `.md` (`200..20000`) |
| `TGSYNC_OUTBOUND_MD_MIN_HEADINGS` | `3` | ATX heading count threshold in `auto` mode (`0` disables heading-count trigger) |
| `TGSYNC_OUTBOUND_MD_TABLES_AS_FILE` | `true` | Automatically deliver replies containing GFM Markdown tables as `.md` files in `auto` mode |
| `TGSYNC_FILES_ENABLED` | `true` | Enable programmatic zero-LLM `/files` VPS file navigator & upload dropzone |
| `TGSYNC_FILES_ALLOW_FOLDER_OPS` | `true` | Allow zero-LLM folder creation & deletion inside `/files` (`allowedRoots`, symlinks, TgSync secrets & `.git` folders are always hard-blocked) |
| `TGSYNC_FILES_ALLOWED_ROOTS` | `TGSYNC_PROJECTS_ROOT` | Comma-separated hard-jailed root directories for `/files` (e.g. `~/projects,~/Downloads`; fails closed if unset & no `projectsRoot`) |
| `TGSYNC_FILES_PAGE_SIZE` | `10` | Items per directory page (`4..25`) |
| `TGSYNC_FILES_CONFIRM_BYTES` | `20971520` | Large-file download confirmation threshold in bytes (`20 MiB`) |
| `TGSYNC_FILES_UPLOAD_TTL_SECONDS` | `300` | Armed zero-LLM upload dropzone timeout in seconds (`30..3600`) |
| `TGSYNC_FILES_COMPRESSED_PHOTO_UPLOAD` | `confirm` | Policy for compressed Telegram `msg.photo` uploads in `/files` (`confirm`: warn with Save/Discard buttons; `reject`: block without downloading; `allow`: save `photo_*.jpg` directly) |
| `TGSYNC_FILES_MAX_DOWNLOAD_BYTES` | `50 MiB` (`2000 MiB` local) | Max VPS → Telegram file download size via `/files` |
| `TGSYNC_FILES_MAX_UPLOAD_BYTES` | `20 MiB` (`2000 MiB` local) | Max Telegram → VPS file upload size via `/files` |

---

## Large Files (> 20 MB / Up to 2 GiB) via Local Telegram Bot API Server (`v2.8.0` / `v2.10.0`)

Standard cloud `https://api.telegram.org` enforces hard **20 MiB download** and **50 MiB upload** caps. To unlock files up to **2 GiB** (and **4 GiB** inbound for Premium senders) with zero-copy `--local` transfers, unified lifecycle commands, and automatic media cache pruning:

1. Obtain free `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` from [my.telegram.org](https://my.telegram.org) and put them in your local `.env`.
2. Start the loopback-only (`127.0.0.1:8081`) Local Bot API Server container (auto-generates `.state/docker-compose.local-api.yml`):
   ```bash
   npm run local-api -- up
   ```
3. Migrate your bot off the cloud API once:
   ```bash
   npm run local-api -- logout --confirm
   ```
4. Add to `.env` and restart `telegram-antigravity-bridge`:
   ```env
   TELEGRAM_API_BASE=http://127.0.0.1:8081
   TELEGRAM_API_LOCAL_MODE=true
   TELEGRAM_API_LOCAL_FILE_ROOTS=/var/lib/telegram-bot-api
   TELEGRAM_API_CACHE_PRUNE_ENABLED=true
   TELEGRAM_API_CACHE_MAX_AGE_HOURS=24
   ```
5. Manage lifecycle & cache anytime via the CLI:
   ```bash
   npm run local-api -- status           # Endpoint, --local mode, cache usage & bot connectivity
   npm run local-api -- logs --tail 50   # Tail container logs
   npm run local-api -- restart          # Restart container
   npm run local-api -- prune --dry-run  # Preview reclaimable cached media (never touches TDLib DB)
   ```

---

## CLI Reference

```bash
npm run setup                 # Interactive setup wizard
npm run daemon                # Start ACP-First Telegram host (add -- --legacy for v1 daemon)
npm run status                # Full runtime diagnostics (Node, agy, ACP sessions, service, bot, hooks)
npm run limits                # Live Antigravity model quotas & reset timers (add -- --json for JSON)
npm run send-file -- <path>   # Send a workspace/tmp/artifact file, image, audio or video to Telegram
npm run local-api -- status   # Local Bot API ops (status, up, down, restart, logs, prune, logout, generate-*)
npm run install-service       # Install & enable systemd --user background service (Linux)
npm run uninstall-service     # Stop & remove systemd --user service
npm run setup-topics          # Configure a Telegram Forum Group or Bot Threaded Mode
npm run uninstall-hook        # Remove legacy hooks from ~/.gemini/config/hooks.json
npm test                      # Run full unit & integration test suite
```

---

## Voice Reminder Caller Sidecar (`services/voice-caller`, `REQ-CALL-001..003`)

An isolated Python 3.12 Hexagonal sidecar (`tg-voice-caller`) for scheduling, authenticating, and running Telegram P2P voice reminder calls without affecting the zero-dependency Node.js `tgsync.service`:

```bash
cd services/voice-caller
cp .env.example .env && chmod 600 .env   # set TARGET_USER_ID, TG_API_ID, TG_API_HASH, FALLBACK_BOT_TOKEN
.venv/bin/tg-remind auth                 # one-time eSIM MTProto login -> .state/voice_caller.session (0600)
.venv/bin/tg-remind auth --status        # inspect local .session existence & 0600 permissions
.venv/bin/tg-remind add --in 5m --text "Перевір воду" --lang uk
.venv/bin/tg-remind add --at 18:30 --text "Позвони маме" --lang ru
.venv/bin/tg-remind list
.venv/bin/tg-remind cancel <id>
.venv/bin/tg-remind dry-run --text "Тест нагадування" --lang uk
.venv/bin/tg-remind test-call --text "Тестовий дзвінок" --lang uk
.venv/bin/tg-remind service install      # install & enable isolated tgsync-caller.service (systemd --user)
.venv/bin/tg-remind service status       # inspect systemd user service status
.venv/bin/pytest -v
```

