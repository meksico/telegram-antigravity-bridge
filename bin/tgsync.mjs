#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline/promises';
import {
  APP_VERSION,
  DAEMON_PID_FILE,
  ENV_FILE,
  GLOBAL_HOOKS_FILE,
  GRANTS_FILE,
  ROOT_DIR,
  RUNTIME_FILE,
  STATE_DIR,
  TOPICS_FILE,
  ensureStateDirs,
  loadConfig,
  loadGrants,
  parseEnvFile,
} from '../src/config.mjs';
import {
  extractChatEventFromUpdate,
  readOffset,
  refreshPollerLock,
  releasePollerLock,
  saveOffset,
  tryAcquirePollerLock,
} from '../src/broker.mjs';
import {
  inspectHookStatus,
  installHook,
  resolveHooksTarget,
  uninstallHook,
} from '../src/installer.mjs';
import { runAcpDaemon } from '../src/acp-daemon.mjs';
import { createConversationClient } from '../src/antigravity.mjs';
import {
  formatLimitsCliText,
  probeAntigravityLimits,
} from '../src/limits.mjs';
import {
  bindTelegramTopicInRegistry,
  formatRegistrySummary,
  listTelegramRegistryTopics,
  loadGlobalRegistry,
  migrateLegacyTopicsToRegistry,
} from '../src/registry.mjs';
import { clearTopicsState, loadTopicsState } from '../src/routing.mjs';
import { runDaemon } from '../src/daemon.mjs';
import {
  captureRuntimeFromEnv,
  loadRuntimeState,
  readDaemonStatus,
} from '../src/runtime.mjs';
import { listTopicBindings, resolveWorkspaceInput } from '../src/session-store.mjs';
import {
  inspectCallerSystemdService,
  inspectSystemdService,
  installSystemdService,
  resolveExecutable,
  sendServiceFailureAlert,
  uninstallSystemdService,
} from '../src/service.mjs';
import {
  DEFAULT_TELEGRAM_API_BASE,
  createTelegramClient,
  createTelegramClientFromConfig,
} from '../src/telegram.mjs';
import {
  DEFAULT_LOCAL_BOT_API_DATA_DIR,
  DEFAULT_LOCAL_CACHE_MAX_AGE_HOURS,
  buildLocalBotApiEnvSnippet,
  formatTelegramApiSummary,
  generateLocalBotApiCompose,
  generateLocalBotApiSystemdUnit,
  inspectLocalBotApiStatus,
  pruneLocalBotApiCache,
  runLocalBotApiComposeAction,
} from '../src/local-bot-api.mjs';
import {
  resolveConfiguredFileRoots,
} from '../src/file-navigator.mjs';
import { formatMarkdownFileConfigSummary } from '../src/markdown.mjs';
import { formatRemindConfigSummary } from '../src/remind.mjs';
import {
  DEFAULT_OUTBOUND_MAX_BYTES,
  DEFAULT_OUTBOUND_MAX_FILES_PER_TURN,
  sendValidatedOutboundFile,
} from '../src/outbound.mjs';
import { resolveCanonical } from '../src/policy.mjs';
import { detectLocalWhisperBinary, formatBytesCompact } from '../src/voice.mjs';

function printHelp() {
  console.log(`
TgSync v${APP_VERSION} — ACP-First Telegram Host for Google Antigravity

Usage:
  node bin/tgsync.mjs <command> [options]

Primary Commands (v2.10 ACP-First, Zero-SSH):
  setup                         Interactive wizard (Bot Token, Chat ID, disable legacy hooks)
  daemon [--legacy]             Start the ACP-First Telegram host (default) or legacy daemon
  status                        Show runtime diagnostics, ACP/agy health, sessions, service & bot status
  limits [--json]               Show live Antigravity model quotas & reset timers (zero LLM tokens)
  send-file <path> [options]    Send a workspace/tmp/artifact file, image, audio or video to Telegram
  local-api <subcommand>        Local Bot API ops (status, up, down, restart, logs, prune, logout, generate-*)
  install-service               Install & enable reboot-safe systemd --user service (Linux, + alert unit)
  uninstall-service             Stop & remove systemd --user service (+ alert unit)
  service-alert <unit> [--dry-run] [--force]
                                Send a rate-limited Telegram failure alert for a systemd unit (used by OnFailure=)
  topics [list|bind|migrate|setup|clear]  Manage global registry & Telegram topic routing
  --version                     Print TgSync version

Legacy Hook Commands (Optional / Deprecated in v2.0):
  install [--global]            Install legacy lifecycle hooks (~/.gemini/config/hooks.json)
  install --workspace <dir>     Install legacy lifecycle hooks into <dir>/.agents/hooks.json
  uninstall [--global]          Remove legacy tgsync hooks from global hooks.json
  uninstall --workspace <dir>   Remove legacy tgsync hooks from <dir>/.agents/hooks.json
  simulate                      Send a simulated legacy confirmation card
  simulate-stream               Simulate legacy 6-hook conversation stream
  capture-runtime [--workspace] Capture legacy LS credentials into .state/runtime.json
  allowlist [--clear]           Inspect or clear legacy hook grants
`);
}

