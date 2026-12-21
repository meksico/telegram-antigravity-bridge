# ADR-001: Telegram Voice Reminder Caller (MTProto Userbot P2P VoIP Sidecar)

- **Status:** Accepted (Planning Baseline — Target Release `v2.19.0`)
- **Date:** 2026-12-19
- **Epic / WBS:** [`#53`](https://github.com/meksico/telegram-antigravity-bridge/issues/53) (`#54`–`#60`, `Σ 15 SP`) · `REQ-CALL-001..004`

---

## 1. Context & Problem Statement

The user wants to send a Telegram voice or text request such as *"Позвони мне через 5 минут, напомни проверить закипевшую воду"* and receive an **actual incoming ringing phone call** (native iOS CallKit / Android call screen) speaking the reminder text aloud.

Two hard platform constraints shape this design:
1. **Telegram Bot API cannot initiate voice or video calls** — outbound VoIP calling is intentionally restricted to Telegram user accounts (MTProto Client API).
2. **PSTN telephony to Ukrainian mobile numbers (`+380`) is expensive on global CPaaS platforms** — Twilio Voice charges `~$0.4098/min` rounded up to full minutes (`~$42.50/mo` at 100 short reminders/month, plus `$20` minimum deposit and number rental).

---

## 2. Options Evaluated (Deep Research Matrix)

Scoring formula: `Net Score = PROS (0–60) + (40 - CONS (0–40))` (max `100`).

| Option | Ecosystem | Cost (Monthly / Per Call) | Native Phone Ring | PROS | CONS | Net Score | Decision |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **1. SIP-to-SIP (`sip.linphone.org` + Linphone / Groundwire)** | Separate SIP App | `$0 / $0` (or `$9.99` one-time Groundwire) | Yes (Flexisip/SIPIS Push + CallKit) | 53 | 10 | **83/100** | Future fallback adapter via `CallTransport` |
| **2. Pushover Emergency (`priority=2`)** | Pushover App | `$0/mo` (`$4.99` one-time) | Repeating siren bypassing Silent/DND | 50 | 11 | **79/100** | Benchmark / optional alarm adapter |
| **3. Dedicated Telegram Userbot (`ntgcalls` / `py-tgcalls` v2)** | **Telegram (same contour)** | **`$0 / $0`** (`$2–5` one-time prepaid eSIM) | **Yes (native Telegram CallKit)** | 52 | 14 | **78/100** | **Selected (stays inside Telegram)** |
| **4. CallMeBot HTTP API** | Telegram | `$0` (Free) or `$15/mo` | Yes (Telegram call) | 42 | 22 | **60/100** | Rejected (privacy leak via 3rd-party URL, free queues) |
| **5. Matrix + Element X (MatrixRTC / LiveKit)** | Element X | `$0` (self-hosted) | Immature for bot CallKit | 28 | 28 | **40/100** | Rejected (heavy infra) |
| **6. Twilio Voice (Inline TwiML)** | PSTN GSM | `$1.15+/mo` + `~$0.41/call` (UA) | Yes (GSM) | 35 | 27 | **48/100** | Rejected (cost prohibitive for `+380` everyday timers) |
| **7. WhatsApp Business Calling API** | WhatsApp | Paid (6s pulses) + template fees | Yes, 7-day opt-in / revoked on 4 misses | 20 | 34 | **26/100** | Rejected (Meta Business bureaucracy & opt-in expiry) |

*Discord, Signal, and Viber were also evaluated and ruled out: Discord bots cannot ring DM calls; Signal blocks unofficial automation without a calling API; Viber restricts outbound voice to commercial Viber Out.*

---

## 3. Architectural Decision

Build an **isolated Python 3.12 Hexagonal sidecar** under `services/voice-caller/` inside `telegram-antigravity-bridge`, supervised by its own `systemd --user` service (`tgsync-caller.service`).

### Key Isolation & Hexagonal Principles
- **Zero Impact on Node.js Bridge:** `tgsync.service` remains strictly zero-dependency Node.js 20+. Native C++/WebRTC dependencies (`ntgcalls` / `py-tgcalls` v2, `edge-tts`) stay encapsulated inside `services/voice-caller/.venv`.
- **Hexagonal Layers (`services/voice-caller/src/tg_voice_caller/`):**
  - `domain/` — `Reminder` entity (`id`, `fire_at_utc`, `text`, `lang`, `status`, `retry_count`), `RateLimitPolicy` (whitelist, cooldown, daily cap, retry, `FloodWait` pause).
  - `ports/` — `ReminderStore`, `TtsSynthesizer`, `CallTransport` (swappable transport so Linphone SIP or Pushover can be plugged in later without touching scheduler logic), `FallbackNotifier`.
  - `adapters/` — `SqliteReminderStore` (WAL mode), `EdgeTtsAdapter` (`ru-RU-SvetlanaNeural` / `uk-UA-PolinaNeural`), `TelegramP2PCallAdapter` (MTProto + `ntgcalls`), `TelegramBotFallbackAdapter` (chat push on call error / `FloodWait`).
  - `cli/` & `daemon/` — `tg-remind add|list|cancel|auth|test-call` and background polling worker (pre-synthesizes TTS 15–30s ahead).
- **Network & Secret Hygiene (`RULE-SEC`):**
  - Any local control socket/HTTP API binds strictly to `127.0.0.1`.
  - `TG_API_ID`, `TG_API_HASH`, `TARGET_USER_ID`, `FALLBACK_BOT_TOKEN`, and the MTProto `.session` file live exclusively under untracked `services/voice-caller/.env` and `.state/` with `chmod 600`/`700`.

### Anti-Spam & Ban Mitigation Invariants
Targeting **15–30 reminders/day strictly to 1 mutual contact** (the owner's personal Telegram account) stays safely within normal human calling patterns when enforced by:
1. **Single-Target Hard Whitelist:** Outbound calls are structurally blocked unless recipient equals configured `TARGET_USER_ID`.
2. **Minimum Cooldown (`120s`):** Concurrent or rapid reminders queue/coalesce instead of burst-dialing.
3. **Daily Cap (`30/day` default, configurable)** and **Max 1 Retry** (after `120s` delay on missed call, ring timeout `35s`).
4. **Strict `FloodWaitError` Compliance:** Immediately suspend calling for `e.seconds + safety_buffer` and route the reminder through `TelegramBotFallbackAdapter` (standard Telegram message) so no reminder is lost.
5. **Single Persisted Session:** No repeated re-logins or cross-country IP hops.

---

## 4. Stage 0 User Runbook: Dedicated eSIM Preparation (Prerequisite for Story `#58`)

Stories **`#55` (Spike, 3 SP)** and **`#56` (Core/Scheduler/TTS/CLI, 5 SP)** require **zero eSIM credentials** and can be implemented first. Before starting Story **`#58` (Live VoIP Caller, 5 SP)**, complete these manual steps:

1. **Acquire a Real Prepaid eSIM / Physical SIM** (any mobile carrier; never use disposable SMS-activator or VoIP numbers). Keep the number alive with a minimal top-up every 6–12 months so the carrier does not recycle it.
2. **Register via Official Telegram Mobile App:** Create the dedicated secondary account ("AI Assistant") on your phone — never register directly through an MTProto script.
3. **Warm Up for 5–7 Days:**
   - Set a normal display name, bio, and profile photo.
   - Save each other's phone numbers so you and the assistant account are **mutual contacts**.
   - Exchange a few natural chat messages and place **2–3 manual voice calls** between your main account and the assistant account.
4. **Generate API Credentials:** Sign in to `https://my.telegram.org` with the new assistant account → *API development tools* → obtain `TG_API_ID` and `TG_API_HASH` (store locally in `services/voice-caller/.env` during `#58`, never commit).

---

## 5. Spike `#55` Verification Findings (`2026-12-21`)

Validated cleanly on the target VPS host (**Ubuntu 24.04.5 LTS `aarch64`**, **Python 3.12.3**) inside an isolated `services/voice-caller/.venv` with **zero additional OS `apt` packages** (no system `ffmpeg` or `ffprobe` needed) and zero impact on Node.js `tgsync.service`.

### Verified Pinned Stack (`services/voice-caller/pyproject.toml`)
| Package | Pinned Version | Role & Verification Notes |
| :--- | :---: | :--- |
| `py-tgcalls` | `3.0.1` | High-level async VoIP controller with built-in 1-on-1 P2P signaling (`Telethon` backend). |
| `ntgcalls` | `3.0.7` | Native C++/WebRTC binding; prebuilt `cp312-manylinux_2_28_aarch64` wheel loads cleanly (`min_layer=92`, WebRTC libs `8.0.0–13.0.0`). |
| `telethon` | `1.46.0` | Actively maintained MTProto userbot client officially supported by `py-tgcalls` (`Pyrogram 2.0.106` is abandoned and incompatible with Python 3.12). |
| `edge-tts` | `7.4.2` | Free Microsoft Neural TTS; live-verified `ru-RU-SvetlanaNeural` and `uk-UA-PolinaNeural` (~3.4–4.5s synthesis latency, pre-synthesized 15–30s ahead). Requires bounded retry (`max_attempts=3`) for occasional transient WS close code `1006` (`ConnectionClosedBeforeAudio`). |
| `av` (PyAV) | `19.1.0` | In-process MP3 → 48kHz mono s16le PCM decoder with prebuilt `cp312-abi3-manylinux_2_28_aarch64` wheel (27.9 MB vs `imageio-ffmpeg`'s 61 MB binary + subprocess cost; 7–21ms decode, bit-for-bit identical to `ffmpeg`). |

### Verified 1-on-1 P2P Call Signaling & Zero-FFmpeg Audio Flow
1. **Why raw `Stream(MediaSource.FILE)` instead of `MediaStream`:** `pytgcalls.types.MediaStream(path)` invokes external `ffprobe` and `ffmpeg` subprocesses (`MediaSource.SHELL`), which fail when system `ffmpeg` is absent. Passing `pytgcalls.types.raw.Stream(microphone=AudioStream(ntgcalls.MediaSource.FILE, pcm_path, AudioParameters(bitrate=48000, channels=1)))` feeds pre-decoded raw PCM directly into `ntgcalls` with zero subprocesses.
2. **PyAV Plane-Alignment Slicing Invariant:** FFmpeg aligns decoded audio plane buffers in memory; reading `bytes(frame.planes[0])[:frame.samples * nb_channels * 2]` eliminates trailing alignment padding (20 KB+ per clip) and guarantees bit-for-bit parity with `ffmpeg` (`0`-byte diff).
3. **P2P Call State Machine (`PyTgCalls` + `Telethon`):**
   - `await calls.play(target_user_id, raw_stream, config=CallConfig(timeout=35))` detects `target_user_id > 0` as a 1-on-1 P2P call.
   - Internally executes: `get_dhc()` → `ntgcalls.create_p2p_call()` → `set_stream_sources(CAPTURE, MediaDescription)` → `init_exchange()` → MTProto `phone.RequestCall` → awaits `UpdatePhoneCall(PhoneCallAccepted)` (raises `TimedOutAnswer` + `discard_call` on 35s ring timeout) → `exchange_keys()` → `phone.ConfirmCall` → `connect_p2p()` → streams pre-built 2× repeated PCM → emits `StreamEnded(StreamEnded.Type.AUDIO)` → `await calls.leave_call(target_user_id)` (`ntgcalls.stop()` + `phone.DiscardCall`).
