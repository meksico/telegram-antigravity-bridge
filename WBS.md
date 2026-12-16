# Work Breakdown Structure (WBS) & Delivery Ledger — TgSync

<!-- WBS-SUMMARY-CARD:START -->
## 0. Project Executive Summary Card

> **Project:** `TgSync` · **Archetype:** `cli-tooling` · **Status:** `ACTIVE` · **Milestone:** `v1.0.0`  
> **Navigation:** [Global Portfolio (`PORTFOLIO.md`)](https://github.com/meksico/agentic-library/blob/main/PORTFOLIO.md) · [SRS Baseline](./SRS.md) · [Telemetry Ledger](./.wbs/telemetry.jsonl) · **Last Synced:** `2026-12-16 21:15 UTC`

| Delivery & Velocity | Value | PM / PO Health Score | Value | Band |
| :--- | :--- | :--- | :---: | :---: |
| **Progress (`SP`)** | `██████████` `100.0%` (`65 / 65 SP` · `15/15` stories) | **Value Delivery Ratio (`VDR`)** | `74.2%` | `GREEN` |
| **Active Speed** | `1.0 min/SP` (`58.47 SP/hr`) | **Governance Overhead Tax (`OHT`)** | `14.2%` | `GREEN` |
| **Unit Economics** | Pure `~$0.27/SP` · Loaded TCO `~$0.27/SP` | **Rework Ratio (`RWR`)** | `11.6%` | `GREEN` |
| **Total Spend (TCO)** | `18.06M` tok (`500k/17.34M/224k`) · `~$8.24` · Cache `97.2%` | **Cost Perf. Index (`CPI`)** | `1.00` | `GREEN` |
| **Remaining Forecast** | Completed | **Calibration Source** | `Completed` | `AMBER` |

| Cost Decomposition Bucket | Absolute Tokens | API-Eq. USD | Share (`%`) | Distribution | Band |
| :--- | :---: | :---: | :---: | :--- | :---: |
| **1. Planning & Discovery** *(SRS, arch, reading, plans)* | `6.58M` | `~$2.72` | `33.0%` | `███▌░░░░░░` | `AMBER` |
| **2. Delivery & Coding** *(production code, UI, first-pass tests)* | `6.03M` | `~$3.39` | `41.2%` | `████░░░░░░` | `GREEN` |
| **3. Verification & Rework** *(QA runs, test-fix loops, bugs)* | `2.63M` | `~$0.95` | `11.6%` | `█░░░░░░░░░` | `GREEN` |
| **4. Governance & Ops** *(global rules, WBS/GitHub sync, git)* | `2.81M` | `~$1.17` | `14.2%` | `█▌░░░░░░░░` | `GREEN` |
| **Total Project TCO (`Direct + Overhead`)** | **`18.06M`** | **`~$8.24`** | `100.0%` | `██████████` | **`AMBER`** |
<!-- WBS-SUMMARY-CARD:END -->

---

## 1. Executive Status Board

- **Active Target:** `v2.8.0` ACP-First Telegram-Only Engine + Two-Way Media & Local Bot API Support (`REQ-ACP-001..015`) — **Verified (`83/83` tests passing)**
- **Next Up (Queued):** None — Epic `#15` (`v2.8.0`) complete (`100%` of planned stories shipped)
- **Last Completed:** `v2.8.0` Story `#30` (`5 SP`) — Local Telegram Bot API Server support (`REQ-ACP-015`) unlocking up to `2000 MiB` outbound / `4000 MiB` inbound files via fail-closed `TELEGRAM_API_BASE` validation, `--local` zero-copy file downloads & `file://` uploads (with streaming `fs.openAsBlob` multipart fallback), HTTP stream downloads with live byte-cap abort, streaming staging (`src/video.mjs`, `src/document.mjs`, `src/voice.mjs`), CLI `local-api [status|logout|generate-compose|generate-service]`, and `/status` + CLI diagnostics
- **GitHub Project Board:** [TgSync Delivery Board (#8)](https://github.com/users/meksico/projects/8)
- **Canonical Specification:** [SRS.md](SRS.md) · [ARCHITECTURE.md](ARCHITECTURE.md)

---

## 2. Release & Epic Summary

| Epic | Scope | Milestone | Total SP | Done SP | Status |
| :--- | :--- | :---: | :---: | :---: | :---: |
| [`#1`](https://github.com/meksico/TgSync/issues/1) Interactive Telegram Confirmation Bridge | `REQ-CONF-001..005`, `REQ-SEC-001..003` | `v1.0.0` | `Σ 16` | `16` | `DONE` |
| [`#8`](https://github.com/meksico/TgSync/issues/8) Live Conversation Mirroring & Multi-Project Topic Streams | `REQ-STREAM-001..006`, `REQ-ROUTING-001..004`, `REQ-SETUP-001..002` | `v1.0.0` | `Σ 16` | `16` | `DONE` |
| [`#15`](https://github.com/meksico/TgSync/issues/15) Two-Way Telegram Control & Production Hardening | `REQ-TWOWAY-001..002`, `REQ-ACP-011..015` | `v2.8.0` | `Σ 30` | `30` | `DONE` |
| **Total** | **3 Epics · 5 Features · 14 Stories** | — | **62 SP** | **62 SP** | **100.0%** |

---

## 3. Master WBS Hierarchy Table

| Issue | Item Title & Scope | Level | Priority | SP | Status | Actual Spend | Milestone |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| [`#1`](https://github.com/meksico/TgSync/issues/1) | **[EPIC] Interactive Telegram Confirmation Bridge** (`REQ-CONF-*`, `REQ-SEC-*`) | Epic | P0 - Critical | Σ 16 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#2`](https://github.com/meksico/TgSync/issues/2) | **[FEAT] PreToolUse Policy Engine & Hook Dispatcher** (Parent: `#1`) | Feature | P0 - Critical | Σ 8 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#3`](https://github.com/meksico/TgSync/issues/3) | Policy evaluation for unsandboxed, risky, and outside-workspace actions (`REQ-CONF-001`, `REQ-SEC-001`, `REQ-SEC-003`) | Story | P0 - Critical | 5 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#4`](https://github.com/meksico/TgSync/issues/4) | Strict protojson hook dispatcher & global/workspace installer (`REQ-CONF-002`) | Story | P0 - Critical | 3 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#5`](https://github.com/meksico/TgSync/issues/5) | **[FEAT] Parallel-Safe Telegram Approval Broker** (Parent: `#1`) | Feature | P0 - Critical | Σ 8 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#6`](https://github.com/meksico/TgSync/issues/6) | File-locked single-leader getUpdates broker with inline Approve/Deny/Session grants (`REQ-CONF-003`, `REQ-CONF-004`, `REQ-SEC-002`) | Story | P0 - Critical | 5 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#7`](https://github.com/meksico/TgSync/issues/7) | Reply-to-card feedback rejection & conflict-safe chat auto-detection (`REQ-CONF-005`, `REQ-SETUP-002`) | Story | P0 - Critical | 3 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#8`](https://github.com/meksico/TgSync/issues/8) | **[EPIC] Live Conversation Mirroring & Multi-Project Topic Streams** (`REQ-STREAM-*`, `REQ-ROUTING-*`) | Epic | P0 - Critical | Σ 16 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#9`](https://github.com/meksico/TgSync/issues/9) | **[FEAT] Full 6-Hook Lifecycle Transcript Mirroring** (Parent: `#8`) | Feature | P0 - Critical | Σ 8 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#10`](https://github.com/meksico/TgSync/issues/10) | Markdown-to-Telegram HTML formatter & balanced code-fence chunker (`REQ-STREAM-002`, `REQ-STREAM-003`) | Story | P0 - Critical | 3 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#11`](https://github.com/meksico/TgSync/issues/11) | Concurrency-safe transcript cursor, full-log fallback & first-attach slicing (`REQ-STREAM-001`, `REQ-STREAM-004..006`) | Story | P0 - Critical | 5 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#12`](https://github.com/meksico/TgSync/issues/12) | **[FEAT] Per-Project Telegram Topic Routing** (Parent: `#8`) | Feature | P0 - Critical | Σ 8 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#13`](https://github.com/meksico/TgSync/issues/13) | Auto-topic creation, recovery & manual project routing overrides (`REQ-ROUTING-001..004`) | Story | P0 - Critical | 5 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#14`](https://github.com/meksico/TgSync/issues/14) | Interactive Forum Group / Threaded DM setup wizard & stream simulator (`REQ-SETUP-001`, `REQ-SETUP-002`) | Story | P0 - Critical | 3 | DONE | N/A (pre-telemetry) | v1.0.0 |
| [`#15`](https://github.com/meksico/TgSync/issues/15) | **[EPIC] Two-Way Telegram Control & Production Hardening** (`REQ-TWOWAY-*`, `REQ-ACP-011..015`) | Epic | P1 - High | Σ 30 | DONE | — | v2.8.0 |
| [`#16`](https://github.com/meksico/TgSync/issues/16) | **[FEAT] Two-Way Prompt Injection from Telegram Topics** (Parent: `#15`) | Feature | P1 - High | Σ 30 | DONE | — | v2.8.0 |
| [`#17`](https://github.com/meksico/TgSync/issues/17) | Local Telegram daemon routing topic replies to Antigravity ConversationService (`REQ-TWOWAY-001`) | Story | P1 - High | 5 | DONE | — | v1.1.0 |
| [`#18`](https://github.com/meksico/TgSync/issues/18) | Hybrid voice-note transcription/ACP audio & slash commands (`/status`, `/cancel`, `/new`, `/voice`) in Telegram (`REQ-ACP-006`, `REQ-ACP-011`) | Story | P2 - Medium | 5 | DONE | `1.70M (83k/1.57M/40k) · ~$0.99` | v2.4.0 |
| [`#20`](https://github.com/meksico/TgSync/issues/20) | 3-Zone Autonomy Policy, `/autonomy` Control & `auto` Mode Support (`REQ-ACP-010`) | Story | P1 - High | 3 | DONE | — | v2.3.0 |
| [`#23`](https://github.com/meksico/TgSync/issues/23) | Telegram video, `video_note`, `animation` & video document ingestion for Antigravity processing (`REQ-ACP-012`) | Story | P1 - High | 5 | DONE | `1.26M (30k/1.21M/19k) · ~$0.60` | v2.5.0 |
| [`#25`](https://github.com/meksico/TgSync/issues/25) | Inbound PDF & arbitrary document ingestion from Telegram to Antigravity (`REQ-ACP-013`) | Story | P1 - High | 5 | DONE | `1.48M (78k/1.37M/29k) · ~$0.81 ~est` | v2.6.0 |
| [`#26`](https://github.com/meksico/TgSync/issues/26) | Outbound files, images & video delivery from Antigravity back to Telegram (`REQ-ACP-014`) | Story | P1 - High | 5 | DONE | `2.65M (139k/2.46M/49k) · ~$1.43 ~est` | v2.7.0 |
| [`#30`](https://github.com/meksico/TgSync/issues/30) | Local Telegram Bot API Server support (up to 2 GiB files, streaming & `--local` mode) (`REQ-ACP-015`) | Story | P1 - High | 5 | DONE | `6.68M (128k/6.49M/64k) · ~$2.81 ~est` | v2.8.0 |