function writeEnvValues(updates) {
  const existing = parseEnvFile(ENV_FILE);
  const merged = { ...existing, ...updates };
  const orderedKeys = [
    ['TELEGRAM_BOT_TOKEN', merged.TELEGRAM_BOT_TOKEN ?? ''],
    ['TELEGRAM_CHAT_ID', merged.TELEGRAM_CHAT_ID ?? ''],
    ['TELEGRAM_ALLOWED_USER_IDS', merged.TELEGRAM_ALLOWED_USER_IDS ?? ''],
    ['TGSYNC_TIMEOUT_SECONDS', merged.TGSYNC_TIMEOUT_SECONDS ?? '280'],
    ['TGSYNC_ON_TIMEOUT', merged.TGSYNC_ON_TIMEOUT ?? 'ide'],
    ['TGSYNC_STREAM_ENABLED', merged.TGSYNC_STREAM_ENABLED ?? 'true'],
    ['TGSYNC_STREAM_TOOL_UPDATES', merged.TGSYNC_STREAM_TOOL_UPDATES ?? 'summary'],
    ['TGSYNC_ROUTING_MODE', merged.TGSYNC_ROUTING_MODE ?? 'auto_topics'],
    ['TGSYNC_DEFAULT_THREAD_ID', merged.TGSYNC_DEFAULT_THREAD_ID ?? ''],
    ['TGSYNC_DAEMON_MODEL', merged.TGSYNC_DAEMON_MODEL ?? 'flash'],
  ];
  const seen = new Set(orderedKeys.map(([k]) => k));
  const lines = ['# TgSync Configuration (generated by `npm run setup`)'];
  for (const [k, v] of orderedKeys) {
    lines.push(`${k}=${v}`);
  }
  for (const [k, v] of Object.entries(merged)) {
    if (!seen.has(k)) {
      lines.push(`${k}=${v}`);
    }
  }
  lines.push('');
  fs.writeFileSync(ENV_FILE, lines.join('\n'), { mode: 0o600 });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

async function autoDetectChatId(tgClient, botUsername, { promptText, stateDir = STATE_DIR } = {}) {
  console.log(
    promptText ||
    `\n👉 Open Telegram and send any message (e.g. /start) to @${botUsername} (or inside your Forum Group with @${botUsername})`
  );
  console.log('   Waiting up to 90 seconds for your message...');

  ensureStateDirs(stateDir);
  const lockFile = path.join(stateDir, 'poller.lock');
  const offsetFile = path.join(stateDir, 'offset.json');
  const lastChatEventFile = path.join(stateDir, 'last_chat_event.json');

  const startedAt = Date.now();
  const deadline = startedAt + 90_000;
  let holdsLock = false;
  let printedLockNotice = false;
  let printedConflictWarning = false;
  let consecutiveConflicts = 0;
  let primedOffset = false;

  try {
    while (Date.now() < deadline) {
      const sharedEvent = readJsonSafe(lastChatEventFile);
      if (sharedEvent?.chatId && (sharedEvent.receivedAt ?? 0) >= startedAt) {
        return sharedEvent;
      }

      if (!holdsLock) {
        holdsLock = tryAcquirePollerLock(lockFile);
      } else {
        holdsLock = refreshPollerLock(lockFile);
      }

      if (!holdsLock) {
        if (!printedLockNotice) {
          const lockData = readJsonSafe(lockFile);
          const pidText = lockData?.pid ? ` (PID ${lockData.pid})` : '';
          console.log(`   ⏳ Another TgSync hook${pidText} is currently polling Telegram — listening via shared state...`);
          printedLockNotice = true;
        }
        await sleep(250);
        continue;
      }

      if (!primedOffset && readOffset(offsetFile) === null) {
        try {
          const initial = await tgClient.getUpdates({
            offset: -1,
            timeoutSeconds: 0,
            allowedUpdates: ['message', 'channel_post', 'my_chat_member'],
          });
          if (Array.isArray(initial) && initial.length > 0) {
            saveOffset(offsetFile, initial[initial.length - 1].update_id + 1);
          }
        } catch {
          // Non-fatal
        }
        primedOffset = true;
      }

      const offset = readOffset(offsetFile);
      try {
        const updates = await tgClient.getUpdates({
          offset,
          timeoutSeconds: 3,
          allowedUpdates: ['message', 'channel_post', 'my_chat_member'],
        });
        consecutiveConflicts = 0;
        if (Array.isArray(updates) && updates.length > 0) {
          saveOffset(offsetFile, updates[updates.length - 1].update_id + 1);
          for (const u of updates) {
            const ev = extractChatEventFromUpdate(u);
            if (ev) return ev;
          }
        }
      } catch (err) {
        const isConflict =
          err?.statusCode === 409 ||
          err?.errorCode === 409 ||
          /Conflict:/i.test(String(err?.message ?? ''));
        if (isConflict) {
          if (!printedConflictWarning) {
            console.log('   ⚠️ Telegram 409 Conflict: another bot instance is polling getUpdates — retrying...');
            printedConflictWarning = true;
          }
          releasePollerLock(lockFile);
          holdsLock = false;
          consecutiveConflicts += 1;
          if (consecutiveConflicts >= 5) {
            const conflictErr = new Error(
              'Another bot instance is polling Telegram getUpdates (409 Conflict). Approve/deny pending requests or stop the other poller, or paste your Chat ID manually.'
            );
            conflictErr.code = 'TELEGRAM_CONFLICT';
            throw conflictErr;
          }
          await sleep(2000);
          continue;
        }
        throw err;
      }
    }
    throw new Error('Timed out waiting for a message in Telegram.');
  } finally {
    if (holdsLock) {
      releasePollerLock(lockFile);
    }
  }
}

async function runSimulate() {
  const hookScript = path.join(ROOT_DIR, 'src', 'hook.mjs');
  const samplePayload = {
    conversationId: 'sim-session-001',
    workspacePaths: [ROOT_DIR],
    stepIdx: 1,
    toolCall: {
      name: 'run_command',
      args: {
        CommandLine: 'curl -I https://example.com',
        BypassSandbox: true,
        toolSummary: 'Simulated unsandboxed network check',
      },
    },
  };

  console.log('📨 Sending simulated unsandboxed `run_command` confirmation to Telegram...');
  console.log('   Check your Telegram chat and tap [✅ Approve], [❌ Deny], or reply with text!\n');

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookScript], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      console.log(`\nHook exited with code ${code}`);
      console.log(`Hook stdout decision: ${stdout.trim()}`);
      resolve();
    });
    child.stdin.write(JSON.stringify(samplePayload));
    child.stdin.end();
  });
}

function invokeHookForEvent(event, payload) {
  const hookScript = path.join(ROOT_DIR, 'src', 'hook.mjs');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookScript, '--event', event], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ event, code, stdout: stdout.trim() });
    });
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

async function runSimulateStream() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-sim-stream-'));
  const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
  const conversationId = `sim-stream-${Date.now()}`;

  try {
    console.log('📡 Simulating full conversation mirroring to Telegram...\n');

    const basePayload = {
      conversationId,
      workspacePaths: [ROOT_DIR],
      transcriptPath,
      modelName: 'gemini-4-neon-high',
    };

    // 1. SessionStart
    const r1 = await invokeHookForEvent('SessionStart', basePayload);
    console.log(`SessionStart   -> exit ${r1.code}, stdout: ${r1.stdout}`);

    // 2. PreInvocation with user request
    const r2 = await invokeHookForEvent('PreInvocation', {
      ...basePayload,
      lastUserInput: '<USER_REQUEST>\nRun tests and summarize the TgSync architecture\n</USER_REQUEST>',
    });
    console.log(`PreInvocation  -> exit ${r2.code}, stdout: ${r2.stdout}`);

    // 3. Append USER_INPUT + PLANNER_RESPONSE + PostToolUse tool update
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>\nRun tests and summarize the TgSync architecture\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '',
          tool_calls: [
            { name: 'run_command', args: { CommandLine: 'npm test' } },
          ],
        }),
      ].join('\n') + '\n'
    );

    const r3 = await invokeHookForEvent('PostToolUse', {
      ...basePayload,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'npm test' },
      },
    });
    console.log(`PostToolUse    -> exit ${r3.code}, stdout: ${r3.stdout}`);

    // 4. Append final PLANNER_RESPONSE and invoke Stop
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'All tests passed!\n\n- **Hooks:** `SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`\n- **Transport:** Telegram Bot API with HTML formatting & chunking',
      }) + '\n'
    );

    const r4 = await invokeHookForEvent('Stop', {
      ...basePayload,
      terminationReason: 'NO_TOOL_CALL',
    });
    console.log(`Stop           -> exit ${r4.code}, stdout: ${r4.stdout}`);
    console.log('\n✅ Check your Telegram chat for the mirrored session messages!');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    const cursorFile = path.join(ROOT_DIR, '.state', 'cursors', `${conversationId}.json`);
    if (fs.existsSync(cursorFile)) fs.unlinkSync(cursorFile);
  }
}

