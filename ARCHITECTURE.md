# telegram-antigravity-bridge Architecture (`v2.30.0`)

## 1. Architectural Principles

- **ACP-First Single Host (`agy acp`):** `telegram-antigravity-bridge` (formerly **TgSync**) runs as a native **Agent Client Protocol (JSON-RPC 2.0 over stdio)** client supervising Google Antigravity's official `agy acp` server directly. There is **no terminal TUI** and **no split-brain** between terminal and Telegram: 100% of responses, permissions, and interactive option prompts flow through Telegram.
- **Zero-SSH, Reboot-Safe Operation:** Uses `agy`'s persisted local authentication (`~/.gemini/antigravity-cli/`) directly — no `ANTIGRAVITY_LS_ADDRESS` / `CSRF_TOKEN` capture, no open laptop required, and installs cleanly as a `systemd --user` background service (`npm run install-service`).
- **Zero External Runtime Dependencies:** Built strictly on Node.js 20+ built-ins (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:child_process`, `node:readline/promises`, global `fetch`).
- **Hexagonal Separation:** Transport adapters (`src/acp-client.mjs`, `src/telegram.mjs`), state persistence (`src/session-store.mjs`, `src/config.mjs`), formatting (`src/markdown.mjs`), orchestration (`src/acp-daemon.mjs`), and CLI/service presentation (`bin/tgsync.mjs`, `src/service.mjs`) are cleanly decoupled for deterministic unit and integration testing.
- **Hook Isolation Invariant:** `src/acp-client.mjs` injects `TGSYNC_ACP_MANAGED=1` into the `agy acp` subprocess, and `src/hook.mjs` immediately no-ops when `TGSYNC_ACP_MANAGED=1` — guaranteeing zero double-gating even if legacy hooks remain installed.

---

## 2. Layered Module Structure

| Layer | File(s) | Responsibility |
| :--- | :--- | :--- |
| **CLI & Service Ops** | [bin/tgsync.mjs](bin/tgsync.mjs), [src/service.mjs](src/service.mjs), [src/local-bot-api.mjs](src/local-bot-api.mjs) | `setup`, `daemon`, `status` (full runtime diagnostics), `limits [--json]`, `send-file <path>`, `local-api [status\|up\|down\|restart\|logs\|prune\|logout\|generate-compose\|generate-service]`, reboot readiness wait & auto-cache pruning, `install-service`, `uninstall-service`, `topics`, legacy hook uninstall |
| **ACP Host Orchestrator** | [src/acp-daemon.mjs](src/acp-daemon.mjs) | Telegram long-poll loop, auth guard, slash command router (`/status`, `/limits`, `/voice`, etc.), per-topic turn orchestration, `session/request_permission` inline cards, `ask_question` interactive option pickers, compact live status editor, inbound photo/voice/video/document ingestion & outbound media delivery |
| **Outbound Media Delivery** | [src/outbound.mjs](src/outbound.mjs) | Structured `[tgsync:send-file ...]` / fenced directive extraction, header-only alpha detection for `.png`/`.webp` (`pngBufferHasAlpha`, `webpBufferHasAlpha`), automatic Telegram media method selection (`sendVideo`/`sendPhoto`/`sendAudio`/`sendDocument` with `disableContentTypeDetection: true` for documents & alpha-preserving images + dimension fallback), fail-closed security/symlink/outside-workspace/size/per-turn-count guardrails |
| **VPS File Navigator (Zero-LLM)** | [src/file-navigator.mjs](src/file-navigator.mjs) | Purely programmatic `/files [subpath\|mkdir <path>\|rmdir <path>]` folder browser, toolbar Download ↔ Copy-Path mode toggle (native Telegram `copy_text` full absolute paths + `>256`-char `<code>` fallback + `📋 Copy folder`), zero-LLM folder creation (`➕ New folder` one-shot armed input + `/files mkdir`) & fail-closed deletion (`🗑 Delete folder` / `🗑 Delete this folder` + `/files rmdir` with 2-step BFS count/size confirm, TOCTOU guard, and root/symlink/`.git`/secret hard blocks), raw-only uncompressed `sendDocument` downloader (`application/octet-stream`, `disableContentTypeDetection: true`, `>20 MiB` confirm, 0-byte/oversize/debounce guards), strict `allowedRoots` `realpath` jail & locked `🔒` sensitive-file display, persistent LRU `.state/file_nav.json` (`<= 64`-byte `ac:fs:*` tokens), and pre-LLM upload dropzone (armed mode + reply-to-navigator + compressed `msg.photo` guard `confirm`/`reject`/`allow` + `.state/file_nav_staging/` Overwrite/Rename/Cancel) |
| **Hybrid Voice & STT Adapter** | [src/voice.mjs](src/voice.mjs) | Telegram `voice`/`audio` extraction & guardrails, hybrid `auto`/`acp`/`stt` mode resolver, two-stage fast ACP pre-transcription model/effort selectors & prompt builders (`REQ-ACP-023`), single-turn native ACP audio prompt builder (`promptCapabilities.audio`), and zero-retention local Whisper/STT CLI runner (argument-tokenized without shell interpolation) |
| **Video Staging Adapter** | [src/video.mjs](src/video.mjs) | Telegram `video`/`video_note`/`animation`/video `document` extraction & 20 MiB/duration guardrails, ephemeral `/tmp/tgsync-media-*` private staging (`0o700`/`0o600`), exact-path `read_file` permission matcher, and guaranteed post-turn cleanup |
| **Document Staging Adapter** | [src/document.mjs](src/document.mjs) | Telegram `document` ingestion (PDF, uncompressed images, text/code/logs/CSV/JSON/MD, binary/Office files), MIME & text/binary classification, 20 MiB cap + fail-closed executable blocklist/allowlist, ephemeral `/tmp/tgsync-media-*` private staging (`0o700`/`0o600`), and guaranteed cleanup |
| **Quota & Limits Adapter** | [src/limits.mjs](src/limits.mjs) | Ephemeral PTY probe via official `agy --settings statusLine` JSON hook (zero modification of user `settings.json`, single-flight dedupe, short-lived cache, grouped Telegram HTML & CLI formatters) |
| **ACP Protocol Adapter** | [src/acp-client.mjs](src/acp-client.mjs) | Spawns/supervises `agy acp`, JSON-RPC 2.0 stdio framing, request/response correlation, `session/*` RPCs, permission responses, crash recovery |
| **Session & Workspace Store** | [src/session-store.mjs](src/session-store.mjs) | Atomic persistence of per-chat/topic active `sessionId`, `cwd`, model/mode/effort/verbosity prefs (`.state/acp_sessions.json`), and workspace discovery |
| **Config & Secrets** | [src/config.mjs](src/config.mjs), [config.default.json](config.default.json) | `.env` + `config.default.json` + `config.local.json` merging, `acp` settings (`defaultMode`, `verbosity`, `projectsRoot`, `agyBin`) |
| **Markdown & Telegram Transport** | [src/markdown.mjs](src/markdown.mjs), [src/telegram.mjs](src/telegram.mjs) | Balanced code-fence HTML chunking (`<= 4096` chars), smart hybrid `.md` file classification (`shouldSendAsMarkdownFile`, table/heading/length detection, Cyrillic-safe slug filenames, 2–3 line preview HTML captions `<= 1024` chars, `REQ-ACP-024`), Telegram Bot API (`sendMessage`, `editMessageText` w/ inline keyboards, `deleteMessage`, `answerCallbackQuery`, `sendChatAction`, `setMyCommands`, `getFile`, `logOut`, `close`, streaming `downloadFileToPath` with `--local` copy & byte-cap abort, `fs.openAsBlob` multipart + `--local` `file://` uploads `sendDocument`/`sendPhoto`/`sendVideo`/`sendAudio`), `429` retry, plain-text fallback |
| **Legacy Hook Bridge (Optional/Deprecated)** | [src/hook.mjs](src/hook.mjs), [src/policy.mjs](src/policy.mjs), [src/broker.mjs](src/broker.mjs), [src/transcript.mjs](src/transcript.mjs), [src/installer.mjs](src/installer.mjs) | Retained with `TGSYNC_ACP_MANAGED=1` bypass guard and `antigravity-cli` path fix; disabled by default in `v2.0.0` |

---

## 3. Data Flow Diagram (`v2.0.0`)

```text
Telegram User (Mobile / Desktop — No Laptop / No SSH)
   │  text / photo / voice / video / PDF & document / slash command / inline button tap / card reply
   ▼
[src/acp-daemon.mjs]  (poller.lock + offset.json + daemon.pid)
   ├── Slash commands (/status, /limits, /project, /sessions, /new, /cancel, /model, /mode, /autonomy, /effort, /verbose, /voice)
   │      ├─► [src/session-store.mjs] (.state/acp_sessions.json) + ACP session/* RPCs
   │      └─► [src/limits.mjs] ──ephemeral --settings statusLine──► [agy] (live 5h/weekly quotas)
   ├── Voice / Audio Notes ([src/voice.mjs] — auto / acp / stt)
   │      ├─► Native ACP audio (`promptCapabilities.audio`) with optional verbatim transcript echo
   │      └─► Local Whisper/STT CLI ──► immediate Telegram `🎙️ Transcript` echo ──► text/permission/question pipeline
   ├── Video & Video-Note Files ([src/video.mjs] — video / video_note / animation / video document)
   │      └─► Ephemeral `/tmp/tgsync-media-*` staging ──► exact-path `read_file` auto-approval ──► post-turn cleanup
   ├── Inbound Documents & PDFs ([src/document.mjs] — PDF / uncompressed image / text & code / binary docs)
   │      └─► Policy check (size, allow/block ext, exec MIME) ──► Ephemeral `/tmp/tgsync-media-*` staging ──► exact-path `read_file` auto-approval ──► post-turn cleanup
   ├── Prompt / Photo / Option Answer
   │      └─► [src/acp-client.mjs] ──stdin JSON-RPC──► [agy acp (TGSYNC_ACP_MANAGED=1)]
   │                                                          │
   │  ◄── stdout JSON-RPC notifications & requests ───────────┘
   ├── session/update (tool_call / tool_call_update)
   │      ├─► name === "ask_question" ──► Interactive Telegram Option Picker (inline buttons)
   │      └─► other tools ──────────────► Compact Live Status (single throttled edited message)
   ├── session/request_permission (100% of edit/command/tool approvals, unlimited wait)
   │      └─► Inline Permission Card ([Allow] [Allow Always] [Deny] + Reply-with-feedback)
   │          └─► User tap/reply ──► JSON-RPC response { outcome: { outcome: "selected", optionId } }
   └── session/update (agent_message_chunk) + end_turn
          ├─► [src/markdown.mjs] ──► short reply: HTML message / long or table/structured reply: in-memory .md sendDocument (w/ HTML fallback)
          └─► [src/outbound.mjs] (security & size checks) ──► [src/telegram.mjs] (sendPhoto/Video/Audio/Document)
```

---

## 4. Security Invariants

1. **Credentials Protection:** `.env`, `.state/`, and `config.local.json` are git-ignored and written with `0o600`/`0o700` permissions.
2. **Sender Authorization:** `src/acp-daemon.mjs` enforces strict chat + user authorization (`TELEGRAM_ALLOWED_USER_IDS` required in groups/supergroups, exact `TELEGRAM_CHAT_ID` check in DMs) on every message, command, photo, and inline button callback.
3. **Default Safe Mode & 3-Zone Autonomy Guardrails:** New sessions default to `mode: "default"` and `autonomyPolicy: "prompt"`. Enabling `/autonomy three-zone` (`TGSYNC_ACP_AUTONOMY_POLICY=three-zone`) or tapping **`🔓 Allow All Edits (This Session)`** / **`⚡ Allow Zone A Commands (This Session)`** auto-approves strictly eligible non-destructive operations while enforcing fail-closed **Zone C** guardrails so `sudo`, `rm -rf`, `git push --force`, direct pushes to `main`/`master`, `gh repo delete`, file deletions, outside-workspace writes, bridge secrets, and sensitive files (`.env`, keys, `.git/config`, `hooks.json`, `antigravity-cli/settings.json`) always prompt in Telegram.
4. **Zero Split-Brain Guard:** `TGSYNC_ACP_MANAGED=1` ensures legacy hooks never intercept or silently pass ACP-managed tool calls.

---

## 5. Sidecar Architecture: Telegram Voice Reminder Caller (`v2.20.0`, Epic `#53`) & Unified Systemd Stack (`v2.21.0`, `#69`)

To support outbound **1-on-1 Telegram voice reminder calls** (`REQ-CALL-001..004`, see [ADR-001](docs/adr/ADR-001-telegram-voice-reminder-caller.md)) without introducing C++/WebRTC runtime dependencies into the Node.js `tgsync.service` host, the caller runs as an isolated **Python 3.12 Hexagonal sidecar** under `services/voice-caller/` managed by its own `systemd --user` unit (`tgsync-caller.service`) and softly coupled to `tgsync.service` (`REQ-OPS-001`):

```text
Telegram User ("Позвони через 5 мин, проверь воду" / /remind)
   │
   ▼
[Antigravity Skill / Optional /remind Hook] ──local CLI / 127.0.0.1──► [services/voice-caller/ (tg-remind)]
                                                                                │
                                                                                ▼
                                                                  [SQLite WAL (.state/reminders.db)]
                                                                                │
                                                                                ▼ (tgsync-caller.service)
                                                                  [RateLimitPolicy (whitelist, 120s cooldown, 30/day)]
                                                                                │
                                                           ┌────────────────────┴────────────────────┐
                                                           ▼ (T-25s pre-synth)                       ▼ (T=0)
                                                 [EdgeTtsAdapter (RU/UA)] ──PCM──► [TelegramP2PCallAdapter (MTProto + ntgcalls)]
                                                                                                     │
                                                                                      ┌──────────────┴──────────────┐
                                                                                      ▼ (ring/pickup)               ▼ (FloodWait/error)
                                                                          [1-on-1 Telegram Call (CallKit)]   [TelegramBotFallbackAdapter]
```

- **Decoupled Transport Port (`CallTransport`):** Isolates Telegram MTProto/WebRTC signaling from scheduling and anti-spam logic so alternative transports (e.g., Linphone SIP-to-SIP or Pushover Emergency) can be swapped in without modifying domain rules.
- **Fail-Closed Isolation:** `.env` (`TG_API_ID`, `TG_API_HASH`, `TARGET_USER_ID`, `FALLBACK_BOT_TOKEN`) and the dedicated eSIM `.session` file stay untracked inside `services/voice-caller/.state/` (`chmod 600`/`700`), strictly isolated from the main Node.js daemon.
- **Unified Stack Coupling & Out-of-Band Failure Alerting (`REQ-OPS-001`, `#69`):** `tgsync.service` declares `Wants=network-online.target tgsync-caller.service` (bringing up the optional caller on boot/start without coupling failure domains) and both units declare `OnFailure=tgsync-alert@%n.service`. The independent oneshot `tgsync-alert@.service` executes `bin/tgsync.mjs service-alert %i` to send secret-redacted, cooldown-throttled Telegram alerts even when `tgsync.service` itself is down, complemented by an in-daemon `createServiceWatchdog` alerting on `tgsync-caller.service` drop/recovery.
