# Changelog

All notable changes to **telegram-antigravity-bridge** (formerly **TgSync**) are documented in this file following [Semantic Versioning](https://semver.org/).

## [2.30.0] — 2026-12-28

### Added
- **Raw-Only Lossless `/files` Transfers & Alpha-Preserving Outbound PNG/WebP Delivery (`REQ-ACP-022`, `REQ-ACP-014`):**
  - Added `disableContentTypeDetection` option (`disable_content_type_detection: true` in both multipart FormData and `--local` JSON bodies) to `tgClient.sendDocument()` (`src/telegram.mjs`).
  - Updated `/files` file downloads (`executeNavFileDownload` in `src/acp-daemon.mjs`) to send `mimeType: 'application/octet-stream'` and `disableContentTypeDetection: true` while preserving original filenames.
  - Added `files.compressedPhotoUpload` / `TGSYNC_FILES_COMPRESSED_PHOTO_UPLOAD` (`confirm` default | `reject` | `allow`) in `config.default.json`, `.env.example`, and `src/config.mjs`, guarding compressed Telegram `msg.photo` uploads in `/files` with `buildCompressedPhotoWarningView` (`ac:fs:sv:*` non-clobbering save / `ac:fs:ca:*` discard) and `buildCompressedPhotoRejectedView` (zero download/staging/LLM calls), plus `📎 → File` guidance in Upload Mode banner/toast.
  - Added zero-dependency header-only alpha detectors (`pngBufferHasAlpha`, `pngFileHasAlpha`, `webpBufferHasAlpha`, `webpFileHasAlpha`, `imageHasAlphaChannel`) in `src/outbound.mjs` so alpha-transparent `.png` (`IHDR` colorType 4/6 or `tRNS`) and `.webp` (`VP8X`/`VP8L`) outbound files automatically route to `sendDocument` with `disableContentTypeDetection: true` (including dimension-error fallbacks).
  - Surfaced `compressedPhoto=` in CLI `status` and `photo:` in Telegram `/status`; added unit & E2E coverage in `test/file-navigator.test.mjs`, `test/outbound.test.mjs`, and `test/local-bot-api.test.mjs`.

## [2.29.0] — 2026-12-27

### Added
- **Zero-LLM Folder Creation & Deletion in `/files` (`REQ-ACP-022`):**
  - Added pure programmatic folder helpers, validators, and views in `src/file-navigator.mjs`: `hasGitPathSegment`, `sanitizeFolderRelativePath`, `parseFilesCommandArgs`, `resolveMkdirShortcut`, `validateCreateFolderTarget`, `createNavFolder`, `inspectDirectoryForDelete` (BFS, cap `10,000` entries / depth `64`), `formatDeleteSummaryCompact`, `canOfferDeleteCurrentDir`, `validateDeleteFolderTarget`, `deleteNavFolder`, and `buildDeleteFolderConfirmView`.
  - Extended `buildDirectoryView` and `src/acp-daemon.mjs` with `➕ New folder` (one-shot armed text input supporting nested `a/b`, auto-disarm on success, `/cancel` cleanup), `🗑 Delete folder` mode (`🗑 name/` subfolder taps + `🗑 Delete this folder`), direct `/files mkdir <path>` (`📁 Open folder` button) & `/files rmdir <path>` shortcuts (with literal-folder browse fallback), `activeFileDeletes` debounce, TOCTOU re-validation, parent auto-navigation, and silent deletion audit notices.
  - Strictly hard-blocked deleting configured roots (and ancestors of roots), `/` & `~`, symlinks (never followed), TgSync repo/state, sensitive files (`.env*` excluding `.example`/`.sample`/`.template`, keys, profiles), `.git` directories (including any folder containing `.git`), and unreadable subdirectories.
  - Added `files.allowFolderOps` / `TGSYNC_FILES_ALLOW_FOLDER_OPS` (default `true`), persistent `armedMkdirs`/`deleteMode`/`pendingDeletePath` in `.state/file_nav.json`, `disarmTargetsInsidePath()`, `folderOps=` in CLI `status`, and comprehensive unit & E2E zero-LLM tests in `test/file-navigator.test.mjs`.

## [2.28.0] — 2026-12-25

### Changed
- **Live Mid-Turn `/fork` into New Forum Topics with Automatic Queue Fallback (`REQ-ACP-021`):**
  - Verified live on `agy acp 1.6.4` that `session/fork` succeeds in `41 ms` during an active streaming prompt and `42 ms` during a pending permission request with isolated concurrent execution.
  - Enabled live mid-turn `/fork` in Forum Supergroups inside `src/acp-daemon.mjs` (`executeForkCommand()`), keeping parent `activeTurns`, bindings, and temporary session grants undisturbed while posting mid-turn wording in both the welcome card and parent reply.
  - Added per-topic automatic `/fork` queuing (cap `3`, inline `ac:fork:cancel:<id>` button, `/cancel` & `shutdown()` cleanup, `/status` count, and automatic drain after turn or media-album flush completion) for `/fork here`, non-forum chats, active `media_group_id` flushes, mid-turn ACP rejections, and mid-turn `createForumTopic` failures (closing the unused forked session fail-safe instead of corrupting the parent topic in-place).
  - Updated and expanded unit/controller tests in `test/fork.test.mjs`.

## [2.27.0] — 2026-12-23

### Changed
- **Segmented Turn Streaming, Approval Card Re-Anchoring & Notifying Final Delivery (`REQ-ACP-032`):**
  - Replaced turn-wide single-buffer streaming with per-segment state (`turn.activeSegment`) and serialized `turn.deliveryChain` in `src/acp-daemon.mjs`, sealing and committing prose silently whenever a new tool phase starts or a verbose tool update posts.
  - Added `prepareTurnForInterruptingMessage()` and `clearCompactStatus()` (with in-flight `statusInFlightPromise` tracking) so `handlePermissionRequest()` seals active prose and deletes compact `Working…` status bubbles before posting approval cards, preventing edits above approval cards and keeping strict chronological order (`seg1 < permCard < seg2 < finalMsg`).
  - Updated final inline delivery in `deliverAgentReply()` (`replaceDraftWithFreshMessage: true`) to send fresh notifying `sendMessage` chunks (`disableNotification: false` on chunk 0) first and then delete the silent ephemeral streaming draft (falling back to in-place `editMessageText` if `deleteMessage` is unavailable), and changed the empty post-tool `Turn finished` completion fallback to `disableNotification: false`.
  - Updated `REQ-ACP-026`/`REQ-ACP-029` assertions and added 6-scenario `REQ-ACP-032` test coverage in `test/acp-daemon.test.mjs`.

## [2.26.0] — 2026-12-23

### Added
- **Universal Telegram `media_group_id` Album Coalescing & Multi-Image Support (`REQ-ACP-031`):**
  - Added `src/media-group.mjs` (`extractMediaGroupId`, `extractTelegramPhoto`, `classifyMediaGroupMessage`, `sortMediaGroupMessages`, `combineMediaGroupCaptions`, `buildMediaGroupPromptBlocks`) supporting compressed photos, uncompressed image/PDF/text documents, videos, audio, and mixed albums.
  - Wired non-blocking album buffering in `src/acp-daemon.mjs` (`acp.mediaGroupDebounceMs=800`, `acp.mediaGroupMaxWaitMs=4000`, `acp.mediaGroupMaxItems=10`; `TGSYNC_ACP_MEDIA_GROUP_*` env overrides) with session pre-warming, bounded parallel downloads (`4`), partial-rejection warnings, single-turn delivery with exact-path `read_file` auto-approval & cleanup, busy-warning deduplication, and clean `/cancel` / `shutdown()` cancellation.
  - Preserved zero-LLM `/files` reply-to-navigator routing across entire albums and appended `_${message_id}` to fallback filenames in `src/file-navigator.mjs` to eliminate same-second album collisions.
  - Added unit and controller tests in `test/media-group.test.mjs`, `test/acp-daemon.test.mjs`, and `test/file-navigator.test.mjs`.

## [2.25.0] — 2026-12-21

### Added
- **1-Slot Warm Ephemeral STT Session Pool (`REQ-ACP-030`):**
  - Added `prewarmTranscribeSession()` and `acquireTranscribeSession()` in `src/acp-daemon.mjs` (`voice.warmSttPool=true`, `TGSYNC_VOICE_WARM_STT_POOL`) keeping 1 clean isolated STT session (`voice-stt-cwd`, `mcpServers: []`, fastest Gemini + lowest effort, `15 min` TTL) ready for instant Stage 1 transcription.
  - Consumed sessions are immediately closed (zero cross-note context leakage) and replaced in the background; daemon startup pre-warms 1 slot and `shutdown()` closes any idle slot cleanly.

## [2.24.0] — 2026-12-21

### Added
- **Native Telegram `sendMessageDraft` Animated Streaming (`REQ-ACP-029`):**
  - Added `tgClient.sendMessageDraft({ chatId, messageThreadId, draftId, html })` in `src/telegram.mjs` with HTML entity fallback.
  - Wired per-turn `draft_id` streaming into `flushStreamDraft()` (`src/acp-daemon.mjs`, `acp.streamNativeDraft=true`, `TGSYNC_ACP_STREAM_NATIVE_DRAFT`, `<=250ms` throttle) with seamless same-turn fallback to `editMessageText` and `draftUnsupportedChats` caching if Telegram rejects `sendMessageDraft` (`400`/`404`).

## [2.23.0] — 2026-12-21

### Added
- **Session Pre-Warming During Voice Download & Parallel ACP Config Setup (`REQ-ACP-028`):**
  - Added `inFlightEnsureSession` deduplication per `topicKey` in `src/acp-daemon.mjs` and overlapped `ensureSession()` with Telegram voice `getFile` / `downloadFile*` and non-blocking `sendPrepStatus` so cold/restarted sessions warm up during audio download.
  - Parallelized `acpClient.setConfigOption` (`model`, `thought_level`, `mode`) via `Promise.allSettled` in `applySessionPreferences()` and `transcribeWithAcp()` (verified live on `agy acp`).
  - Updated default streaming thresholds in `config.default.json`, `src/config.mjs`, and `.env.example` to `streamMinChars=1` and `streamThrottleMs=400` for immediate live-typing feedback.

## [2.22.0] — 2026-12-21

### Added
- **Throttled Incremental Agent Reply Streaming (`REQ-ACP-026`):**
  - Added throttled `flushStreamDraft()` in `src/acp-daemon.mjs` streaming `agent_message_chunk` updates to Telegram in real time (`acp.streamEnabled=true`, `acp.streamThrottleMs=1200`, `acp.streamMinChars=24`; `TGSYNC_ACP_STREAM_*` env overrides).
  - Added single-bubble handoff (morphing compact `Working…` status bubbles into live reply drafts), incomplete `[tgsync:` directive holdback, non-fatal Telegram HTTP `429` `retry_after` backoff, and final reconciliation (in-place edit for inline replies, clean draft deletion on `.md` file delivery or `/cancel`).
- **Parallel ACP Voice Pre-Transcription & Native Audio Execution (`REQ-ACP-027`):**
  - Added `voice.parallelPreTranscribe=true` (`TGSYNC_VOICE_PARALLEL_PRE_TRANSCRIBE`) launching Stage 1 fast STT echo (`transcribeWithAcp`) and Stage 2 main native-audio turn (`launchPromptTurn`) concurrently with `0ms` ordering delay for normal voice prompts.
  - Added `separateTranscriptSent` mode to `buildAcpAudioPromptBlocks()` (`src/voice.mjs`) preserving read-only confirm-first voice safety without repeating `🎙️ Transcript:` headers, while keeping permission-card and `ask_question` voice replies sequential and unifying `/cancel` across both branches.
  - Verified with `140/140` Node.js tests (`test/acp-daemon.test.mjs`, `test/voice.test.mjs`).

## [2.21.0] — 2026-12-21

### Added
- **Natural Voice Call Greeting & Body-Only Repeat (`REQ-CALL-002`, `tg-voice-caller` `0.4.2`):**
  - Added optional `TG_CALLER_GREETING_UK`, `TG_CALLER_GREETING_RU`, `TG_CALLER_PREFIX_UK`, and `TG_CALLER_PREFIX_RU` overrides in `VoiceCallerConfig` (`config.py`) and `.env.example`, wired into `EdgeTtsAdapter` (`cli/main.py`).
  - Added `build_call_pcm()` (`audio.py`) and `compose_spoken_parts()` (`adapters/edge_tts.py`) so the configured greeting plays **once** at call start (with a `0.5s` breath pause), followed by the reminder body repeated `2×` (`1.5s` pause), with automatic deduplication when the text already starts with the greeting or lead-in prefix.
  - Updated `skills/voice-reminder/SKILL.md` for natural conversational meeting/event phrasing and added unit tests in `test_spike_voip_tts.py`, `test_adapters_and_scheduler.py`, and `test_cli.py`.
- **Unified Systemd Stack Coupling (`Wants=`) & Automatic Telegram Service Failure Alerts (`#69`, `REQ-OPS-001`, `tg-voice-caller` `0.4.1`):**
  - Added soft `Wants=network-online.target tgsync-caller.service` and `OnFailure=tgsync-alert@%n.service` to `tgsync.service` (`src/service.mjs`) and `OnFailure=tgsync-alert@%n.service` to `tgsync-caller.service` (`services/voice-caller/src/tg_voice_caller/systemd.py` + template), preserving full process fault isolation while managing both services as a unified stack.
  - Added independent oneshot `tgsync-alert@.service` (managed automatically by `npm run install-service` / `uninstall-service`) and CLI `node bin/tgsync.mjs service-alert <unit> [--dry-run] [--force]` with secret-redacted `systemctl`/`journalctl` diagnostics and a persisted `.state/service_alerts.json` (`0o600`) cooldown.
  - Added runtime `createServiceWatchdog` (`serviceWatchdog` config + `TGSYNC_WATCHDOG_*` / `TGSYNC_ALERT_COOLDOWN_SECONDS` overrides) inside `src/acp-daemon.mjs` alerting once on `tgsync-caller.service` drop and once on recovery, and surfaced live `Caller Service` health in Telegram `/status` and CLI `npm run status`.
  - Verified with `138/138` Node.js tests and `41/41` Python tests.
- **Configurable EdgeTTS Voice Overrides (`REQ-CALL-002`, `tg-voice-caller` `0.4.0`):** Added optional `TG_CALLER_VOICE_UK` and `TG_CALLER_VOICE_RU` environment overrides in `VoiceCallerConfig` (`services/voice-caller/src/tg_voice_caller/config.py`), wired into `EdgeTtsAdapter` in `cli/main.py` and documented in `services/voice-caller/.env.example`, with unit test coverage in `tests/test_cli.py`.

## [2.20.0] — 2026-12-21

### Added
- **Zero-LLM Telegram `/remind` Command, Inline Cancel Flow & Antigravity `voice-reminder` Skill (`#60`, `REQ-CALL-004`, completes Feature `#59` & Epic `#53`):**
  - Added `src/remind.mjs` (zero external npm dependencies): EN/UK/RU human duration & wall-clock/ISO parser (`5m`, `10хв`, `через 1 год 30 хв`, `18:30`, `--lang uk|ru`), strict flag-safe reminder ID validation, zero-shell `execFile` local `tg-remind` CLI client, local timezone/countdown HTML formatters, inline `❌ Cancel Reminder` / `📋 Active Reminders` keyboards, and fail-soft `tgsync-caller.service` health warnings when the caller daemon is stopped.
  - Wired `/remind` into `BOT_COMMANDS`, `/help`, `/status`, `handleCommand`, and `ac:rem:cancel:*` / `ac:rem:list` callback handlers in `src/acp-daemon.mjs`, plus `remind` configuration & `TGSYNC_REMIND_*` env overrides in `src/config.mjs`, `config.default.json`, `.env.example`, and `bin/tgsync.mjs status`.
  - Created portable Antigravity skill `skills/voice-reminder/SKILL.md` + `skills/voice-reminder/scripts/tg_remind_wrapper.sh` (synced to `agentic-library` shared skills) for natural-language voice/text call scheduling.
  - Added comprehensive unit, real-CLI SQLite integration, and controller tests in `test/remind.test.mjs` and `test/acp-daemon.test.mjs` (`136/136` Node.js tests + `40/40` Python sidecar tests passing).
- **Live Telegram Userbot P2P Caller, Session Auth, Background Daemon & `tgsync-caller.service` (`#58`, `REQ-CALL-003`, `tg-voice-caller` `0.3.0`):**
  - Added `TelegramP2PCallAdapter` + `PyTgCallsBackend` (`services/voice-caller/src/tg_voice_caller/adapters/telegram_p2p_call.py`) placing 1-on-1 P2P VoIP calls strictly to whitelisted `TARGET_USER_ID` using zero-FFmpeg raw `Stream(MediaSource.FILE)` PCM playback, `35s` ring timeout, clean `leave_call` hangup on `StreamEnded`/remote hangup/safety timeout, and deterministic `FloodWaitError` / `USER_PRIVACY_RESTRICTED` (`PrivacyRestrictedError`) mapping into `RateLimitPolicy` and `TelegramBotFallbackAdapter`.
  - Added interactive one-time `tg-remind auth` (plus `auth --status`) persisting a single `0o600` MTProto `.session` file under `services/voice-caller/.state/` (`0o700`), with 2FA support, phone redaction, and dialog entity warm-up.
  - Added `PreSynthesizingTtsCache` and `VoiceCallerDaemon` (`services/voice-caller/src/tg_voice_caller/daemon/`, `tg-remind daemon [--once] [--dry-run]`) polling due reminders, pre-synthesizing TTS 15–30s ahead with TTL eviction, recovering stale `firing` rows after restarts, and performing 1 automatic missed-call retry.
  - Added `tg-remind test-call`, `tgsync-caller.service` (`systemd --user`, `Restart=on-failure`) template (`services/voice-caller/systemd/tgsync-caller.service.template`), and `tg-remind service install|uninstall|status|render` (`services/voice-caller/src/tg_voice_caller/systemd.py`), verified with `40/40` Python tests, `ruff`, AST type audit, and `128/128` Node.js tests.
- **Voice Reminder Core, SQLite Scheduler, Anti-Spam Policy, EdgeTTS, Fallback & CLI (`#56`, `REQ-CALL-001`, `REQ-CALL-002`, `tg-voice-caller` `0.2.0`):**
  - Implemented the Hexagonal Python 3.12 package under `services/voice-caller/src/tg_voice_caller/`: `domain/` (`Reminder`, `RateLimitPolicy`, `coalesce_reminder_texts`), `ports/` (`ReminderStore`, `TtsSynthesizer`, `CallTransport`, `FallbackNotifier`), `application/` (`ReminderScheduler`), `adapters/`, `config.py`, and `cli/`.
  - Added `SqliteReminderStore` (WAL mode, `.state/reminders.db`, `0o600` file / `0o700` dir permissions) persisting all lifecycle states (`scheduled`, `firing`, `completed`, `retried`, `failed`, `cancelled`), call audit attempts, `FloodWait` pause windows, and stale `firing` recovery across restarts.
  - Enforced fail-closed `RateLimitPolicy` invariants: hard single-target `TARGET_USER_ID` whitelist, `>= 120s` minimum cooldown with collision coalescing, configurable daily cap (default `30/day`), max `1` retry after `120s` on missed calls, and immediate `FloodWaitError` pause (`seconds + buffer`).
  - Added `EdgeTtsAdapter` (`ru-RU-SvetlanaNeural` / `uk-UA-PolinaNeural` with ephemeral `0o600` PCM/WAV cleanup), `TelegramBotFallbackAdapter` (HTML Bot API alerts on call errors or `FloodWait` deferrals with token redaction), `DryRunCallTransport`, `services/voice-caller/.env.example`, and `tg-remind add|list|cancel|dry-run` CLI (`23/23` Python tests, `ruff`, AST type check, `128/128` Node.js tests).

### Verified / Scaffolded
- **Voice Reminder Caller Compatibility Spike (`#55`, `REQ-CALL-001`, `REQ-CALL-003`):**
  - Verified isolated Python 3.12.3 (`aarch64`) sidecar stack (`py-tgcalls==3.0.1`, `ntgcalls==3.0.7`, `telethon==1.46.0`, `edge-tts==7.4.2`, `av==19.1.0`) under `services/voice-caller/` with zero extra OS packages (`ffmpeg`/`ffprobe` not required) and zero impact on `tgsync.service`.
  - Added `services/voice-caller/pyproject.toml`, `src/tg_voice_caller/audio.py` (exact plane-sliced PyAV MP3→48kHz s16le PCM decoder + 2× repetition pause builder + `edge-tts` RU/UA helper), smoke tests (`tests/test_spike_voip_tts.py`), and documented verified P2P signaling & pinned versions in [docs/adr/ADR-001-telegram-voice-reminder-caller.md](docs/adr/ADR-001-telegram-voice-reminder-caller.md).

### Planned / Documented
- **Telegram Voice Reminder Caller (`v2.19.0`, Epic `#53`, `REQ-CALL-001..004`):**
  - Added architectural decision record [docs/adr/ADR-001-telegram-voice-reminder-caller.md](docs/adr/ADR-001-telegram-voice-reminder-caller.md) documenting the VoIP/messenger deep-research comparison matrix, isolated Python 3.12 Hexagonal sidecar design (`services/voice-caller/`), anti-spam guardrails, and Stage 0 eSIM warm-up runbook.
  - Added `REQ-CALL-001..004` to `SRS.md`, sidecar architecture to `ARCHITECTURE.md`, and full GitHub WBS backlog (`#53`–`#60`, `Σ 15 SP`, Spike `#55` queued as `Next Up`) to `WBS.md`.

## [2.19.0] — 2026-12-20

### Added
- **Cross-Project Tier-1 Edit Scope (`REQ-ACP-025`, `#62`):**
  - Added `acp.editScope` (`"workspace"` safe default | `"projects-root"`) and `TGSYNC_ACP_EDIT_SCOPE` env override in `src/config.mjs`, `config.default.json`, and `.env.example`, plus `overrides.permanentAllowedPaths` / `overrides.permanentAllowedPrefixes` support in `loadConfig()`.
  - Added canonical `resolveAllowedEditRoots()` in `src/policy.mjs` combining `workspaceCwd`, `acp.projectsRoot` (when `editScope === "projects-root"`, fail-closed against `/` and bare `os.homedir()`), and `permanentAllowedPaths` (fail-closed against `/`), and wired it into `evaluateSessionEditEligibility()` and legacy `getAllowedRoots()`/`evaluateToolCall()`.
  - Preserved all Zone C fail-closed guardrails across sibling projects (TgSync secrets, combined `DEFAULT_SENSITIVE_FILE_PATTERNS` + `sensitiveFilePatterns`, `delete_file`, risky commands, and `fs.realpathSync` symlink-escape protection).
  - Surfaced active `Edit Scope` in Telegram `/status`, `/autonomy`, daemon startup logs, and CLI `npm run status` (`src/acp-daemon.mjs`, `bin/tgsync.mjs`), and added unit & controller regression tests in `test/policy.test.mjs` and `test/acp-daemon.test.mjs`.

## [2.18.0] — 2026-12-19

### Added
- **Smart Hybrid Markdown (`.md`) Reply Delivery & `/md` Control (`REQ-ACP-024`, `#51`):**
  - Added deterministic Markdown classification and caption helpers in `src/markdown.mjs`: `normalizeMarkdownFileMode()`, `hasMarkdownTable()`, `countMarkdownHeadings()` (ignoring fenced code blocks), `shouldSendAsMarkdownFile()`, `extractMarkdownTitle()`, `deriveMarkdownFilename()` (with Russian/Ukrainian Cyrillic-to-Latin transliteration), `extractMarkdownPreviewLines()`, `formatMarkdownFileCaption()` (workspace header + title + filename + byte size + clean 2–3 line preview strictly `<= 1024` chars), and `formatMarkdownFileConfigSummary()`.
  - Wired in-memory UTF-8 `.md` delivery via `tgClient.sendDocument` (`mimeType: "text/markdown"`, zero temp files on disk) into `src/acp-daemon.mjs` (`deliverAgentReply`) and legacy `src/transcript.mjs` with automatic graceful fallback to chunked HTML `sendMessage` if `sendDocument` fails or is unavailable.
  - Added `outbound.markdownFile` config schema (`mode`: `auto` | `always` | `off`, `minChars`: `1800`, `minHeadings`: `3`, `tablesAsFile`: `true`) and `TGSYNC_OUTBOUND_MD_*` env overrides (`src/config.mjs`, `config.default.json`, `.env.example`).
  - Added live per-topic Telegram `/md [auto|always|off|default]` command and `ac:md:*` inline mode picker persisted via `markdownFileMode` in `.state/acp_sessions.json` (`src/session-store.mjs`, inherited on `/fork`), registered in `BOT_COMMANDS`, `/help`, `/status`, and CLI `npm run status` (`bin/tgsync.mjs`).
  - Added comprehensive unit and end-to-end controller tests in `test/markdown.test.mjs` and `test/acp-daemon.test.mjs`.

## [2.17.0] — 2026-12-19

### Added
- **Two-Stage Fast ACP Voice Pre-Transcription — Immediate Transcript #1 → Answer #2 (`REQ-ACP-023`):**
  - Added domain helpers in `src/voice.mjs`: `selectFastTranscribeModel()` (ranks fastest audio-capable Gemini models — Flash Lite > Flash > Hydrogen > Helium > Carbon > Gemini — while skipping non-Gemini/orchestrator models and honoring explicit overrides), `selectLowestThoughtLevel()`, `buildAcpTranscribeOnlyPromptBlocks()`, `cleanAcpTranscriptOutput()`, and `buildPreTranscribedVoicePrompt()`.
  - Wired Stage 1 ephemeral zero-MCP ACP transcription (`cwd: <stateDir>/voice-stt-cwd`, `mcpServers: []`) in `src/acp-daemon.mjs`: when handling Telegram voice/audio messages in ACP mode (`voice.acpPreTranscribe=true` & `voice.echoTranscript=true`, enabled by default), TgSync immediately echoes the verbatim transcript as **Message #1** (`🎙️ Transcript`) and closes the ephemeral session while launching Stage 2 on the main topic session for **Message #2** (without re-uploading audio or repeating the transcript header).
  - Unlocked voice replies to pending permission cards and `ask_question` wizards directly in ACP mode (previously local-STT only), enforced fail-closed auto-cancellation of any Stage 1 permission requests, hid internal transcription sessions from `/sessions` (across restarts via `voice-stt-cwd`), added `/cancel` & `shutdown()` cancellation, and added seamless automatic fallback to single-turn native ACP audio on Stage 1 timeout/error.
  - Added live per-topic `/voice pretranscribe [on|off]` command and `ac:voice:pre:*` inline toggle (inherited on `/fork`), `/status` `(2-step)` indicator, CLI `npm run status` fields, and `TGSYNC_VOICE_ACP_PRE_TRANSCRIBE` / `TGSYNC_VOICE_TRANSCRIBE_MODEL` / `TGSYNC_VOICE_TRANSCRIBE_TIMEOUT_SECONDS` config options (`src/config.mjs`, `config.default.json`, `.env.example`, `src/session-store.mjs`).
  - Added unit and end-to-end controller tests in `test/voice.test.mjs` and `test/acp-daemon.test.mjs`.

## [2.16.1] — 2026-12-19

### Fixed
- **`/fork` Parent Topic Icon Inheritance & Renamed-Topic Title Preservation (`REQ-ACP-021`):**
  - Removed the hardcoded `🔥` prefix from `buildForkTopicName()` (`src/fork.mjs`): forked Telegram Forum Topics now use clean `<Topic>-<5charID>` format (e.g., `AL-AS2Rs`, or `AL-AS2Rs · <note>`) while inheriting the parent topic's exact Telegram Forum Topic icon (`icon_custom_emoji_id` and `icon_color`) via `createForumTopic` (`src/telegram.mjs`, `src/acp-daemon.mjs`), automatically retrying with `icon_color` alone if Telegram rejects a non-standard custom emoji.
  - Fixed a Telegram Bot API stale-metadata bug where every regular message in a renamed forum topic carries the topic's original creation name in `reply_to_message.forum_topic_created` and overwrote previously saved `forum_topic_edited` renames (e.g., reverting `AL` back to `agentic-library`): added `extractLiveTopicMetaFromMessage()` and `mergeTopicMetadata()` (`src/fork.mjs`) plus persisted `topicNameSource`, `topicIconColor`, `topicIconCustomEmojiId`, and `topicIconSource` fields (`src/session-store.mjs`, `src/acp-daemon.mjs`) so authoritative `forum_topic_edited` renames and icon changes are never clobbered by historical creation metadata.
  - Updated `stripForkDecorations()` to strip prior `-<ShortID>` suffixes on nested forks via `knownShortId` (plus legacy `🔥` branches) without truncating regular topic names or renamed branches, and expanded regression coverage in `test/fork.test.mjs`.

## [2.16.0] — 2026-12-18

### Added
- **`/files` Copy-Path Mode & 1-Tap Folder Path Copy (`REQ-ACP-022`):**
  - Added a persistent per-session toolbar toggle (`⬇️ Tap: Download` ↔ `📋 Tap: Copy`) in `/files` (`src/file-navigator.mjs`, `src/acp-daemon.mjs`) so users can switch between 1-tap file downloads and 1-tap full absolute VPS path copying (for pointing Antigravity to exact files without downloading them).
  - Uses native Telegram Bot API `CopyTextButton` (`copy_text: { text: canonicalAbsPath }`) on unlocked file buttons in Copy mode, on a dedicated `📋 Copy folder` toolbar button, and on large-file confirmation cards (`📋 Copy path`), keeping full-width filenames intact and working even for 0-byte or oversized files.
  - Enforces fail-closed security parity: locked `🔒` sensitive/protected files and escaped symlinks stay strictly locked in Copy mode and never expose `copy_text` payloads.
  - Automatically falls back to compact `<= 64`-byte callbacks (`ac:fs:<navId>:cp:<i>` / `ac:fs:<navId>:cpd`) that send a zero-LLM tap-to-copy `<code>` message whenever a canonical path exceeds Telegram's 256-character `copy_text` limit.
  - Added unit and end-to-end controller tests in `test/file-navigator.test.mjs`.

## [2.15.0] — 2026-12-18

### Added
- **Programmatic Zero-LLM Telegram VPS File Navigator & Upload Dropzone (`/files`) (`REQ-ACP-022`):**
  - Added dedicated hexagonal domain module `src/file-navigator.mjs` with zero ACP/LLM calls:
    - Configured `files.allowedRoots` / `TGSYNC_FILES_ALLOWED_ROOTS` hard-jailed roots (independent of topic workspace; falls back to `acp.projectsRoot` if unset; fails closed with setup instructions if neither is configured).
    - Strict canonical `realpath` symlink-escape protection and sensitive/protected file locking (`.env*`, private keys, `.state/`, `config.local.json`, `~/.gemini/config/profiles/*` render as locked `🔒 <name>` entries with hard-blocked download and upload overwrites).
    - Paginated folders-first inline-button navigation (`📁`, `📄`, `🔒`), hidden-dotfiles toggle (`Off` by default), sort toggle (`A-Z` / `Newest`), `⬆️ Up` / `🏠 Roots` multi-root picker, `🔄 Refresh`, direct `/files <subpath>` jump/download shortcuts, and compact `<= 64`-byte `ac:fs:*` callback tokens persisted in an atomic LRU `.state/file_nav.json` (`0o600`, surviving daemon restarts with stateless `ac:fs:reopen` fallback).
    - Uncompressed `sendDocument` downloads (instant on tap up to `files.largeFileConfirmBytes` default `20 MiB`, 1-tap confirmation above threshold, explicit 0-byte / oversize / permission / double-tap debounce guards, automatically respecting Cloud `50 MiB` vs. Local Bot API `2000 MiB` ceilings).
    - Zero-LLM file upload dropzone into the currently browsed folder via BOTH armed `📤 Upload here` toolbar mode (auto-expiring TTL, tracks folder navigation, disarmable via `✅ Done uploading`) AND direct reply-to-navigator with any Telegram file/media attachment — intercepted strictly before ACP ingestion, staged in `.state/file_nav_staging/` (`0o600`), and prompting with `⚠️ Overwrite` / `📝 Rename` / `❌ Cancel` inline buttons whenever the target filename already exists.
  - Registered `/files` in `BOT_COMMANDS` (`setMyCommands`), `/help`, `/status`, and CLI `npm run status`, added `files.*` config schema (`config.default.json`, `src/config.mjs`, `.env.example`), and added full unit & end-to-end controller tests in `test/file-navigator.test.mjs`.

## [2.14.1] — 2026-12-18

### Fixed
- **`/fork <t.me-url>` Topic Title Hygiene & Direct URL Anchoring (`REQ-ACP-021`):**
  - Updated `parseForkCommandArgs()` in `src/fork.mjs` to detect Telegram message links (`https://t.me/c/...`, `https://t.me/<username>/...`, or bare `t.me/...`), strip them completely out of the branch `note` / Telegram topic title (preventing raw URLs like `🔥AL-fBDVH · https://t.me/...` in topic tabs), and return `anchorUrl` + `anchorMessageId`.
  - Updated `/fork` in `src/acp-daemon.mjs` to wire an explicit `anchorUrl` straight into the branch welcome card's **`↩️ Jump to referenced message`** button (and `/status` `Branched From` link).
  - Added regression tests in `test/fork.test.mjs`.

## [2.14.0] — 2026-12-18

### Added
- **Native ACP Session Forking & Telegram Topic Branching (`/fork`, `/branch`) (`REQ-ACP-021`):**
  - Added dedicated domain module `src/fork.mjs` with unbiased 5-char short IDs (`generateForkShortId`), compact topic naming (`🔥<Topic>-<ID>`, e.g., `🔥AL-AS2Rs`, plus optional `· <note>`), nested-fork decoration stripping (`stripForkDecorations`), live Telegram topic-name extraction (`forum_topic_created` / `forum_topic_edited`), explicit-reply anchor resolution, and Telegram deep-link URL generation (`https://t.me/c/<internalId>/<threadId>/<messageId>` & public `https://t.me/<username>/...`).
  - Added `AcpClient.forkSession()` (`session/fork`) in `src/acp-client.mjs` and optional `replyToMessageId` support in `src/telegram.mjs`.
  - Registered `/fork` in `BOT_COMMANDS` (`setMyCommands`) and `/help`, wired `/fork [note]`, `/fork here`, and `/branch` alias in `src/acp-daemon.mjs` with full role & isolated MCP parity (including `.session_role_overrides.json` `by_session` hook sync), fail-closed temporary grant resets, zero-spam bidirectional deep-link cards between parent and branch topics, graceful in-place fallback on non-forum chats, and branch provenance in `/status`.
  - Added unit and controller test suite in `test/fork.test.mjs`.

## [2.13.0] — 2026-12-18

### Added
- **Scalable Dynamic ACP Slash Command & Skill Sync (`REQ-ACP-020`):**
  - Added dedicated domain module `src/commands.mjs` with zero hardcoded skill names: dynamically merges TgSync's built-in `BOT_COMMANDS` with ACP `available_commands_update` notifications into Telegram-compliant `setMyCommands` menus (`[a-z0-9_]{1,32}`, `-` → `_`, deduplicated, 100-command cap, SHA-256 fingerprint diffing).
  - Added atomic `.state/acp_commands.json` (`0o600`) caching plus shared-only (`~/.gemini/config/skills/*/SKILL.md`) cold-start fallback seeding so Telegram `/` autocomplete works immediately on daemon boot without violating `RULE-ROLE-GATE` isolation.
  - Added transparent inbound command rewriting (`rewriteInboundSlashCommand`) mapping canonical Telegram commands (`/grill_me`, `/academic_pptx`), unambiguous separator-stripped aliases (`/grillme`), and group `@BotUsername` mentions (`/grill_me@Bot`, `/plan@Bot`) to exact canonical ACP `/<name>` commands before forwarding to `agy acp`.
  - Captured `available_commands_update` in `src/acp-daemon.mjs` across both `session/new` and `session/resume`, surfaced synced Antigravity commands in `/help`, and added full unit & controller test coverage in `test/commands.test.mjs`.

## [2.12.2] — 2026-12-18

### Fixed
- **Duplicate `Next Action / Question` Cards After Answering `ask_question` (`REQ-ACP-004`):**
  - Added `isTerminalToolStatus()` (`completed` / `failed` / `cancelled` / `canceled`) and per-session `seenAskIdsBySession` + per-turn `askedQuestionEntries` tracking in `src/acp-daemon.mjs`.
  - Prevents `agy acp`'s follow-up `tool_call_update` (`status: "completed"`, carrying the original `rawInput.questions`) at the start of Turn 2 — as well as mid-turn resolved/failed updates or cold-restart replays — from re-queuing stale `ask_question` interactive cards after the final assistant reply.
  - Added unit & multi-turn regression coverage in `test/acp-daemon.test.mjs`.

## [2.12.1] — 2026-12-18

### Fixed
- **Unbound Topic `/role` Sync with Antigravity Role Gate Hooks (`REQ-ACP-019`):**
  - Added fail-soft `syncSessionRoleOverride()` in `src/registry.mjs` managing `~/.gemini/config/.session_role_overrides.json` (`0o600`): writes a short-lived `by_cwd` hint immediately before `acpClient.newSession()` so `SessionStart` (`role_gate_router.py`) resolves the overridden role instead of falling back to `default_fallback_role`, then replaces it with a durable `by_session[sessionId]` entry once `sessionId` is returned (and refreshes it before `acpClient.resumeSession()`).
  - Prevents split-brain sessions where TgSync mounts one role's MCP servers while Antigravity hooks load a different fallback role.
  - Added regression test coverage in `test/registry.test.mjs`.

## [2.12.0] — 2026-12-18

### Added
- **Telegram `/role` Command & Inline Role Switcher (`REQ-ACP-019`):**
  - Added `listRegisteredRoles()` and `setProjectDefaultRole()` in `src/registry.mjs` driven declaratively by `roles.json` (`N >= 2` roles, zero hardcoding) with atomic `projects.json` persistence and fail-soft `registry_sync`.
  - Registered `/role` in `BOT_COMMANDS` (`setMyCommands`) and `/help`, implemented `/role` inline menu (`ac:role:<role_id>`) and `/role <role_id>` direct switching in `src/acp-daemon.mjs` (starting a fresh ACP session mounted strictly with the selected role's isolated `mcpServers`), and surfaced `Role:` + mounted MCP count in `/status`.
  - Added unit/controller tests in `test/registry.test.mjs`.

## [2.11.0] — 2026-12-18

### Added
- **Per-Role Isolated MCP Profile Mounting (`REQ-ACP-018`):**
  - Extended `src/registry.mjs` with `roles.json` loading, `defaultRole` on Telegram topic lookups, `resolveSessionRole({ chatId, messageThreadId, cwd })`, and `loadRoleMcpServers(profileName)` (strictly reading `~/.gemini/config/profiles/<profileName>/mcp_config.json`, converting stdio/HTTP definitions to ACP `mcpServers[]`, skipping `disabled: true`, rejecting traversal names, and failing soft when absent).
  - Updated `ensureSession()` in `src/acp-daemon.mjs` to mount ONLY the active role's `mcpServers` on both `acpClient.newSession()` and `acpClient.resumeSession()`, preventing inactive roles' MCP tools and credentials from leaking across Telegram topics.
  - Added `~/.gemini/config/profiles/` to `sensitiveFilePatterns` in `config.default.json` and added unit/integration tests in `test/registry.test.mjs`.

## [2.10.2] — 2026-12-17

### Fixed
- **Vertical `9:16` Video Aspect Ratio in Telegram `sendVideo` (`REQ-ACP-014`):**
  - Added rotation-aware `probeVideoMetadata()` (`ffprobe`, fail-soft) and optional `width`, `height`, `duration` parameters to `sendVideo()` in `src/telegram.mjs` so Telegram clients render vertical `9:16` videos at their exact native dimensions instead of squashing them into a default `1:1` square box.
  - Added unit test verification in `test/local-bot-api.test.mjs`.

## [2.10.1] — 2026-12-17

### Fixed
- **Docker Local Bot API `file://` Upload Fallback (`REQ-ACP-015`):**
  - Extended `isLocalUriFallbackError()` in `src/telegram.mjs` to catch `Bad Request: can't find real file path` (returned by containerized `tdlib/telegram-bot-api` when a host workspace file is outside the container bind mount) and related local-path `400` responses, automatically falling back to streaming multipart `FormData` upload.
  - Added regression test coverage in `test/local-bot-api.test.mjs`.

## [2.10.0] — 2026-12-17

### Added
- **Unified Local Bot API Lifecycle CLI, Reboot Readiness Wait & Auto-Cache Pruning (`REQ-ACP-017`, `#34`):**
  - Extended `src/local-bot-api.mjs` and CLI `node bin/tgsync.mjs local-api` with unified container lifecycle commands: `up`, `down`, `restart`, `logs [--tail N]`, and `prune [--max-age-hours N] [--dry-run] [--json]` operating on `.state/docker-compose.local-api.yml` (auto-generating a non-root loopback `127.0.0.1:8081` compose file when missing, with zero shell interpolation and zero hardcoded secrets).
  - Added reboot-safe `waitForLocalBotApiReady` (`TGSYNC_LOCAL_API_WAIT_MS`, default `15000` ms) in `src/acp-daemon.mjs` so `tgsync.service` cleanly waits for `127.0.0.1:8081` to finish starting after VPS reboots before polling `getUpdates`.
  - Added fail-closed `pruneLocalBotApiCache` and `inspectLocalBotApiCacheStats` restricted strictly to configured `TELEGRAM_API_LOCAL_FILE_ROOTS` and known Telegram media/temp subdirectories (`documents`, `videos`, `video_notes`, `voice`, `photos`, `animations`, `music`, `thumbnails`, `temp`, `.tmp`) — strictly preserving TDLib database/state files (`td.binlog`, `*.sqlite*`) and ignoring symlinks.
  - Wired automatic non-blocking startup + 6-hour periodic media cache pruning into `runAcpDaemon` (`TELEGRAM_API_CACHE_PRUNE_ENABLED`, `TELEGRAM_API_CACHE_MAX_AGE_HOURS=24`) and surfaced cache disk usage in `local-api status`.
  - Fixed `test/outbound.test.mjs` `loadConfig` isolation from host `.env` and added comprehensive unit & CLI tests in `test/local-bot-api.test.mjs` (`92/92` tests passing).

## [2.9.0] — 2026-12-17

### Added
- **Global Multi-Messenger Workspace & Channel Registry Adapter (`REQ-ACP-016`, `#32`):**
  - Added `src/registry.mjs` port/adapter integrating with `~/.gemini/config/registry/` (`transports.json`, `projects.json`, `history.jsonl`, synced via `agentic-library`) and untracked machine-local overrides (`~/.gemini/config/machine.local.json`), eliminating project-local `.state/topics.json` as primary truth and storing zero OS absolute paths or secrets inside shared registry files.
  - Added dynamic portable path resolution (`machine.local.json` `project_paths` → `workspace_roots` + `.git/config` `repo_slug` matching → `folder_hints`/`name`/`project_id`), reverse `workspacePath` → `project_id` resolution, and registry `aliases` support in `src/session-store.mjs` (`discoverWorkspaces`, `resolveWorkspaceInput`).
  - Wired global registry into `src/routing.mjs` (`resolveTelegramTarget`, `sendMessageWithTopicRecovery`), `src/runtime.mjs` (`resolveProjectForTelegramMessage`), and `src/acp-daemon.mjs` (`resolveInitialCwd`, `/project` & `ac:proj:` thread rebinding, `/status` registry indicator) while preserving backward-compatible fallback to `.state/topics.json`.
  - Implemented multi-messenger preservation (Telegram rebinds never disturb Discord/Slack channels), unique active `(transport, provider, target)` enforcement with automatic archival (`status: "archived"`, `unbound_at`, `superseded_by`) + `history.jsonl` event logging, and opt-in fail-soft git sync (`TGSYNC_REGISTRY_SYNC_MODE` / `machine.local.json`: `manual` | `auto_commit` | `auto_push`) that validates with `scripts/validate_registry.py` and stages strictly `config/registry/*`.
  - Extended `src/config.mjs`, `config.default.json`, `.env.example`, and CLI `bin/tgsync.mjs` (`status`, `topics [list|bind|migrate|setup|clear]`), and added comprehensive unit & integration tests (`test/registry.test.mjs`) (`90/90` tests passing).

## [2.8.0] — 2026-12-16

### Added
- **Local Telegram Bot API Server Support (`REQ-ACP-015`, `#30`):**
  - Added `telegram` configuration block (`src/config.mjs`, `config.default.json`, `.env.example`) supporting `TELEGRAM_API_BASE`, `TELEGRAM_API_LOCAL_MODE`, `TELEGRAM_API_LOCAL_FILE_ROOTS`, `TGSYNC_DOWNLOAD_TIMEOUT_MS`, and `TGSYNC_UPLOAD_TIMEOUT_MS` with fail-closed endpoint validation (`validateTelegramApiBase` allowing `https://api.telegram.org`, loopback `http://`/`https://`, and non-loopback `https://` only — rejecting cleartext non-loopback `http://` and non-HTTP(S) schemes).
  - Preserved strict `20 MiB` inbound / `50 MiB` outbound defaults and ceilings on cloud `https://api.telegram.org`, while automatically unlocking up to `2000 MiB` outbound and `4000 MiB` inbound ceilings (with `2000 MiB` video/document/outbound and `500 MiB` voice defaults and 5-minute transfer timeouts) on custom/local Bot API servers.
  - Extended `src/telegram.mjs` (`createTelegramClient`, `createTelegramClientFromConfig`) with `logOut()`, `close()`, streaming `downloadFileToPath` (supporting `--local` direct disk copy with fail-closed secret/root checks and HTTP Web-stream downloads with live byte-cap abort), zero-copy `file://` URI uploads in `--local` mode (with automatic multipart fallback), and Node.js 20+ `fs.openAsBlob` streaming multipart uploads without full-file RAM buffering.
  - Added streaming video/document/voice staging (`prepareVideoStagingTarget`, `prepareDocumentStagingTarget`, `classifyDocumentTypeFromFile` 4 KB sampler, `audioFilePath` local STT support) wired into `src/acp-daemon.mjs`, `src/daemon.mjs`, `src/hook.mjs`, and `bin/tgsync.mjs`.
  - Added `src/local-bot-api.mjs` and CLI `node bin/tgsync.mjs local-api [status|logout|generate-compose|generate-service]` generating loopback-only (`127.0.0.1:8081`) templates with zero hardcoded secrets, plus Telegram `/status` and CLI `npm run status` API mode visibility.
  - Added comprehensive unit & integration tests (`test/local-bot-api.test.mjs`) (`83/83` tests passing).

## [2.7.0] — 2026-12-16

### Added
- **Outbound Files, Images, Audio & Video Delivery (`REQ-ACP-014`, `#26`):**
  - Extended `createTelegramClient` (`src/telegram.mjs`) with zero-dependency Node.js 20+ `multipart/form-data` (`FormData`/`Blob`) upload methods: `sendDocument`, `sendPhoto`, `sendVideo`, and `sendAudio` supporting topic routing (`message_thread_id`), HTML captions with plain-text fallback on entity parse errors, `429` retry backoff, and Telegram's `50 MiB` (`10 MiB` photo) upload cap.
  - Added `src/outbound.mjs` implementing structured outbound directive extraction (`[tgsync:send-file /abs/path caption="..." as=document]`, `[tgsync:send-photo|video|audio|document ...]`, and ```` ```tgsync:send-file ```` fenced blocks — cleanly ignored inside normal code blocks and inline backticks, and stripped prior to HTML rendering), optimal Telegram method selection (`sendVideo` for `.mp4`/`.mov`/`.webm`/`.m4v`, `sendPhoto` for standard images `<= 10 MiB` with automatic `sendDocument` fallback on `PHOTO_INVALID_DIMENSIONS` or `> 10 MiB`, `sendAudio` for audio, and `sendDocument` fallback/uncompressed mode).
  - Enforced fail-closed security guardrails reusing `src/policy.mjs` (`resolveCanonical`, `getAllowedRoots`, `isProtectedTgSyncSecret`, `matchesSensitiveFile`): strictly blocks `.env*`, private keys (`.pem`, `.key`, `id_rsa`, `id_ed25519`), `.git/config`, `hooks.json`, `~/.gemini/antigravity-cli/settings.json`, OAuth tokens, TgSync `.state/` & `config.local.json`, symlink escapes, and any path resolving outside active workspace, `/tmp`, and Antigravity artifact brain directories.
  - Wired automatic outbound delivery into `src/acp-daemon.mjs` turn completion, added authorized CLI helper `node bin/tgsync.mjs send-file <path> [--caption ...] [--as ...]`, added `TGSYNC_OUTBOUND_*` configuration (`src/config.mjs`, `config.default.json`, `.env.example`), and surfaced outbound status in Telegram `/status`, `/help`, and CLI `npm run status`.
  - Added unit & integration tests (`test/outbound.test.mjs`, `test/acp-daemon.test.mjs`) (`77/77` tests passing).

## [2.6.0] — 2026-12-16

### Added
- **Inbound PDF & Arbitrary Document Ingestion (`REQ-ACP-013`, `#25`):**
  - Added `src/document.mjs` handling Telegram `msg.document` attachments not already handled by `video.mjs` / `voice.mjs` — including PDFs (`application/pdf`), uncompressed image documents (`image/*`), text/source code/config/logs/CSV/JSON/YAML/Markdown, and binary/Office/archive files alongside optional `caption`.
  - Implemented MIME/extension normalization and multimodal (`pdf`, `image`, `audio`) vs. `text` (including UTF-8 buffer heuristic & `Dockerfile`/`Makefile` detection) vs. `binary` classification.
  - Added configurable guardrails (`src/config.mjs`, `config.default.json`, `.env.example`): `TGSYNC_DOCUMENT_ENABLED`, `TGSYNC_DOCUMENT_MAX_BYTES` (default 20 MiB Telegram Bot API cap), fail-closed executable extension/MIME blocklist (`TGSYNC_DOCUMENT_BLOCKED_EXTENSIONS`), and optional strict extension allowlist (`TGSYNC_DOCUMENT_ALLOWED_EXTENSIONS`).
  - Stages downloaded documents into ephemeral private `/tmp/tgsync-media-*` directories (`0o700`/`0o600`), auto-approves read-only `read_file` strictly for the exact canonical staged path in the active turn (preserving all Zone C and non-staged path guardrails), and automatically deletes staged temp directories on turn finish, cancellation, error, or daemon shutdown (`src/acp-daemon.mjs`).
  - Surfaced active document settings in Telegram `/status`, `/help`, and CLI `npm run status` (`bin/tgsync.mjs`).
  - Added unit tests (`test/document.test.mjs`) and end-to-end controller integration tests (`test/acp-daemon.test.mjs`) (`70/70` tests passing).

## [2.5.0] — 2026-12-16

### Added
- **Telegram Video & Video-Note File Processing (`REQ-ACP-012`, `#23`):**
  - Added `src/video.mjs` extracting and validating Telegram `video`, `video_note` (round videos), `animation` (GIF/MP4), and `document` attachments carrying `video/*` MIME types or standard video extensions (`.mp4`, `.mov`, `.webm`, `.mkv`, `.m4v`, `.avi`) alongside optional `caption`.
  - Added configurable size (`TGSYNC_VIDEO_MAX_BYTES`, default 20 MiB Telegram Bot API cap) and duration (`TGSYNC_VIDEO_MAX_DURATION_SECONDS`, default 300s) guardrails (`src/config.mjs`, `config.default.json`, `.env.example`).
  - Stages downloaded videos into ephemeral private `/tmp/tgsync-media-*` directories (`0o700`/`0o600`), instructs Antigravity to inspect them via its native multimodal `read_file` video reader (with spoken-audio transcript echo when enabled), auto-approves read-only `read_file` strictly for the exact canonical staged path in that active session, and deletes the staged directory automatically on turn finish/cancel/error (`src/acp-daemon.mjs`).
  - Surfaced active video status in Telegram `/status`, `/help`, and CLI `npm run status` (`bin/tgsync.mjs`).
  - Added unit tests (`test/video.test.mjs`) and end-to-end integration tests (`test/acp-daemon.test.mjs`) (`64/64` tests passing).

## [2.4.0] — 2026-12-16

### Added
- **Hybrid Telegram Voice Notes & Local STT Adapter (`REQ-ACP-011`, `#18`):**
  - Added `src/voice.mjs` supporting Telegram `voice` (`.ogg`/Opus) and `audio` attachments (with optional `caption`), MIME normalization, strict sender auth, configurable size (`voice.maxBytes`, default 20 MiB) & duration (`voice.maxDurationSeconds`, default 600s) guardrails, and zero persistent audio retention on disk.
  - Implemented hybrid execution mode (`voice.provider`: `auto` default | `acp` | `stt`/`whisper`):
    - **Native ACP Multimodal Audio (`acp` / default `auto`):** Zero external dependencies via `agy acp` (`promptCapabilities.audio: true`) with configurable `voice.echoTranscript` (default `true`) instructing the agent to prefix replies with a concise verbatim transcript in the speaker's language.
    - **Optional Local STT / Whisper CLI (`stt` / `TGSYNC_VOICE_STT_COMMAND`):** Safely tokenizes arguments without shell interpolation, supports `{input}`, `{output_dir}`, `{lang}` placeholders plus both stdout and `.txt` Whisper outputs, immediately posts a `🎙️ Transcript` echo to Telegram, and routes the text through the full pipeline (all models, `ask_question` answers, and permission-card feedback replies).
  - Added per-topic Telegram `/voice` command & inline keyboard controls (provider switcher + transcript-echo toggle persisted in `.state/acp_sessions.json`), registered `/voice` in `setMyCommands`, and surfaced live voice status in Telegram `/status`, `/help`, and CLI `npm run status`.
  - Added unit tests (`test/voice.test.mjs`) and end-to-end controller integration tests (`test/acp-daemon.test.mjs`) (`59/59` tests passing).

## [2.3.0] — 2026-12-15

### Added
- **3-Zone Autonomy Command Policy, `/autonomy` Control & `auto` Mode Support (`REQ-ACP-010`, `#20`):**
  - Added `'auto'` to `VALID_ACP_MODES` (`src/config.mjs`, `.env.example`, `/mode`) so `agy acp` sessions can select `auto` execution mode when available.
  - Added fail-closed `evaluateThreeZoneCommandEligibility` and `evaluateThreeZoneReadEligibility` evaluators (`src/policy.mjs`) classifying Zone A/B dev commands (including chained `&&`/`|` commands) and non-sensitive reads while strictly prompting on **Zone C** actions (`sudo`, `rm -rf`/`rm -f`, `git push --force`/`-f`, direct `git push` to `main`/`master`, `gh repo delete`, file deletions, outside-workspace writes, TgSync secrets, and sensitive files including `.env`, keys, `.git/config`, `hooks.json`, and `antigravity-cli/settings.json`).
  - Added configurable `acp.autonomyPolicy` (`prompt` default | `three-zone` via `TGSYNC_ACP_AUTONOMY_POLICY` or `config.local.json`), live Telegram `/autonomy` switcher persisted per topic in `.state/acp_sessions.json`, and an inline **`⚡ Allow Zone A Commands (This Session)`** button (`ap:<reqId>:session_zone_a`) on eligible Zone A command cards.
  - Surfaced active `Autonomy` policy and `⚡ Zone A unlocked` status in `/status`, with clean revocation of temporary session grants on `/mode default`, `/mode plan`, `/autonomy prompt`, `/new`, and `/project`.
  - Added full unit & integration test coverage in `test/acp-daemon.test.mjs`.

## [2.2.0] — 2026-12-05

### Added
- **Once-Per-Session Workspace File Edit Approval (`REQ-ACP-009`, `#21`):**
  - Added an inline **`🔓 Allow All Edits (This Session)`** button (`ap:<reqId>:session_edits`) directly on eligible in-workspace file-edit permission cards in Telegram (`src/telegram.mjs`, `src/acp-daemon.mjs`).
  - Added fail-closed `evaluateSessionEditEligibility` guardrails (`src/policy.mjs`) ensuring shell commands, file deletions (`delete_file`), outside-workspace paths, TgSync secrets, and sensitive files (`.env`, keys, `.git/config`, `hooks.json`) always prompt and never offer or use the session edit grant.
  - Auto-approves subsequent in-workspace file edits silently for the granted `sessionId` (and sweeps any concurrently queued eligible edit cards in that session), persists `editGrantSessionId` in `.state/acp_sessions.json` across daemon restarts (`src/session-store.mjs`), and automatically resets on `/new`, `/project`, or session switches.
  - Displays `(🔓 edits unlocked this session)` in `/status` and supports instant revocation via `/mode default` or `/mode plan`.
  - Added full unit & integration test coverage in `test/acp-daemon.test.mjs` (`49/49` tests passing).

## [2.1.0] — 2026-12-02

### Added
- **Live Antigravity Quotas & Limits Informer (`REQ-ACP-008`, `#19`):**
  - Added `src/limits.mjs` probing live Antigravity quotas via the official ephemeral `agy --settings statusLine` JSON hook inside a temporary PTY (zero modification of user `settings.json`, zero LLM tokens spent, single-flight deduplication, and 30s short-lived caching).
  - Added native Telegram `/limits` command (registered in `setMyCommands` autocomplete) displaying grouped **Gemini Models** (`gemini-weekly`, `gemini-5h`) and **Claude and GPT models** (`3p-weekly`, `3p-5h`) remaining percentages, visual progress bars, reset countdowns, and an inline **🔄 Refresh** button (`ac:limits:refresh`).
  - Added a compact live quota summary line to Telegram `/status`.
  - Added CLI command `npm run limits` (`--json` supported) in `bin/tgsync.mjs`.
  - Added unit tests in `test/limits.test.mjs` and expanded `test/acp-daemon.test.mjs` (`47/47` passing).

## [2.0.0] — 2026-12-01

### Breaking / Major Architecture
- **ACP-First Telegram-Only Engine (`REQ-ACP-001..007`):**
  - Replaced the split-brain lifecycle-hook + stateless `ConversationService` flow with a native **Agent Client Protocol (`agy acp`)** host daemon (`src/acp-client.mjs`, `src/acp-daemon.mjs`, `src/session-store.mjs`).
  - **100% Telegram-Only Permissions:** Routes all `session/request_permission` requests to Telegram inline keyboards with unlimited wait time and reply-to-card feedback guidance.
  - **Interactive Next-Action Options (`ask_question`):** Renders clickable Telegram inline pickers (single-select, multi-select checkboxes + Submit, multi-question stepping, and free-text answers) submitting directly into the same active `sessionId`.
  - **True Multi-Turn Continuity:** Persists per-chat/topic `sessionId` & workspace bindings in `.state/acp_sessions.json` with automatic `session/resume` across daemon restarts.
  - **Signal-First Streaming UX:** Full Markdown-to-Telegram HTML agent replies paired with a single live-edited `⏳ Working…` compact status line (switchable via `/verbose` between `compact`, `quiet`, and `verbose`).
  - **Full Zero-SSH Controls & Photos:** Added `/status`, `/project`, `/sessions`, `/new`, `/cancel`, `/model`, `/mode`, `/effort`, `/verbose`, `/help`, Telegram `setMyCommands` autocomplete, native Antigravity slash-command passthrough, and photo prompt uploads.
  - **Reboot-Safe Service Installer:** Added `src/service.mjs` (`npm run install-service` / `uninstall-service`) for Linux `systemd --user`.
  - **Zero Split-Brain Guard (`REQ-SEC-003`):** Added `TGSYNC_ACP_MANAGED=1` immediate no-op guard in `src/hook.mjs` and fixed `.gemini/antigravity-cli` path rules in `src/policy.mjs`.

## [1.1.1] — 2026-11-30

### Fixed
- **Antigravity LS Runtime Capture (`REQ-TWOWAY-003`):**
  - Added `npm run capture-runtime` (`bin/tgsync.mjs`) and automatic environment capture on `npm run daemon` startup so `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, and `ANTIGRAVITY_PROJECT_ID` are persisted from agent shell environments (since Antigravity hook subprocesses do not receive LS credentials).
  - Added `workspaceProjects` and `defaultProjectId` backfilling/inheritance in `src/runtime.mjs` so hook-recorded chat/topic mappings automatically inherit captured `projectId` values.
  - Added live two-way daemon PID tracking (`.state/daemon.pid`) and Antigravity LS reachability verification in `npm run status`.

## [1.1.0] — 2026-11-30

### Added
- **Two-Way Telegram Daemon (`#17`, `REQ-TWOWAY-001`):**
  - Cooperative Telegram listener (`npm run daemon`, `src/daemon.mjs`) sharing `.state/poller.lock` with `PreToolUse` confirmation hooks and dispatching `processUpdates` before routing unhandled Topic messages.
  - Runtime context registry (`src/runtime.mjs`) capturing `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, and workspace `projectId` per `(chatId, messageThreadId)` into `.state/runtime.json`.
  - Loopback-validated Connect HTTP+JSON client (`src/antigravity.mjs`) for Antigravity `ConversationService` (`CreateConversation`, `ListConversations`, `GetConversation`).

## [1.0.0] — 2026-11-30

### Added
- **Interactive Telegram Confirmation Bridge (`#1`, `#2`, `#3`, `#4`, `#5`, `#6`, `#7`):**
  - `PreToolUse` policy evaluation (`src/policy.mjs`) gating unsandboxed commands, daemons, destructive shell commands, outside-workspace access, and sensitive files.
  - File-locked single-leader `getUpdates` approval broker (`src/broker.mjs`) with inline **Approve**, **Deny**, **Session Grant**, and **Ask in IDE** buttons plus reply-to-card feedback rejection.
  - Non-destructive global/workspace `hooks.json` installer (`src/installer.mjs`) and CLI (`bin/tgsync.mjs`).
  - Conflict-safe chat auto-detection sharing `.state/poller.lock` and `.state/last_chat_event.json` with `my_chat_member` support and manual Chat ID fallback.
- **Full Conversation Mirroring (`#8`, `#9`, `#10`, `#11`):**
  - 6-hook lifecycle support (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`) in `src/hook.mjs`.
  - Markdown-to-Telegram HTML formatter & balanced code-fence chunker (`src/markdown.mjs`) with `429` retry and plain-text fallback (`src/telegram.mjs`).
  - File-locked transcript cursor (`src/transcript.mjs`) with `transcript_full.jsonl` fallback, `ask_question` + answer mirroring, and `stream.backfillOnAttach: "latest_turn"` first-attach slicing.
- **Per-Project Topic Streams (`#12`, `#13`, `#14`):**
  - Automatic per-project Telegram Topic creation (`createForumTopic`), deleted-topic recovery, and manual `routing.projects` overrides (`src/routing.mjs`).
  - Guided `npm run setup-topics`, `npm run topics`, and `npm run simulate-stream` commands.
- **Project Governance Baseline:**
  - Added `SRS.md`, `ARCHITECTURE.md`, `WBS.md`, `CHANGELOG.md`, GitHub Issue/PR templates, and `.wbs/` token telemetry.