async function runSetup() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('🚀 TgSync Interactive Setup\n');
    const current = loadConfig();

    const tokenPrompt = current.botToken
      ? `1) Enter Telegram Bot Token [press Enter to keep existing]: `
      : `1) Enter Telegram Bot Token (from @BotFather): `;
    const tokenInput = (await rl.question(tokenPrompt)).trim();
    const botToken = tokenInput || current.botToken;

    if (!botToken) {
      console.error('❌ Bot Token is required. Create one via https://t.me/BotFather and re-run `npm run setup`.');
      process.exitCode = 1;
      return;
    }

    const tgClient = createTelegramClientFromConfig(current, { botToken });
    const me = await tgClient.getMe();
    console.log(`   ✅ Connected to bot @${me.username} (${me.first_name})`);

    let chatId = current.chatId;
    let detected = null;
    const chatPrompt = chatId
      ? `\n2) Enter Telegram Chat ID [Enter to keep ${chatId}, or type "auto" to detect]: `
      : `\n2) Enter Telegram Chat ID [press Enter to auto-detect via @${me.username} or Forum Group]: `;
    const chatInput = (await rl.question(chatPrompt)).trim();

    if ((!chatInput && !chatId) || chatInput.toLowerCase() === 'auto') {
      try {
        detected = await autoDetectChatId(tgClient, me.username);
        console.log(`   ✅ Detected Chat ID ${detected.chatId} (${detected.label})`);
        chatId = detected.chatId;
      } catch (err) {
        if (err?.code !== 'TELEGRAM_CONFLICT') throw err;
        console.log(`\n⚠️ ${err.message}`);
        const fallbackId = (
          await rl.question('Paste your Chat ID manually (or press Enter to cancel): ')
        ).trim();
        if (!fallbackId) {
          process.exitCode = 1;
          return;
        }
        chatId = fallbackId;
      }
    } else if (chatInput) {
      chatId = chatInput;
    }

    const envUpdates = {
      TELEGRAM_BOT_TOKEN: botToken,
      TELEGRAM_CHAT_ID: chatId,
    };
    if (
      detected &&
      (detected.chatType === 'supergroup' || detected.chatType === 'group') &&
      detected.userId &&
      current.allowedUserIds.length === 0
    ) {
      envUpdates.TELEGRAM_ALLOWED_USER_IDS = detected.userId;
      console.log(`   🔒 Restricted group button approvals to your User ID (${detected.userId})`);
    }
    writeEnvValues(envUpdates);
    console.log(`\n✅ Saved credentials to ${ENV_FILE} (chmod 600)`);

    const scopeAnswer = (
      await rl.question(
        `\n3) Select TgSync operating mode:\n` +
        `   [1] ACP-First Telegram Host (v2.0 Recommended) — uninstalls legacy hooks for zero split-brain\n` +
        `   [2] Legacy Global Hooks (~/.gemini/config/hooks.json)\n` +
        `   [3] Skip hook changes\n` +
        `   Choice [1]: `
      )
    ).trim() || '1';

    const cfg = loadConfig();
    if (scopeAnswer === '1') {
      const removed = uninstallHook({ hooksFile: GLOBAL_HOOKS_FILE });
      if (removed.removed) {
        console.log(`   ✅ Removed legacy global hooks from ${removed.hooksFile} (zero split-brain guaranteed)`);
      } else {
        console.log('   ✅ Legacy global hooks already disabled');
      }
      console.log('   👉 Start TgSync with `npm run daemon` or install as a reboot-safe service via `npm run install-service`.');
    } else if (scopeAnswer === '2') {
      const res = installHook({ hooksFile: GLOBAL_HOOKS_FILE, timeoutSeconds: cfg.hookTimeoutSeconds });
      console.log(`   ✅ Installed legacy global hook in ${res.hooksFile}`);
    } else {
      console.log('   ℹ️ Skipped hook changes.');
    }

    console.log('\n🎉 All set! Open Telegram and send /status or any message once `npm run daemon` is running.');
  } finally {
    rl.close();
  }
}

async function runLimits(args = []) {
  const cfg = loadConfig();
  const asJson = args.includes('--json');
  const snapshot = await probeAntigravityLimits({
    agyBin: cfg.acp?.agyBin || 'agy',
    cwd: cfg.acp?.defaultWorkspace || ROOT_DIR,
  });
  if (asJson) {
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }
  console.log(formatLimitsCliText(snapshot, { appVersion: APP_VERSION }));
}

