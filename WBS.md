# Work Breakdown Structure (WBS) & Delivery Ledger — telegram-antigravity-bridge

<!-- WBS-SUMMARY-CARD:START -->
## 0. Project Executive Summary Card

> **Project:** `telegram-antigravity-bridge` · **Archetype:** `cli-tooling` · **Status:** `ACTIVE` · **Milestone:** `v1.0.0`  
> **Navigation:** [Global Portfolio (`PORTFOLIO.md`)](https://github.com/meksico/agentic-library/blob/main/PORTFOLIO.md) · [SRS Baseline](./SRS.md) · [Telemetry Ledger](./.wbs/telemetry.jsonl) · **Last Synced:** `2026-12-21 10:53 UTC`

| Delivery & Velocity | Value | PM / PO Health Score | Value | Band |
| :--- | :--- | :--- | :---: | :---: |
| **Progress (`SP`)** | `██████████` `97.9%` (`93 / 95 SP` · `22/23` stories) | **Value Delivery Ratio (`VDR`)** | `71.3%` | `GREEN` |
| **Active Speed** | `1.2 min/SP` (`48.52 SP/hr`) | **Governance Overhead Tax (`OHT`)** | `14.8%` | `GREEN` |
| **Unit Economics** | Pure `~$0.28/SP` · Loaded TCO `~$0.28/SP` | **Rework Ratio (`RWR`)** | `13.9%` | `GREEN` |
| **Total Spend (TCO)** | `36.06M` tok (`1.03M/34.58M/450k`) · `~$16.51` · Cache `97.1%` | **Cost Perf. Index (`CPI`)** | `1.00` | `GREEN` |
| **Remaining Forecast** | ~0.0h · ~$0.57 | **Calibration Source** | `Local (13 stories)` | `AMBER` |

| Cost Decomposition Bucket | Absolute Tokens | API-Eq. USD | Share (`%`) | Distribution | Band |
| :--- | :---: | :---: | :---: | :--- | :---: |
| **1. Planning & Discovery** *(SRS, arch, reading, plans)* | `12.95M` | `~$5.13` | `31.1%` | `███░░░░░░░` | `AMBER` |
| **2. Delivery & Coding** *(production code, UI, first-pass tests)* | `11.16M` | `~$6.63` | `40.2%` | `████░░░░░░` | `GREEN` |
| **3. Verification & Rework** *(QA runs, test-fix loops, bugs)* | `6.25M` | `~$2.30` | `13.9%` | `█▌░░░░░░░░` | `GREEN` |
| **4. Governance & Ops** *(global rules, WBS/GitHub sync, git)* | `5.70M` | `~$2.45` | `14.8%` | `█▌░░░░░░░░` | `GREEN` |
| **Total Project TCO (`Direct + Overhead`)** | **`36.06M`** | **`~$16.51`** | `100.0%` | `██████████` | **`AMBER`** |
<!-- WBS-SUMMARY-CARD:END -->

---

## 1. Executive Status Board

- **Active Target:** `v2.20.0` Telegram Voice Reminder Caller — Isolated Python MTProto P2P VoIP Sidecar (`REQ-CALL-001..004`, Epic `#53`, `Σ 15 SP`) · *Shipped baseline: `v2.19.0` + `tg-voice-caller v0.3.0` (`128/128` Node tests, `40/40` Python sidecar tests passing)*
- **Next Up (Queued):** [`#60`](https://github.com/meksico/telegram-antigravity-bridge/issues/60) (`2 SP`, `READY`) — `Agent Skill & Telegram /remind Command Integration for Voice-Scheduled Calls` (`REQ-CALL-004`) · *Live phone `tg-remind test-call` from `#58` ready whenever Stage 0 eSIM credentials are placed in `services/voice-caller/.env`*
- **Last Completed:** Story `#58` (`5 SP`) — `TelegramP2PCallAdapter` (MTProto + `ntgcalls`), `tg-remind auth`, `VoiceCallerDaemon` + TTS pre-synthesis, `tg-remind test-call` & `tgsync-caller.service` (`REQ-CALL-003`)
- **GitHub Project Board:** [telegram-antigravity-bridge Delivery Board (#8)](https://github.com/users/meksico/projects/8)
- **Canonical Specification:** [SRS.md](SRS.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [ADR-001](docs/adr/ADR-001-telegram-voice-reminder-caller.md)

---

## 2. Release & Epic Summary

| Epic | Scope | Milestone | Total SP | Done SP | Status |
| :--- | :--- | :---: | :---: | :---: | :---: |
| [`#1`](https://github.com/meksico/telegram-antigravity-bridge/issues/1) Interactive Telegram Confirmation Bridge | `REQ-CONF-001..005`, `REQ-SEC-001..003` | `v1.0.0` | `Σ 16` | `16` | `DONE` |
| [`#8`](https://github.com/meksico/telegram-antigravity-bridge/issues/8) Live Conversation Mirroring & Multi-Project Topic Streams | `REQ-STREAM-001..006`, `REQ-ROUTING-001..004`, `REQ-SETUP-001..002` | `v1.0.0` | `Σ 16` | `16` | `DONE` |
| [`#15`](https://github.com/meksico/telegram-antigravity-bridge/issues/15) Two-Way Telegram Control & Production Hardening | `REQ-TWOWAY-001..002`, `REQ-ACP-011..017` | `v2.10.0` | `Σ 38` | `38` | `DONE` |
| [`#53`](https://github.com/meksico/telegram-antigravity-bridge/issues/53) Telegram Voice Reminder Caller (Userbot P2P VoIP, Scheduler & TTS) | `REQ-CALL-001..004` | `v2.20.0` | `Σ 15` | `13` | `IN PROGRESS` |
| **Total** | **4 Epics · 8 Features · 20 Stories** | — | **85 SP** | **83 SP** | **97.6%** |

---

## 3. Master WBS Hierarchy Table

| Issue | Item Title & Scope | Level | Priority | SP | Status | Actual Spend | Milestone |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| [`#1`](https://github.com/meksico/telegram-antigravity-bridge/issues/1) | **[EPIC] Interactive Telegram Confirmation Bridge** (`REQ-CONF-*`, `REQ-SEC-*`) | Epic | P0 - Critical | Σ 16 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#2`](https://github.com/meksico/telegram-antigravity-bridge/issues/2) | **[FEAT] PreToolUse Policy Engine & Hook Dispatcher** (Parent: `#1`) | Feature | P0 - Critical | Σ 8 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#3`](https://github.com/meksico/telegram-antigravity-bridge/issues/3) | Policy evaluation for unsandboxed, risky, and outside-workspace actions (`REQ-CONF-001`, `REQ-SEC-001`, `REQ-SEC-003`) | Story | P0 - Critical | 5 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#4`](https://github.com/meksico/telegram-antigravity-bridge/issues/4) | Strict protojson hook dispatcher & global/workspace installer (`REQ-CONF-002`) | Story | P0 - Critical | 3 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#5`](https://github.com/meksico/telegram-antigravity-bridge/issues/5) | **[FEAT] Parallel-Safe Telegram Approval Broker** (Parent: `#1`) | Feature | P0 - Critical | Σ 8 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#6`](https://github.com/meksico/telegram-antigravity-bridge/issues/6) | File-locked single-leader getUpdates broker with inline Approve/Deny/Session grants (`REQ-CONF-003`, `REQ-CONF-004`, `REQ-SEC-002`) | Story | P0 - Critical | 5 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#7`](https://github.com/meksico/telegram-antigravity-bridge/issues/7) | Reply-to-card feedback rejection & conflict-safe chat auto-detection (`REQ-CONF-005`, `REQ-SETUP-002`) | Story | P0 - Critical | 3 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#8`](https://github.com/meksico/telegram-antigravity-bridge/issues/8) | **[EPIC] Live Conversation Mirroring & Multi-Project Topic Streams** (`REQ-STREAM-*`, `REQ-ROUTING-*`) | Epic | P0 - Critical | Σ 16 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#9`](https://github.com/meksico/telegram-antigravity-bridge/issues/9) | **[FEAT] Full 6-Hook Lifecycle Transcript Mirroring** (Parent: `#8`) | Feature | P0 - Critical | Σ 8 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#10`](https://github.com/meksico/telegram-antigravity-bridge/issues/10) | Markdown-to-Telegram HTML formatter & balanced code-fence chunker (`REQ-STREAM-002`, `REQ-STREAM-003`) | Story | P0 - Critical | 3 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#11`](https://github.com/meksico/telegram-antigravity-bridge/issues/11) | Concurrency-safe transcript cursor, full-log fallback & first-attach slicing (`REQ-STREAM-001`, `REQ-STREAM-004..006`) | Story | P0 - Critical | 5 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#12`](https://github.com/meksico/telegram-antigravity-bridge/issues/12) | **[FEAT] Per-Project Telegram Topic Routing** (Parent: `#8`) | Feature | P0 - Critical | Σ 8 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#13`](https://github.com/meksico/telegram-antigravity-bridge/issues/13) | Auto-topic creation, recovery & manual project routing overrides (`REQ-ROUTING-001..004`) | Story | P0 - Critical | 5 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#14`](https://github.com/meksico/telegram-antigravity-bridge/issues/14) | Interactive Forum Group / Threaded DM setup wizard & stream simulator (`REQ-SETUP-001`, `REQ-SETUP-002`) | Story | P0 - Critical | 3 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#15`](https://github.com/meksico/telegram-antigravity-bridge/issues/15) | **[EPIC] Two-Way Telegram Control & Production Hardening** (`REQ-TWOWAY-*`, `REQ-ACP-011..017`) | Epic | P1 - High | Σ 38 | DONE | — | v2.10.0 |
| [`#16`](https://github.com/meksico/telegram-antigravity-bridge/issues/16) | **[FEAT] Two-Way Prompt Injection from Telegram Topics** (Parent: `#15`) | Feature | P1 - High | Σ 38 | DONE | — | v2.10.0 |
| [`#17`](https://github.com/meksico/telegram-antigravity-bridge/issues/17) | Local Telegram daemon routing topic replies to Antigravity ConversationService (`REQ-TWOWAY-001`) | Story | P1 - High | 5 | DONE | — | v1.1.0 |
| [`#18`](https://github.com/meksico/telegram-antigravity-bridge/issues/18) | Hybrid voice-note transcription/ACP audio & slash commands (`/status`, `/cancel`, `/new`, `/voice`) in Telegram (`REQ-ACP-006`, `REQ-ACP-011`) | Story | P2 - Medium | 5 | DONE | `1.70M (83k/1.57M/40k) · ~$0.99` | v2.4.0 |
| [`#20`](https://github.com/meksico/telegram-antigravity-bridge/issues/20) | 3-Zone Autonomy Policy, `/autonomy` Control & `auto` Mode Support (`REQ-ACP-010`) | Story | P1 - High | 3 | DONE | — | v2.3.0 |
| [`#23`](https://github.com/meksico/telegram-antigravity-bridge/issues/23) | Telegram video, `video_note`, `animation` & video document ingestion for Antigravity processing (`REQ-ACP-012`) | Story | P1 - High | 5 | DONE | `1.26M (30k/1.21M/19k) · ~$0.60` | v2.5.0 |
| [`#25`](https://github.com/meksico/telegram-antigravity-bridge/issues/25) | Inbound PDF & arbitrary document ingestion from Telegram to Antigravity (`REQ-ACP-013`) | Story | P1 - High | 5 | DONE | `1.48M (78k/1.37M/29k) · ~$0.81 ~est` | v2.6.0 |
| [`#26`](https://github.com/meksico/telegram-antigravity-bridge/issues/26) | Outbound files, images & video delivery from Antigravity back to Telegram (`REQ-ACP-014`) | Story | P1 - High | 5 | DONE | `2.65M (139k/2.46M/49k) · ~$1.43 ~est` | v2.7.0 |
| [`#30`](https://github.com/meksico/telegram-antigravity-bridge/issues/30) | Local Telegram Bot API Server support (up to 2 GiB files, streaming & `--local` mode) (`REQ-ACP-015`) | Story | P1 - High | 5 | DONE | `6.68M (128k/6.49M/64k) · ~$2.81 ~est` | v2.8.0 |
| [`#32`](https://github.com/meksico/telegram-antigravity-bridge/issues/32) | Global Multi-Messenger Workspace & Channel Registry Adapter & Opt-In Git Sync (`REQ-ACP-016`) | Story | P1 - High | 5 | DONE | `2.16M (59k/2.08M/25k) · ~$0.96 ~est` | v2.9.0 |
| [`#34`](https://github.com/meksico/telegram-antigravity-bridge/issues/34) | Unified Local Bot API lifecycle CLI, startup readiness wait & auto-cache pruning (`REQ-ACP-017`) | Story | P1 - High | 3 | DONE | `5.57M (58k/5.49M/23k) · ~$2.01 ~est` | v2.10.0 |
| [`#51`](https://github.com/meksico/telegram-antigravity-bridge/issues/51) | Smart Hybrid Markdown (`.md`) File Delivery & `/md` Control (`REQ-ACP-024`) | Story | P1 - High | 5 | DONE | `4.10M (112k/3.96M/34k) · ~$1.71 ~est` | v2.18.0 |
| [`#62`](https://github.com/meksico/telegram-antigravity-bridge/issues/62) | Cross-Project Tier-1 Edit Scope (`acp.editScope: "projects-root"` & `permanentAllowedPaths`, `REQ-ACP-025`) | Story | P1 - High | 2 | DONE | `2.23M (66k/2.15M/20k) · ~$0.95 ~est` | v2.19.0 |
| [`#53`](https://github.com/meksico/telegram-antigravity-bridge/issues/53) | **[EPIC] Telegram Voice Reminder Caller (Userbot P2P VoIP, Scheduler & TTS)** (`REQ-CALL-001..004`) | Epic | P1 - High | Σ 15 | IN PROGRESS | — | v2.20.0 |
| [`#54`](https://github.com/meksico/telegram-antigravity-bridge/issues/54) | **[FEAT] Voice Reminder Core, SQLite Scheduler, Anti-Spam Policy & TTS** (Parent: `#53`) | Feature | P1 - High | Σ 8 | DONE | — | v2.20.0 |
| [`#55`](https://github.com/meksico/telegram-antigravity-bridge/issues/55) | **[SPIKE]** Verify Telegram 1-on-1 P2P VoIP (`ntgcalls` / `py-tgcalls` v3 + `telethon`) & `edge-tts` + PyAV on Python 3.12 (`REQ-CALL-001`, `REQ-CALL-003`) | Story | P1 - High | 3 | DONE | `1.41M (74k/1.32M/24k) · ~$0.74 ~est` | v2.20.0 |
| [`#56`](https://github.com/meksico/telegram-antigravity-bridge/issues/56) | Hexagonal Reminder Core, SQLite Scheduler, Anti-Spam Limiter, `EdgeTTS`, Fallback & CLI (`REQ-CALL-001`, `REQ-CALL-002`) | Story | P1 - High | 5 | DONE | `1.09M (80k/959k/49k) · ~$0.89 ~est` | v2.20.0 |
| [`#57`](https://github.com/meksico/telegram-antigravity-bridge/issues/57) | **[FEAT] Live Telegram Userbot P2P Caller & `systemd` Daemon** (Parent: `#53`) | Feature | P1 - High | Σ 5 | DONE | — | v2.20.0 |
| [`#58`](https://github.com/meksico/telegram-antigravity-bridge/issues/58) | `TelegramP2PCallAdapter` (MTProto + `ntgcalls`), eSIM Session Login, Retry & `tgsync-caller.service` (`REQ-CALL-003`) *(live `test-call` ready for Stage 0 eSIM)* | Story | P1 - High | 5 | DONE | `1.42M (82k/1.29M/51k) · ~$1.02 ~est` | v2.20.0 |
| [`#59`](https://github.com/meksico/telegram-antigravity-bridge/issues/59) | **[FEAT] Telegram & Antigravity Voice Reminder UX Integration** (Parent: `#53`) | Feature | P2 - Medium | Σ 2 | READY | — | v2.20.0 |
| [`#60`](https://github.com/meksico/telegram-antigravity-bridge/issues/60) | Agent Skill & Telegram `/remind` Command Integration for Voice-Scheduled Calls (`REQ-CALL-004`) — **Next Up** | Story | P2 - Medium | 2 | READY | — | v2.20.0 |