async function runStatus() {
  const cfg = loadConfig();
  const agyBin = cfg.acp?.agyBin || 'agy';
  const agyPath = resolveExecutable(agyBin);
  const acpBindings = listTopicBindings(cfg.stateDir);
  const daemonStatus = readDaemonStatus(DAEMON_PID_FILE);
  const serviceStatus = inspectSystemdService();

  console.log(`=== TgSync Status (v${APP_VERSION}) ===\n`);
  console.log(`Runtime        : Node ${process.version} (${process.execPath}) on ${process.platform}`);
  console.log(`Root directory : ${ROOT_DIR}`);
  console.log(`agy CLI        : ${agyPath ? `✅ ${agyPath}` : `❌ Not found on PATH (${agyBin})`}`);
  console.log(`.env present   : ${fs.existsSync(ENV_FILE) ? 'Yes' : 'No'}`);
  console.log(`Bot Token      : ${cfg.botToken ? `${cfg.botToken.slice(0, 6)}… (configured)` : '❌ Missing'}`);
  console.log(`Telegram API   : ${formatTelegramApiSummary(cfg)}`);
  console.log(`Registry       : ${formatRegistrySummary(cfg)}`);
  console.log(`Chat ID        : ${cfg.chatId || '❌ Missing'}`);
  console.log(`Allowed Users  : ${cfg.allowedUserIds.length > 0 ? cfg.allowedUserIds.join(', ') : '(open in DM; required for groups)'}`);

  console.log(
    `\nACP Engine     : mode=${cfg.acp?.defaultMode ?? 'default'}, autonomy=${cfg.acp?.autonomyPolicy ?? 'prompt'}, editScope=${cfg.acp?.editScope ?? 'workspace'}, verbosity=${cfg.acp?.verbosity ?? 'compact'}, ` +
    `projectsRoot=${cfg.acp?.projectsRoot ?? path.dirname(ROOT_DIR)}`
  );
  const detectedWhisper = cfg.voice?.sttCommand ? '' : detectLocalWhisperBinary();
  const sttInfo = cfg.voice?.sttCommand
    ? `sttCommand=${cfg.voice.sttCommand.split(/\s+/)[0]}`
    : detectedWhisper
      ? `detected=${detectedWhisper}`
      : 'stt=none (native ACP audio)';
  console.log(
    `Voice Notes    : enabled=${cfg.voice?.enabled !== false}, provider=${cfg.voice?.provider ?? 'auto'}, ` +
    `echoTranscript=${cfg.voice?.echoTranscript !== false}, acpPreTranscribe=${cfg.voice?.acpPreTranscribe !== false}, ` +
    `transcribeModel=${cfg.voice?.transcribeModel || 'auto'}, ${sttInfo}`
  );
  console.log(
    `Video Files    : enabled=${cfg.video?.enabled !== false}, maxBytes=${cfg.video?.maxBytes ?? 20971520}, ` +
    `maxDurationSeconds=${cfg.video?.maxDurationSeconds ?? 300}`
  );
  const docAllowed = Array.isArray(cfg.document?.allowedExtensions) && cfg.document.allowedExtensions.length > 0
    ? cfg.document.allowedExtensions.join(',')
    : 'all (non-blocked)';
  const docBlockedCount = Array.isArray(cfg.document?.blockedExtensions)
    ? cfg.document.blockedExtensions.length
    : 0;
  console.log(
    `Document Files : enabled=${cfg.document?.enabled !== false}, maxBytes=${cfg.document?.maxBytes ?? 20971520}, ` +
    `allowed=${docAllowed}, blocked=${docBlockedCount} ext(s)`
  );
  console.log(
    `Outbound Files : enabled=${cfg.outbound?.enabled !== false}, ` +
    `maxBytes=${cfg.outbound?.maxBytes ?? DEFAULT_OUTBOUND_MAX_BYTES}, ` +
    `maxFilesPerTurn=${cfg.outbound?.maxFilesPerTurn ?? DEFAULT_OUTBOUND_MAX_FILES_PER_TURN}`
  );
  console.log(
    `MD Reply Files : ${formatMarkdownFileConfigSummary(cfg.outbound?.markdownFile ?? {})}`
  );
  const { roots: navRoots, source: navRootSource } = resolveConfiguredFileRoots(cfg);
  const navRootSummary = navRoots.length > 0
    ? `${navRoots.length} (${navRootSource}: ${navRoots.map((r) => r.label).join(', ')})`
    : 'none (set files.allowedRoots)';
  console.log(
    `File Navigator : enabled=${cfg.files?.enabled !== false}, folderOps=${cfg.files?.allowFolderOps !== false}, ` +
    `compressedPhoto=${cfg.files?.compressedPhotoUpload || 'confirm'}, roots=${navRootSummary}, ` +
    `maxDownload=${cfg.files?.maxDownloadBytes ?? DEFAULT_OUTBOUND_MAX_BYTES}, ` +
    `maxUpload=${cfg.files?.maxUploadBytes ?? 20971520}`
  );
  console.log(
    `Voice Reminders: ${formatRemindConfigSummary(cfg.remind ?? {}, cfg.rootDir)}`
  );
  console.log(
    `Daemon Process : ${
      daemonStatus.running
        ? `✅ Running (PID ${daemonStatus.pid}, engine: ${daemonStatus.engine || 'legacy'})`
        : '⏸ Not running (start with `npm run daemon` or `npm run install-service`)'
    }`
  );
  const callerServiceStatus = inspectCallerSystemdService();
  console.log(
    `Systemd Service: ${
      serviceStatus.active
        ? `✅ Active (${serviceStatus.unitPath})`
        : serviceStatus.installed
          ? `⏸ Installed (${serviceStatus.state}, ${serviceStatus.unitPath})`
          : 'Not installed (run `npm run install-service` for reboot-safe operation)'
    }`
  );
  console.log(
    `Caller Service : ${
      callerServiceStatus.active
        ? `✅ Active (${callerServiceStatus.unitPath})`
        : callerServiceStatus.installed
          ? `⚠️ Stopped (${callerServiceStatus.state}, ${callerServiceStatus.unitPath})`
          : 'Not installed (optional: `services/voice-caller/.venv/bin/tg-remind service install`)'
    }`
  );
  console.log(`ACP Sessions   : ${acpBindings.length} bound chat/topic(s)`);
  for (const b of acpBindings.slice(0, 8)) {
    const label = b.messageThreadId != null ? `${b.chatId}#${b.messageThreadId}` : b.chatId;
    console.log(
      `   • ${label} -> ${b.projectName || b.cwd || 'unset'} ` +
      `(session: #${(b.sessionId || 'none').slice(0, 8)}, mode: ${b.mode || cfg.acp?.defaultMode || 'default'})`
    );
  }

  if (cfg.botToken) {
    try {
      const tgClient = createTelegramClientFromConfig(cfg);
      const me = await tgClient.getMe();
      console.log(`\nBot Connection : ✅ Online (@${me.username})`);
    } catch (err) {
      console.log(`\nBot Connection : ❌ Error (${err.message})`);
    }
  }

  const globalStatus = inspectHookStatus(GLOBAL_HOOKS_FILE);
  const wsHooksFile = resolveHooksTarget({ global: false, workspacePath: process.cwd() });
  const wsStatus = inspectHookStatus(wsHooksFile);

  const globalEvents = globalStatus.events?.length ? ` [${globalStatus.events.join(', ')}]` : '';
  const wsEvents = wsStatus.events?.length ? ` [${wsStatus.events.join(', ')}]` : '';

  console.log(`\nLegacy Hooks   :`);
  console.log(
    `   Global      : ${
      globalStatus.installed
        ? (globalStatus.enabled ? '⚠️ Installed & enabled (run `npm run uninstall-hook` for pure ACP mode)' : '⏸ Installed (disabled)')
        : '✅ Disabled (not installed)'
    } (${GLOBAL_HOOKS_FILE})${globalEvents}`
  );
  console.log(
    `   Workspace   : ${
      wsStatus.installed
        ? (wsStatus.enabled ? '⚠️ Installed & enabled' : '⏸ Installed (disabled)')
        : '✅ Disabled (not installed)'
    } (${wsHooksFile})${wsEvents}`
  );
}

async function runTopics(args = []) {
  const subcommand = Array.isArray(args) ? (args[0] || 'list') : String(args || 'list');
  const restArgs = Array.isArray(args) ? args.slice(1) : [];
  const cfg = loadConfig();

  if (subcommand === 'clear') {
    clearTopicsState(TOPICS_FILE);
    console.log(`✅ Cleared cached topics & unsupported chat state (${TOPICS_FILE}).`);
    return;
  }

  if (subcommand === 'migrate') {
    const legacy = loadTopicsState(TOPICS_FILE);
    const res = migrateLegacyTopicsToRegistry(legacy.topics, cfg);
    const updated = res.migrated.filter((m) => m.changed).length;
    console.log(
      `✅ Migrated ${res.migrated.length} binding(s) (${updated} newly written, ${res.skipped.length} skipped).`
    );
    if (res.sync?.committed) {
      console.log(
        `   Git sync: committed${res.sync.pushed ? ` & pushed to ${res.sync.remote}/${res.sync.branch}` : ''}`
      );
    }
    return;
  }

  if (subcommand === 'bind') {
    let targetInput = '';
    let threadId = null;
    let chatId = cfg.chatId;
    for (let i = 0; i < restArgs.length; i += 1) {
      const token = restArgs[i];
      if ((token === '--thread' || token === '-t') && restArgs[i + 1]) {
        threadId = Number.parseInt(restArgs[++i], 10);
      } else if ((token === '--chat' || token === '-c') && restArgs[i + 1]) {
        chatId = String(restArgs[++i]).trim();
      } else if (!token.startsWith('-') && !targetInput) {
        targetInput = token;
      }
    }
    if (!targetInput || !Number.isInteger(threadId) || threadId <= 0 || !chatId) {
      console.error(
        'Usage: node bin/tgsync.mjs topics bind <project-name|path> --thread <id> [--chat <chat_id>]'
      );
      process.exitCode = 1;
      return;
    }
    const resolved = resolveWorkspaceInput(targetInput, cfg);
    const res = bindTelegramTopicInRegistry(
      {
        chatId,
        messageThreadId: threadId,
        workspacePath: resolved?.path || '',
        projectId: resolved ? '' : targetInput,
        projectName: resolved?.name || targetInput,
        source: 'tgsync-cli-bind',
      },
      cfg
    );
    if (!res.ok) {
      console.error(`❌ Failed to bind topic in global registry (${res.reason || 'unknown'}).`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `✅ Bound ${res.projectName} (${res.projectId}) -> ${res.bindingId}` +
        (res.changed ? ' (updated)' : ' (already in sync)')
    );
    if (res.sync?.committed) {
      console.log(
        `   Git sync: committed${res.sync.pushed ? ` & pushed to ${res.sync.remote}/${res.sync.branch}` : ''}`
      );
    }
    return;
  }

  if (subcommand === 'setup') {
    if (!cfg.botToken) {
      console.error('❌ TELEGRAM_BOT_TOKEN is missing. Run `npm run setup` first.');
      process.exitCode = 1;
      return;
    }

    const tgClient = createTelegramClientFromConfig(cfg);
    const me = await tgClient.getMe();
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

    try {
      console.log('🧵 TgSync Multi-Project Topic Stream Setup\n');
      console.log('Option A — Telegram Forum Group (Recommended):');
      console.log('  1. Create a private Telegram Group.');
      console.log('  2. Open Group Settings -> enable "Topics".');
      console.log(`  3. Add @${me.username} as an Administrator with "Manage Topics" permission.`);
      console.log('  4. Send a message (e.g. /start) inside that group.\n');
      console.log('Option B — Bot DM Threaded Mode:');
      console.log(`  Enable "Threaded Mode" for @${me.username} in @BotFather -> Bot Settings, then send /start in the DM.\n`);

      const manualOrEnter = (
        await rl.question(
          'Press Enter to auto-detect after sending /start, or paste a Chat ID directly (e.g. -1001234567890): '
        )
      ).trim();

      let detected;
      if (manualOrEnter) {
        detected = {
          chatId: manualOrEnter,
          label: manualOrEnter,
          chatType: manualOrEnter.startsWith('-100') ? 'supergroup' : '',
          isForum: false,
          userId: '',
        };
      } else {
        try {
          detected = await autoDetectChatId(tgClient, me.username, {
            promptText: `👉 Send /start in your Forum Group (or threaded @${me.username} DM) now...`,
          });
          console.log(`   ✅ Detected Chat ID ${detected.chatId} (${detected.label}, type: ${detected.chatType || 'unknown'})`);
        } catch (err) {
          if (err?.code !== 'TELEGRAM_CONFLICT') throw err;
          console.log(`\n⚠️ ${err.message}`);
          const fallbackId = (
            await rl.question('Paste your Chat ID manually (or press Enter to cancel): ')
          ).trim();
          if (!fallbackId) {
            process.exitCode = 1;
            return;
          }
          detected = {
            chatId: fallbackId,
            label: fallbackId,
            chatType: fallbackId.startsWith('-100') ? 'supergroup' : '',
            isForum: false,
            userId: '',
          };
        }
      }

      let isForum = detected.isForum;
      let resolvedType = detected.chatType;
      try {
        const chatInfo = await tgClient.getChat({ chatId: detected.chatId });
        isForum = Boolean(chatInfo?.is_forum);
        if (chatInfo?.type) resolvedType = String(chatInfo.type);
      } catch {
        // Ignore getChat failure
      }

      if ((resolvedType === 'supergroup' || resolvedType === 'group') && !isForum) {
        console.log('   ⚠️ This group does not report `is_forum: true` yet. Make sure "Topics" is enabled in Group Settings and the bot has "Manage Topics" admin rights.');
      } else if (isForum) {
        console.log('   ✅ Verified: Forum Topics are enabled!');
      }

      const envUpdates = {
        TELEGRAM_CHAT_ID: detected.chatId,
        TGSYNC_ROUTING_MODE: 'auto_topics',
      };
      if (
        (resolvedType === 'supergroup' || resolvedType === 'group') &&
        detected.userId &&
        cfg.allowedUserIds.length === 0
      ) {
        envUpdates.TELEGRAM_ALLOWED_USER_IDS = detected.userId;
        console.log(`   🔒 Restricted group button approvals to your User ID (${detected.userId})`);
      }

      writeEnvValues(envUpdates);
      clearTopicsState(TOPICS_FILE);
      console.log(`✅ Updated ${ENV_FILE} and cleared old topic cache.`);

      const testAnswer = (
        await rl.question('\nSend a simulated project stream to test automatic topic creation now? [Y/n]: ')
      ).trim();
      if (!testAnswer || /^y/i.test(testAnswer)) {
        await runSimulateStream();
      }
    } finally {
      rl.close();
    }
    return;
  }

  // Default: list
  const state = loadTopicsState(TOPICS_FILE);
  const reg = loadGlobalRegistry(cfg);
  const regTopics = listTelegramRegistryTopics(cfg);
  console.log('=== TgSync Topic Routing ===\n');
  console.log(`Mode           : ${cfg.routing?.mode ?? 'auto_topics'}`);
  console.log(`Default Chat   : ${cfg.chatId || '❌ Missing'}`);
  console.log(`Default Thread : ${cfg.routing?.defaultThreadId ?? 'none'}`);
  console.log(`Global Registry: ${formatRegistrySummary(cfg)} (${reg.registryDir})`);

  console.log(`\nGlobal Registry Telegram Bindings (${regTopics.length}):`);
  if (regTopics.length === 0) {
    console.log('  (none)');
  } else {
    for (const entry of regTopics) {
      const localLabel = entry.workspacePath || 'unmapped on this machine';
      console.log(
        `  • ${entry.projectId} (${entry.projectName}) -> ${entry.bindingId} [chat ${entry.chatId}, thread #${entry.messageThreadId}] · local: ${localLabel}`
      );
    }
  }

  const overrides = Object.entries(cfg.routing?.projects ?? {});
  console.log(`\nManual Overrides (${overrides.length}):`);
  if (overrides.length === 0) {
    console.log('  (none)');
  } else {
    for (const [k, v] of overrides) {
      console.log(`  • ${k} -> ${JSON.stringify(v)}`);
    }
  }

  const cached = Object.values(state.topics);
  console.log(`\nLegacy Local Cache (${cached.length}, ${TOPICS_FILE}):`);
  if (cached.length === 0) {
    console.log('  (none)');
  } else {
    for (const entry of cached) {
      console.log(`  • ${entry.projectName} (${entry.projectKey}) -> chat ${entry.chatId}, thread #${entry.messageThreadId}`);
    }
  }
}

async function runCaptureRuntime(args = []) {
  const cfg = loadConfig();
  const ws = parseWorkspaceFlag(args) || process.cwd();
  const skipVerify = args.includes('--no-verify');

  const existing = loadRuntimeState(RUNTIME_FILE);
  const hasMappedProjects = Object.keys(existing.projects ?? {}).length > 0;

  const result = await captureRuntimeFromEnv({
    env: process.env,
    workspacePath: ws,
    chatId: !hasMappedProjects && cfg.chatId ? cfg.chatId : '',
    messageThreadId: cfg.routing?.defaultThreadId ?? null,
    stateDir: cfg.stateDir,
  });

  if (!result.captured) {
    if (result.reason === 'missing_env') {
      console.error('❌ ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is not set in this shell.');
      console.error('   Run `npm run capture-runtime` from an Antigravity agent shell command.');
    } else if (result.reason === 'non_loopback') {
      console.error(`❌ Refusing non-loopback ANTIGRAVITY_LS_ADDRESS: ${result.lsAddress}`);
    } else {
      console.error(`❌ Failed to capture runtime (${result.reason}).`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(`✅ Captured Antigravity LS runtime into ${RUNTIME_FILE}`);
  console.log(`   LS Address      : ${result.lsAddress}`);
  console.log(`   Project ID      : ${result.projectId || '(none)'}`);
  console.log(`   Workspace       : ${result.workspacePath || '(none)'}`);
  console.log(`   Mapped Projects : ${result.mappedProjects}`);

  if (!skipVerify) {
    try {
      const state = loadRuntimeState(RUNTIME_FILE);
      const agClient = createConversationClient({
        lsAddress: state.lsAddress,
        csrfToken: state.csrfToken,
      });
      const res = await agClient.listConversations({ pageSize: 1 });
      const count = Array.isArray(res?.conversations) ? res.conversations.length : 0;
      console.log(`   LS Connectivity : ✅ Reachable (ListConversations ok, sample=${count})`);
    } catch (err) {
      console.error(`   LS Connectivity : ⚠️ Failed (${err.message})`);
      process.exitCode = 1;
    }
  }
}

function parseSendFileArgs(args = []) {
  const parsed = {
    filePath: '',
    caption: '',
    requestedType: 'auto',
    chatId: '',
    threadId: null,
    workspace: '',
    silent: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--caption' || arg === '-c') {
      parsed.caption = String(args[++i] ?? '');
    } else if (arg === '--as' || arg === '--type') {
      parsed.requestedType = String(args[++i] ?? 'auto');
    } else if (arg === '--uncompressed') {
      parsed.requestedType = 'document';
    } else if (arg === '--chat') {
      parsed.chatId = String(args[++i] ?? '').trim();
    } else if (arg === '--thread') {
      const n = Number.parseInt(String(args[++i] ?? ''), 10);
      parsed.threadId = Number.isInteger(n) && n > 0 ? n : null;
    } else if (arg === '--workspace') {
      parsed.workspace = String(args[++i] ?? '').trim();
    } else if (arg === '--silent') {
      parsed.silent = true;
    } else if (!arg.startsWith('-') && !parsed.filePath) {
      parsed.filePath = arg;
    }
  }
  return parsed;
}

async function runSendFile(args = []) {
  const opts = parseSendFileArgs(args);
  if (!opts.filePath) {
    console.error(
      '❌ Usage: node bin/tgsync.mjs send-file <path> [--caption "..."] [--as auto|document|photo|video|audio] [--chat <id>] [--thread <id>] [--workspace <dir>] [--silent]'
    );
    process.exitCode = 1;
    return;
  }

  const cfg = loadConfig();
  if (!cfg.botToken) {
    console.error('❌ TELEGRAM_BOT_TOKEN is missing. Run `npm run setup` first.');
    process.exitCode = 1;
    return;
  }

  const workspaceCwd = opts.workspace ? path.resolve(opts.workspace) : process.cwd();
  const bindings = listTopicBindings(cfg.stateDir);
  const authorizedChats = new Set();
  if (cfg.chatId) authorizedChats.add(String(cfg.chatId));
  for (const route of Object.values(cfg.routing?.projects ?? {})) {
    if (route?.chatId) authorizedChats.add(String(route.chatId));
  }
  for (const b of bindings) {
    if (b?.chatId) authorizedChats.add(String(b.chatId));
  }

  // Match bound chat/topic for this workspace if --chat/--thread not explicitly passed
  const canonicalWs = resolveCanonical(workspaceCwd);
  const matchingBinding = bindings.find(
    (b) => b?.cwd && resolveCanonical(b.cwd) === canonicalWs
  );

  const targetChatId = opts.chatId || matchingBinding?.chatId || cfg.chatId;
  if (!targetChatId) {
    console.error('❌ TELEGRAM_CHAT_ID is missing. Run `npm run setup` first.');
    process.exitCode = 1;
    return;
  }

  if (authorizedChats.size > 0 && !authorizedChats.has(String(targetChatId))) {
    console.error(
      `❌ Blocked: chat ID ${targetChatId} is not authorized in TgSync configuration or active session bindings.`
    );
    process.exitCode = 1;
    return;
  }

  const targetThreadId =
    opts.threadId != null
      ? opts.threadId
      : opts.chatId
        ? null
        : (matchingBinding?.messageThreadId ?? cfg.routing?.defaultThreadId ?? null);

  const tgClient = createTelegramClientFromConfig(cfg);
  const res = await sendValidatedOutboundFile({
    filePath: opts.filePath,
    caption: opts.caption,
    requestedType: opts.requestedType,
    tgClient,
    chatId: targetChatId,
    messageThreadId: targetThreadId,
    workspaceCwd,
    config: cfg,
    outboundConfig: cfg.outbound,
    disableNotification: opts.silent,
  });

  if (!res.ok) {
    console.error(`❌ ${res.message}`);
    process.exitCode = 1;
    return;
  }

  const threadSuffix = targetThreadId != null ? ` (thread #${targetThreadId})` : '';
  const msgSuffix = res.messageId != null ? ` [message_id: ${res.messageId}]` : '';
  console.log(
    `✅ Sent ${res.fileName} (${formatBytesCompact(res.sizeBytes)}) via ${res.method} -> chat ${targetChatId}${threadSuffix}${msgSuffix}`
  );
}

function readFlagValue(args, flagNames, fallback = '') {
  const names = Array.isArray(flagNames) ? flagNames : [flagNames];
  for (let i = 0; i < args.length; i += 1) {
    if (names.includes(args[i]) && i + 1 < args.length) {
      return String(args[i + 1]);
    }
  }
  return fallback;
}

async function runLocalApi(args = []) {
  const sub = String(args[0] || 'status').trim().toLowerCase();
  const rest = args.slice(1);

  if (sub === 'up' || sub === 'down' || sub === 'restart' || sub === 'logs') {
    const port = Number.parseInt(readFlagValue(rest, ['--port', '-p'], '8081'), 10) || 8081;
    const dataDir = readFlagValue(rest, ['--data-dir'], DEFAULT_LOCAL_BOT_API_DATA_DIR);
    const composeFile = readFlagValue(rest, ['--file', '-f'], '');
    const tail = Number.parseInt(readFlagValue(rest, ['--tail', '-n'], '50'), 10) || 50;
    const res = runLocalBotApiComposeAction(sub, {
      rootDir: ROOT_DIR,
      composeFile,
      envFile: ENV_FILE,
      port,
      dataDir,
      tail,
    });
    if (res.generated) {
      console.log(`✅ Generated loopback Local Bot API compose file: ${res.composeFile}`);
    }
    if (res.output) {
      console.log(res.output);
    }
    if (sub !== 'logs') {
      console.log(`✅ Local Bot API \`${sub}\` completed (${res.composeFile}).`);
    }
    return;
  }

  if (sub === 'prune') {
    const cfg = loadConfig();
    const dryRun = rest.includes('--dry-run');
    const asJson = rest.includes('--json');
    const maxAgeArg = readFlagValue(rest, ['--max-age-hours', '--hours'], '');
    const maxAgeHours = maxAgeArg !== ''
      ? Number(maxAgeArg)
      : (cfg.telegram?.cacheMaxAgeHours ?? DEFAULT_LOCAL_CACHE_MAX_AGE_HOURS);
    const roots = cfg.telegram?.localFileRoots ?? [];
    if (roots.length === 0) {
      console.error(
        '❌ TELEGRAM_API_LOCAL_FILE_ROOTS is empty. Set TELEGRAM_API_LOCAL_FILE_ROOTS (e.g. /var/lib/telegram-bot-api) in .env so pruning stays strictly confined.'
      );
      process.exitCode = 1;
      return;
    }
    const res = pruneLocalBotApiCache({
      localFileRoots: roots,
      maxAgeHours,
      dryRun,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const prefix = dryRun ? '🧪 [Dry Run] Would prune' : '🧹 Pruned';
    console.log(
      `${prefix} ${res.deleted} of ${res.scanned} cached media file(s) older than ${res.maxAgeHours}h ` +
      `(${formatBytesCompact(res.freedBytes)} ${dryRun ? 'reclaimable' : 'freed'}, ${res.skipped} fresh kept).`
    );
    if (res.errors.length > 0) {
      console.error(`⚠️ ${res.errors.length} error(s): ${res.errors.join('; ')}`);
    }
    return;
  }

  if (sub === 'generate-compose' || sub === 'compose') {
    const port = Number.parseInt(readFlagValue(rest, ['--port', '-p'], '8081'), 10) || 8081;
    const dataDir = readFlagValue(rest, ['--data-dir'], DEFAULT_LOCAL_BOT_API_DATA_DIR);
    const writePath = readFlagValue(rest, ['--write', '-o'], '');
    const compose = generateLocalBotApiCompose({ port, dataDir });
    if (writePath) {
      const target = path.resolve(writePath);
      fs.writeFileSync(target, compose, { mode: 0o644 });
      console.log(`✅ Wrote loopback Local Telegram Bot API compose file to ${target}`);
      console.log('\nAdd these lines to your local .env after starting the container:');
      console.log(buildLocalBotApiEnvSnippet({ port, localMode: true, localFileRoot: dataDir }));
      return;
    }
    console.log(compose);
    console.log('# Recommended .env additions after starting the server:');
    for (const line of buildLocalBotApiEnvSnippet({ port, localMode: true }).split('\n')) {
      console.log(`# ${line}`);
    }
    return;
  }

  if (sub === 'generate-service' || sub === 'service') {
    const port = Number.parseInt(readFlagValue(rest, ['--port', '-p'], '8081'), 10) || 8081;
    const binaryPath = readFlagValue(rest, ['--bin'], '/usr/local/bin/telegram-bot-api');
    const unit = generateLocalBotApiSystemdUnit({ port, binaryPath });
    console.log(unit);
    console.log('# Recommended .env additions after starting the service:');
    for (const line of buildLocalBotApiEnvSnippet({ port, localMode: true }).split('\n')) {
      console.log(`# ${line}`);
    }
    return;
  }

  if (sub === 'logout') {
    const cfg = loadConfig();
    if (!cfg.botToken) {
      console.error('❌ TELEGRAM_BOT_TOKEN is missing. Run `npm run setup` first.');
      process.exitCode = 1;
      return;
    }
    const confirmed = rest.includes('--confirm') || rest.includes('--yes');
    if (!confirmed) {
      console.log(
        '⚠️  `local-api logout` calls the official Telegram Cloud Bot API `logOut` method\n' +
        '    so your bot can migrate from https://api.telegram.org to a Local Bot API Server.\n' +
        '    Note: After logging out, Telegram blocks re-logging into the cloud server for 10 minutes.\n' +
        '\n    Re-run with `--confirm` once your local telegram-bot-api server is ready:\n' +
        '      node bin/tgsync.mjs local-api logout --confirm'
      );
      return;
    }
    const cloudClient = createTelegramClient(cfg.botToken, { apiBase: DEFAULT_TELEGRAM_API_BASE });
    await cloudClient.logOut();
    console.log('✅ Logged out bot from cloud https://api.telegram.org.');
    console.log('   You can now set TELEGRAM_API_BASE=http://127.0.0.1:8081 in .env and start TgSync.');
    return;
  }

  if (sub === 'status') {
    const cfg = loadConfig();
    const report = await inspectLocalBotApiStatus(cfg);
    if (rest.includes('--json')) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(`=== TgSync Telegram Bot API Status (v${APP_VERSION}) ===\n`);
    console.log(`Endpoint       : ${report.apiBase} (${report.isCloud ? 'cloud' : report.isLoopback ? 'local loopback' : 'custom HTTPS'})`);
    console.log(`Local Mode     : ${report.localMode ? '✅ Enabled (--local zero-copy)' : 'Disabled (HTTP streaming)'}`);
    if (report.localFileRoots.length > 0) {
      console.log(`Local Roots    : ${report.localFileRoots.join(', ')}`);
      const pruneTag = report.cache.pruneEnabled
        ? `auto-prune >${report.cache.maxAgeHours}h`
        : 'auto-prune off';
      console.log(
        `Local Cache    : ${report.cache.fileCount} media file(s) · ${formatBytesCompact(report.cache.totalBytes)} (${pruneTag})`
      );
    }
    console.log(
      `Inbound Caps   : voice=${formatBytesCompact(report.limits.voiceMaxBytes)}, ` +
      `video=${formatBytesCompact(report.limits.videoMaxBytes)}, ` +
      `document=${formatBytesCompact(report.limits.documentMaxBytes)}`
    );
    console.log(`Outbound Cap   : ${formatBytesCompact(report.limits.outboundMaxBytes)}`);
    console.log(
      `Timeouts       : download=${Math.round(report.limits.downloadTimeoutMs / 1000)}s, ` +
      `upload=${Math.round(report.limits.uploadTimeoutMs / 1000)}s`
    );
    console.log(
      `Connectivity   : ${report.reachable ? `✅ Reachable (@${report.botUsername})` : `❌ ${report.error || 'Unreachable'}`}`
    );
    return;
  }

  console.error(
    `❌ Unknown local-api subcommand "${sub}". Use: status [--json] | up | down | restart | logs [--tail N] | prune [--max-age-hours N] [--dry-run] | logout [--confirm] | generate-compose [--port 8081] [--write <file>] | generate-service [--port 8081]`
  );
  process.exitCode = 1;
}

function parseWorkspaceFlag(args) {
  const idx = args.indexOf('--workspace');
  if (idx !== -1) {
    return args[idx + 1] || process.cwd();
  }
  return null;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);

  switch (cmd) {
    case 'setup':
      await runSetup();
      break;

    case 'install': {
      const cfg = loadConfig();
      const ws = parseWorkspaceFlag(args);
      const target = ws
        ? resolveHooksTarget({ global: false, workspacePath: ws })
        : GLOBAL_HOOKS_FILE;
      const res = installHook({ hooksFile: target, timeoutSeconds: cfg.hookTimeoutSeconds });
      console.log(`✅ Installed TgSync lifecycle hooks into ${res.hooksFile}`);
      if (res.backupFile) {
        console.log(`   Backup saved to ${res.backupFile}`);
      }
      console.log('   Restart Antigravity IDE if currently open so hooks reload.');
      break;
    }

    case 'uninstall': {
      const ws = parseWorkspaceFlag(args);
      const target = ws
        ? resolveHooksTarget({ global: false, workspacePath: ws })
        : GLOBAL_HOOKS_FILE;
      const res = uninstallHook({ hooksFile: target });
      if (res.removed) {
        console.log(`✅ Removed TgSync hook from ${res.hooksFile}`);
      } else {
        console.log(`ℹ️ Nothing removed from ${res.hooksFile} (${res.reason})`);
      }
      break;
    }

    case 'status':
      await runStatus();
      break;

    case 'limits':
      await runLimits(args);
      break;

    case 'send-file':
      await runSendFile(args);
      break;

    case 'local-api':
      await runLocalApi(args);
      break;

    case 'simulate':
      await runSimulate();
      break;

    case 'simulate-stream':
      await runSimulateStream();
      break;

    case 'topics':
      await runTopics(args);
      break;

    case '--version':
    case '-v':
    case 'version':
      console.log(`tgsync v${APP_VERSION}`);
      break;

    case 'daemon': {
      const cfg = loadConfig();
      const useLegacy = args.includes('--legacy') || cfg.daemon?.engine === 'legacy';
      if (useLegacy) {
        console.log('🤖 Starting TgSync LEGACY two-way Telegram daemon (Ctrl+C to stop)...');
        console.log(`   Model: ${cfg.daemon?.defaultModel ?? 'flash'} · Poll timeout: ${cfg.daemon?.pollTimeoutSeconds ?? 4}s`);
        await runDaemon(cfg);
      } else {
        console.log(`🤖 Starting TgSync v${APP_VERSION} ACP-First Telegram Host (Ctrl+C to stop)...`);
        console.log(
          `   Mode: ${cfg.acp?.defaultMode ?? 'default'} · ` +
          `Autonomy: ${cfg.acp?.autonomyPolicy ?? 'prompt'} · ` +
          `Edit Scope: ${cfg.acp?.editScope ?? 'workspace'} · ` +
          `Verbosity: ${cfg.acp?.verbosity ?? 'compact'} · ` +
          `Projects Root: ${cfg.acp?.projectsRoot ?? path.dirname(ROOT_DIR)}`
        );
        await runAcpDaemon(cfg);
      }
      break;
    }

    case 'install-service': {
      const cfg = loadConfig();
      const res = installSystemdService({ agyBin: cfg.acp?.agyBin || 'agy' });
      console.log(`✅ Wrote systemd user service: ${res.unitPath}`);
      console.log(`✅ Wrote failure alert unit  : ${res.alertUnitPath}`);
      if (res.systemctlActive) {
        console.log('✅ Enabled and started tgsync.service via systemctl --user');
      } else if (res.systemctlError) {
        console.log(`⚠️ Service file written, but systemctl --user returned: ${res.systemctlError}`);
        console.log('   Try running: systemctl --user daemon-reload && systemctl --user enable --now tgsync.service');
      }
      console.log('💡 Tip (zero-SSH after reboot): run `loginctl enable-linger $USER` once so your user service starts on boot.');
      break;
    }

    case 'uninstall-service': {
      const res = uninstallSystemdService();
      if (res.removed) {
        console.log(`✅ Stopped and removed systemd user service (${res.unitPath})`);
      } else {
        console.log(`ℹ️ Service file not present (${res.unitPath})`);
      }
      if (res.alertRemoved) {
        console.log(`✅ Removed failure alert unit (${res.alertUnitPath})`);
      }
      break;
    }

    case 'service-alert': {
      const unitName = args.find((a) => !a.startsWith('-')) || '';
      if (!unitName) {
        console.error('Usage: node bin/tgsync.mjs service-alert <unit-name> [--dry-run] [--force]');
        process.exit(2);
      }
      const dryRun = args.includes('--dry-run');
      const force = args.includes('--force');
      const cfg = loadConfig();
      const res = await sendServiceFailureAlert({
        unitName,
        config: cfg,
        dryRun,
        force,
      });
      if (dryRun) {
        console.log(`🔍 Dry-run service alert for ${res.unitName}:`);
        console.log(res.html);
      } else if (res.sent) {
        console.log(`✅ Sent Telegram failure alert for ${res.unitName}`);
      } else {
        console.log(`ℹ️ Alert skipped for ${res.unitName} (${res.reason})`);
      }
      break;
    }

    case 'capture-runtime':
      await runCaptureRuntime(args);
      break;

    case 'allowlist': {
      if (args.includes('--clear')) {
        if (fs.existsSync(GRANTS_FILE)) fs.unlinkSync(GRANTS_FILE);
        console.log('✅ Cleared all dynamic grants.');
      } else {
        const grants = loadGrants();
        console.log(JSON.stringify(grants, null, 2));
      }
      break;
    }

    default:
      printHelp();
      break;
  }
}

main().catch((err) => {
  console.error(`❌ Error: ${err.message}`);
  process.exitCode = 1;
});
