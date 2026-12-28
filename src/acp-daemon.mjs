import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpClient } from './acp-client.mjs';
import {
  getKnownChatIds,
  readOffset,
  refreshPollerLock,
  releasePollerLock,
  saveOffset,
  tryAcquirePollerLock,
} from './broker.mjs';
import {
  DEFAULT_SHARED_SKILLS_DIR,
  buildMergedTelegramCommands,
  discoverSharedSkillCommands,
  loadCachedAcpCommands,
  rewriteInboundSlashCommand,
  saveCachedAcpCommands,
} from './commands.mjs';
import { APP_VERSION, ensureStateDirs } from './config.mjs';
import {
  DEFAULT_FILES_LARGE_CONFIRM_BYTES,
  DEFAULT_FILES_COMPRESSED_PHOTO_UPLOAD,
  DEFAULT_FILES_MAX_STATE_ENTRIES,
  DEFAULT_FILES_PAGE_SIZE,
  DEFAULT_FILES_UPLOAD_TTL_SECONDS,
  buildCompressedPhotoRejectedView,
  buildCompressedPhotoWarningView,
  buildDeleteFolderConfirmView,
  buildDirectoryView,
  buildExpiredNavigatorView,
  buildLargeFileConfirmView,
  buildRootsHomeView,
  buildUploadCollisionView,
  canOfferDeleteCurrentDir,
  computeUniqueFileName,
  createFileNavigatorStore,
  createNavFolder,
  deleteNavFolder,
  extractTelegramUploadAttachment,
  formatDeleteSummaryCompact,
  formatDisplayBreadcrumb,
  moveStagedFileToDest,
  normalizeCompressedPhotoUploadPolicy,
  normalizeTapMode,
  parseFilesCommandArgs,
  readDirectoryPage,
  resolveConfiguredFileRoots,
  resolveMkdirShortcut,
  resolveNavigatorShortcut,
  resolveParentNavigation,
  validateDeleteFolderTarget,
  validateNavDirectory,
  validateNavFileForDownload,
  validateNavFileForPathCopy,
  validateUploadTarget,
} from './file-navigator.mjs';
import {
  buildForkTopicName,
  buildTelegramMessageDeepLink,
  extractLiveTopicMetaFromMessage,
  generateForkShortId,
  mergeTopicMetadata,
  parseForkCommandArgs,
  resolveForkAnchorMessageId,
  stripForkDecorations,
} from './fork.mjs';
import {
  buildLimitsKeyboard,
  createLimitsProvider,
  formatLimitsCompactSummary,
  formatLimitsTelegramHtml,
} from './limits.mjs';
import {
  DEFAULT_MD_FILE_MIN_CHARS,
  DEFAULT_MD_FILE_MIN_HEADINGS,
  DEFAULT_MD_FILE_MODE,
  DEFAULT_MD_FILE_TABLES_AS_FILE,
  deriveMarkdownFilename,
  formatMarkdownFileCaption,
  formatMarkdownFileConfigSummary,
  normalizeMarkdownFileMode,
  shouldSendAsMarkdownFile,
} from './markdown.mjs';
import {
  DEFAULT_MEDIA_GROUP_DEBOUNCE_MS,
  DEFAULT_MEDIA_GROUP_MAX_ITEMS,
  DEFAULT_MEDIA_GROUP_MAX_WAIT_MS,
  buildMediaGroupPromptBlocks,
  classifyMediaGroupMessage,
  combineMediaGroupCaptions,
  extractMediaGroupId,
  sortMediaGroupMessages,
} from './media-group.mjs';
import {
  evaluateSessionEditEligibility,
  evaluateThreeZoneCommandEligibility,
  evaluateThreeZoneReadEligibility,
  isPathInside,
} from './policy.mjs';
import {
  bindTelegramTopicInRegistry,
  findTelegramTopicInRegistry,
  formatRegistrySummary,
  listRegisteredRoles,
  loadRoleMcpServers,
  resolveSessionRole,
  setProjectDefaultRole,
  syncSessionRoleOverride,
} from './registry.mjs';
import { loadTopicsState } from './routing.mjs';
import { makeTopicKey, removeDaemonPid, writeDaemonPid } from './runtime.mjs';
import {
  discoverWorkspaces,
  getTopicBinding,
  resolveWorkspaceInput,
  upsertTopicBinding,
} from './session-store.mjs';
import {
  buildAcpPermissionKeyboard,
  buildAcpQuestionKeyboard,
  createTelegramClientFromConfig,
  escapeHtml,
  formatAcpPermissionHtml,
  formatAcpQuestionHtml,
  formatAcpWorkingHtml,
  formatAgentMessageChunks,
  formatToolUpdateHtml,
  formatVoiceTranscriptHtml,
} from './telegram.mjs';
import {
  DEFAULT_LOCAL_CACHE_PRUNE_INTERVAL_MS,
  formatTelegramApiSummary,
  pruneLocalBotApiCache,
  waitForLocalBotApiReady,
} from './local-bot-api.mjs';
import {
  DEFAULT_BLOCKED_DOCUMENT_EXTENSIONS,
  DEFAULT_DOCUMENT_MAX_BYTES,
  buildDocumentPromptBlocks,
  classifyDocumentType,
  classifyDocumentTypeFromFile,
  extractTelegramDocument,
  prepareDocumentStagingTarget,
  stageTelegramDocumentFile,
  validateTelegramDocument,
} from './document.mjs';
import {
  DEFAULT_OUTBOUND_MAX_BYTES,
  DEFAULT_OUTBOUND_MAX_FILES_PER_TURN,
  deliverOutboundFiles,
  extractOutboundDirectives,
} from './outbound.mjs';
import {
  buildRemindCreatedKeyboard,
  buildRemindListKeyboard,
  buildRemindPostCancelKeyboard,
  createRemindClient,
  formatRemindCancelledHtml,
  formatRemindConfigSummary,
  formatRemindCreatedHtml,
  formatRemindHelpHtml,
  formatRemindListHtml,
  formatRemindStatusHtml,
  isValidReminderId,
  parseRemindCommandArgs,
} from './remind.mjs';
import {
  createServiceWatchdog,
  inspectCallerSystemdService,
} from './service.mjs';
import {
  buildVideoPromptBlocks,
  extractTelegramVideo,
  isStagedMediaReadPermission,
  prepareVideoStagingTarget,
  stageTelegramVideoFile,
  validateTelegramVideo,
} from './video.mjs';
import {
  DEFAULT_VOICE_TRANSCRIBE_TIMEOUT_SECONDS,
  buildAcpAudioPromptBlocks,
  buildAcpTranscribeOnlyPromptBlocks,
  buildPreTranscribedVoicePrompt,
  cleanAcpTranscriptOutput,
  detectLocalWhisperBinary,
  extensionForAudioMimeType,
  extractTelegramAudio,
  formatBytesCompact,
  formatDurationCompact,
  normalizeVoiceProvider,
  resolveVoiceExecutionMode,
  selectFastTranscribeModel,
  selectLowestThoughtLevel,
  transcribeWithLocalStt,
  validateTelegramAudio,
} from './voice.mjs';

const BOT_COMMANDS = [
  { command: 'status', description: 'Show ACP engine, workspace, model, mode & quotas' },
  { command: 'limits', description: 'Show live Antigravity model quotas & reset timers' },
  { command: 'project', description: 'Switch project workspace directory' },
  { command: 'files', description: 'Browse, download, upload, copy paths & manage VPS folders (zero LLM)' },
  { command: 'remind', description: 'Schedule, list & cancel Telegram voice call reminders (zero LLM)' },
  { command: 'role', description: 'Switch active role & isolated MCP profile' },
  { command: 'sessions', description: 'List & resume recent Antigravity sessions' },
  { command: 'new', description: 'Start a fresh session in the current workspace' },
  { command: 'fork', description: 'Branch a new chat with full cloned conversation history' },
  { command: 'cancel', description: 'Cancel the currently running turn' },
  { command: 'model', description: 'Switch AI model for this chat/topic' },
  { command: 'mode', description: 'Switch permission mode (default / accept-edits / auto / plan)' },
  { command: 'autonomy', description: 'Switch 3-Zone Autonomy policy (prompt / three-zone)' },
  { command: 'effort', description: 'Switch thinking effort level' },
  { command: 'verbose', description: 'Set tool activity display (compact / quiet / verbose)' },
  { command: 'voice', description: 'Configure voice notes (auto / acp / stt & transcript echo)' },
  { command: 'md', description: 'Set long/table reply .md file mode (auto / always / off)' },
  { command: 'help', description: 'Show Telegram-only workflow commands' },
];

const BUILTIN_COMMANDS = new Set(BOT_COMMANDS.map((c) => c.command));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shortId(id) {
  const s = String(id ?? '').trim();
  return s ? s.slice(0, 8) : 'none';
}

function formatTokenCount(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(Math.round(num));
}

export function isAuthorizedTelegramSender({ chat, from }, config) {
  if (!chat || !from || from.is_bot) return false;
  const chatId = chat.id != null ? String(chat.id) : '';
  const fromId = from.id != null ? String(from.id) : '';
  const chatType = String(chat.type ?? '');

  if (!chatId || !fromId) return false;

  if (chatType === 'group' || chatType === 'supergroup') {
    const knownChats = getKnownChatIds(config);
    if (knownChats.size > 0 && !knownChats.has(chatId)) return false;
    return (
      Array.isArray(config.allowedUserIds) &&
      config.allowedUserIds.length > 0 &&
      config.allowedUserIds.includes(fromId)
    );
  }

  if (chatType === 'private') {
    if (config.chatId && String(config.chatId) !== chatId) return false;
    if (Array.isArray(config.allowedUserIds) && config.allowedUserIds.length > 0) {
      return config.allowedUserIds.includes(fromId);
    }
    return true;
  }

  return false;
}

export function parseSlashCommand(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('/')) return null;
  const match = trimmed.match(/^\/([a-zA-Z0-9_-]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  return {
    command: match[1].toLowerCase(),
    args: (match[2] ?? '').trim(),
    raw: trimmed,
  };
}

export function classifyToolKind(update = {}) {
  const kind = String(update.kind ?? '').toLowerCase();
  const name = String(update.name ?? '').toLowerCase();
  if (kind === 'read' || kind === 'search' || /^(read_file|view_file|list_dir|grep_search|find_by_name)$/.test(name)) {
    return 'read';
  }
  if (kind === 'edit' || kind === 'delete' || kind === 'move' || /^(write_file|edit_file|delete_file|replace)/.test(name)) {
    return 'edit';
  }
  if (kind === 'execute' || /^(run_command|bash|shell|execute_command)$/.test(name)) {
    return 'execute';
  }
  return 'other';
}

const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'canceled']);

/**
 * Returns true when an ACP tool_call / tool_call_update status indicates that
 * the tool invocation has already finished (resolved, failed, or cancelled)
 * and is no longer awaiting user interaction.
 */
export function isTerminalToolStatus(status) {
  return TERMINAL_TOOL_STATUSES.has(String(status ?? '').trim().toLowerCase());
}

function flattenAskedQuestionEntries(entries) {
  const flattened = [];
  for (const qs of entries.values()) {
    if (Array.isArray(qs) && qs.length > 0) {
      flattened.push(...qs);
    }
  }
  return flattened;
}

export function extractAskQuestions(update = {}) {
  if (String(update?.name ?? '') !== 'ask_question') return [];
  const candidates = [update?.rawInput?.questions, update?.args?.questions];
  for (let qs of candidates) {
    for (let i = 0; i < 2 && typeof qs === 'string'; i += 1) {
      try {
        qs = JSON.parse(qs);
      } catch {
        break;
      }
    }
    if (Array.isArray(qs) && qs.length > 0) {
      return qs.filter((q) => q && typeof q.question === 'string' && q.question.trim());
    }
  }
  return [];
}

/**
 * Strips the auto-generated plain-text question block that `agy acp` appends
 * right after an `ask_question` tool call so Telegram doesn't duplicate the
 * interactive option card.
 */
export function stripDuplicateAskQuestionText(assistantText, questions = []) {
  let cleaned = String(assistantText ?? '');
  if (!cleaned.trim() || !Array.isArray(questions) || questions.length === 0) {
    return cleaned.trim();
  }
  for (const q of questions) {
    const qText = String(q?.question ?? '').trim();
    if (!qText) continue;
    const opts = Array.isArray(q?.options) ? q.options : [];
    const blockLines = [qText, ...opts.map((opt, idx) => `- [${idx + 1}] ${String(opt)}`)];
    const block = blockLines.join('\n');
    const idx = cleaned.lastIndexOf(block);
    if (idx !== -1) {
      cleaned = `${cleaned.slice(0, idx)}${cleaned.slice(idx + block.length)}`;
    }
  }
  return cleaned.trim();
}

function summarizeToolLabel(update = {}) {
  const name = String(update.name || update.kind || 'tool');
  const title = String(update.title || '').trim();
  const args = update.args ?? update.rawInput ?? {};
  const cmd = String(args.CommandLine ?? args.command ?? '').trim();
  const file = String(args.Path ?? args.TargetFile ?? args.file_path ?? '').trim();
  if (cmd) return `${name}: ${cmd}`;
  if (file) return `${name}: ${path.basename(file)}`;
  if (title && title !== name) return `${name}: ${title}`;
  return name;
}

function extractConfigValue(configOptions, id) {
  const item = (Array.isArray(configOptions) ? configOptions : []).find((c) => c.id === id);
  return item?.currentValue ?? '';
}

function findConfigOption(configOptions, id) {
  return (Array.isArray(configOptions) ? configOptions : []).find((c) => c.id === id) ?? null;
}

/**
 * Core stateful Telegram <-> ACP controller. Decoupled from the polling loop so
 * every flow (turns, permissions, ask_question pickers, commands, photos) is
 * directly unit- and integration-testable.
 */
export function createAcpTelegramController({
  config,
  tgClient,
  acpClient,
  limitsProvider = null,
  remindClient = null,
  inspectCallerService = inspectCallerSystemdService,
  transcribeVoice = transcribeWithLocalStt,
  detectWhisperBinary = detectLocalWhisperBinary,
  sharedSkillsDir = DEFAULT_SHARED_SKILLS_DIR,
}) {
  const stateDir = config.stateDir;
  ensureStateDirs(stateDir);
  const limits =
    limitsProvider ??
    createLimitsProvider({
      agyBin: config.acp?.agyBin || 'agy',
      cwd: config.acp?.defaultWorkspace || config.rootDir || process.cwd(),
    });
  const remind = remindClient ?? createRemindClient({ config });

  // Runtime maps
  const liveSessions = new Set(); // sessionIds currently loaded in live acpClient
  const resumingSessions = new Set(); // sessionIds currently replaying during resume
  const sessionToTopic = new Map(); // sessionId -> topicKey
  const topicMetaCache = new Map(); // topicKey -> { topicName, topicNameSource, topicIconColor, topicIconCustomEmojiId, topicIconSource }
  function readStoredTopicMeta(key, binding = null) {
    const cached = topicMetaCache.get(key);
    const isAuthName = (s) => s === 'edited' || s === 'manual';
    const isAuthIcon = (s) => s === 'edited' || s === 'manual';
    const cachedNameAuth = isAuthName(cached?.topicNameSource);
    const bindingNameAuth = isAuthName(binding?.topicNameSource);
    const cachedIconAuth = isAuthIcon(cached?.topicIconSource);
    const bindingIconAuth = isAuthIcon(binding?.topicIconSource);
    return {
      topicName: cachedNameAuth
        ? cached.topicName
        : bindingNameAuth
          ? binding.topicName
          : binding?.topicName || cached?.topicName || '',
      topicNameSource: cachedNameAuth
        ? cached.topicNameSource
        : binding?.topicNameSource || cached?.topicNameSource || '',
      topicIconColor: binding?.topicIconColor ?? cached?.topicIconColor ?? null,
      topicIconCustomEmojiId: cachedIconAuth
        ? cached.topicIconCustomEmojiId
        : bindingIconAuth
          ? binding.topicIconCustomEmojiId
          : binding?.topicIconCustomEmojiId || cached?.topicIconCustomEmojiId || '',
      topicIconSource: cachedIconAuth
        ? cached.topicIconSource
        : binding?.topicIconSource || cached?.topicIconSource || '',
    };
  }
  const topicConfigOptions = new Map(); // topicKey -> latest ACP configOptions[]
  const activeTurns = new Map(); // topicKey -> turn state
  const MAX_PENDING_FORKS_PER_TOPIC = 3;
  const pendingForks = new Map(); // topicKey -> Array<QueuedForkEntry>
  const pendingForkById = new Map(); // queueId -> QueuedForkEntry
  const drainingPendingForks = new Set(); // topicKey currently draining
  const pendingMediaGroups = new Map(); // groupKey -> buffer entry (REQ-ACP-031)
  const activeMediaGroupFlushes = new Map(); // topicKey -> { mediaGroupId, cancelled, cancel }
  const rejectedMediaGroups = new Map(); // groupKey -> expiresAtMs
  const fileNavMediaGroupTargets = new Map(); // groupKey -> { uploadTarget, expiresAtMs }
  const inFlightEnsureSession = new Map(); // topicKey -> Promise<sessionInfo> (REQ-ACP-028 dedup)
  const draftUnsupportedChats = new Set(); // chatIds where Telegram rejected sendMessageDraft (REQ-ACP-029)
  let nextStreamDraftId = Math.max(1, Math.floor(Date.now() % 1_000_000_000));

  function allocateStreamDraftId() {
    nextStreamDraftId = (nextStreamDraftId % 2_000_000_000) + 1;
    return nextStreamDraftId;
  }

  function createStreamSegment(draftId) {
    return {
      id: draftId,
      chunks: [],
      sealed: false,
      streamMessageId: null,
      usingNativeDraft: false,
      nativeDraftFailed: false,
      sendingStream: false,
      streamDirty: false,
      lastStreamEditAt: 0,
      lastStreamHtml: '',
      streamTimer: null,
      streamBackoffUntil: 0,
      streamInFlightPromise: null,
    };
  }

  function hasPendingPermissionForTopic(topicKey) {
    for (const p of pendingPermissions.values()) {
      if (p.topicKey === topicKey) return true;
    }
    return false;
  }

  function segmentHasContentOrDraft(seg) {
    return Boolean(
      seg &&
        (seg.chunks.join('').trim().length > 0 ||
          seg.streamMessageId ||
          seg.usingNativeDraft ||
          seg.streamInFlightPromise)
    );
  }

  function enqueueTurnDelivery(turn, fn) {
    const next = turn.deliveryChain.then(fn, fn);
    turn.deliveryChain = next.catch(() => {});
    return next;
  }

  function removePendingForkEntry(entry) {
    if (!entry) return;
    pendingForkById.delete(entry.id);
    const queue = pendingForks.get(entry.topicKey);
    if (!queue) return;
    const idx = queue.indexOf(entry);
    if (idx !== -1) {
      queue.splice(idx, 1);
    }
    if (queue.length === 0) {
      pendingForks.delete(entry.topicKey);
    }
  }

  async function cancelPendingForksForTopic(topicKey, { editMessages = true } = {}) {
    const queue = pendingForks.get(topicKey);
    if (!queue || queue.length === 0) return 0;
    const entries = queue.splice(0, queue.length);
    pendingForks.delete(topicKey);
    for (const entry of entries) {
      entry.cancelled = true;
      pendingForkById.delete(entry.id);
      if (editMessages && entry.statusMessageId && typeof tgClient.editMessageText === 'function') {
        await tgClient
          .editMessageText({
            chatId: entry.chatId,
            messageId: entry.statusMessageId,
            html: '🛑 <b>Queued /fork cancelled.</b>',
            replyMarkup: { inline_keyboard: [] },
          })
          .catch(() => {});
      }
    }
    return entries.length;
  }

  async function enqueuePendingFork({
    topicKey,
    chatId,
    messageThreadId,
    cmdArgs,
    msg,
    reason,
    detailHtml,
  }) {
    const current = pendingForks.get(topicKey) || [];
    if (current.length >= MAX_PENDING_FORKS_PER_TOPIC) {
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        replyToMessageId: msg?.message_id ?? null,
        html: `⏳ <b>Already have ${MAX_PENDING_FORKS_PER_TOPIC} queued /fork requests for this chat.</b> Wait for the turn to finish or cancel one.`,
        disableNotification: true,
      });
      return { handled: true, command: 'fork', reason: 'queue_full' };
    }

    const id = crypto.randomBytes(4).toString('hex');
    const entry = {
      id,
      topicKey,
      chatId: String(chatId),
      messageThreadId,
      cmdArgs,
      msg,
      reason,
      statusMessageId: null,
      cancelled: false,
      createdAt: Date.now(),
    };
    current.push(entry);
    pendingForks.set(topicKey, current);
    pendingForkById.set(id, entry);

    const sent = await tgClient.sendMessage({
      chatId,
      messageThreadId,
      replyToMessageId: msg?.message_id ?? null,
      html: detailHtml,
      replyMarkup: {
        inline_keyboard: [
          [
            {
              text: '❌ Cancel queued fork',
              callback_data: `ac:fork:cancel:${id}`,
            },
          ],
        ],
      },
      disableNotification: true,
    });
    entry.statusMessageId = sent?.message_id ?? null;

    if (
      !entry.cancelled &&
      !activeTurns.has(topicKey) &&
      !activeMediaGroupFlushes.has(topicKey) &&
      !controllerShuttingDown
    ) {
      void drainPendingForks(topicKey);
    }

    return {
      handled: true,
      command: 'fork',
      reason: 'queued',
      queueId: id,
      queueReason: reason,
    };
  }

  async function drainPendingForks(topicKey) {
    if (drainingPendingForks.has(topicKey) || controllerShuttingDown) return;
    drainingPendingForks.add(topicKey);
    try {
      while (
        !controllerShuttingDown &&
        !activeTurns.has(topicKey) &&
        !activeMediaGroupFlushes.has(topicKey)
      ) {
        const queue = pendingForks.get(topicKey);
        if (!queue || queue.length === 0) break;
        const entry = queue.shift();
        if (queue.length === 0) {
          pendingForks.delete(topicKey);
        }
        pendingForkById.delete(entry.id);
        if (entry.cancelled) continue;
        if (entry.statusMessageId && typeof tgClient.editMessageText === 'function') {
          await tgClient
            .editMessageText({
              chatId: entry.chatId,
              messageId: entry.statusMessageId,
              html: '🌿 <b>Running queued /fork…</b>',
              replyMarkup: { inline_keyboard: [] },
            })
            .catch(() => {});
        }
        try {
          await executeForkCommand({
            chatId: entry.chatId,
            messageThreadId: entry.messageThreadId,
            cmdArgs: entry.cmdArgs,
            msg: entry.msg,
            isQueuedExecution: true,
          });
        } catch {
          // Keep draining remaining queued forks on unexpected errors
        }
      }
    } finally {
      drainingPendingForks.delete(topicKey);
    }
  }

  async function executeForkCommand({
    chatId,
    messageThreadId,
    cmdArgs = '',
    msg = null,
    isQueuedExecution = false,
  }) {
    const topicKey = makeTopicKey(chatId, messageThreadId);
    const parentBinding = getTopicBinding(chatId, messageThreadId, stateDir);
    const parentSessionId = String(
      activeTurns.get(topicKey)?.sessionId || parentBinding?.sessionId || ''
    ).trim();
    if (!parentSessionId) {
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: 'ℹ️ <b>No active session in this chat yet.</b> Send a message first, then run /fork to branch from it.',
        disableNotification: true,
      });
      return { handled: true, command: 'fork', reason: 'no_session' };
    }

    if (typeof acpClient.forkSession !== 'function') {
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: '❌ <b>Session forking is not supported by the active ACP client.</b>',
        disableNotification: true,
      });
      return { handled: true, command: 'fork', reason: 'unsupported' };
    }

    const {
      mode: forkMode,
      note: forkNote,
      anchorUrl: explicitAnchorUrl,
      anchorMessageId: explicitUrlMessageId,
    } = parseForkCommandArgs(cmdArgs);

    const shouldAttemptNewTopic =
      forkMode !== 'inplace' &&
      typeof tgClient.createForumTopic === 'function' &&
      msg?.chat?.is_forum !== false;

    const isMediaFlushActive = activeMediaGroupFlushes.has(topicKey);
    const isTurnActive = activeTurns.has(topicKey);

    if (isMediaFlushActive) {
      return enqueuePendingFork({
        topicKey,
        chatId,
        messageThreadId,
        cmdArgs,
        msg,
        reason: 'media_flush_busy',
        detailHtml:
          '⏳ <b>Fork queued.</b> Waiting for the incoming media album to finish before creating the branch.',
      });
    }

    if (isTurnActive && !shouldAttemptNewTopic) {
      return enqueuePendingFork({
        topicKey,
        chatId,
        messageThreadId,
        cmdArgs,
        msg,
        reason: 'inplace_busy',
        detailHtml:
          forkMode === 'inplace'
            ? '⏳ <b>In-place /fork queued.</b> Will branch here automatically once the running turn finishes.'
            : '⏳ <b>Fork queued.</b> Forum topics are unavailable in this chat — will branch in-place once the running turn finishes.',
      });
    }

    const safeParentBinding = parentBinding || {};
    const cwd = safeParentBinding.cwd || resolveInitialCwd(chatId, messageThreadId);
    const projectName = safeParentBinding.projectName || path.basename(cwd) || cwd;

    // Preserve exact active role & isolated MCP profile from parent chat (REQ-ACP-021)
    const parentRoleInfo = resolveEffectiveRole(
      chatId,
      messageThreadId,
      cwd,
      safeParentBinding,
      safeParentBinding.roleId || safeParentBinding.roleOverride || ''
    );
    const mcpServers = parentRoleInfo.profileName
      ? loadRoleMcpServers(parentRoleInfo.profileName, config)
      : [];

    const resolvedParentMeta = mergeTopicMetadata(
      readStoredTopicMeta(topicKey, safeParentBinding),
      extractLiveTopicMetaFromMessage(msg)
    );
    const parentKnownForkShortId = String(safeParentBinding.forkShortId ?? '').trim();
    const rawParentName = resolvedParentMeta.topicName || projectName || 'Chat';
    const parentBaseName =
      stripForkDecorations(rawParentName, { knownShortId: parentKnownForkShortId }) ||
      projectName ||
      'Chat';
    const parentIconColor = resolvedParentMeta.topicIconColor;
    const parentIconCustomEmojiId = resolvedParentMeta.topicIconCustomEmojiId;
    const forkShortId = generateForkShortId();
    const branchTitle = buildForkTopicName({
      baseName: rawParentName,
      shortId: forkShortId,
      knownShortId: parentKnownForkShortId,
      note: forkNote,
    });

    const chatUsername = String(msg?.chat?.username ?? '').trim();
    const resolvedAnchor = resolveForkAnchorMessageId(msg, messageThreadId);
    const anchorMessageId = explicitAnchorUrl
      ? explicitUrlMessageId ?? resolvedAnchor.messageId
      : resolvedAnchor.messageId;
    const isExplicitReply = Boolean(explicitAnchorUrl) || resolvedAnchor.isExplicitReply;
    const parentDeepLink =
      explicitAnchorUrl ||
      buildTelegramMessageDeepLink({
        chatId,
        chatUsername,
        messageThreadId,
        messageId: anchorMessageId,
      });

    let forkedSessionId = '';
    let forkedResult = null;
    try {
      if (parentRoleInfo.roleId) {
        syncSessionRoleOverride({ cwd, roleId: parentRoleInfo.roleId }, config);
      }
      forkedResult = await acpClient.forkSession({
        sessionId: parentSessionId,
        cwd,
        ...(mcpServers.length > 0 ? { mcpServers } : {}),
      });
      forkedSessionId = String(forkedResult?.sessionId ?? '').trim();
      if (!forkedSessionId) {
        throw new Error('ACP session/fork did not return a sessionId');
      }
      if (parentRoleInfo.roleId) {
        syncSessionRoleOverride(
          { sessionId: forkedSessionId, roleId: parentRoleInfo.roleId, cwd, clearCwd: true },
          config
        );
      }
    } catch (err) {
      if (parentRoleInfo.roleId) {
        syncSessionRoleOverride({ cwd, clearCwd: true }, config);
      }
      if (isTurnActive && !isQueuedExecution) {
        if (activeTurns.has(topicKey) || activeMediaGroupFlushes.has(topicKey)) {
          return enqueuePendingFork({
            topicKey,
            chatId,
            messageThreadId,
            cmdArgs,
            msg,
            reason: 'acp_mid_turn_error',
            detailHtml: `⏳ <b>Mid-turn /fork deferred to queue.</b> ACP could not fork while busy (<code>${escapeHtml(String(err?.message || err).slice(0, 140))}</code>) — will create the branch automatically once the current turn finishes.`,
          });
        }
        return executeForkCommand({
          chatId,
          messageThreadId,
          cmdArgs,
          msg,
          isQueuedExecution: true,
        });
      }
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        replyToMessageId: msg?.message_id ?? null,
        html: `❌ <b>Failed to fork session:</b> <code>${escapeHtml(err?.message || err)}</code>`,
        disableNotification: true,
      });
      return { handled: true, command: 'fork', reason: 'fork_error' };
    }

    // Try creating a dedicated Telegram Forum Topic unless `/fork here` or chat explicitly disables forums
    let newThreadId = null;
    let createdTopicMeta = null;
    let usedParentCustomEmoji = Boolean(parentIconCustomEmojiId);
    let topicFallbackReason = '';

    if (shouldAttemptNewTopic) {
      try {
        let createdTopic = null;
        try {
          createdTopic = await tgClient.createForumTopic({
            chatId,
            name: branchTitle,
            ...(parentIconColor != null ? { iconColor: parentIconColor } : {}),
            ...(parentIconCustomEmojiId ? { iconCustomEmojiId: parentIconCustomEmojiId } : {}),
          });
        } catch (iconErr) {
          const errMsg = String(iconErr?.message || iconErr || '');
          const isNonRetryableForumError =
            /not a forum|not enough rights|have no rights|forbidden|chat not found/i.test(
              errMsg
            );
          if (parentIconCustomEmojiId && !isNonRetryableForumError) {
            // Retry without custom emoji if Telegram rejects a non-standard premium icon
            usedParentCustomEmoji = false;
            createdTopic = await tgClient.createForumTopic({
              chatId,
              name: branchTitle,
              ...(parentIconColor != null ? { iconColor: parentIconColor } : {}),
            });
          } else {
            throw iconErr;
          }
        }
        if (createdTopic?.message_thread_id != null) {
          newThreadId = Number(createdTopic.message_thread_id);
          createdTopicMeta = createdTopic;
        }
      } catch (err) {
        topicFallbackReason = String(err?.message || err || 'topics_unavailable');
      }
    }

    if (newThreadId == null && (activeTurns.has(topicKey) || activeMediaGroupFlushes.has(topicKey))) {
      if (typeof acpClient.closeSession === 'function') {
        await acpClient.closeSession({ sessionId: forkedSessionId }).catch(() => {});
      }
      return enqueuePendingFork({
        topicKey,
        chatId,
        messageThreadId,
        cmdArgs,
        msg,
        reason: 'topic_unavailable_busy',
        detailHtml:
          '⏳ <b>Fork queued.</b> Could not create a new forum topic while a turn is running — will branch in-place automatically once the current turn finishes.',
      });
    }

    const inheritedPatch = {
      sessionId: forkedSessionId,
      cwd,
      projectName,
      model: safeParentBinding.model || '',
      thoughtLevel: safeParentBinding.thoughtLevel || '',
      mode: safeParentBinding.mode || '',
      autonomyPolicy: safeParentBinding.autonomyPolicy || '',
      verbosity: safeParentBinding.verbosity || '',
      markdownFileMode: safeParentBinding.markdownFileMode || '',
      voiceProvider: safeParentBinding.voiceProvider || '',
      voiceEchoTranscript: safeParentBinding.voiceEchoTranscript ?? null,
      voiceAcpPreTranscribe: safeParentBinding.voiceAcpPreTranscribe ?? null,
      ...(parentRoleInfo.roleId
        ? { roleId: parentRoleInfo.roleId, roleOverride: parentRoleInfo.roleId }
        : {}),
      // Always reset temporary session grants fail-closed on a new branch
      editGrantSessionId: '',
      zoneAGrantSessionId: '',
      parentSessionId,
      parentTopicKey: topicKey,
      parentThreadId: messageThreadId,
      parentMessageId: anchorMessageId,
      parentDeepLink,
      forkShortId,
      title: branchTitle,
      usage: safeParentBinding.usage ?? null,
    };

    const roleLabel = parentRoleInfo.roleId || 'default';
    const modelLabel =
      safeParentBinding.model || config.acp?.defaultModel || 'server default';

    if (newThreadId != null) {
      const targetTopicKey = makeTopicKey(chatId, newThreadId);
      const forkedIconColor =
        createdTopicMeta?.icon_color != null
          ? Number(createdTopicMeta.icon_color)
          : parentIconColor;
      const forkedIconCustomEmojiId = String(
        createdTopicMeta?.icon_custom_emoji_id ??
          (usedParentCustomEmoji ? parentIconCustomEmojiId : '')
      ).trim();
      const forkedTopicMeta = {
        topicName: branchTitle,
        topicNameSource: 'created',
        topicIconColor: forkedIconColor,
        topicIconCustomEmojiId: forkedIconCustomEmojiId,
        topicIconSource: 'created',
      };
      liveSessions.add(forkedSessionId);
      sessionToTopic.set(forkedSessionId, targetTopicKey);
      topicMetaCache.set(targetTopicKey, forkedTopicMeta);

      const savedFork = upsertTopicBinding(
        chatId,
        newThreadId,
        {
          ...inheritedPatch,
          ...forkedTopicMeta,
        },
        stateDir
      );

      if (Array.isArray(forkedResult?.configOptions)) {
        await applySessionPreferences(
          forkedSessionId,
          targetTopicKey,
          chatId,
          newThreadId,
          savedFork,
          forkedResult.configOptions
        );
      }

      const welcomeLines = [
        `🌿 <b>Forked from</b> <code>${escapeHtml(parentBaseName)}</code> (<code>${escapeHtml(forkShortId)}</code>)`,
        ...(forkNote ? [`<b>Note:</b> ${escapeHtml(forkNote)}`] : []),
        `<b>Role:</b> <code>${escapeHtml(roleLabel)}</code> · <b>Model:</b> <code>${escapeHtml(modelLabel)}</code> · <b>Workspace:</b> <code>${escapeHtml(projectName)}</code>`,
        isTurnActive
          ? '<i>Cloned session history up to this fork point (parent turn is still running — its final reply will stay in the parent topic).</i>'
          : '<i>Full parent dialogue cloned in session memory — continue directly below.</i>',
      ];
      const welcomeMarkup = parentDeepLink
        ? {
            inline_keyboard: [
              [
                {
                  text: isExplicitReply
                    ? `↩️ Jump to referenced message in ${parentBaseName}`
                    : `↩️ Jump to fork point in ${parentBaseName}`,
                  url: parentDeepLink,
                },
              ],
            ],
          }
        : undefined;

      const welcomeSent = await tgClient.sendMessage({
        chatId,
        messageThreadId: newThreadId,
        html: welcomeLines.join('\n'),
        replyMarkup: welcomeMarkup,
        disableNotification: true,
      });

      const branchDeepLink = buildTelegramMessageDeepLink({
        chatId,
        chatUsername,
        messageThreadId: newThreadId,
        messageId: welcomeSent?.message_id ?? null,
      });
      const parentReplyMarkup = branchDeepLink
        ? {
            inline_keyboard: [
              [
                {
                  text: `Open ${branchTitle}`,
                  url: branchDeepLink,
                },
              ],
            ],
          }
        : undefined;

      const parentNoticeHtml = isTurnActive
        ? `🌿 <b>Branch created (mid-turn):</b> <code>${escapeHtml(branchTitle)}</code>\n` +
          `<i>Cloned history up to fork point — parent turn continues undisturbed</i> (<code>${escapeHtml(roleLabel)}</code> · <code>${escapeHtml(projectName)}</code> · <code>#${escapeHtml(shortId(forkedSessionId))}</code>)`
        : `🌿 <b>Branch created:</b> <code>${escapeHtml(branchTitle)}</code>\n` +
          `<i>Cloned full history</i> (<code>${escapeHtml(roleLabel)}</code> · <code>${escapeHtml(projectName)}</code> · <code>#${escapeHtml(shortId(forkedSessionId))}</code>)`;

      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        replyToMessageId: msg?.message_id ?? null,
        html: parentNoticeHtml,
        replyMarkup: parentReplyMarkup,
        disableNotification: true,
      });

      return {
        handled: true,
        command: 'fork',
        mode: 'topic',
        midTurn: isTurnActive,
        queuedExecution: isQueuedExecution,
        sessionId: forkedSessionId,
        messageThreadId: newThreadId,
        branchTitle,
        parentDeepLink,
        branchDeepLink,
      };
    }

    // In-place fallback (`/fork here` or non-forum chats without topic permissions)
    sessionEditGrants.delete(parentSessionId);
    sessionZoneAGrants.delete(parentSessionId);
    seenAskIdsBySession.delete(parentSessionId);
    liveSessions.add(forkedSessionId);
    sessionToTopic.set(forkedSessionId, topicKey);

    const savedInPlace = upsertTopicBinding(
      chatId,
      messageThreadId,
      inheritedPatch,
      stateDir
    );

    if (Array.isArray(forkedResult?.configOptions)) {
      await applySessionPreferences(
        forkedSessionId,
        topicKey,
        chatId,
        messageThreadId,
        savedInPlace,
        forkedResult.configOptions
      );
    }

    const inPlaceLines = [
      `🌿 <b>Branched in-place:</b> <code>${escapeHtml(branchTitle)}</code>`,
      ...(forkNote ? [`<b>Note:</b> ${escapeHtml(forkNote)}`] : []),
      `<b>Session:</b> <code>#${escapeHtml(shortId(forkedSessionId))}</code> · <b>Role:</b> <code>${escapeHtml(roleLabel)}</code> · <b>Workspace:</b> <code>${escapeHtml(projectName)}</code>`,
      topicFallbackReason
        ? '<i>Forum topics unavailable here — switched in-place. Parent session remains resumable via /sessions.</i>'
        : '<i>Switched in-place with full cloned history. Parent session remains resumable via /sessions.</i>',
    ];
    const inPlaceMarkup = parentDeepLink
      ? {
          inline_keyboard: [
            [
              {
                text: isExplicitReply ? '↩️ Jump to referenced message' : '↩️ Jump to fork point',
                url: parentDeepLink,
              },
            ],
          ],
        }
      : undefined;

    await tgClient.sendMessage({
      chatId,
      messageThreadId,
      replyToMessageId: msg?.message_id ?? null,
      html: inPlaceLines.join('\n'),
      replyMarkup: inPlaceMarkup,
      disableNotification: true,
    });

    return {
      handled: true,
      command: 'fork',
      mode: 'inplace',
      queuedExecution: isQueuedExecution,
      sessionId: forkedSessionId,
      branchTitle,
      parentDeepLink,
    };
  }
  const activeTranscribeSessions = new Map(); // sessionId -> { chunks: [], topicKey, cancelled }
  const activeVoicePrep = new Map(); // topicKey -> { sessionId, cancelled, cancel }
  const internalTranscribeSessionIds = new Set(); // hidden from /sessions
  const voiceSttCwd = path.join(stateDir, 'voice-stt-cwd');
  const WARM_TRANSCRIBE_TTL_MS = 15 * 60 * 1000;
  let warmTranscribeSlot = null; // { sessionId, engine, modelOverride, createdAt } (REQ-ACP-030)
  let warmTranscribeInFlight = null;
  let controllerShuttingDown = false;
  const pendingPermissions = new Map(); // reqId -> permission record
  const sessionEditGrants = new Set(); // sessionIds with one-time workspace edit approval
  const sessionZoneAGrants = new Set(); // sessionIds with one-time Zone A command approval
  const pendingQuestions = new Map(); // questionId -> question wizard record
  const topicActiveQuestion = new Map(); // topicKey -> questionId
  const seenAskIdsBySession = new Map(); // sessionId -> Set<toolCallId> already handled/resolved
  const menuCache = new Map(); // menuId -> { createdAt, chatId, messageThreadId, items }
  const fileNavStore = createFileNavigatorStore({
    stateDir,
    maxEntries: config.files?.maxStateEntries ?? DEFAULT_FILES_MAX_STATE_ENTRIES,
  });
  const activeFileDownloads = new Set(); // debounce double-taps per nav/path during uploads
  const activeFileDeletes = new Set(); // debounce double-taps during folder deletion

  // REQ-ACP-020: Dynamic ACP slash command & skill registry (zero hardcoded skill names)
  const cachedAcpCommands = loadCachedAcpCommands(stateDir);
  const initialAcpCommands =
    cachedAcpCommands.length > 0
      ? cachedAcpCommands
      : discoverSharedSkillCommands(sharedSkillsDir);
  let commandRegistry = buildMergedTelegramCommands({
    builtinCommands: BOT_COMMANDS,
    acpCommands: initialAcpCommands,
  });
  let lastSyncedCommandsFingerprint = '';
  let commandSyncChain = Promise.resolve();

  function syncTelegramCommands({ force = false } = {}) {
    if (typeof tgClient.setMyCommands !== 'function') {
      return Promise.resolve({ synced: false, reason: 'unsupported' });
    }
    const snapshot = commandRegistry;
    if (!force && snapshot.fingerprint === lastSyncedCommandsFingerprint) {
      return Promise.resolve({
        synced: false,
        reason: 'unchanged',
        count: snapshot.commands.length,
      });
    }
    const run = async () => {
      const current = commandRegistry;
      if (!force && current.fingerprint === lastSyncedCommandsFingerprint) {
        return {
          synced: false,
          reason: 'unchanged',
          count: current.commands.length,
        };
      }
      await tgClient.setMyCommands({ commands: current.commands });
      lastSyncedCommandsFingerprint = current.fingerprint;
      return {
        synced: true,
        count: current.commands.length,
        fingerprint: current.fingerprint,
      };
    };
    commandSyncChain = commandSyncChain.then(run, run);
    return commandSyncChain;
  }

  function updateAvailableCommands(rawAvailableCommands) {
    if (!Array.isArray(rawAvailableCommands)) return;
    let normalized;
    try {
      normalized = saveCachedAcpCommands(rawAvailableCommands, stateDir);
    } catch (err) {
      console.error('[tgsync] Could not cache ACP commands:', err?.message || err);
      normalized = rawAvailableCommands;
    }
    commandRegistry = buildMergedTelegramCommands({
      builtinCommands: BOT_COMMANDS,
      acpCommands: normalized,
    });
    syncTelegramCommands().catch((err) => {
      console.error('[tgsync] Could not sync ACP commands to Telegram:', err?.message || err);
    });
  }

  function getSessionSeenAskIds(sessionId) {
    let set = seenAskIdsBySession.get(sessionId);
    if (!set) {
      set = new Set();
      seenAskIdsBySession.set(sessionId, set);
    }
    return set;
  }

  function findAllowOption(options = []) {
    const list = Array.isArray(options) ? options : [];
    return (
      list.find((o) => String(o.kind || '').toLowerCase() === 'allow_once') ||
      list.find((o) => String(o.kind || '').toLowerCase().includes('allow')) ||
      list.find((o) => /^(allow|approve|proceed)$/i.test(String(o.optionId || o.name || '').trim())) ||
      null
    );
  }

  function isSessionEditGrantActive(sessionId, binding = null) {
    if (!sessionId) return false;
    return sessionEditGrants.has(sessionId) || binding?.editGrantSessionId === sessionId;
  }

  function grantSessionEdits(sessionId, chatId, messageThreadId) {
    if (!sessionId) return;
    sessionEditGrants.add(sessionId);
    upsertTopicBinding(chatId, messageThreadId, { editGrantSessionId: sessionId }, stateDir);
  }

  function revokeSessionEdits(sessionId, chatId, messageThreadId) {
    if (sessionId) {
      sessionEditGrants.delete(sessionId);
    }
    upsertTopicBinding(chatId, messageThreadId, { editGrantSessionId: '' }, stateDir);
  }

  function getAutonomyPolicy(binding = null) {
    const candidate = String(binding?.autonomyPolicy || config.acp?.autonomyPolicy || 'prompt')
      .trim()
      .toLowerCase();
    return candidate === 'three-zone' ? 'three-zone' : 'prompt';
  }

  function isSessionZoneAGrantActive(sessionId, binding = null) {
    if (!sessionId) return false;
    return sessionZoneAGrants.has(sessionId) || binding?.zoneAGrantSessionId === sessionId;
  }

  function grantSessionZoneA(sessionId, chatId, messageThreadId) {
    if (!sessionId) return;
    sessionZoneAGrants.add(sessionId);
    upsertTopicBinding(chatId, messageThreadId, { zoneAGrantSessionId: sessionId }, stateDir);
  }

  function getVideoConfig() {
    return {
      enabled: true,
      maxBytes: 20 * 1024 * 1024,
      maxDurationSeconds: 300,
      ...(config.video ?? {}),
    };
  }

  function getDocumentConfig() {
    return {
      enabled: true,
      maxBytes: DEFAULT_DOCUMENT_MAX_BYTES,
      allowedExtensions: [],
      blockedExtensions: [...DEFAULT_BLOCKED_DOCUMENT_EXTENSIONS],
      ...(config.document ?? {}),
    };
  }

  function getOutboundConfig() {
    const rawMd = config.outbound?.markdownFile ?? {};
    return {
      enabled: true,
      maxBytes: DEFAULT_OUTBOUND_MAX_BYTES,
      maxFilesPerTurn: DEFAULT_OUTBOUND_MAX_FILES_PER_TURN,
      ...(config.outbound ?? {}),
      markdownFile: {
        mode: normalizeMarkdownFileMode(rawMd.mode, DEFAULT_MD_FILE_MODE),
        minChars: Number(rawMd.minChars) > 0 ? Number(rawMd.minChars) : DEFAULT_MD_FILE_MIN_CHARS,
        minHeadings:
          rawMd.minHeadings != null && Number(rawMd.minHeadings) >= 0
            ? Number(rawMd.minHeadings)
            : DEFAULT_MD_FILE_MIN_HEADINGS,
        tablesAsFile: rawMd.tablesAsFile !== false && DEFAULT_MD_FILE_TABLES_AS_FILE,
      },
    };
  }

  function getMarkdownFileState(binding = null) {
    const outboundCfg = getOutboundConfig();
    const base = outboundCfg.markdownFile;
    const topicOverride = binding?.markdownFileMode
      ? normalizeMarkdownFileMode(binding.markdownFileMode, '')
      : '';
    const effective = {
      ...base,
      mode: topicOverride || base.mode,
    };
    return { base, topicOverride, effective };
  }

  function buildMarkdownFileMenuPayload(binding = null) {
    const { topicOverride, effective } = getMarkdownFileState(binding);
    const scopeNote = topicOverride ? 'topic override' : 'global default';
    const lines = [
      '📄 <b>Markdown (.md) Reply Delivery</b>',
      '',
      `<b>Mode:</b> <code>${escapeHtml(effective.mode)}</code> (<i>${escapeHtml(scopeNote)}</i>)`,
      `<b>Auto triggers:</b> <code>&gt;${escapeHtml(String(effective.minChars))} chars</code> · <code>tables: ${effective.tablesAsFile ? 'on' : 'off'}</code> · <code>&gt;=${escapeHtml(String(effective.minHeadings))} headings</code>`,
      '',
      '<i>In <code>auto</code> mode, short replies stay regular Telegram messages while long replies, Markdown tables, and multi-heading analyses arrive as readable <code>.md</code> files.</i>',
    ];

    const choices = [
      { value: 'auto', label: '✨ Auto (long, tables, structured)' },
      { value: 'always', label: '📄 Always (every reply as .md)' },
      { value: 'off', label: '💬 Off (always inline text)' },
    ];

    const rows = choices.map((c) => [
      {
        text: `${effective.mode === c.value ? '✅ ' : ''}${c.label}`,
        callback_data: `ac:md:${c.value}`,
      },
    ]);

    return {
      html: lines.join('\n'),
      replyMarkup: { inline_keyboard: rows },
    };
  }

function sanitizeStreamDraftText(rawText) {
  let text = extractOutboundDirectives(String(rawText ?? '')).cleanedText;
  const partialFenceIdx = text.lastIndexOf('```tgsync');
  if (partialFenceIdx !== -1 && text.indexOf('```', partialFenceIdx + 9) === -1) {
    text = text.slice(0, partialFenceIdx);
  }
  const partialBracketIdx = text.lastIndexOf('[tgsync:');
  if (partialBracketIdx !== -1 && text.indexOf(']', partialBracketIdx + 8) === -1) {
    text = text.slice(0, partialBracketIdx);
  }
  return text.trim();
}

  async function deliverAgentReply({
    chatId,
    messageThreadId,
    workspaceLabel,
    text,
    binding = null,
    disableNotification = false,
    streamMessageId = null,
    replaceDraftWithFreshMessage = false,
  }) {
    const { effective: mdCfg } = getMarkdownFileState(binding);
    const decision = shouldSendAsMarkdownFile(text, mdCfg);

    if (decision.asFile && typeof tgClient.sendDocument === 'function') {
      const buffer = Buffer.from(text, 'utf8');
      const fileName = deriveMarkdownFilename(text, {
        fallbackPrefix: workspaceLabel ? `reply-${workspaceLabel}` : 'reply',
      });
      const caption = formatMarkdownFileCaption({
        workspaceLabel,
        markdown: text,
        fileName,
        byteLength: buffer.length,
      });
      try {
        await tgClient.sendDocument({
          chatId,
          messageThreadId,
          buffer,
          fileName,
          mimeType: 'text/markdown',
          caption,
          parseMode: 'HTML',
          disableNotification,
        });
        if (streamMessageId) {
          if (typeof tgClient.deleteMessage === 'function') {
            await tgClient.deleteMessage({ chatId, messageId: streamMessageId }).catch(async () => {
              if (typeof tgClient.editMessageText === 'function') {
                await tgClient.editMessageText({
                  chatId,
                  messageId: streamMessageId,
                  html: `📄 <b>Sent as file:</b> <code>${escapeHtml(fileName)}</code>`,
                }).catch(() => {});
              }
            });
          } else if (typeof tgClient.editMessageText === 'function') {
            await tgClient.editMessageText({
              chatId,
              messageId: streamMessageId,
              html: `📄 <b>Sent as file:</b> <code>${escapeHtml(fileName)}</code>`,
            }).catch(() => {});
          }
        }
        return { deliveredAs: 'document', fileName, reason: decision.reason };
      } catch (err) {
        console.error(
          `[tgsync] Markdown .md delivery failed (${err?.message || err}); falling back to inline HTML.`
        );
      }
    }

    const chunks = formatAgentMessageChunks({
      workspaceLabel,
      text,
    });
    if (
      streamMessageId &&
      replaceDraftWithFreshMessage &&
      chunks.length > 0 &&
      typeof tgClient.deleteMessage === 'function'
    ) {
      // REQ-ACP-032: Send fresh bottom-most message first (triggers Telegram alert, zero data-loss window),
      // then remove the silent ephemeral streaming draft.
      for (let idx = 0; idx < chunks.length; idx += 1) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: chunks[idx],
          disableNotification: idx === 0 ? disableNotification : true,
        });
      }
      await tgClient.deleteMessage({ chatId, messageId: streamMessageId }).catch(async () => {
        if (typeof tgClient.editMessageText === 'function') {
          await tgClient.editMessageText({
            chatId,
            messageId: streamMessageId,
            html: '<i>⬇️ Final reply sent below</i>',
          }).catch(() => {});
        }
      });
      return { deliveredAs: 'message', chunks: chunks.length, reason: decision.reason, replacedStream: true };
    }
    if (streamMessageId && chunks.length > 0 && typeof tgClient.editMessageText === 'function') {
      let editedFirst = false;
      try {
        await tgClient.editMessageText({
          chatId,
          messageId: streamMessageId,
          html: chunks[0],
        });
        editedFirst = true;
      } catch (err) {
        if (/message is not modified/i.test(String(err?.message ?? ''))) {
          editedFirst = true;
        }
      }
      const remaining = editedFirst ? chunks.slice(1) : chunks;
      for (const html of remaining) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html,
          disableNotification,
        });
      }
      return { deliveredAs: 'message', chunks: chunks.length, reason: decision.reason, reconciledStream: editedFirst };
    }
    for (let idx = 0; idx < chunks.length; idx += 1) {
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: chunks[idx],
        disableNotification: idx === 0 ? disableNotification : true,
      });
    }
    return { deliveredAs: 'message', chunks: chunks.length, reason: decision.reason };
  }

  function getVoiceConfig() {
    return {
      enabled: true,
      provider: 'auto',
      echoTranscript: true,
      acpPreTranscribe: true,
      parallelPreTranscribe: true,
      warmSttPool: true,
      transcribeModel: '',
      transcribeTimeoutSeconds: DEFAULT_VOICE_TRANSCRIBE_TIMEOUT_SECONDS,
      language: '',
      maxBytes: 20 * 1024 * 1024,
      maxDurationSeconds: 600,
      sttCommand: '',
      sttTimeoutSeconds: 120,
      ...(config.voice ?? {}),
    };
  }

  function getVoiceState(binding = null) {
    const voiceCfg = getVoiceConfig();
    const detectedBinary = voiceCfg.sttCommand ? '' : detectWhisperBinary();
    const resolved = resolveVoiceExecutionMode({
      voiceConfig: voiceCfg,
      topicBinding: binding,
      agentCapabilities: acpClient.agentCapabilities ?? null,
      hasDetectedStt: Boolean(detectedBinary),
    });
    return {
      voiceCfg,
      detectedBinary,
      resolved,
    };
  }

  function buildVoiceMenuPayload(binding = null) {
    const { voiceCfg, detectedBinary, resolved } = getVoiceState(binding);
    const acpAudioCapable = acpClient.agentCapabilities?.promptCapabilities?.audio;
    const acpLabel =
      acpAudioCapable === true
        ? '✅ Supported'
        : acpAudioCapable === false
          ? '❌ Unsupported'
          : '⏳ On demand (ACP native)';
    const sttLabel = voiceCfg.sttCommand
      ? `✅ Configured (<code>${escapeHtml(voiceCfg.sttCommand.split(/\s+/)[0])}</code>)`
      : detectedBinary
        ? `✅ Detected (<code>${escapeHtml(detectedBinary)}</code>)`
        : '⏸ Not configured';

    const lines = [
      '🎙️ <b>Voice Notes Settings</b>',
      '',
      `<b>Enabled:</b> ${voiceCfg.enabled ? '✅ Yes' : '🔇 No'}`,
      `<b>Provider:</b> <code>${escapeHtml(resolved.provider)}</code> (effective: <code>${escapeHtml(resolved.mode)}</code>)`,
      `<b>Transcript Echo:</b> ${resolved.echoTranscript ? '✅ ON' : '🔇 OFF'}`,
      `<b>2-Step Fast Pre-Transcript:</b> ${resolved.acpPreTranscribe ? '✅ ON (transcript #1 → reply #2)' : '🔇 OFF (single-turn)'}`,
      `<b>Pre-Transcribe Model:</b> <code>${escapeHtml(voiceCfg.transcribeModel || 'auto (fastest Gemini)')}</code>`,
      `<b>ACP Native Audio:</b> ${acpLabel}`,
      `<b>Local STT / Whisper:</b> ${sttLabel}`,
      `<b>Limits:</b> <code>${escapeHtml(formatBytesCompact(voiceCfg.maxBytes))}</code> · <code>${escapeHtml(formatDurationCompact(voiceCfg.maxDurationSeconds))}</code>`,
      '',
      '<i>Tip: With 2-Step Fast Pre-Transcript enabled in ACP mode, TgSync immediately sends your transcript as Message #1 using a fast Gemini model while generating Message #2 in the main session.</i>',
    ];

    const providerRow = [
      { value: 'auto', label: 'Auto' },
      { value: 'acp', label: 'ACP Audio' },
      { value: 'stt', label: 'Local STT' },
    ].map((opt) => ({
      text: `${resolved.provider === opt.value ? '✅ ' : ''}${opt.label}`,
      callback_data: `ac:voice:prov:${opt.value}`,
    }));

    const echoRow = [
      {
        text: resolved.echoTranscript ? '🎙️ Transcript Echo: ON (Tap to Disable)' : '🔇 Transcript Echo: OFF (Tap to Enable)',
        callback_data: `ac:voice:echo:${resolved.echoTranscript ? 'off' : 'on'}`,
      },
    ];

    const preRow = [
      {
        text: resolved.acpPreTranscribe
          ? '⚡ 2-Step Pre-Transcript: ON (Tap to Disable)'
          : '⚡ 2-Step Pre-Transcript: OFF (Tap to Enable)',
        callback_data: `ac:voice:pre:${resolved.acpPreTranscribe ? 'off' : 'on'}`,
      },
    ];

    return {
      html: lines.join('\n'),
      replyMarkup: { inline_keyboard: [providerRow, echoRow, preRow] },
    };
  }

  function revokeSessionZoneA(sessionId, chatId, messageThreadId) {
    if (sessionId) {
      sessionZoneAGrants.delete(sessionId);
    }
    upsertTopicBinding(chatId, messageThreadId, { zoneAGrantSessionId: '' }, stateDir);
  }

  async function createPreparedTranscribeSession(voiceConfig = {}) {
    fs.mkdirSync(voiceSttCwd, { recursive: true, mode: 0o700 });
    const created = await acpClient.newSession({ cwd: voiceSttCwd, mcpServers: [] });
    const sessionId = String(created?.sessionId ?? '');
    if (!sessionId) {
      throw new Error('ACP session/new for pre-transcription did not return a sessionId');
    }
    internalTranscribeSessionIds.add(sessionId);

    const initialOptions = Array.isArray(created?.configOptions) ? created.configOptions : [];
    const currentModelVal = extractConfigValue(initialOptions, 'model');
    const modelOpt = findConfigOption(initialOptions, 'model');
    const currentModelMeta = (modelOpt?.options ?? []).find((o) => o?.value === currentModelVal);
    let selectedModelLabel = String(currentModelMeta?.name || currentModelVal || '').trim();

    const pickedModel = selectFastTranscribeModel(initialOptions, voiceConfig.transcribeModel);
    const currentThoughtVal = extractConfigValue(initialOptions, 'thought_level');
    const lowestThought = selectLowestThoughtLevel(initialOptions);
    const fallbackModelLabel = selectedModelLabel;
    const overrideTasks = [];

    if (pickedModel) {
      selectedModelLabel = pickedModel.name || pickedModel.value;
      if (pickedModel.value !== currentModelVal && typeof acpClient.setConfigOption === 'function') {
        overrideTasks.push(
          acpClient
            .setConfigOption({
              sessionId,
              configId: 'model',
              value: pickedModel.value,
            })
            .catch((err) => {
              console.error(
                `[tgsync] Pre-transcribe model override (${pickedModel.value}) failed:`,
                err?.message || err
              );
              selectedModelLabel = fallbackModelLabel;
            })
        );
      }
    }

    if (
      lowestThought &&
      lowestThought !== currentThoughtVal &&
      typeof acpClient.setConfigOption === 'function'
    ) {
      overrideTasks.push(
        acpClient
          .setConfigOption({
            sessionId,
            configId: 'thought_level',
            value: lowestThought,
          })
          .catch((err) => {
            console.error(
              `[tgsync] Pre-transcribe thought_level override (${lowestThought}) failed:`,
              err?.message || err
            );
          })
      );
    }

    if (overrideTasks.length > 0) {
      await Promise.allSettled(overrideTasks);
    }

    return {
      sessionId,
      engine: selectedModelLabel || 'ACP Gemini',
      modelOverride: String(voiceConfig.transcribeModel ?? '').trim(),
      createdAt: Date.now(),
    };
  }

  /**
   * REQ-ACP-030: Pre-warm 1 clean ephemeral STT session in background so the next
   * voice note skips newSession + setConfigOption latency with zero context leakage.
   */
  async function prewarmTranscribeSession(voiceConfig = null) {
    if (controllerShuttingDown) return null;
    const cfg = voiceConfig ?? getVoiceConfig();
    if (cfg.warmSttPool === false || !cfg.enabled || !cfg.acpPreTranscribe) return null;
    const desiredOverride = String(cfg.transcribeModel ?? '').trim();

    if (
      warmTranscribeSlot &&
      warmTranscribeSlot.modelOverride === desiredOverride &&
      Date.now() - warmTranscribeSlot.createdAt < WARM_TRANSCRIBE_TTL_MS
    ) {
      return warmTranscribeSlot;
    }
    if (warmTranscribeInFlight) {
      return warmTranscribeInFlight;
    }

    const p = (async () => {
      try {
        const slot = await createPreparedTranscribeSession(cfg);
        if (controllerShuttingDown) {
          if (typeof acpClient.closeSession === 'function') {
            acpClient.closeSession({ sessionId: slot.sessionId }).catch(() => {});
          }
          return null;
        }
        if (warmTranscribeSlot && warmTranscribeSlot.sessionId !== slot.sessionId) {
          const prevId = warmTranscribeSlot.sessionId;
          if (typeof acpClient.closeSession === 'function') {
            acpClient.closeSession({ sessionId: prevId }).catch(() => {});
          }
        }
        warmTranscribeSlot = slot;
        return slot;
      } catch {
        return null;
      } finally {
        if (warmTranscribeInFlight === p) {
          warmTranscribeInFlight = null;
        }
      }
    })();

    warmTranscribeInFlight = p;
    return p;
  }

  async function acquireTranscribeSession(voiceConfig = {}) {
    const desiredOverride = String(voiceConfig.transcribeModel ?? '').trim();
    if (warmTranscribeSlot) {
      const slot = warmTranscribeSlot;
      warmTranscribeSlot = null;
      if (
        slot.modelOverride === desiredOverride &&
        Date.now() - slot.createdAt < WARM_TRANSCRIBE_TTL_MS
      ) {
        return { ...slot, fromWarmPool: true };
      }
      if (typeof acpClient.closeSession === 'function') {
        acpClient.closeSession({ sessionId: slot.sessionId }).catch(() => {});
      }
    }
    const fresh = await createPreparedTranscribeSession(voiceConfig);
    return { ...fresh, fromWarmPool: false };
  }

  /**
   * Stage 1 of two-stage ACP voice pre-transcription (`REQ-ACP-023` & `REQ-ACP-030`):
   * acquires a pre-warmed (or fresh) ephemeral zero-MCP ACP session inside an isolated
   * empty cwd with fastest Gemini model + lowest thinking effort, captures the verbatim
   * transcript via `agent_message_chunk`, closes the used session, and replenishes the
   * 1-slot warm pool in the background.
   */
  async function transcribeWithAcp({
    audioBuffer,
    mimeType = 'audio/ogg',
    duration = 0,
    language = '',
    voiceConfig = {},
    topicKey = '',
    prepEntry = null,
  } = {}) {
    const startedAt = Date.now();
    const acquired = await acquireTranscribeSession(voiceConfig);
    const sessionId = acquired.sessionId;
    const selectedModelLabel = acquired.engine;

    const entry = { chunks: [], topicKey, cancelled: false };
    activeTranscribeSessions.set(sessionId, entry);
    if (prepEntry) {
      prepEntry.sessionId = sessionId;
    }

    let timeoutTimer = null;
    try {
      if (prepEntry?.cancelled) {
        return { cancelled: true, text: '', engine: selectedModelLabel || 'ACP Gemini', elapsedMs: Date.now() - startedAt };
      }

      const promptBlocks = buildAcpTranscribeOnlyPromptBlocks({
        audioBuffer,
        mimeType,
        duration,
        language,
      });

      const timeoutSeconds =
        Number.isFinite(Number(voiceConfig.transcribeTimeoutSeconds)) &&
        Number(voiceConfig.transcribeTimeoutSeconds) > 0
          ? Number(voiceConfig.transcribeTimeoutSeconds)
          : DEFAULT_VOICE_TRANSCRIBE_TIMEOUT_SECONDS;
      const timeoutMs = Math.max(5000, Math.round(timeoutSeconds * 1000));

      const timeoutPromise = new Promise((_, reject) => {
        timeoutTimer = setTimeout(() => {
          acpClient.cancel({ sessionId }).catch(() => {});
          reject(new Error(`ACP pre-transcription timed out after ${timeoutSeconds}s`));
        }, timeoutMs);
      });

      await Promise.race([
        acpClient.prompt({ sessionId, prompt: promptBlocks }),
        timeoutPromise,
      ]);

      if (prepEntry?.cancelled || entry.cancelled) {
        return { cancelled: true, text: '', engine: selectedModelLabel || 'ACP Gemini', elapsedMs: Date.now() - startedAt };
      }

      const text = cleanAcpTranscriptOutput(entry.chunks.join(''));
      return {
        cancelled: false,
        text,
        engine: selectedModelLabel || 'ACP Gemini',
        elapsedMs: Date.now() - startedAt,
        fromWarmPool: acquired.fromWarmPool,
      };
    } catch (err) {
      if (prepEntry?.cancelled || entry.cancelled) {
        return { cancelled: true, text: '', engine: '', elapsedMs: Date.now() - startedAt };
      }
      throw err;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      activeTranscribeSessions.delete(sessionId);
      if (typeof acpClient.closeSession === 'function') {
        acpClient.closeSession({ sessionId }).catch(() => {});
      }
      if (!controllerShuttingDown && voiceConfig.warmSttPool !== false && !prepEntry?.cancelled) {
        prewarmTranscribeSession(voiceConfig).catch(() => {});
      }
    }
  }

  function pruneOldMenus() {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [id, entry] of menuCache) {
      if (entry.createdAt < cutoff) menuCache.delete(id);
    }
  }

  function resolveInitialCwd(chatId, messageThreadId) {
    const existing = getTopicBinding(chatId, messageThreadId, stateDir);
    if (existing?.cwd && fs.existsSync(existing.cwd)) {
      return existing.cwd;
    }

    if (messageThreadId != null) {
      if (config.registry?.enabled) {
        const regHit = findTelegramTopicInRegistry({ chatId, messageThreadId }, config);
        if (regHit?.active && regHit.workspacePath && fs.existsSync(regHit.workspacePath)) {
          return regHit.workspacePath;
        }
      }

      const topics = loadTopicsState(path.join(stateDir, 'topics.json'));
      for (const topic of Object.values(topics.topics)) {
        if (
          String(topic.chatId) === String(chatId) &&
          Number(topic.messageThreadId) === Number(messageThreadId) &&
          topic.projectKey &&
          fs.existsSync(topic.projectKey)
        ) {
          return topic.projectKey;
        }
      }
    }

    const fallback = config.acp?.defaultWorkspace || config.rootDir || process.cwd();
    return fs.existsSync(fallback) ? fallback : process.cwd();
  }

  function persistProjectSwitchToRegistry(chatId, messageThreadId, cwd, projectName) {
    if (messageThreadId == null || !config.registry?.enabled) return '';
    const res = bindTelegramTopicInRegistry(
      {
        chatId,
        messageThreadId,
        workspacePath: cwd,
        projectName,
        source: 'tgsync-project-switch',
      },
      config
    );
    if (!res?.ok) return '';
    if (res.sync?.pushed) {
      return `\n<b>Registry:</b> <code>${escapeHtml(res.bindingId)}</code> (synced → <code>${escapeHtml(res.sync.remote)}/${escapeHtml(res.sync.branch)}</code>)`;
    }
    if (res.sync?.committed) {
      const note = res.sync.error ? 'committed locally; push failed' : 'committed locally';
      return `\n<b>Registry:</b> <code>${escapeHtml(res.bindingId)}</code> (${note})`;
    }
    if (res.changed) {
      return `\n<b>Registry:</b> <code>${escapeHtml(res.bindingId)}</code> (updated · sync=${escapeHtml(res.sync?.mode || 'manual')})`;
    }
    return `\n<b>Registry:</b> <code>${escapeHtml(res.bindingId)}</code> (in sync)`;
  }

  function getVerbosity(topicKey, binding) {
    return binding?.verbosity || config.acp?.verbosity || 'compact';
  }

  function getFilesConfig() {
    const merged = {
      enabled: true,
      allowFolderOps: true,
      allowedRoots: [],
      pageSize: DEFAULT_FILES_PAGE_SIZE,
      largeFileConfirmBytes: DEFAULT_FILES_LARGE_CONFIRM_BYTES,
      uploadArmedTtlSeconds: DEFAULT_FILES_UPLOAD_TTL_SECONDS,
      compressedPhotoUpload: DEFAULT_FILES_COMPRESSED_PHOTO_UPLOAD,
      maxDownloadBytes: DEFAULT_OUTBOUND_MAX_BYTES,
      maxUploadBytes: DEFAULT_DOCUMENT_MAX_BYTES,
      maxStateEntries: DEFAULT_FILES_MAX_STATE_ENTRIES,
      ...(config.files ?? {}),
    };
    merged.compressedPhotoUpload = normalizeCompressedPhotoUploadPolicy(
      merged.compressedPhotoUpload
    );
    return merged;
  }

  function formatFilesStatusSummary() {
    const filesCfg = getFilesConfig();
    if (!filesCfg.enabled) return 'disabled';
    const { roots, source } = resolveConfiguredFileRoots(config);
    if (roots.length === 0) return 'unconfigured (set files.allowedRoots)';
    const srcTag = source === 'projectsRoot' ? ' (projectsRoot)' : '';
    const opsTag = filesCfg.allowFolderOps === false ? ' · folderOps: off' : '';
    return (
      `enabled · ${roots.length} root${roots.length === 1 ? '' : 's'}${srcTag}${opsTag} · ` +
      `dl ${formatBytesCompact(filesCfg.maxDownloadBytes)} / ul ${formatBytesCompact(filesCfg.maxUploadBytes)} · ` +
      `photo: ${filesCfg.compressedPhotoUpload}`
    );
  }

  async function renderNavDirectoryMessage({
    nav,
    dirPath,
    roots,
    page = 0,
    showHidden = nav.showHidden,
    sortBy = nav.sortBy,
    tapMode = nav.tapMode,
    deleteMode = Boolean(nav.deleteMode),
    editMessageId = null,
    chatId = nav.chatId,
    messageThreadId = nav.messageThreadId,
  }) {
    const filesCfg = getFilesConfig();
    const allowFolderOps = filesCfg.allowFolderOps !== false;
    const effectiveDeleteMode = allowFolderOps && Boolean(deleteMode);
    const effectiveTapMode = normalizeTapMode(tapMode);
    const listing = readDirectoryPage(dirPath, roots, config, {
      showHidden,
      sortBy,
      page,
      pageSize: filesCfg.pageSize,
    });
    if (!listing.ok) {
      return { ok: false, reason: listing.reason, message: listing.message };
    }

    const topicKey = makeTopicKey(chatId, messageThreadId);
    let armedUpload = fileNavStore.getArmedUpload(topicKey);
    if (armedUpload && armedUpload.navId === nav.navId && armedUpload.targetDir !== listing.dirPath) {
      // Keep armed dropzone synchronized with the currently browsed folder
      armedUpload = fileNavStore.armUpload(topicKey, {
        navId: nav.navId,
        targetDir: listing.dirPath,
        chatId,
        messageThreadId,
        messageId: editMessageId ?? nav.messageId,
        ttlMs: Math.max(30_000, armedUpload.expiresAt - Date.now()),
      });
    }

    let armedMkdir = allowFolderOps ? fileNavStore.getArmedMkdir(topicKey) : null;
    if (armedMkdir && armedMkdir.navId === nav.navId && armedMkdir.targetDir !== listing.dirPath) {
      // Keep armed new-folder target synchronized with the currently browsed folder
      armedMkdir = fileNavStore.armMkdir(topicKey, {
        navId: nav.navId,
        targetDir: listing.dirPath,
        chatId,
        messageThreadId,
        messageId: editMessageId ?? nav.messageId,
        ttlMs: Math.max(30_000, armedMkdir.expiresAt - Date.now()),
      });
    }

    const canDeleteCurrent = allowFolderOps && canOfferDeleteCurrentDir(listing.dirPath, roots, config);
    const view = buildDirectoryView({
      navId: nav.navId,
      listing,
      roots,
      showHidden,
      sortBy,
      tapMode: effectiveTapMode,
      armedUpload: armedUpload && armedUpload.navId === nav.navId ? armedUpload : null,
      allowFolderOps,
      deleteMode: effectiveDeleteMode,
      armedMkdir: armedMkdir && armedMkdir.navId === nav.navId ? armedMkdir : null,
      canDeleteCurrent,
    });

    const patch = {
      view: 'dir',
      currentDir: listing.dirPath,
      page: listing.page,
      showHidden,
      sortBy,
      tapMode: effectiveTapMode,
      deleteMode: effectiveDeleteMode,
      pendingDeletePath: '',
      deleteConfirmOrigin: '',
      pageEntries: view.pageEntries.map((e) => ({
        name: e.name,
        kind: e.kind,
        isSymlink: Boolean(e.isSymlink),
        locked: e.locked,
        lockReason: e.lockReason,
        size: e.size,
      })),
      pendingConfirmPath: '',
    };

    if (editMessageId != null) {
      await tgClient.editMessageText({
        chatId,
        messageId: editMessageId,
        html: view.html,
        replyMarkup: view.replyMarkup,
      }).catch(() => {});
      const updated = fileNavStore.updateNav(nav.navId, { ...patch, messageId: editMessageId });
      return { ok: true, nav: updated, listing };
    }

    const sent = await tgClient.sendMessage({
      chatId,
      messageThreadId,
      html: view.html,
      replyMarkup: view.replyMarkup,
      disableNotification: true,
    });
    const updated = fileNavStore.updateNav(nav.navId, {
      ...patch,
      messageId: sent?.message_id ?? null,
    });
    return { ok: true, nav: updated, listing, messageId: sent?.message_id ?? null };
  }

  async function refreshLinkedNavigatorMessage(navId) {
    if (!navId) return;
    const nav = fileNavStore.getNav(navId);
    if (!nav || nav.view !== 'dir' || !nav.currentDir || nav.messageId == null) return;
    const { roots } = resolveConfiguredFileRoots(config);
    if (roots.length === 0) return;
    await renderNavDirectoryMessage({
      nav,
      dirPath: nav.currentDir,
      roots,
      page: nav.page ?? 0,
      showHidden: Boolean(nav.showHidden),
      sortBy: nav.sortBy || 'name',
      editMessageId: nav.messageId,
    }).catch(() => {});
  }

  async function executeNavFileDownload({
    chatId,
    messageThreadId,
    navId = '',
    rawPath,
    roots,
    callbackQueryId = null,
    restoreNav = null,
    editMessageId = null,
  }) {
    const check = validateNavFileForDownload(rawPath, roots, config);
    if (!check.ok) {
      if (callbackQueryId) {
        await tgClient.answerCallbackQuery({
          callbackQueryId,
          text: check.message.slice(0, 190),
          showAlert: true,
        }).catch(() => {});
      } else {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `⚠️ <b>Cannot download file:</b> ${escapeHtml(check.message)}`,
          disableNotification: true,
        }).catch(() => {});
      }
      return { handled: true, kind: 'file_nav_download', ok: false, reason: check.reason };
    }

    const lockKey = `${navId || chatId}:${check.canonicalPath}`;
    if (activeFileDownloads.has(lockKey)) {
      if (callbackQueryId) {
        await tgClient.answerCallbackQuery({
          callbackQueryId,
          text: `⏳ Already sending ${check.fileName}…`,
        }).catch(() => {});
      }
      return { handled: true, kind: 'file_nav_download', ok: false, reason: 'in_progress' };
    }

    if (typeof tgClient.sendDocument !== 'function') {
      const msgText = 'Telegram client does not support sendDocument.';
      if (callbackQueryId) {
        await tgClient.answerCallbackQuery({ callbackQueryId, text: msgText, showAlert: true }).catch(() => {});
      }
      return { handled: true, kind: 'file_nav_download', ok: false, reason: 'unsupported' };
    }

    activeFileDownloads.add(lockKey);
    try {
      if (callbackQueryId) {
        await tgClient.answerCallbackQuery({
          callbackQueryId,
          text: `⬇️ Sending ${check.fileName.slice(0, 40)} (${formatBytesCompact(check.sizeBytes)})…`,
        }).catch(() => {});
      }
      if (typeof tgClient.sendChatAction === 'function') {
        tgClient.sendChatAction({ chatId, messageThreadId, action: 'upload_document' }).catch(() => {});
      }

      const displayPath = formatDisplayBreadcrumb(check.canonicalPath, roots);
      await tgClient.sendDocument({
        chatId,
        messageThreadId,
        filePath: check.canonicalPath,
        fileName: check.fileName,
        mimeType: 'application/octet-stream',
        disableContentTypeDetection: true,
        caption: `📄 <code>${escapeHtml(displayPath)}</code> (${escapeHtml(formatBytesCompact(check.sizeBytes))})`,
        parseMode: 'HTML',
        maxBytes: check.maxDownloadBytes,
        disableNotification: true,
      });

      if (restoreNav && editMessageId != null) {
        await renderNavDirectoryMessage({
          nav: restoreNav,
          dirPath: restoreNav.currentDir,
          roots,
          page: restoreNav.page ?? 0,
          showHidden: Boolean(restoreNav.showHidden),
          sortBy: restoreNav.sortBy || 'name',
          editMessageId,
        }).catch(() => {});
      }

      return {
        handled: true,
        kind: 'file_nav_download',
        ok: true,
        filePath: check.canonicalPath,
        fileName: check.fileName,
        sizeBytes: check.sizeBytes,
      };
    } catch (err) {
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: `❌ <b>Failed sending</b> <code>${escapeHtml(check.fileName)}</code>: <code>${escapeHtml(err?.message || err)}</code>`,
        disableNotification: true,
      }).catch(() => {});
      return {
        handled: true,
        kind: 'file_nav_download',
        ok: false,
        reason: 'upload_error',
        error: err?.message || String(err),
      };
    } finally {
      activeFileDownloads.delete(lockKey);
    }
  }

  async function openFreshFileNavigator({ chatId, messageThreadId, rawArg = '', editMessageId = null }) {
    const filesCfg = getFilesConfig();
    if (!filesCfg.enabled) {
      const html = '⚠️ <b>VPS File Navigator is disabled</b> (<code>TGSYNC_FILES_ENABLED=false</code>).';
      if (editMessageId != null) {
        await tgClient.editMessageText({ chatId, messageId: editMessageId, html, replyMarkup: { inline_keyboard: [] } }).catch(() => {});
      } else {
        await tgClient.sendMessage({ chatId, messageThreadId, html, disableNotification: true });
      }
      return { handled: true, command: 'files', reason: 'disabled' };
    }

    const { roots } = resolveConfiguredFileRoots(config);
    if (roots.length === 0) {
      const html =
        '🔒 <b>VPS File Navigator is not configured.</b>\n\n' +
        'Set <code>files.allowedRoots</code> in <code>config.local.json</code> ' +
        '(e.g. <code>["~/projects", "~/Downloads"]</code>) or set <code>TGSYNC_FILES_ALLOWED_ROOTS</code> / ' +
        '<code>TGSYNC_PROJECTS_ROOT</code> in <code>.env</code>.';
      if (editMessageId != null) {
        await tgClient.editMessageText({ chatId, messageId: editMessageId, html, replyMarkup: { inline_keyboard: [] } }).catch(() => {});
      } else {
        await tgClient.sendMessage({ chatId, messageThreadId, html, disableNotification: true });
      }
      return { handled: true, command: 'files', reason: 'no_roots' };
    }

    const parsedCmd = parseFilesCommandArgs(rawArg);
    let shortcut = null;

    if (parsedCmd.action === 'mkdir') {
      if (!parsedCmd.targetArg) {
        const literal = resolveNavigatorShortcut(rawArg, roots, config);
        if (literal.ok) {
          shortcut = literal;
        } else {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: 'ℹ️ <b>Usage:</b> <code>/files mkdir &lt;folder-path&gt;</code>',
            disableNotification: true,
          });
          return { handled: true, command: 'files', subcommand: 'mkdir', ok: false, reason: 'missing_path' };
        }
      } else {
        if (filesCfg.allowFolderOps === false) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '⚠️ <b>Folder creation/deletion is disabled</b> (<code>TGSYNC_FILES_ALLOW_FOLDER_OPS=false</code>).',
            disableNotification: true,
          });
          return { handled: true, command: 'files', subcommand: 'mkdir', ok: false, reason: 'folder_ops_disabled' };
        }
        const resolved = resolveMkdirShortcut(parsedCmd.targetArg, roots, config);
        if (!resolved.ok) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `⚠️ <b>/files mkdir:</b> ${escapeHtml(resolved.message)}`,
            disableNotification: true,
          });
          return { handled: true, command: 'files', subcommand: 'mkdir', ok: false, reason: resolved.reason };
        }
        const created = createNavFolder({
          parentDir: resolved.parentDir,
          rawName: resolved.normalizedRel,
          roots,
          config,
        });
        if (!created.ok) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `⚠️ <b>/files mkdir:</b> ${escapeHtml(created.message)}`,
            disableNotification: true,
          });
          return { handled: true, command: 'files', subcommand: 'mkdir', ok: false, reason: created.reason };
        }
        const nav = fileNavStore.createNav({
          chatId,
          messageThreadId,
          view: 'dir',
          currentDir: created.createdPath,
        });
        const displayPath = formatDisplayBreadcrumb(created.createdPath, roots);
        const sent = await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `✅ <b>Created folder</b> <code>${escapeHtml(displayPath)}</code> <i>(zero LLM)</i>`,
          replyMarkup: {
            inline_keyboard: [[{ text: '📁 Open folder', callback_data: `ac:fs:${nav.navId}:r` }]],
          },
          disableNotification: true,
        });
        fileNavStore.updateNav(nav.navId, { messageId: sent?.message_id ?? null });
        return {
          handled: true,
          command: 'files',
          subcommand: 'mkdir',
          ok: true,
          createdPath: created.createdPath,
          navId: nav.navId,
        };
      }
    } else if (parsedCmd.action === 'rmdir') {
      if (!parsedCmd.targetArg) {
        const literal = resolveNavigatorShortcut(rawArg, roots, config);
        if (literal.ok) {
          shortcut = literal;
        } else {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: 'ℹ️ <b>Usage:</b> <code>/files rmdir &lt;folder-path&gt;</code>',
            disableNotification: true,
          });
          return { handled: true, command: 'files', subcommand: 'rmdir', ok: false, reason: 'missing_path' };
        }
      } else {
        if (filesCfg.allowFolderOps === false) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '⚠️ <b>Folder creation/deletion is disabled</b> (<code>TGSYNC_FILES_ALLOW_FOLDER_OPS=false</code>).',
            disableNotification: true,
          });
          return { handled: true, command: 'files', subcommand: 'rmdir', ok: false, reason: 'folder_ops_disabled' };
        }
        const target = resolveNavigatorShortcut(parsedCmd.targetArg, roots, config);
        if (!target.ok) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `⚠️ <b>/files rmdir:</b> ${escapeHtml(target.message)}`,
            disableNotification: true,
          });
          return { handled: true, command: 'files', subcommand: 'rmdir', ok: false, reason: target.reason };
        }
        if (target.kind === 'file') {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '⚠️ <b>/files rmdir:</b> Target is a file, not a folder.',
            disableNotification: true,
          });
          return { handled: true, command: 'files', subcommand: 'rmdir', ok: false, reason: 'not_directory' };
        }
        if (target.kind !== 'dir') {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: 'ℹ️ <b>Usage:</b> <code>/files rmdir &lt;folder-path&gt;</code>',
            disableNotification: true,
          });
          return { handled: true, command: 'files', subcommand: 'rmdir', ok: false, reason: 'missing_path' };
        }
        const check = validateDeleteFolderTarget(target.dirPath, roots, config);
        if (!check.ok) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `⚠️ <b>Cannot delete folder:</b> ${escapeHtml(check.message)}`,
            disableNotification: true,
          });
          return { handled: true, command: 'files', subcommand: 'rmdir', ok: false, reason: check.reason };
        }
        const nav = fileNavStore.createNav({
          chatId,
          messageThreadId,
          view: 'dir',
          currentDir: check.parentDir,
          pendingDeletePath: check.canonicalPath,
          deleteConfirmOrigin: 'command',
        });
        const confirmView = buildDeleteFolderConfirmView({
          navId: nav.navId,
          folderName: check.folderName,
          displayPath: formatDisplayBreadcrumb(check.canonicalPath, roots),
          canonicalPath: check.canonicalPath,
          summary: check.summary,
        });
        const sent = await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: confirmView.html,
          replyMarkup: confirmView.replyMarkup,
          disableNotification: true,
        });
        fileNavStore.updateNav(nav.navId, { messageId: sent?.message_id ?? null });
        return {
          handled: true,
          command: 'files',
          subcommand: 'rmdir',
          ok: true,
          status: 'confirm_prompt',
          targetPath: check.canonicalPath,
          navId: nav.navId,
        };
      }
    }

    if (!shortcut) {
      shortcut = resolveNavigatorShortcut(rawArg, roots, config);
    }
    if (!shortcut.ok) {
      const html = `⚠️ <b>/files:</b> ${escapeHtml(shortcut.message)}`;
      if (editMessageId != null) {
        await tgClient.editMessageText({ chatId, messageId: editMessageId, html, replyMarkup: { inline_keyboard: [] } }).catch(() => {});
      } else {
        await tgClient.sendMessage({ chatId, messageThreadId, html, disableNotification: true });
      }
      return { handled: true, command: 'files', reason: shortcut.reason };
    }

    if (shortcut.kind === 'home') {
      const nav = fileNavStore.createNav({
        chatId,
        messageThreadId,
        messageId: editMessageId,
        view: 'home',
        currentDir: '',
      });
      const homeView = buildRootsHomeView({ navId: nav.navId, roots });
      if (editMessageId != null) {
        await tgClient.editMessageText({
          chatId,
          messageId: editMessageId,
          html: homeView.html,
          replyMarkup: homeView.replyMarkup,
        }).catch(() => {});
        fileNavStore.updateNav(nav.navId, { messageId: editMessageId });
      } else {
        const sent = await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: homeView.html,
          replyMarkup: homeView.replyMarkup,
          disableNotification: true,
        });
        fileNavStore.updateNav(nav.navId, { messageId: sent?.message_id ?? null });
      }
      return { handled: true, command: 'files', navId: nav.navId, view: 'home' };
    }

    if (shortcut.kind === 'file') {
      const check = validateNavFileForDownload(shortcut.filePath, roots, config);
      if (!check.ok) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `⚠️ <b>Cannot download file:</b> ${escapeHtml(check.message)}`,
          disableNotification: true,
        });
        return { handled: true, command: 'files', reason: check.reason };
      }

      if (check.needsConfirm) {
        const nav = fileNavStore.createNav({
          chatId,
          messageThreadId,
          messageId: editMessageId,
          view: 'dir',
          currentDir: shortcut.dirPath,
          page: 0,
          showHidden: false,
          sortBy: 'name',
          pageEntries: [],
        });
        fileNavStore.updateNav(nav.navId, { pendingConfirmPath: check.canonicalPath });
        const confirmView = buildLargeFileConfirmView({
          navId: nav.navId,
          entryIdx: 'direct',
          fileName: check.fileName,
          canonicalPath: check.canonicalPath,
          sizeBytes: check.sizeBytes,
          roots,
        });
        const sent = await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: confirmView.html,
          replyMarkup: confirmView.replyMarkup,
          disableNotification: true,
        });
        fileNavStore.updateNav(nav.navId, { messageId: sent?.message_id ?? null });
        return { handled: true, command: 'files', navId: nav.navId, action: 'confirm_large' };
      }

      return executeNavFileDownload({
        chatId,
        messageThreadId,
        rawPath: check.canonicalPath,
        roots,
      });
    }

    // shortcut.kind === 'dir'
    const nav = fileNavStore.createNav({
      chatId,
      messageThreadId,
      messageId: editMessageId,
      view: 'dir',
      currentDir: shortcut.dirPath,
    });
    const rendered = await renderNavDirectoryMessage({
      nav,
      dirPath: shortcut.dirPath,
      roots,
      page: 0,
      showHidden: false,
      sortBy: 'name',
      editMessageId,
      chatId,
      messageThreadId,
    });
    if (!rendered.ok) {
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: `⚠️ <b>/files:</b> ${escapeHtml(rendered.message)}`,
        disableNotification: true,
      });
      return { handled: true, command: 'files', reason: rendered.reason };
    }
    return { handled: true, command: 'files', navId: nav.navId, view: 'dir', currentDir: shortcut.dirPath };
  }

  async function handleFilesCallback({ cq, parts, chatId, messageThreadId, messageId }) {
    const topicKey = makeTopicKey(chatId, messageThreadId);
    const filesCfg = getFilesConfig();
    if (!filesCfg.enabled) {
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: '⚠️ File Navigator is disabled',
        showAlert: true,
      }).catch(() => {});
      return { handled: true, kind: 'file_nav', reason: 'disabled' };
    }

    const token = parts[2] || '';

    // Stateless 1-tap reopen fallback
    if (token === 'reopen') {
      await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '🗂 Opening /files…' }).catch(() => {});
      await openFreshFileNavigator({ chatId, messageThreadId, editMessageId: messageId });
      return { handled: true, kind: 'file_nav_reopen' };
    }

    // Upload collision & compressed-photo confirmation actions: ac:fs:(ov|rn|sv|ca):<stageId>
    if (token === 'ov' || token === 'rn' || token === 'sv' || token === 'ca') {
      const stageId = parts[3] || '';
      const pending = fileNavStore.getPendingUpload(stageId);
      if (!pending || String(pending.chatId) !== chatId) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⌛ Upload prompt expired — please resend the file',
          showAlert: true,
        }).catch(() => {});
        if (messageId != null) {
          await tgClient.editMessageText({
            chatId,
            messageId,
            html: '⌛ <b>Upload prompt expired.</b> Send the file again to upload.',
            replyMarkup: { inline_keyboard: [] },
          }).catch(() => {});
        }
        return { handled: true, kind: 'file_nav_upload_collision', reason: 'expired' };
      }

      if (token === 'ca') {
        fileNavStore.deletePendingUpload(stageId, { removeFile: true });
        if (pending.reason === 'compressed_photo') {
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: '❌ Discarded compressed JPG',
          }).catch(() => {});
          if (messageId != null) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html:
                `❌ <b>Discarded compressed JPG</b> (<code>${escapeHtml(pending.fileName)}</code>). ` +
                'Send via <b>📎 → File</b> (without compression) to preserve PNG transparency.',
              replyMarkup: { inline_keyboard: [] },
            }).catch(() => {});
          }
          return { handled: true, kind: 'file_nav_upload_compressed', action: 'discard' };
        }
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '❌ Upload cancelled' }).catch(() => {});
        if (messageId != null) {
          await tgClient.editMessageText({
            chatId,
            messageId,
            html: `❌ <b>Upload cancelled:</b> <code>${escapeHtml(pending.fileName)}</code> discarded.`,
            replyMarkup: { inline_keyboard: [] },
          }).catch(() => {});
        }
        return { handled: true, kind: 'file_nav_upload_collision', action: 'cancel' };
      }

      const { roots } = resolveConfiguredFileRoots(config);
      let finalName = token === 'rn'
        ? computeUniqueFileName(pending.targetDir, pending.fileName)
        : pending.fileName;
      let recheck = validateUploadTarget({
        targetDir: pending.targetDir,
        rawFileName: finalName,
        fileSize: pending.bytes,
        roots,
        config,
      });
      if (token === 'sv' && recheck.ok && fs.existsSync(recheck.destPath)) {
        finalName = computeUniqueFileName(pending.targetDir, pending.fileName);
        recheck = validateUploadTarget({
          targetDir: pending.targetDir,
          rawFileName: finalName,
          fileSize: pending.bytes,
          roots,
          config,
        });
      }
      if (!recheck.ok) {
        fileNavStore.deletePendingUpload(stageId, { removeFile: true });
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: recheck.message.slice(0, 190),
          showAlert: true,
        }).catch(() => {});
        if (messageId != null) {
          await tgClient.editMessageText({
            chatId,
            messageId,
            html: `⚠️ <b>Upload blocked:</b> ${escapeHtml(recheck.message)}`,
            replyMarkup: { inline_keyboard: [] },
          }).catch(() => {});
        }
        return {
          handled: true,
          kind: token === 'sv' ? 'file_nav_upload_compressed' : 'file_nav_upload_collision',
          reason: recheck.reason,
        };
      }

      try {
        moveStagedFileToDest(pending.stagedPath, recheck.destPath);
        fileNavStore.deletePendingUpload(stageId, { removeFile: false });
        const displayDir = formatDisplayBreadcrumb(recheck.targetDir, roots);
        if (token === 'sv') {
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: `✅ Saved ${recheck.fileName.slice(0, 36)}`,
          }).catch(() => {});
          if (messageId != null) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html:
                `✅ <b>Saved compressed JPG</b> <code>${escapeHtml(recheck.fileName)}</code> ` +
                `(<code>${escapeHtml(formatBytesCompact(pending.bytes))}</code>) in ` +
                `<code>${escapeHtml(displayDir)}</code>`,
              replyMarkup: { inline_keyboard: [] },
            }).catch(() => {});
          }
          await refreshLinkedNavigatorMessage(pending.navId);
          return {
            handled: true,
            kind: 'file_nav_upload_compressed',
            action: 'save_anyway',
            destPath: recheck.destPath,
            fileName: recheck.fileName,
          };
        }
        const verb = token === 'ov' ? 'Overwrote' : 'Saved as';
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: `✅ ${verb} ${recheck.fileName.slice(0, 36)}`,
        }).catch(() => {});
        if (messageId != null) {
          await tgClient.editMessageText({
            chatId,
            messageId,
            html:
              `✅ <b>${verb}</b> <code>${escapeHtml(recheck.fileName)}</code> ` +
              `(<code>${escapeHtml(formatBytesCompact(pending.bytes))}</code>) in ` +
              `<code>${escapeHtml(displayDir)}</code>`,
            replyMarkup: { inline_keyboard: [] },
          }).catch(() => {});
        }
        await refreshLinkedNavigatorMessage(pending.navId);
        return {
          handled: true,
          kind: 'file_nav_upload_collision',
          action: token === 'ov' ? 'overwrite' : 'rename',
          destPath: recheck.destPath,
          fileName: recheck.fileName,
        };
      } catch (err) {
        fileNavStore.deletePendingUpload(stageId, { removeFile: true });
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: `❌ Save failed: ${String(err?.message || err).slice(0, 120)}`,
          showAlert: true,
        }).catch(() => {});
        return {
          handled: true,
          kind: token === 'sv' ? 'file_nav_upload_compressed' : 'file_nav_upload_collision',
          reason: 'save_error',
        };
      }
    }

    // Standard nav actions: ac:fs:<navId>:<action>[:<arg>]
    const navId = token;
    const action = parts[3] || '';
    const arg = parts[4] ?? '';
    const nav = fileNavStore.getNav(navId);

    if (!nav || String(nav.chatId) !== chatId) {
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: '⌛ Navigator expired — tap Reopen /files',
      }).catch(() => {});
      if (messageId != null) {
        const exp = buildExpiredNavigatorView();
        await tgClient.editMessageText({
          chatId,
          messageId,
          html: exp.html,
          replyMarkup: exp.replyMarkup,
        }).catch(() => {});
      }
      return { handled: true, kind: 'file_nav', reason: 'expired' };
    }

    const { roots } = resolveConfiguredFileRoots(config);
    if (roots.length === 0) {
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: '🔒 No allowedRoots configured',
        showAlert: true,
      }).catch(() => {});
      return { handled: true, kind: 'file_nav', reason: 'no_roots' };
    }

    if (action === 'home') {
      const armed = fileNavStore.getArmedUpload(topicKey);
      if (armed && armed.navId === navId) {
        fileNavStore.disarmUpload(topicKey);
      }
      const armedMk = fileNavStore.getArmedMkdir(topicKey);
      if (armedMk && armedMk.navId === navId) {
        fileNavStore.disarmMkdir(topicKey);
      }
      fileNavStore.updateNav(navId, {
        view: 'home',
        currentDir: '',
        page: 0,
        deleteMode: false,
        pendingDeletePath: '',
        deleteConfirmOrigin: '',
        pageEntries: [],
        pendingConfirmPath: '',
      });
      await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '🏠 Roots' }).catch(() => {});
      if (messageId != null) {
        const homeView = buildRootsHomeView({ navId, roots });
        await tgClient.editMessageText({
          chatId,
          messageId,
          html: homeView.html,
          replyMarkup: homeView.replyMarkup,
        }).catch(() => {});
      }
      return { handled: true, kind: 'file_nav', action: 'home' };
    }

    if (action === 'root') {
      const idx = Number.parseInt(arg, 10);
      const chosen = Number.isInteger(idx) ? roots[idx] : null;
      if (!chosen) {
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '⚠️ Root not found' }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'root', reason: 'not_found' };
      }
      await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: `📁 ${chosen.label}` }).catch(() => {});
      await renderNavDirectoryMessage({
        nav,
        dirPath: chosen.canonicalPath,
        roots,
        page: 0,
        editMessageId: messageId,
      });
      return { handled: true, kind: 'file_nav', action: 'root', dirPath: chosen.canonicalPath };
    }

    if (action === 'lk') {
      const idx = Number.parseInt(arg, 10);
      const entry = Number.isInteger(idx) ? nav.pageEntries?.[idx] : null;
      const reasonText =
        entry?.lockReason === 'outside_roots'
          ? '🔒 Blocked: symlink target escapes configured allowedRoots.'
          : entry?.lockReason === 'broken_symlink'
            ? '🔒 Blocked: broken or unreadable symlink.'
            : '🔒 Blocked by security policy: sensitive/protected files cannot be opened or downloaded.';
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: reasonText,
        showAlert: true,
      }).catch(() => {});
      return { handled: true, kind: 'file_nav', action: 'locked', reason: entry?.lockReason || 'sensitive_file' };
    }

    if (action === 'd') {
      const idx = Number.parseInt(arg, 10);
      const entry = Number.isInteger(idx) ? nav.pageEntries?.[idx] : null;
      if (!entry || !nav.currentDir) {
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '⚠️ Entry changed — refreshing' }).catch(() => {});
        if (nav.currentDir) {
          await renderNavDirectoryMessage({ nav, dirPath: nav.currentDir, roots, page: nav.page ?? 0, editMessageId: messageId });
        }
        return { handled: true, kind: 'file_nav', action: 'dir', reason: 'stale_entry' };
      }
      const nextDir = path.join(nav.currentDir, entry.name);
      const rendered = await renderNavDirectoryMessage({
        nav,
        dirPath: nextDir,
        roots,
        page: 0,
        editMessageId: messageId,
      });
      if (!rendered.ok) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: rendered.message.slice(0, 190),
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'dir', reason: rendered.reason };
      }
      await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: `📁 ${entry.name.slice(0, 40)}` }).catch(() => {});
      return { handled: true, kind: 'file_nav', action: 'dir', dirPath: rendered.listing.dirPath };
    }

    if (action === 'u') {
      const parent = resolveParentNavigation(nav.currentDir, roots);
      if (parent.kind === 'home') {
        const armed = fileNavStore.getArmedUpload(topicKey);
        if (armed && armed.navId === navId) {
          fileNavStore.disarmUpload(topicKey);
        }
        const armedMk = fileNavStore.getArmedMkdir(topicKey);
        if (armedMk && armedMk.navId === navId) {
          fileNavStore.disarmMkdir(topicKey);
        }
        fileNavStore.updateNav(navId, {
          view: 'home',
          currentDir: '',
          page: 0,
          deleteMode: false,
          pendingDeletePath: '',
          deleteConfirmOrigin: '',
          pageEntries: [],
          pendingConfirmPath: '',
        });
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '🏠 Roots' }).catch(() => {});
        if (messageId != null) {
          const homeView = buildRootsHomeView({ navId, roots });
          await tgClient.editMessageText({
            chatId,
            messageId,
            html: homeView.html,
            replyMarkup: homeView.replyMarkup,
          }).catch(() => {});
        }
        return { handled: true, kind: 'file_nav', action: 'up_home' };
      }
      if (parent.kind === 'dir') {
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '⬆️ Up' }).catch(() => {});
        await renderNavDirectoryMessage({
          nav,
          dirPath: parent.dirPath,
          roots,
          page: 0,
          editMessageId: messageId,
        });
        return { handled: true, kind: 'file_nav', action: 'up', dirPath: parent.dirPath };
      }
      await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: 'Already at root' }).catch(() => {});
      return { handled: true, kind: 'file_nav', action: 'up_noop' };
    }

    if (action === 'p') {
      const nextPage = Math.max(0, Number.parseInt(arg, 10) || 0);
      await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: `Page ${nextPage + 1}` }).catch(() => {});
      await renderNavDirectoryMessage({
        nav,
        dirPath: nav.currentDir,
        roots,
        page: nextPage,
        editMessageId: messageId,
      });
      return { handled: true, kind: 'file_nav', action: 'page', page: nextPage };
    }

    if (action === 'h') {
      const nextHidden = !nav.showHidden;
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: `👁 Hidden files: ${nextHidden ? 'On' : 'Off'}`,
      }).catch(() => {});
      await renderNavDirectoryMessage({
        nav,
        dirPath: nav.currentDir,
        roots,
        page: 0,
        showHidden: nextHidden,
        editMessageId: messageId,
      });
      return { handled: true, kind: 'file_nav', action: 'toggle_hidden', showHidden: nextHidden };
    }

    if (action === 's') {
      const nextSort = nav.sortBy === 'mtime' ? 'name' : 'mtime';
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: `↕️ Sort: ${nextSort === 'mtime' ? 'Newest' : 'A-Z'}`,
      }).catch(() => {});
      await renderNavDirectoryMessage({
        nav,
        dirPath: nav.currentDir,
        roots,
        page: 0,
        sortBy: nextSort,
        editMessageId: messageId,
      });
      return { handled: true, kind: 'file_nav', action: 'toggle_sort', sortBy: nextSort };
    }

    if (action === 'm') {
      if (nav.view !== 'dir' || !nav.currentDir) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: 'Open a folder first to switch tap mode',
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'toggle_tap_mode', reason: 'not_in_dir' };
      }
      const nextTapMode = normalizeTapMode(nav.tapMode) === 'copy' ? 'download' : 'copy';
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text:
          nextTapMode === 'copy'
            ? '📋 Copy Path mode — tap any file to copy its full VPS path'
            : '⬇️ Download mode — tap any file to download',
      }).catch(() => {});
      await renderNavDirectoryMessage({
        nav,
        dirPath: nav.currentDir,
        roots,
        page: nav.page ?? 0,
        tapMode: nextTapMode,
        editMessageId: messageId,
      });
      return { handled: true, kind: 'file_nav', action: 'toggle_tap_mode', tapMode: nextTapMode };
    }

    if (action === 'cp') {
      let rawFilePath = '';
      if (arg === 'direct') {
        rawFilePath = nav.pendingConfirmPath || '';
      } else {
        const idx = Number.parseInt(arg, 10);
        const entry = Number.isInteger(idx) ? nav.pageEntries?.[idx] : null;
        if (entry && nav.currentDir) {
          rawFilePath = path.join(nav.currentDir, entry.name);
        }
      }
      if (!rawFilePath) {
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '⚠️ Entry changed — refreshing' }).catch(() => {});
        if (nav.currentDir) {
          await renderNavDirectoryMessage({ nav, dirPath: nav.currentDir, roots, page: nav.page ?? 0, editMessageId: messageId });
        }
        return { handled: true, kind: 'file_nav', action: 'copy_path_fallback', reason: 'stale_entry' };
      }

      const check = validateNavFileForPathCopy(rawFilePath, roots, config);
      if (!check.ok) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: check.message.slice(0, 190),
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'copy_path_fallback', reason: check.reason };
      }

      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: '📋 Full path sent — tap code block to copy',
      }).catch(() => {});
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: `📋 <b>File path</b> (tap to copy):\n<code>${escapeHtml(check.canonicalPath)}</code>`,
        disableNotification: true,
      });
      return { handled: true, kind: 'file_nav', action: 'copy_path_fallback', filePath: check.canonicalPath };
    }

    if (action === 'cpd') {
      if (!nav.currentDir) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: 'Open a folder first',
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'copy_dir_fallback', reason: 'not_in_dir' };
      }
      const check = validateNavDirectory(nav.currentDir, roots, config);
      if (!check.ok) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: check.message.slice(0, 190),
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'copy_dir_fallback', reason: check.reason };
      }

      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: '📋 Folder path sent — tap code block to copy',
      }).catch(() => {});
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: `📋 <b>Folder path</b> (tap to copy):\n<code>${escapeHtml(check.canonicalPath)}</code>`,
        disableNotification: true,
      });
      return { handled: true, kind: 'file_nav', action: 'copy_dir_fallback', dirPath: check.canonicalPath };
    }

    if (action === 'r') {
      await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '🔄 Refreshed' }).catch(() => {});
      if (nav.view === 'home' || !nav.currentDir) {
        if (messageId != null) {
          const homeView = buildRootsHomeView({ navId, roots });
          await tgClient.editMessageText({
            chatId,
            messageId,
            html: homeView.html,
            replyMarkup: homeView.replyMarkup,
          }).catch(() => {});
        }
      } else {
        await renderNavDirectoryMessage({
          nav,
          dirPath: nav.currentDir,
          roots,
          page: nav.page ?? 0,
          editMessageId: messageId,
        });
      }
      return { handled: true, kind: 'file_nav', action: 'refresh' };
    }

    if (action === 'up') {
      if (nav.view !== 'dir' || !nav.currentDir) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: 'Open a folder first to upload files',
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'upload_mode', reason: 'not_in_dir' };
      }

      const existingArmed = fileNavStore.getArmedUpload(topicKey);
      if (existingArmed && existingArmed.navId === navId) {
        fileNavStore.disarmUpload(topicKey);
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '✅ Upload mode turned OFF',
        }).catch(() => {});
      } else {
        fileNavStore.disarmMkdir(topicKey);
        fileNavStore.armUpload(topicKey, {
          navId,
          targetDir: nav.currentDir,
          chatId,
          messageThreadId,
          messageId,
          ttlMs: filesCfg.uploadArmedTtlSeconds * 1000,
        });
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '📤 Upload mode ON — send via 📎 File (uncompressed) for raw PNGs',
        }).catch(() => {});
      }
      await renderNavDirectoryMessage({
        nav,
        dirPath: nav.currentDir,
        roots,
        page: nav.page ?? 0,
        editMessageId: messageId,
      });
      return { handled: true, kind: 'file_nav', action: 'upload_mode' };
    }

    if (action === 'mk') {
      if (filesCfg.allowFolderOps === false) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚠️ Folder creation/deletion is disabled',
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'mkdir_mode', reason: 'folder_ops_disabled' };
      }
      if (nav.view !== 'dir' || !nav.currentDir) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: 'Open a folder first to create a subfolder',
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'mkdir_mode', reason: 'not_in_dir' };
      }
      const existingMkdir = fileNavStore.getArmedMkdir(topicKey);
      if (existingMkdir && existingMkdir.navId === navId) {
        fileNavStore.disarmMkdir(topicKey);
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '❌ New folder cancelled',
        }).catch(() => {});
      } else {
        fileNavStore.disarmUpload(topicKey);
        fileNavStore.armMkdir(topicKey, {
          navId,
          targetDir: nav.currentDir,
          chatId,
          messageThreadId,
          messageId,
          ttlMs: filesCfg.uploadArmedTtlSeconds * 1000,
        });
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '📁 Send folder name in chat (or tap Cancel)',
        }).catch(() => {});
      }
      await renderNavDirectoryMessage({
        nav,
        dirPath: nav.currentDir,
        roots,
        page: nav.page ?? 0,
        deleteMode: false,
        editMessageId: messageId,
      });
      return { handled: true, kind: 'file_nav', action: 'mkdir_mode' };
    }

    if (action === 'dm') {
      if (filesCfg.allowFolderOps === false) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚠️ Folder creation/deletion is disabled',
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'delete_mode', reason: 'folder_ops_disabled' };
      }
      if (nav.view !== 'dir' || !nav.currentDir) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: 'Open a folder first to delete folders',
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'delete_mode', reason: 'not_in_dir' };
      }
      const nextDeleteMode = !nav.deleteMode;
      if (nextDeleteMode) {
        fileNavStore.disarmMkdir(topicKey);
      }
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: nextDeleteMode ? '🗑 Delete mode ON — tap a folder to delete' : '✅ Delete mode OFF',
      }).catch(() => {});
      await renderNavDirectoryMessage({
        nav,
        dirPath: nav.currentDir,
        roots,
        page: nav.page ?? 0,
        deleteMode: nextDeleteMode,
        editMessageId: messageId,
      });
      return { handled: true, kind: 'file_nav', action: 'delete_mode', deleteMode: nextDeleteMode };
    }

    if (action === 'rd') {
      if (filesCfg.allowFolderOps === false) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚠️ Folder creation/deletion is disabled',
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'delete_prompt', reason: 'folder_ops_disabled' };
      }
      const idx = Number.parseInt(arg, 10);
      const entry = Number.isInteger(idx) ? nav.pageEntries?.[idx] : null;
      if (!entry || !nav.currentDir) {
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '⚠️ Entry changed — refreshing' }).catch(() => {});
        if (nav.currentDir) {
          await renderNavDirectoryMessage({ nav, dirPath: nav.currentDir, roots, page: nav.page ?? 0, editMessageId: messageId });
        }
        return { handled: true, kind: 'file_nav', action: 'delete_prompt', reason: 'stale_entry' };
      }
      const rawTarget = path.join(nav.currentDir, entry.name);
      const check = validateDeleteFolderTarget(rawTarget, roots, config);
      if (!check.ok) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: check.message.slice(0, 190),
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'delete_prompt', reason: check.reason };
      }
      fileNavStore.updateNav(navId, {
        pendingDeletePath: check.canonicalPath,
        deleteConfirmOrigin: 'nav',
      });
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: `🗑 Confirm deletion of ${check.folderName.slice(0, 40)}`,
      }).catch(() => {});
      if (messageId != null) {
        const confirmView = buildDeleteFolderConfirmView({
          navId,
          folderName: check.folderName,
          displayPath: formatDisplayBreadcrumb(check.canonicalPath, roots),
          canonicalPath: check.canonicalPath,
          summary: check.summary,
        });
        await tgClient.editMessageText({
          chatId,
          messageId,
          html: confirmView.html,
          replyMarkup: confirmView.replyMarkup,
        }).catch(() => {});
      }
      return { handled: true, kind: 'file_nav', action: 'delete_prompt', targetPath: check.canonicalPath };
    }

    if (action === 'rdc') {
      if (filesCfg.allowFolderOps === false) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚠️ Folder creation/deletion is disabled',
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'delete_current_prompt', reason: 'folder_ops_disabled' };
      }
      if (nav.view !== 'dir' || !nav.currentDir) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: 'Open a folder first',
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'delete_current_prompt', reason: 'not_in_dir' };
      }
      const check = validateDeleteFolderTarget(nav.currentDir, roots, config);
      if (!check.ok) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: check.message.slice(0, 190),
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'delete_current_prompt', reason: check.reason };
      }
      fileNavStore.updateNav(navId, {
        pendingDeletePath: check.canonicalPath,
        deleteConfirmOrigin: 'nav',
      });
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: `🗑 Confirm deletion of ${check.folderName.slice(0, 40)}`,
      }).catch(() => {});
      if (messageId != null) {
        const confirmView = buildDeleteFolderConfirmView({
          navId,
          folderName: check.folderName,
          displayPath: formatDisplayBreadcrumb(check.canonicalPath, roots),
          canonicalPath: check.canonicalPath,
          summary: check.summary,
        });
        await tgClient.editMessageText({
          chatId,
          messageId,
          html: confirmView.html,
          replyMarkup: confirmView.replyMarkup,
        }).catch(() => {});
      }
      return { handled: true, kind: 'file_nav', action: 'delete_current_prompt', targetPath: check.canonicalPath };
    }

    if (action === 'rdk') {
      if (filesCfg.allowFolderOps === false) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚠️ Folder creation/deletion is disabled',
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'delete_confirm', ok: false, reason: 'folder_ops_disabled' };
      }
      const targetPath = nav.pendingDeletePath || '';
      const origin = nav.deleteConfirmOrigin || 'nav';
      if (!targetPath) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⌛ Delete confirmation expired',
        }).catch(() => {});
        if (origin === 'command' && messageId != null) {
          await tgClient.editMessageText({
            chatId,
            messageId,
            html: '⌛ <b>Delete confirmation expired.</b>',
            replyMarkup: { inline_keyboard: [] },
          }).catch(() => {});
        } else if (nav.currentDir) {
          await renderNavDirectoryMessage({ nav, dirPath: nav.currentDir, roots, page: nav.page ?? 0, editMessageId: messageId });
        }
        return { handled: true, kind: 'file_nav', action: 'delete_confirm', ok: false, reason: 'expired' };
      }

      if (activeFileDeletes.has(targetPath)) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⏳ Deletion already in progress…',
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'delete_confirm', ok: false, reason: 'in_progress' };
      }

      activeFileDeletes.add(targetPath);
      try {
        const displayPath = formatDisplayBreadcrumb(targetPath, roots);
        const res = deleteNavFolder({
          targetDir: targetPath,
          roots,
          config,
          expectedCanonicalPath: targetPath,
        });
        if (!res.ok) {
          fileNavStore.updateNav(navId, { pendingDeletePath: '', deleteConfirmOrigin: '' });
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: res.message.slice(0, 190),
            showAlert: true,
          }).catch(() => {});
          if (origin === 'command' && messageId != null) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html: `⚠️ <b>Could not delete folder:</b> ${escapeHtml(res.message)}`,
              replyMarkup: { inline_keyboard: [] },
            }).catch(() => {});
          } else if (nav.currentDir) {
            await renderNavDirectoryMessage({
              nav,
              dirPath: nav.currentDir,
              roots,
              page: nav.page ?? 0,
              deleteMode: false,
              editMessageId: messageId,
            });
          }
          return { handled: true, kind: 'file_nav', action: 'delete_confirm', ok: false, reason: res.reason };
        }

        fileNavStore.disarmTargetsInsidePath(res.deletedPath);
        const summaryStr = formatDeleteSummaryCompact(res.summary);
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: `✅ Deleted ${res.folderName.slice(0, 40)}`,
        }).catch(() => {});

        if (origin === 'command') {
          const parentValid = validateNavDirectory(res.parentDir, roots, config).ok;
          fileNavStore.updateNav(navId, {
            currentDir: parentValid ? res.parentDir : '',
            view: parentValid ? 'dir' : 'home',
            deleteMode: false,
            pendingDeletePath: '',
            deleteConfirmOrigin: '',
          });
          if (messageId != null) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html:
                `✅ <b>Deleted folder</b> <code>${escapeHtml(displayPath)}</code> ` +
                `(<code>${escapeHtml(summaryStr)}</code>) <i>(zero LLM)</i>`,
              replyMarkup: {
                inline_keyboard: parentValid
                  ? [[{ text: '📁 Open parent', callback_data: `ac:fs:${navId}:r` }]]
                  : [],
              },
            }).catch(() => {});
          }
        } else {
          const destDir =
            !nav.currentDir ||
            nav.currentDir === res.deletedPath ||
            isPathInside(nav.currentDir, res.deletedPath)
              ? res.parentDir
              : nav.currentDir;
          const destValid = destDir && validateNavDirectory(destDir, roots, config).ok;
          if (destValid) {
            await renderNavDirectoryMessage({
              nav,
              dirPath: destDir,
              roots,
              page: destDir === nav.currentDir ? (nav.page ?? 0) : 0,
              deleteMode: false,
              editMessageId: messageId,
            });
          } else {
            fileNavStore.updateNav(navId, {
              view: 'home',
              currentDir: '',
              page: 0,
              deleteMode: false,
              pendingDeletePath: '',
              deleteConfirmOrigin: '',
              pageEntries: [],
            });
            if (messageId != null) {
              const homeView = buildRootsHomeView({ navId, roots });
              await tgClient.editMessageText({
                chatId,
                messageId,
                html: homeView.html,
                replyMarkup: homeView.replyMarkup,
              }).catch(() => {});
            }
          }
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html:
              `🗑 <b>Deleted folder</b> <code>${escapeHtml(displayPath)}</code> ` +
              `(<code>${escapeHtml(summaryStr)}</code>) <i>(zero LLM)</i>`,
            disableNotification: true,
          }).catch(() => {});
        }
        return {
          handled: true,
          kind: 'file_nav',
          action: 'delete_confirm',
          ok: true,
          deletedPath: res.deletedPath,
          summary: res.summary,
        };
      } finally {
        activeFileDeletes.delete(targetPath);
      }
    }

    if (action === 'rdx') {
      const origin = nav.deleteConfirmOrigin || 'nav';
      fileNavStore.updateNav(navId, { pendingDeletePath: '', deleteConfirmOrigin: '' });
      await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '⬅️ Cancelled' }).catch(() => {});
      if (origin === 'command' && messageId != null) {
        await tgClient.editMessageText({
          chatId,
          messageId,
          html: '❌ <b>Folder deletion cancelled.</b>',
          replyMarkup: { inline_keyboard: [] },
        }).catch(() => {});
      } else if (nav.currentDir) {
        await renderNavDirectoryMessage({
          nav,
          dirPath: nav.currentDir,
          roots,
          page: nav.page ?? 0,
          editMessageId: messageId,
        });
      }
      return { handled: true, kind: 'file_nav', action: 'delete_cancel' };
    }

    if (action === 'f') {
      const idx = Number.parseInt(arg, 10);
      const entry = Number.isInteger(idx) ? nav.pageEntries?.[idx] : null;
      if (!entry || !nav.currentDir) {
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '⚠️ Entry changed — refreshing' }).catch(() => {});
        if (nav.currentDir) {
          await renderNavDirectoryMessage({ nav, dirPath: nav.currentDir, roots, page: nav.page ?? 0, editMessageId: messageId });
        }
        return { handled: true, kind: 'file_nav', action: 'file', reason: 'stale_entry' };
      }

      const rawFilePath = path.join(nav.currentDir, entry.name);
      const check = validateNavFileForDownload(rawFilePath, roots, config);
      if (!check.ok) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: check.message.slice(0, 190),
          showAlert: true,
        }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'file', reason: check.reason };
      }

      if (check.needsConfirm) {
        fileNavStore.updateNav(navId, { pendingConfirmPath: check.canonicalPath });
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: `📦 Large file (${formatBytesCompact(check.sizeBytes)}) — tap to confirm`,
        }).catch(() => {});
        if (messageId != null) {
          const confirmView = buildLargeFileConfirmView({
            navId,
            entryIdx: idx,
            fileName: check.fileName,
            canonicalPath: check.canonicalPath,
            sizeBytes: check.sizeBytes,
            roots,
          });
          await tgClient.editMessageText({
            chatId,
            messageId,
            html: confirmView.html,
            replyMarkup: confirmView.replyMarkup,
          }).catch(() => {});
        }
        return { handled: true, kind: 'file_nav', action: 'confirm_prompt', filePath: check.canonicalPath };
      }

      return executeNavFileDownload({
        chatId,
        messageThreadId,
        navId,
        rawPath: check.canonicalPath,
        roots,
        callbackQueryId: cq.id,
      });
    }

    if (action === 'cf') {
      let targetPath = nav.pendingConfirmPath || '';
      if (!targetPath && arg !== 'direct') {
        const idx = Number.parseInt(arg, 10);
        const entry = Number.isInteger(idx) ? nav.pageEntries?.[idx] : null;
        if (entry && nav.currentDir) {
          targetPath = path.join(nav.currentDir, entry.name);
        }
      }
      if (!targetPath) {
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '⚠️ File confirmation expired' }).catch(() => {});
        return { handled: true, kind: 'file_nav', action: 'confirm_download', reason: 'expired' };
      }
      fileNavStore.updateNav(navId, { pendingConfirmPath: '' });
      return executeNavFileDownload({
        chatId,
        messageThreadId,
        navId,
        rawPath: targetPath,
        roots,
        callbackQueryId: cq.id,
        restoreNav: nav,
        editMessageId: messageId,
      });
    }

    if (action === 'cx') {
      fileNavStore.updateNav(navId, { pendingConfirmPath: '' });
      await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '⬅️ Back' }).catch(() => {});
      await renderNavDirectoryMessage({
        nav,
        dirPath: nav.currentDir,
        roots,
        page: nav.page ?? 0,
        editMessageId: messageId,
      });
      return { handled: true, kind: 'file_nav', action: 'confirm_cancel' };
    }

    await tgClient.answerCallbackQuery({ callbackQueryId: cq.id }).catch(() => {});
    return { handled: true, kind: 'file_nav', action: 'unknown' };
  }

  async function handleZeroLlmFileUpload(msg, { chatId, messageThreadId, topicKey, replyToId }) {
    const filesCfg = getFilesConfig();
    if (!filesCfg.enabled) return null;

    const attachment = extractTelegramUploadAttachment(msg);
    if (!attachment) return null;

    const nowMs = Date.now();
    for (const [key, entry] of fileNavMediaGroupTargets) {
      if (!entry || entry.expiresAtMs <= nowMs) {
        fileNavMediaGroupTargets.delete(key);
      }
    }
    const mediaGroupId = extractMediaGroupId(msg);
    const groupKey = mediaGroupId ? `${topicKey}:${mediaGroupId}` : '';

    let uploadTarget = null;
    if (replyToId != null) {
      const repliedNav = fileNavStore.findNavByMessage(chatId, replyToId);
      if (repliedNav && repliedNav.view === 'dir' && repliedNav.currentDir) {
        uploadTarget = {
          navId: repliedNav.navId,
          targetDir: repliedNav.currentDir,
          source: 'reply',
        };
        if (groupKey) {
          fileNavMediaGroupTargets.set(groupKey, {
            uploadTarget,
            expiresAtMs: nowMs + 30_000,
          });
        }
      }
    }
    if (!uploadTarget && groupKey) {
      const cachedTarget = fileNavMediaGroupTargets.get(groupKey);
      if (cachedTarget && cachedTarget.expiresAtMs > nowMs && cachedTarget.uploadTarget) {
        uploadTarget = cachedTarget.uploadTarget;
      }
    }
    if (!uploadTarget) {
      const armed = fileNavStore.getArmedUpload(topicKey);
      if (armed && armed.targetDir) {
        uploadTarget = {
          navId: armed.navId,
          targetDir: armed.targetDir,
          source: 'armed',
        };
      }
    }
    if (!uploadTarget) return null;

    // From this point on, NEVER fall through to ACP/LLM (strict zero-LLM guarantee)
    const { roots } = resolveConfiguredFileRoots(config);
    const photoPolicy = normalizeCompressedPhotoUploadPolicy(filesCfg.compressedPhotoUpload);
    if (attachment.kind === 'photo' && photoPolicy === 'reject') {
      const displayDir = formatDisplayBreadcrumb(uploadTarget.targetDir, roots);
      const rejectedView = buildCompressedPhotoRejectedView({ displayDir });
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        replyToMessageId: msg.message_id ?? null,
        html: rejectedView.html,
        disableNotification: true,
      }).catch(() => {});
      return {
        handled: true,
        kind: 'file_nav_upload',
        ok: false,
        reason: 'compressed_photo_rejected',
        source: uploadTarget.source,
      };
    }

    const validation = validateUploadTarget({
      targetDir: uploadTarget.targetDir,
      rawFileName: attachment.fileName,
      fileSize: attachment.fileSize,
      roots,
      config,
    });
    if (!validation.ok) {
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: `⚠️ <b>Upload rejected:</b> ${escapeHtml(validation.message)}`,
        disableNotification: true,
      }).catch(() => {});
      return { handled: true, kind: 'file_nav_upload', ok: false, reason: validation.reason };
    }

    const canDownload = Boolean(
      tgClient.getFile && (tgClient.downloadFileToPath || tgClient.downloadFileBuffer)
    );
    if (!canDownload) {
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: '⚠️ <b>File downloads are not supported by this Telegram client instance.</b>',
        disableNotification: true,
      }).catch(() => {});
      return { handled: true, kind: 'file_nav_upload', ok: false, reason: 'download_unsupported' };
    }

    const { stageId, stagedPath } = fileNavStore.createStagePath();
    let downloadedBytes = 0;

    try {
      const fileMeta = await tgClient.getFile({ fileId: attachment.fileId });
      if (!fileMeta?.file_path) {
        throw new Error('Telegram did not return a downloadable file_path');
      }
      if (typeof tgClient.downloadFileToPath === 'function') {
        const dl = await tgClient.downloadFileToPath({
          filePath: fileMeta.file_path,
          destPath: stagedPath,
          maxBytes: validation.maxUploadBytes,
        });
        downloadedBytes = Number(dl?.bytes ?? 0) || fs.statSync(stagedPath).size;
      } else {
        const buf = await tgClient.downloadFileBuffer({
          filePath: fileMeta.file_path,
          maxBytes: validation.maxUploadBytes,
        });
        if (buf.length > validation.maxUploadBytes) {
          const err = new Error(
            `File exceeds max upload size (${formatBytesCompact(buf.length)} > ${formatBytesCompact(validation.maxUploadBytes)})`
          );
          err.code = 'FILE_TOO_LARGE';
          throw err;
        }
        fs.writeFileSync(stagedPath, buf, { mode: 0o600 });
        downloadedBytes = buf.length;
      }
    } catch (err) {
      try {
        fs.rmSync(stagedPath, { force: true });
      } catch {
        // Best-effort cleanup
      }
      const isLarge = err?.code === 'FILE_TOO_LARGE';
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: isLarge
          ? `⚠️ <b>Upload rejected:</b> ${escapeHtml(err.message)}`
          : `❌ <b>Could not download file from Telegram:</b> <code>${escapeHtml(err?.message || err)}</code>`,
        disableNotification: true,
      }).catch(() => {});
      return {
        handled: true,
        kind: 'file_nav_upload',
        ok: false,
        reason: isLarge ? 'too_large' : 'download_error',
      };
    }

    const displayDir = formatDisplayBreadcrumb(validation.targetDir, roots);

    // Guard compressed Telegram photos (`msg.photo`) before saving so raw PNG transparency isn't silently lost
    if (attachment.kind === 'photo' && photoPolicy === 'confirm') {
      fileNavStore.savePendingUpload({
        stageId,
        stagedPath,
        targetDir: validation.targetDir,
        fileName: validation.fileName,
        bytes: downloadedBytes,
        navId: uploadTarget.navId,
        chatId,
        messageThreadId,
        reason: 'compressed_photo',
      });
      const warnView = buildCompressedPhotoWarningView({
        stageId,
        fileName: validation.fileName,
        bytes: downloadedBytes,
        displayDir,
      });
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        replyToMessageId: msg.message_id ?? null,
        html: warnView.html,
        replyMarkup: warnView.replyMarkup,
        disableNotification: true,
      });
      return {
        handled: true,
        kind: 'file_nav_upload',
        ok: true,
        status: 'compressed_photo_confirm',
        stageId,
        fileName: validation.fileName,
        bytes: downloadedBytes,
        source: uploadTarget.source,
      };
    }

    // Check if file already exists at destination -> Overwrite / Rename / Cancel prompt
    if (fs.existsSync(validation.destPath)) {
      const altFileName = computeUniqueFileName(validation.targetDir, validation.fileName);
      fileNavStore.savePendingUpload({
        stageId,
        stagedPath,
        targetDir: validation.targetDir,
        fileName: validation.fileName,
        altFileName,
        bytes: downloadedBytes,
        navId: uploadTarget.navId,
        chatId,
        messageThreadId,
      });
      const promptView = buildUploadCollisionView({
        stageId,
        fileName: validation.fileName,
        altFileName,
        bytes: downloadedBytes,
        displayDir,
      });
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        replyToMessageId: msg.message_id ?? null,
        html: promptView.html,
        replyMarkup: promptView.replyMarkup,
        disableNotification: true,
      });
      return {
        handled: true,
        kind: 'file_nav_upload',
        ok: true,
        status: 'collision',
        stageId,
        fileName: validation.fileName,
        altFileName,
      };
    }

    try {
      moveStagedFileToDest(stagedPath, validation.destPath);
    } catch (err) {
      try {
        fs.rmSync(stagedPath, { force: true });
      } catch {
        // Best-effort cleanup
      }
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: `❌ <b>Failed saving uploaded file:</b> <code>${escapeHtml(err?.message || err)}</code>`,
        disableNotification: true,
      }).catch(() => {});
      return { handled: true, kind: 'file_nav_upload', ok: false, reason: 'save_error' };
    }

    await tgClient.sendMessage({
      chatId,
      messageThreadId,
      replyToMessageId: msg.message_id ?? null,
      html:
        `✅ <b>Saved</b> <code>${escapeHtml(validation.fileName)}</code> ` +
        `(<code>${escapeHtml(formatBytesCompact(downloadedBytes))}</code>) to ` +
        `<code>${escapeHtml(displayDir)}</code> <i>(zero LLM)</i>`,
      disableNotification: true,
    });
    await refreshLinkedNavigatorMessage(uploadTarget.navId);
    return {
      handled: true,
      kind: 'file_nav_upload',
      ok: true,
      status: 'saved',
      destPath: validation.destPath,
      fileName: validation.fileName,
      bytes: downloadedBytes,
      source: uploadTarget.source,
    };
  }

  async function handleZeroLlmFileMkdir(msg, { chatId, messageThreadId, topicKey, text }) {
    const filesCfg = getFilesConfig();
    if (!filesCfg.enabled || filesCfg.allowFolderOps === false) return null;
    if (!text) return null;
    if (Array.isArray(msg?.photo) && msg.photo.length > 0) return null;

    const armed = fileNavStore.getArmedMkdir(topicKey);
    if (!armed || !armed.targetDir) return null;

    // From this point on, NEVER fall through to ACP/LLM (strict zero-LLM guarantee)
    const { roots } = resolveConfiguredFileRoots(config);
    const created = createNavFolder({
      parentDir: armed.targetDir,
      rawName: text,
      roots,
      config,
    });
    if (!created.ok) {
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        replyToMessageId: msg?.message_id ?? null,
        html:
          `⚠️ <b>Could not create folder:</b> ${escapeHtml(created.message)}\n` +
          '<i>Send another folder name or tap ❌ Cancel new folder / /cancel.</i>',
        disableNotification: true,
      }).catch(() => {});
      return { handled: true, kind: 'file_nav_mkdir', ok: false, reason: created.reason };
    }

    fileNavStore.disarmMkdir(topicKey);
    const displayPath = formatDisplayBreadcrumb(created.createdPath, roots);
    await tgClient.sendMessage({
      chatId,
      messageThreadId,
      replyToMessageId: msg?.message_id ?? null,
      html: `✅ <b>Created folder</b> <code>${escapeHtml(displayPath)}</code> <i>(zero LLM)</i>`,
      disableNotification: true,
    });
    await refreshLinkedNavigatorMessage(armed.navId);
    return {
      handled: true,
      kind: 'file_nav_mkdir',
      ok: true,
      createdPath: created.createdPath,
      folderName: created.folderName,
    };
  }

  function updateConfigMetadata(topicKey, chatId, messageThreadId, configOptions) {
    if (!Array.isArray(configOptions) || configOptions.length === 0) return;
    topicConfigOptions.set(topicKey, configOptions);
    const model = extractConfigValue(configOptions, 'model');
    const thoughtLevel = extractConfigValue(configOptions, 'thought_level');
    const mode = extractConfigValue(configOptions, 'mode');
    upsertTopicBinding(
      chatId,
      messageThreadId,
      {
        ...(model ? { model } : {}),
        ...(thoughtLevel ? { thoughtLevel } : {}),
        ...(mode ? { mode } : {}),
      },
      stateDir
    );
  }

  async function applySessionPreferences(sessionId, topicKey, chatId, messageThreadId, binding, initialConfigOptions) {
    let currentOptions = Array.isArray(initialConfigOptions) ? initialConfigOptions : [];
    const desiredMode = binding?.mode || config.acp?.defaultMode || 'default';
    const desiredModel = binding?.model || config.acp?.defaultModel || '';
    const desiredThought = binding?.thoughtLevel || config.acp?.defaultThoughtLevel || '';

    const desiredPairs = [
      ['model', desiredModel],
      ['thought_level', desiredThought],
      ['mode', desiredMode],
    ];
    const tasks = [];
    for (const [configId, desiredValue] of desiredPairs) {
      if (!desiredValue) continue;
      const opt = findConfigOption(currentOptions, configId);
      if (!opt) continue;
      const valid = (opt.options ?? []).some((o) => o.value === desiredValue);
      if (!valid || opt.currentValue === desiredValue) continue;
      tasks.push(
        acpClient
          .setConfigOption({ sessionId, configId, value: desiredValue })
          .then((res) => {
            if (Array.isArray(res?.configOptions)) {
              currentOptions = res.configOptions;
            }
          })
          .catch((err) => {
            console.error(`[tgsync] Failed setting ${configId}=${desiredValue}:`, err?.message || err);
          })
      );
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
    updateConfigMetadata(topicKey, chatId, messageThreadId, currentOptions);
  }

  function resolveEffectiveRole(chatId, messageThreadId, cwd, binding, overrideRole = '') {
    const cleanOverride = typeof overrideRole === 'string' ? overrideRole.trim() : '';
    const roles = listRegisteredRoles(config);
    const findRole = (id) => roles.find((r) => r.roleId === id);

    if (cleanOverride) {
      const hit = findRole(cleanOverride);
      return {
        roleId: cleanOverride,
        profileName: hit?.mcpProfile || cleanOverride,
        source: 'override',
      };
    }

    const fromRegistry = resolveSessionRole({ chatId, messageThreadId, cwd }, config);
    if (
      binding?.roleOverride &&
      (fromRegistry.source === 'fallback' || Boolean(binding?.parentSessionId))
    ) {
      const hit = findRole(binding.roleOverride);
      return {
        roleId: binding.roleOverride,
        profileName: hit?.mcpProfile || binding.roleOverride,
        source: 'topic_override',
      };
    }
    return fromRegistry;
  }

  async function applyRoleSwitch(chatId, messageThreadId, targetRoleId) {
    const roles = listRegisteredRoles(config);
    const roleMeta = roles.find((r) => r.roleId === targetRoleId);
    if (!roleMeta) {
      return { ok: false, reason: 'unknown_role', roles };
    }
    const existing = getTopicBinding(chatId, messageThreadId, stateDir);
    const cwd = existing?.cwd || resolveInitialCwd(chatId, messageThreadId);
    const regRes = setProjectDefaultRole(
      { chatId, messageThreadId, cwd, roleId: roleMeta.roleId },
      config
    );
    const info = await ensureSession(chatId, messageThreadId, {
      forceNew: true,
      overrideCwd: cwd,
      overrideRole: roleMeta.roleId,
      persistRoleOverride: !regRes.persistedToRegistry,
    });
    const mcpServers = loadRoleMcpServers(roleMeta.mcpProfile, config);
    return {
      ok: true,
      role: roleMeta,
      info,
      regRes,
      mcpServers,
    };
  }

  async function ensureSession(
    chatId,
    messageThreadId,
    { forceNew = false, overrideCwd = '', overrideRole = '', persistRoleOverride = false } = {}
  ) {
    const topicKey = makeTopicKey(chatId, messageThreadId);
    const canDeduplicate = !forceNew && !overrideCwd && !overrideRole;
    if (canDeduplicate && inFlightEnsureSession.has(topicKey)) {
      return inFlightEnsureSession.get(topicKey);
    }

    const work = (async () => {
    await acpClient.ensureReady();
    const existing = getTopicBinding(chatId, messageThreadId, stateDir);
    const cwd = overrideCwd || resolveInitialCwd(chatId, messageThreadId);
    const projectName = path.basename(cwd) || cwd;
    const effectiveBinding = overrideCwd && existing?.cwd !== overrideCwd ? null : existing;
    const roleInfo = resolveEffectiveRole(
      chatId,
      messageThreadId,
      cwd,
      effectiveBinding,
      overrideRole
    );
    const mcpServers = roleInfo.profileName
      ? loadRoleMcpServers(roleInfo.profileName, config)
      : [];
    const isRoleOverridden =
      Boolean(roleInfo.roleId) &&
      (roleInfo.source === 'override' || roleInfo.source === 'topic_override');

    if (!forceNew && existing?.sessionId && existing.cwd === cwd) {
      if (existing.editGrantSessionId && existing.editGrantSessionId === existing.sessionId) {
        sessionEditGrants.add(existing.sessionId);
      }
      if (existing.zoneAGrantSessionId && existing.zoneAGrantSessionId === existing.sessionId) {
        sessionZoneAGrants.add(existing.sessionId);
      }
      if (liveSessions.has(existing.sessionId)) {
        sessionToTopic.set(existing.sessionId, topicKey);
        return { sessionId: existing.sessionId, cwd, projectName, binding: existing, created: false };
      }
      // Resume persisted session across daemon restarts
      resumingSessions.add(existing.sessionId);
      try {
        if (isRoleOverridden) {
          syncSessionRoleOverride(
            { sessionId: existing.sessionId, roleId: roleInfo.roleId },
            config
          );
        }
        const res = await acpClient.resumeSession({
          sessionId: existing.sessionId,
          cwd,
          ...(mcpServers.length > 0 ? { mcpServers } : {}),
        });
        liveSessions.add(existing.sessionId);
        sessionToTopic.set(existing.sessionId, topicKey);
        if (Array.isArray(res?.configOptions)) {
          await applySessionPreferences(
            existing.sessionId,
            topicKey,
            chatId,
            messageThreadId,
            existing,
            res.configOptions
          );
        }
        return {
          sessionId: existing.sessionId,
          cwd,
          projectName,
          binding: getTopicBinding(chatId, messageThreadId, stateDir) ?? existing,
          created: false,
        };
      } catch (err) {
        console.error(
          `[tgsync] Could not resume session ${shortId(existing.sessionId)}, starting fresh:`,
          err?.message || err
        );
      } finally {
        resumingSessions.delete(existing.sessionId);
      }
    }

    // Create a fresh ACP session (always starts with temporary session grants locked)
    if (existing?.sessionId) {
      sessionEditGrants.delete(existing.sessionId);
      sessionZoneAGrants.delete(existing.sessionId);
      seenAskIdsBySession.delete(existing.sessionId);
    }
    if (isRoleOverridden) {
      syncSessionRoleOverride({ cwd, roleId: roleInfo.roleId }, config);
    } else {
      syncSessionRoleOverride({ cwd, clearCwd: true }, config);
    }
    const created = await acpClient.newSession({
      cwd,
      ...(mcpServers.length > 0 ? { mcpServers } : {}),
    });
    const sessionId = String(created?.sessionId ?? '');
    if (!sessionId) {
      throw new Error('ACP session/new did not return a sessionId');
    }
    if (isRoleOverridden) {
      syncSessionRoleOverride(
        { sessionId, roleId: roleInfo.roleId, cwd, clearCwd: true },
        config
      );
    }
    liveSessions.add(sessionId);
    sessionToTopic.set(sessionId, topicKey);

    const cachedMeta = topicMetaCache.get(topicKey);
    const seedTopicMetaPatch = {};
    if (cachedMeta) {
      if (!existing?.topicName && cachedMeta.topicName) {
        seedTopicMetaPatch.topicName = cachedMeta.topicName;
        seedTopicMetaPatch.topicNameSource = cachedMeta.topicNameSource || '';
      }
      if (existing?.topicIconColor == null && cachedMeta.topicIconColor != null) {
        seedTopicMetaPatch.topicIconColor = cachedMeta.topicIconColor;
      }
      if (
        !existing?.topicIconCustomEmojiId &&
        !existing?.topicIconSource &&
        (cachedMeta.topicIconCustomEmojiId || cachedMeta.topicIconSource)
      ) {
        seedTopicMetaPatch.topicIconCustomEmojiId = cachedMeta.topicIconCustomEmojiId || '';
        seedTopicMetaPatch.topicIconSource = cachedMeta.topicIconSource || '';
      }
    }

    const saved = upsertTopicBinding(
      chatId,
      messageThreadId,
      {
        ...seedTopicMetaPatch,
        sessionId,
        cwd,
        projectName,
        ...(roleInfo.roleId ? { roleId: roleInfo.roleId } : {}),
        ...(overrideRole
          ? { roleOverride: persistRoleOverride ? overrideRole : '' }
          : overrideCwd && existing?.cwd !== overrideCwd
            ? { roleOverride: '' }
            : {}),
        editGrantSessionId: '',
        zoneAGrantSessionId: '',
        title: '',
        usage: null,
      },
      stateDir
    );

    if (Array.isArray(created?.configOptions)) {
      await applySessionPreferences(
        sessionId,
        topicKey,
        chatId,
        messageThreadId,
        saved,
        created.configOptions
      );
    }

    return {
      sessionId,
      cwd,
      projectName,
      binding: getTopicBinding(chatId, messageThreadId, stateDir) ?? saved,
      created: true,
    };
    })();

    if (canDeduplicate) {
      inFlightEnsureSession.set(topicKey, work);
    }
    try {
      return await work;
    } finally {
      if (canDeduplicate && inFlightEnsureSession.get(topicKey) === work) {
        inFlightEnsureSession.delete(topicKey);
      }
    }
  }

  function renderStreamPreviewHtml(turn, seg, useNativeDraft) {
    const rawText = seg.chunks.join('');
    const dedupedText =
      turn.askedQuestions.length > 0
        ? stripDuplicateAskQuestionText(rawText, turn.askedQuestions)
        : rawText;
    const previewText = sanitizeStreamDraftText(dedupedText);
    if (!previewText) return '';
    const previewBody = useNativeDraft
      ? previewText.length > 3400
        ? `${previewText.slice(0, 3400)}…`
        : previewText
      : previewText.length > 3400
        ? `${previewText.slice(0, 3400)}… ▍`
        : `${previewText} ▍`;
    const chunks = formatAgentMessageChunks({
      workspaceLabel: turn.projectName,
      text: previewBody,
    });
    return chunks[0] || '';
  }

  async function flushCompactStatus(turn, { force = false } = {}) {
    if (
      !turn ||
      turn.finished ||
      turn.cancelled ||
      turn.verbosity !== 'compact' ||
      hasPendingPermissionForTopic(turn.topicKey) ||
      turn.activeSegment?.streamMessageId ||
      turn.activeSegment?.usingNativeDraft ||
      (turn.activeSegment?.chunks.length ?? 0) > 0
    ) {
      return;
    }
    const now = Date.now();
    const throttleMs = config.acp?.statusThrottleMs ?? 1800;
    if (!force && turn.statusMessageId && now - turn.lastStatusEditAt < throttleMs) {
      if (!turn.statusTimer) {
        const delay = Math.max(200, throttleMs - (now - turn.lastStatusEditAt));
        turn.statusTimer = setTimeout(() => {
          turn.statusTimer = null;
          flushCompactStatus(turn, { force: true }).catch(() => {});
        }, delay);
      }
      return;
    }

    if (turn.statusTimer) {
      clearTimeout(turn.statusTimer);
      turn.statusTimer = null;
    }

    const html = formatAcpWorkingHtml({
      workspaceLabel: turn.projectName,
      currentTool: turn.currentToolLabel,
      counts: turn.toolCounts,
      failedCount: turn.failedTools.length,
      elapsedSec: Math.floor((now - turn.startedAt) / 1000),
    });

    if (html === turn.lastStatusHtml) return;

    if (!turn.statusMessageId) {
      if (turn.sendingStatus) return;
      const priorDelivery = turn.deliveryChain;
      turn.sendingStatus = true;
      const op = (async () => {
        try {
          await priorDelivery.catch(() => {});
          if (
            turn.finished ||
            turn.cancelled ||
            hasPendingPermissionForTopic(turn.topicKey) ||
            turn.activeSegment?.streamMessageId ||
            turn.activeSegment?.usingNativeDraft ||
            (turn.activeSegment?.chunks.length ?? 0) > 0
          ) {
            return;
          }
          turn.lastStatusHtml = html;
          turn.lastStatusEditAt = Date.now();
          const sent = await tgClient.sendMessage({
            chatId: turn.chatId,
            messageThreadId: turn.messageThreadId,
            html,
            disableNotification: true,
          });
          const msgId = sent?.message_id ?? null;
          if (msgId != null) {
            if (turn.finished || turn.cancelled || hasPendingPermissionForTopic(turn.topicKey)) {
              if (typeof tgClient.deleteMessage === 'function') {
                tgClient.deleteMessage({ chatId: turn.chatId, messageId: msgId }).catch(() => {});
              }
            } else {
              turn.statusMessageId = msgId;
            }
          }
        } catch {
          // Non-fatal
        } finally {
          turn.sendingStatus = false;
          if (turn.statusInFlightPromise === op) {
            turn.statusInFlightPromise = null;
          }
        }
      })();
      turn.statusInFlightPromise = op;
      await op;
    } else {
      turn.lastStatusHtml = html;
      turn.lastStatusEditAt = now;
      await tgClient.editMessageText({
        chatId: turn.chatId,
        messageId: turn.statusMessageId,
        html,
      }).catch(() => {});
    }
  }

  async function flushStreamDraft(turn, { force = false, segment = null } = {}) {
    const seg = segment ?? turn?.activeSegment;
    if (
      !turn ||
      !seg ||
      seg.sealed ||
      turn.finished ||
      turn.cancelled ||
      config.acp?.streamEnabled === false ||
      hasPendingPermissionForTopic(turn.topicKey)
    ) {
      return;
    }

    const now = Date.now();
    if (seg.streamBackoffUntil && now < seg.streamBackoffUntil) {
      if (!seg.streamTimer) {
        const delay = Math.max(150, seg.streamBackoffUntil - now);
        seg.streamTimer = setTimeout(() => {
          seg.streamTimer = null;
          flushStreamDraft(turn, { force: true, segment: seg }).catch(() => {});
        }, delay);
      }
      return;
    }

    const minChars =
      Number.isFinite(Number(config.acp?.streamMinChars)) && Number(config.acp.streamMinChars) > 0
        ? Math.floor(Number(config.acp.streamMinChars))
        : 1;
    const rawText = seg.chunks.join('');
    const dedupedText =
      turn.askedQuestions.length > 0
        ? stripDuplicateAskQuestionText(rawText, turn.askedQuestions)
        : rawText;
    const hasStartedStreaming = Boolean(seg.streamMessageId || seg.usingNativeDraft);
    if (!hasStartedStreaming && !force && dedupedText.trim().length < minChars) {
      return;
    }

    const canUseNativeDraft =
      typeof tgClient.sendMessageDraft === 'function' &&
      config.acp?.streamNativeDraft !== false &&
      !seg.streamMessageId &&
      !seg.nativeDraftFailed &&
      !draftUnsupportedChats.has(String(turn.chatId));

    const configuredThrottleMs =
      Number.isFinite(Number(config.acp?.streamThrottleMs)) && Number(config.acp.streamThrottleMs) >= 200
        ? Math.floor(Number(config.acp.streamThrottleMs))
        : 400;
    const throttleMs = canUseNativeDraft ? Math.min(configuredThrottleMs, 250) : configuredThrottleMs;
    if (!force && hasStartedStreaming && now - seg.lastStreamEditAt < throttleMs) {
      if (!seg.streamTimer) {
        const delay = Math.max(120, throttleMs - (now - seg.lastStreamEditAt));
        seg.streamTimer = setTimeout(() => {
          seg.streamTimer = null;
          flushStreamDraft(turn, { force: true, segment: seg }).catch(() => {});
        }, delay);
      }
      return;
    }

    if (seg.streamTimer) {
      clearTimeout(seg.streamTimer);
      seg.streamTimer = null;
    }

    const initialHtml = renderStreamPreviewHtml(turn, seg, canUseNativeDraft);
    if (!initialHtml || initialHtml === seg.lastStreamHtml) return;

    if (seg.sendingStream) {
      seg.streamDirty = true;
      return;
    }

    // Capture prior turn delivery and status promises synchronously to keep ordering acyclic
    // if a subsequent tool_call seals this segment while we await.
    const priorDelivery = turn.deliveryChain;
    const priorStatusPromise = turn.statusInFlightPromise;

    seg.sendingStream = true;
    seg.lastStreamHtml = initialHtml;
    seg.lastStreamEditAt = now;

    const op = (async () => {
      try {
        let html = initialHtml;
        if (!seg.streamMessageId && !seg.usingNativeDraft) {
          await priorDelivery.catch(() => {});
          if (priorStatusPromise) {
            await priorStatusPromise.catch(() => {});
          }
          if (
            seg.sealed ||
            turn.finished ||
            turn.cancelled ||
            hasPendingPermissionForTopic(turn.topicKey)
          ) {
            return;
          }
          if (canUseNativeDraft) {
            // Remove compact status bubble once native animated draft begins
            if (turn.statusMessageId) {
              const oldStatusId = turn.statusMessageId;
              turn.statusMessageId = null;
              turn.lastStatusHtml = '';
              if (turn.statusTimer) {
                clearTimeout(turn.statusTimer);
                turn.statusTimer = null;
              }
              if (typeof tgClient.deleteMessage === 'function') {
                tgClient.deleteMessage({ chatId: turn.chatId, messageId: oldStatusId }).catch(() => {});
              }
            }
          } else if (turn.statusMessageId) {
            // Single-bubble handoff: morph existing compact status message into this segment's live draft
            if (turn.statusTimer) {
              clearTimeout(turn.statusTimer);
              turn.statusTimer = null;
            }
            seg.streamMessageId = turn.statusMessageId;
            turn.statusMessageId = null;
            turn.lastStatusHtml = '';
          }
          const latestHtml = renderStreamPreviewHtml(turn, seg, canUseNativeDraft);
          if (latestHtml) {
            html = latestHtml;
            seg.lastStreamHtml = latestHtml;
          }
        }

        if (canUseNativeDraft) {
          try {
            await tgClient.sendMessageDraft({
              chatId: turn.chatId,
              messageThreadId: turn.messageThreadId,
              draftId: seg.id,
              html,
            });
            seg.usingNativeDraft = true;
            return;
          } catch (err) {
            const msg = String(err?.message ?? '');
            const isRateLimit =
              err?.statusCode === 429 ||
              err?.errorCode === 429 ||
              /429|Too Many Requests/i.test(msg);
            if (isRateLimit) {
              throw err;
            }
            // Unsupported chat/method -> fall back cleanly to editMessageText streaming on this turn
            seg.nativeDraftFailed = true;
            seg.usingNativeDraft = false;
            if (
              err?.statusCode === 404 ||
              err?.statusCode === 400 ||
              /not found|unsupported|private|group|supergroup|forum|draft/i.test(msg)
            ) {
              draftUnsupportedChats.add(String(turn.chatId));
            }
          }
        }

        if (!seg.streamMessageId) {
          const sent = await tgClient.sendMessage({
            chatId: turn.chatId,
            messageThreadId: turn.messageThreadId,
            html,
            disableNotification: true,
          });
          seg.streamMessageId = sent?.message_id ?? null;
        } else if (typeof tgClient.editMessageText === 'function') {
          await tgClient.editMessageText({
            chatId: turn.chatId,
            messageId: seg.streamMessageId,
            html,
          });
        }
      } catch (err) {
        const msg = String(err?.message ?? '');
        const isRateLimit =
          err?.statusCode === 429 ||
          err?.errorCode === 429 ||
          /429|Too Many Requests/i.test(msg);
        if (isRateLimit) {
          const retryAfterSec = Number(err?.retryAfter ?? err?.parameters?.retry_after ?? 3);
          const backoffMs = Math.max(1000, (Number.isFinite(retryAfterSec) ? retryAfterSec : 3) * 1000);
          seg.streamBackoffUntil = Date.now() + backoffMs;
        }
      } finally {
        seg.sendingStream = false;
        if (seg.streamInFlightPromise === op) {
          seg.streamInFlightPromise = null;
        }
        if (seg.streamDirty && !seg.sealed && !turn.finished && !turn.cancelled) {
          seg.streamDirty = false;
          flushStreamDraft(turn, { segment: seg }).catch(() => {});
        }
      }
    })();

    seg.streamInFlightPromise = op;
    await op;
  }

  async function clearCompactStatus(turn) {
    if (!turn) return;
    if (turn.statusTimer) {
      clearTimeout(turn.statusTimer);
      turn.statusTimer = null;
    }
    if (turn.statusInFlightPromise) {
      await turn.statusInFlightPromise.catch(() => {});
    }
    if (turn.statusMessageId) {
      const msgId = turn.statusMessageId;
      turn.statusMessageId = null;
      turn.lastStatusHtml = '';
      if (typeof tgClient.deleteMessage === 'function') {
        await tgClient.deleteMessage({
          chatId: turn.chatId,
          messageId: msgId,
        }).catch(async () => {
          // Fallback if bot lacks delete permission in group: edit to compact done line
          if (typeof tgClient.editMessageText === 'function') {
            await tgClient.editMessageText({
              chatId: turn.chatId,
              messageId: msgId,
              html: `✅ <b>Done</b> <code>[${escapeHtml(turn.projectName)}]</code>`,
            }).catch(() => {});
          }
        });
      } else if (typeof tgClient.editMessageText === 'function') {
        await tgClient.editMessageText({
          chatId: turn.chatId,
          messageId: msgId,
          html: `✅ <b>Done</b> <code>[${escapeHtml(turn.projectName)}]</code>`,
        }).catch(() => {});
      }
    }
  }

  async function cleanupWorkingStatus(turn) {
    if (turn.typingTimer) {
      clearInterval(turn.typingTimer);
      turn.typingTimer = null;
    }
    await clearCompactStatus(turn);
  }

  function sealActiveSegment(turn) {
    const seg = turn?.activeSegment;
    if (!turn || turn.finished || !seg) return Promise.resolve();
    if (!segmentHasContentOrDraft(seg)) {
      seg.chunks = [];
      return Promise.resolve();
    }
    seg.sealed = true;
    if (seg.streamTimer) {
      clearTimeout(seg.streamTimer);
      seg.streamTimer = null;
    }
    turn.activeSegment = createStreamSegment(allocateStreamDraftId());

    return enqueueTurnDelivery(turn, async () => {
      if (seg.streamInFlightPromise) {
        await seg.streamInFlightPromise.catch(() => {});
      }
      if (turn.cancelled) {
        if (seg.streamMessageId && typeof tgClient.deleteMessage === 'function') {
          const staleId = seg.streamMessageId;
          seg.streamMessageId = null;
          await tgClient.deleteMessage({ chatId: turn.chatId, messageId: staleId }).catch(() => {});
        }
        return;
      }
      const rawText = seg.chunks.join('');
      const dedupedText =
        turn.askedQuestions.length > 0
          ? stripDuplicateAskQuestionText(rawText, turn.askedQuestions)
          : rawText.trim();
      const { cleanedText, directives } = extractOutboundDirectives(dedupedText);
      if (directives.length > 0) {
        turn.outboundDirectives.push(...directives);
      }
      if (!cleanedText) {
        if (seg.streamMessageId && typeof tgClient.deleteMessage === 'function') {
          const staleId = seg.streamMessageId;
          seg.streamMessageId = null;
          await tgClient.deleteMessage({ chatId: turn.chatId, messageId: staleId }).catch(() => {});
        }
        return;
      }
      if (!seg.streamMessageId && turn.statusMessageId) {
        await clearCompactStatus(turn);
      }
      const latestBinding = getTopicBinding(turn.chatId, turn.messageThreadId, stateDir);
      await deliverAgentReply({
        chatId: turn.chatId,
        messageThreadId: turn.messageThreadId,
        workspaceLabel: turn.projectName,
        text: cleanedText,
        binding: latestBinding,
        disableNotification: true,
        streamMessageId: seg.streamMessageId,
        replaceDraftWithFreshMessage: false,
      });
      seg.streamMessageId = null;
      turn.deliveredSegments += 1;
    });
  }

  async function prepareTurnForInterruptingMessage(turn) {
    if (!turn || turn.finished) return;
    sealActiveSegment(turn);
    await turn.deliveryChain.catch(() => {});
    await clearCompactStatus(turn);
  }

  async function presentQuestionCard(wizard) {
    const q = wizard.questions[wizard.currentIndex];
    if (!q) return;
    const html = formatAcpQuestionHtml({
      workspaceLabel: wizard.projectName,
      question: q,
      questionIndex: wizard.currentIndex,
      totalQuestions: wizard.questions.length,
      selectedIndices: wizard.selectedIndices,
    });
    const replyMarkup = buildAcpQuestionKeyboard(wizard.questionId, q, wizard.selectedIndices);
    const sent = await tgClient.sendMessage({
      chatId: wizard.chatId,
      messageThreadId: wizard.messageThreadId,
      html,
      replyMarkup,
      disableNotification: false,
    });
    wizard.messageId = sent?.message_id ?? null;
  }

  async function startQuestionWizard({ topicKey, chatId, messageThreadId, sessionId, projectName, questions }) {
    // Clear any stale question for this topic
    const prevQid = topicActiveQuestion.get(topicKey);
    if (prevQid) {
      pendingQuestions.delete(prevQid);
      topicActiveQuestion.delete(topicKey);
    }

    const questionId = crypto.randomBytes(5).toString('hex');
    const wizard = {
      questionId,
      topicKey,
      chatId,
      messageThreadId,
      sessionId,
      projectName,
      questions,
      currentIndex: 0,
      selectedIndices: [],
      answers: [],
      messageId: null,
      createdAt: Date.now(),
    };
    pendingQuestions.set(questionId, wizard);
    topicActiveQuestion.set(topicKey, questionId);
    await presentQuestionCard(wizard);
    return wizard;
  }

  async function advanceQuestionWizard(wizard, answerText) {
    const currentQ = wizard.questions[wizard.currentIndex];
    wizard.answers.push({
      question: currentQ?.question ?? `Question ${wizard.currentIndex + 1}`,
      answer: answerText,
    });

    if (wizard.messageId && currentQ) {
      const resolvedHtml = formatAcpQuestionHtml({
        workspaceLabel: wizard.projectName,
        question: currentQ,
        questionIndex: wizard.currentIndex,
        totalQuestions: wizard.questions.length,
        selectedIndices: wizard.selectedIndices,
        resolvedAnswer: answerText,
      });
      await tgClient.editMessageText({
        chatId: wizard.chatId,
        messageId: wizard.messageId,
        html: resolvedHtml,
        replyMarkup: { inline_keyboard: [] },
      }).catch(() => {});
    }

    wizard.currentIndex += 1;
    wizard.selectedIndices = [];
    wizard.messageId = null;

    if (wizard.currentIndex < wizard.questions.length) {
      await presentQuestionCard(wizard);
      return;
    }

    // All questions answered -> clean up wizard and submit combined answer to the SAME session
    pendingQuestions.delete(wizard.questionId);
    if (topicActiveQuestion.get(wizard.topicKey) === wizard.questionId) {
      topicActiveQuestion.delete(wizard.topicKey);
    }

    const formattedAnswer =
      wizard.answers.length === 1
        ? wizard.answers[0].answer
        : wizard.answers
            .map((a, idx) => `Q${idx + 1}: ${a.question}\nA${idx + 1}: ${a.answer}`)
            .join('\n\n');

    await launchPromptTurn({
      chatId: wizard.chatId,
      messageThreadId: wizard.messageThreadId,
      promptBlocks: [{ type: 'text', text: formattedAnswer }],
    });
  }

  // Handle incoming ACP session/update notifications
  function handleSessionUpdate(params) {
    const update = params?.update ?? {};
    const kind = update.sessionUpdate;

    // REQ-ACP-020: Capture ACP available_commands_update before session/resume filtering
    // so both session/new and session/resume keep Telegram's `/` menu synchronized.
    if (kind === 'available_commands_update' && Array.isArray(update.availableCommands)) {
      updateAvailableCommands(update.availableCommands);
      return;
    }

    const sessionId = String(params?.sessionId ?? '');
    if (!sessionId || resumingSessions.has(sessionId)) return;

    // REQ-ACP-023: Capture Stage 1 ephemeral voice pre-transcription output cleanly
    // without touching topic bindings, usage stats, or activeTurns.
    const transcribeEntry = activeTranscribeSessions.get(sessionId);
    if (transcribeEntry) {
      if (kind === 'agent_message_chunk') {
        const chunkText = update.content?.text;
        if (typeof chunkText === 'string' && chunkText.length > 0) {
          transcribeEntry.chunks.push(chunkText);
        }
      }
      return;
    }

    const topicKey = sessionToTopic.get(sessionId);
    if (!topicKey) return;

    const turn = activeTurns.get(topicKey);

    if (kind === 'session_info_update' && update.title) {
      const [chatId, threadPart] = topicKey.split('::');
      const threadId = threadPart === 'root' ? null : Number(threadPart);
      upsertTopicBinding(chatId, threadId, { title: String(update.title) }, stateDir);
      return;
    }

    if (kind === 'usage_update') {
      const [chatId, threadPart] = topicKey.split('::');
      const threadId = threadPart === 'root' ? null : Number(threadPart);
      upsertTopicBinding(
        chatId,
        threadId,
        { usage: { used: update.used ?? 0, size: update.size ?? 0 } },
        stateDir
      );
      return;
    }

    if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      const [chatId, threadPart] = topicKey.split('::');
      const threadId = threadPart === 'root' ? null : Number(threadPart);
      updateConfigMetadata(topicKey, chatId, threadId, update.configOptions);
      return;
    }

    if (!turn || turn.sessionId !== sessionId) return;

    if (kind === 'agent_message_chunk') {
      const text = update.content?.text;
      if (typeof text === 'string' && text.length > 0) {
        const seg = turn.activeSegment;
        seg.chunks.push(text);
        flushStreamDraft(turn, { segment: seg }).catch(() => {});
      }
      return;
    }

    if (kind === 'plan' && Array.isArray(update.entries) && update.entries.length > 0) {
      turn.planEntries = update.entries;
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = String(update.toolCallId ?? '');
      const toolName = String(update.name ?? '');
      const sessionSeenAskIds = getSessionSeenAskIds(sessionId);
      const isAskQuestion =
        toolName === 'ask_question' ||
        (Boolean(toolCallId) &&
          (turn.askedQuestionEntries.has(toolCallId) || sessionSeenAskIds.has(toolCallId)));

      if (isAskQuestion) {
        // REQ-ACP-004: Ignore already-resolved ask_question updates — agy acp emits a
        // tool_call_update (status="completed") carrying the original rawInput.questions
        // at the start of the follow-up turn once the user answers. Also drop any entry
        // that resolves or fails mid-turn so stale option cards are never re-sent.
        if (isTerminalToolStatus(update.status)) {
          if (toolCallId) {
            sessionSeenAskIds.add(toolCallId);
            if (turn.askedQuestionEntries.has(toolCallId)) {
              turn.askedQuestionEntries.delete(toolCallId);
              turn.askedQuestions = flattenAskedQuestionEntries(turn.askedQuestionEntries);
            }
          }
          return;
        }
        const qs = extractAskQuestions(update);
        const alreadySeen =
          Boolean(toolCallId) &&
          (turn.seenAskIds.has(toolCallId) || sessionSeenAskIds.has(toolCallId));
        if (qs.length > 0 && !alreadySeen) {
          const entryKey = toolCallId || `anon:${turn.askedQuestionEntries.size}`;
          if (toolCallId) {
            turn.seenAskIds.add(toolCallId);
            sessionSeenAskIds.add(toolCallId);
          }
          turn.askedQuestionEntries.set(entryKey, qs);
          turn.askedQuestions = flattenAskedQuestionEntries(turn.askedQuestionEntries);
        }
        return;
      }

      const category = classifyToolKind(update);
      const existingTool = toolCallId ? turn.tools.get(toolCallId) : null;
      const isNewToolPhase = kind === 'tool_call' || (!existingTool && Boolean(toolCallId));
      if (isNewToolPhase && segmentHasContentOrDraft(turn.activeSegment)) {
        sealActiveSegment(turn);
      }
      if (!existingTool && toolCallId) {
        turn.tools.set(toolCallId, {
          name: toolName,
          category,
          status: update.status || 'in_progress',
          reportedVerbose: false,
        });
        turn.toolCounts[category] = (turn.toolCounts[category] || 0) + 1;
      } else if (existingTool && update.status) {
        existingTool.status = update.status;
      }

      turn.currentToolLabel = summarizeToolLabel(update);

      const isFailed =
        update.status === 'failed' ||
        (update.status === 'completed' &&
          typeof update.rawOutput?.exit_code === 'number' &&
          update.rawOutput.exit_code !== 0);

      if (isFailed && toolCallId && !turn.failedToolIds.has(toolCallId)) {
        turn.failedToolIds.add(toolCallId);
        turn.failedTools.push(turn.currentToolLabel);
      }

      if (turn.verbosity === 'compact') {
        flushCompactStatus(turn).catch(() => {});
      } else if (turn.verbosity === 'verbose' && (update.status === 'completed' || update.status === 'failed')) {
        const rec = toolCallId ? turn.tools.get(toolCallId) : null;
        if (!rec || !rec.reportedVerbose) {
          if (rec) rec.reportedVerbose = true;
          const errorStr = isFailed
            ? String(update.rawOutput?.output || `exit code ${update.rawOutput?.exit_code ?? 'error'}`).slice(0, 180)
            : '';
          const html = formatToolUpdateHtml({
            workspaceLabel: turn.projectName,
            toolName: toolName || 'tool',
            args: update.args ?? update.rawInput ?? {},
            error: errorStr,
          });
          if (segmentHasContentOrDraft(turn.activeSegment)) {
            sealActiveSegment(turn);
          }
          enqueueTurnDelivery(turn, async () => {
            await tgClient.sendMessage({
              chatId: turn.chatId,
              messageThreadId: turn.messageThreadId,
              html,
              disableNotification: !isFailed,
            }).catch(() => {});
          }).catch(() => {});
        }
      }
    }
  }

  // Handle incoming ACP session/request_permission server->client requests
  async function handlePermissionRequest(rpcMsg) {
    const params = rpcMsg?.params ?? {};
    const sessionId = String(params.sessionId ?? '');
    const topicKey = sessionToTopic.get(sessionId);
    const options = Array.isArray(params.options) ? params.options : [];
    const toolCall = params.toolCall ?? {};

    // Fail-closed: never allow ephemeral pre-transcription sessions or unbound sessions
    // to execute tools or prompt Telegram for approvals (REQ-ACP-023).
    if (!topicKey || activeTranscribeSessions.has(sessionId)) {
      acpClient.respondPermission(rpcMsg.id, { cancelled: true });
      return;
    }

    const [chatId, threadPart] = topicKey.split('::');
    const messageThreadId = threadPart === 'root' ? null : Number(threadPart);
    const binding = getTopicBinding(chatId, messageThreadId, stateDir);
    const workspaceCwd = binding?.cwd || resolveInitialCwd(chatId, messageThreadId);
    const workspaceLabel = binding?.projectName || path.basename(workspaceCwd || '') || 'Workspace';

    const autonomyPolicy = getAutonomyPolicy(binding);
    const editEligibility = evaluateSessionEditEligibility(toolCall, { workspaceCwd, config });
    const zoneACmdEligibility = evaluateThreeZoneCommandEligibility(toolCall, {
      workspaceCwd,
      config,
    });
    const zoneAReadEligibility = evaluateThreeZoneReadEligibility(toolCall, {
      workspaceCwd,
      config,
    });
    const allowOption = findAllowOption(options);

    if (
      editEligibility.eligible &&
      allowOption &&
      (autonomyPolicy === 'three-zone' || isSessionEditGrantActive(sessionId, binding))
    ) {
      if (isSessionEditGrantActive(sessionId, binding)) {
        sessionEditGrants.add(sessionId);
      }
      acpClient.respondPermission(rpcMsg.id, { optionId: allowOption.optionId });
      const turn = activeTurns.get(topicKey);
      if (turn) {
        turn.autoApprovedEdits = (turn.autoApprovedEdits || 0) + 1;
      }
      return;
    }

    if (
      zoneACmdEligibility.eligible &&
      allowOption &&
      (autonomyPolicy === 'three-zone' || isSessionZoneAGrantActive(sessionId, binding))
    ) {
      if (isSessionZoneAGrantActive(sessionId, binding)) {
        sessionZoneAGrants.add(sessionId);
      }
      acpClient.respondPermission(rpcMsg.id, { optionId: allowOption.optionId });
      const turn = activeTurns.get(topicKey);
      if (turn) {
        turn.autoApprovedCommands = (turn.autoApprovedCommands || 0) + 1;
      }
      return;
    }

    const activeTurnForTopic = activeTurns.get(topicKey);
    if (allowOption && isStagedMediaReadPermission(toolCall, activeTurnForTopic?.stagedMediaPaths)) {
      acpClient.respondPermission(rpcMsg.id, { optionId: allowOption.optionId });
      return;
    }

    if (zoneAReadEligibility.eligible && allowOption && autonomyPolicy === 'three-zone') {
      acpClient.respondPermission(rpcMsg.id, { optionId: allowOption.optionId });
      return;
    }

    const allowSessionEdits = Boolean(editEligibility.eligible && allowOption);
    const allowSessionZoneA = Boolean(zoneACmdEligibility.eligible && allowOption);
    const reqId = crypto.randomBytes(5).toString('hex');
    const record = {
      reqId,
      rpcId: rpcMsg.id,
      sessionId,
      topicKey,
      chatId,
      messageThreadId,
      workspaceLabel,
      toolCall,
      options,
      allowSessionEdits,
      allowSessionZoneA,
      editEligibility,
      zoneACmdEligibility,
      messageId: null,
      createdAt: Date.now(),
    };
    pendingPermissions.set(reqId, record);

    // REQ-ACP-032: Seal any active prose and remove compact Working status before posting the
    // approval card so the card stays strictly below prior prose and nothing edits above it.
    await prepareTurnForInterruptingMessage(activeTurnForTopic);

    const html = formatAcpPermissionHtml({ workspaceLabel, toolCall, resolution: null });
    const replyMarkup = buildAcpPermissionKeyboard(reqId, options, {
      allowSessionEdits,
      allowSessionZoneA,
    });

    try {
      const sent = await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html,
        replyMarkup,
        disableNotification: false,
      });
      record.messageId = sent?.message_id ?? null;
    } catch (err) {
      pendingPermissions.delete(reqId);
      console.error('[tgsync] Failed sending permission card to Telegram:', err?.message || err);
      acpClient.respondPermission(rpcMsg.id, { cancelled: true });
    }
  }

  acpClient.on('session_update', handleSessionUpdate);
  acpClient.onPermissionRequest(handlePermissionRequest);
  acpClient.on('exit', ({ intentional }) => {
    liveSessions.clear();
    if (!intentional) {
      // Clear orphaned pending permissions cleanly
      for (const [reqId, rec] of pendingPermissions) {
        pendingPermissions.delete(reqId);
        if (rec.messageId) {
          const html = formatAcpPermissionHtml({
            workspaceLabel: rec.workspaceLabel,
            toolCall: rec.toolCall,
            resolution: { cancelled: true },
          });
          tgClient.editMessageText({
            chatId: rec.chatId,
            messageId: rec.messageId,
            html,
            replyMarkup: { inline_keyboard: [] },
          }).catch(() => {});
        }
      }
    }
  });

  async function launchPromptTurn({ chatId, messageThreadId, promptBlocks, stagedMedia = [] }) {
    const mediaList = Array.isArray(stagedMedia) ? stagedMedia.filter(Boolean) : [];
    const cleanupStagedMedia = () => {
      for (const item of mediaList) {
        try {
          if (typeof item?.cleanup === 'function') item.cleanup();
        } catch {
          // Best-effort cleanup
        }
      }
    };

    const topicKey = makeTopicKey(chatId, messageThreadId);
    if (activeTurns.has(topicKey) || activeMediaGroupFlushes.has(topicKey)) {
      cleanupStagedMedia();
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: '⏳ <b>A turn is already running in this chat.</b> Wait for it to finish, answer any pending permission card, or tap /cancel.',
        disableNotification: true,
      }).catch(() => {});
      return { started: false, reason: 'busy' };
    }

    // Clear any lingering interactive question card when user sends a fresh message
    const staleQid = topicActiveQuestion.get(topicKey);
    if (staleQid) {
      pendingQuestions.delete(staleQid);
      topicActiveQuestion.delete(topicKey);
    }

    let sessionInfo;
    try {
      sessionInfo = await ensureSession(chatId, messageThreadId);
    } catch (err) {
      cleanupStagedMedia();
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: `❌ <b>Failed to start Antigravity ACP session:</b>\n<pre>${escapeHtml(String(err?.message || err))}</pre>`,
      }).catch(() => {});
      return { started: false, reason: 'session_error', error: err?.message };
    }

    const verbosity = getVerbosity(topicKey, sessionInfo.binding);
    const turn = {
      topicKey,
      chatId: String(chatId),
      messageThreadId,
      sessionId: sessionInfo.sessionId,
      cwd: sessionInfo.cwd,
      projectName: sessionInfo.projectName,
      verbosity,
      startedAt: Date.now(),
      finished: false,
      cancelled: false,
      activeSegment: createStreamSegment(allocateStreamDraftId()),
      deliveryChain: Promise.resolve(),
      deliveredSegments: 0,
      outboundDirectives: [],
      tools: new Map(),
      toolCounts: { read: 0, edit: 0, execute: 0, other: 0 },
      failedToolIds: new Set(),
      failedTools: [],
      currentToolLabel: '',
      statusMessageId: null,
      sendingStatus: false,
      statusInFlightPromise: null,
      lastStatusEditAt: 0,
      lastStatusHtml: '',
      statusTimer: null,
      typingTimer: null,
      seenAskIds: new Set(),
      askedQuestionEntries: new Map(),
      askedQuestions: [],
      planEntries: [],
      pendingGuidance: null,
      stagedMediaPaths: new Set(mediaList.map((m) => m.canonicalPath).filter(Boolean)),
      cleanupStagedMedia,
    };

    activeTurns.set(topicKey, turn);

    // Send immediate typing indicator and keep it alive while working (paused while waiting on permission)
    const sendTypingIfWorking = () => {
      if (!turn.finished && !hasPendingPermissionForTopic(topicKey)) {
        tgClient.sendChatAction({
          chatId: turn.chatId,
          messageThreadId: turn.messageThreadId,
          action: 'typing',
        }).catch(() => {});
      }
    };
    sendTypingIfWorking();
    turn.typingTimer = setInterval(sendTypingIfWorking, 4500);
    turn.typingTimer.unref?.();

    // Run turn asynchronously so Telegram polling stays responsive for permissions & /cancel
    const turnPromise = (async () => {
      try {
        const result = await acpClient.prompt({
          sessionId: turn.sessionId,
          prompt: promptBlocks,
        });
        turn.finished = true;
        const finalSeg = turn.activeSegment;
        finalSeg.sealed = true;
        if (finalSeg.streamTimer) {
          clearTimeout(finalSeg.streamTimer);
          finalSeg.streamTimer = null;
        }
        await turn.deliveryChain.catch(() => {});
        if (finalSeg.streamInFlightPromise) {
          await finalSeg.streamInFlightPromise.catch(() => {});
        }
        await cleanupWorkingStatus(turn);

        const rawAssistantText = finalSeg.chunks.join('');
        const finalText = turn.askedQuestions.length > 0
          ? stripDuplicateAskQuestionText(rawAssistantText, turn.askedQuestions)
          : rawAssistantText.trim();

        const outboundCfg = getOutboundConfig();
        const { cleanedText: renderedText, directives: finalOutboundDirectives } =
          extractOutboundDirectives(finalText);
        const outboundDirectives = [...turn.outboundDirectives, ...finalOutboundDirectives];
        turn.outboundDirectives = [];

        if (renderedText) {
          const latestBinding = getTopicBinding(turn.chatId, turn.messageThreadId, stateDir);
          await deliverAgentReply({
            chatId: turn.chatId,
            messageThreadId: turn.messageThreadId,
            workspaceLabel: turn.projectName,
            text: renderedText,
            binding: latestBinding,
            disableNotification: false,
            streamMessageId: finalSeg.streamMessageId,
            replaceDraftWithFreshMessage: true,
          });
          finalSeg.streamMessageId = null;
          turn.deliveredSegments += 1;
        } else if (finalSeg.streamMessageId) {
          const staleStreamId = finalSeg.streamMessageId;
          finalSeg.streamMessageId = null;
          if (typeof tgClient.deleteMessage === 'function') {
            await tgClient.deleteMessage({ chatId: turn.chatId, messageId: staleStreamId }).catch(() => {});
          }
        }

        if (outboundDirectives.length > 0 && !turn.cancelled) {
          await deliverOutboundFiles({
            directives: outboundDirectives,
            tgClient,
            chatId: turn.chatId,
            messageThreadId: turn.messageThreadId,
            workspaceCwd: turn.cwd,
            workspaceLabel: turn.projectName,
            config,
            outboundConfig: outboundCfg,
            disableNotification: false,
          });
        } else if (!renderedText && turn.askedQuestions.length === 0 && !turn.cancelled) {
          const stopReason = result?.stopReason || 'end_turn';
          const failNote =
            turn.failedTools.length > 0
              ? `\n⚠️ Failed actions: <code>${escapeHtml(turn.failedTools.slice(-3).join(', '))}</code>`
              : '';
          await tgClient.sendMessage({
            chatId: turn.chatId,
            messageThreadId: turn.messageThreadId,
            html: `🤖 <b>Antigravity</b> <code>[${escapeHtml(turn.projectName)}]</code>\n<i>Turn finished (${escapeHtml(stopReason)}).</i>${failNote}`,
            disableNotification: false,
          });
        }

        if (turn.askedQuestions.length > 0 && !turn.cancelled) {
          await startQuestionWizard({
            topicKey,
            chatId: turn.chatId,
            messageThreadId: turn.messageThreadId,
            sessionId: turn.sessionId,
            projectName: turn.projectName,
            questions: turn.askedQuestions,
          });
        }

        const followUpGuidance = !turn.cancelled ? turn.pendingGuidance : null;
        activeTurns.delete(topicKey);

        if (followUpGuidance && turn.askedQuestions.length === 0) {
          await launchPromptTurn({
            chatId: turn.chatId,
            messageThreadId: turn.messageThreadId,
            promptBlocks: [
              {
                type: 'text',
                text: `The user denied the previous tool action and gave these instructions instead:\n${followUpGuidance}`,
              },
            ],
          });
        } else if (
          !controllerShuttingDown &&
          !activeTurns.has(topicKey) &&
          !activeMediaGroupFlushes.has(topicKey)
        ) {
          void drainPendingForks(topicKey);
        }
      } catch (err) {
        turn.finished = true;
        const finalSeg = turn.activeSegment;
        finalSeg.sealed = true;
        if (finalSeg.streamTimer) {
          clearTimeout(finalSeg.streamTimer);
          finalSeg.streamTimer = null;
        }
        await turn.deliveryChain.catch(() => {});
        if (finalSeg.streamInFlightPromise) {
          await finalSeg.streamInFlightPromise.catch(() => {});
        }
        await cleanupWorkingStatus(turn);
        activeTurns.delete(topicKey);

        if (turn.cancelled) {
          if (finalSeg.streamMessageId && typeof tgClient.deleteMessage === 'function') {
            const staleStreamId = finalSeg.streamMessageId;
            finalSeg.streamMessageId = null;
            await tgClient.deleteMessage({ chatId: turn.chatId, messageId: staleStreamId }).catch(() => {});
          }
          await tgClient.sendMessage({
            chatId: turn.chatId,
            messageThreadId: turn.messageThreadId,
            html: `🛑 <b>Turn cancelled</b> <code>[${escapeHtml(turn.projectName)}]</code>`,
            disableNotification: true,
          }).catch(() => {});
          return;
        }

        const diag = acpClient.getDiagnostics();
        const stderrNote = diag.recentStderr.length > 0
          ? `\n\n<b>Diagnostics:</b>\n<pre>${escapeHtml(diag.recentStderr.slice(-4).join('\n').slice(0, 800))}</pre>`
          : '';
        await tgClient.sendMessage({
          chatId: turn.chatId,
          messageThreadId: turn.messageThreadId,
          html: `❌ <b>Antigravity turn error</b> <code>[${escapeHtml(turn.projectName)}]</code>\n<pre>${escapeHtml(String(err?.message || err).slice(0, 1200))}</pre>${stderrNote}`,
          disableNotification: false,
        }).catch(() => {});
        if (
          !turn.cancelled &&
          !controllerShuttingDown &&
          !activeTurns.has(topicKey) &&
          !activeMediaGroupFlushes.has(topicKey)
        ) {
          void drainPendingForks(topicKey);
        }
      } finally {
        cleanupStagedMedia();
      }
    })();

    turn.promise = turnPromise;
    return { started: true, sessionId: turn.sessionId, turnPromise };
  }

  async function resolvePermissionAction(
    reqId,
    {
      optionIndex = null,
      feedback = '',
      cancelled = false,
      grantSessionEditsFlag = false,
      grantSessionZoneAFlag = false,
    } = {}
  ) {
    const rec = pendingPermissions.get(reqId);
    if (!rec) return null;
    pendingPermissions.delete(reqId);

    const isSessionGrant = Boolean(!cancelled && grantSessionEditsFlag && rec.allowSessionEdits);
    const isZoneAGrant = Boolean(!cancelled && grantSessionZoneAFlag && rec.allowSessionZoneA);
    let chosen = null;
    if (!cancelled) {
      if (isSessionGrant || isZoneAGrant) {
        chosen = findAllowOption(rec.options);
      } else if (optionIndex != null && rec.options[optionIndex]) {
        chosen = rec.options[optionIndex];
      } else if (feedback) {
        chosen =
          rec.options.find((o) => String(o.kind || '').includes('reject')) ||
          rec.options.find((o) => /deny|reject/i.test(String(o.optionId || o.name || ''))) ||
          null;
      }
    }

    if (cancelled || !chosen) {
      acpClient.respondPermission(rec.rpcId, { cancelled: true });
    } else {
      acpClient.respondPermission(rec.rpcId, { optionId: chosen.optionId });
      if (isSessionGrant) {
        grantSessionEdits(rec.sessionId, rec.chatId, rec.messageThreadId);
      }
      if (isZoneAGrant) {
        grantSessionZoneA(rec.sessionId, rec.chatId, rec.messageThreadId);
      }
    }

    if (feedback) {
      const turn = activeTurns.get(rec.topicKey);
      if (turn) {
        turn.pendingGuidance = feedback;
      }
    }

    const resolution = {
      cancelled: Boolean(cancelled || !chosen),
      optionId: chosen?.optionId ?? '',
      optionName: isSessionGrant
        ? 'Allowed all workspace edits (this session)'
        : isZoneAGrant
          ? 'Allowed Zone A commands (this session)'
          : (chosen?.name ?? ''),
      optionKind: isSessionGrant || isZoneAGrant ? 'allow_always' : (chosen?.kind ?? ''),
      feedback: feedback || '',
      sessionEditGrant: Boolean(isSessionGrant && chosen),
      sessionZoneAGrant: Boolean(isZoneAGrant && chosen),
    };

    if (rec.messageId) {
      const html = formatAcpPermissionHtml({
        workspaceLabel: rec.workspaceLabel,
        toolCall: rec.toolCall,
        resolution,
      });
      await tgClient.editMessageText({
        chatId: rec.chatId,
        messageId: rec.messageId,
        html,
        replyMarkup: { inline_keyboard: [] },
      }).catch(() => {});
    }

    if (isSessionGrant && chosen) {
      const queuedSameSession = Array.from(pendingPermissions.values()).filter(
        (other) => other.sessionId === rec.sessionId && other.allowSessionEdits
      );
      for (const other of queuedSameSession) {
        const otherAllow = findAllowOption(other.options);
        if (!otherAllow) continue;
        const otherIdx = other.options.indexOf(otherAllow);
        await resolvePermissionAction(other.reqId, { optionIndex: otherIdx });
      }
    }

    if (isZoneAGrant && chosen) {
      const queuedSameSession = Array.from(pendingPermissions.values()).filter(
        (other) => other.sessionId === rec.sessionId && other.allowSessionZoneA
      );
      for (const other of queuedSameSession) {
        const otherAllow = findAllowOption(other.options);
        if (!otherAllow) continue;
        const otherIdx = other.options.indexOf(otherAllow);
        await resolvePermissionAction(other.reqId, { optionIndex: otherIdx });
      }
    }

    return resolution;
  }

  // ---- Slash Command Handlers ----

  async function handleCommand(cmd, { chatId, messageThreadId, msg = null }) {
    const topicKey = makeTopicKey(chatId, messageThreadId);

    switch (cmd.command) {
      case 'start':
      case 'help': {
        const lines = [
          `🤖 <b>TgSync v${escapeHtml(APP_VERSION)} — Telegram-Only Antigravity Host</b>`,
          '',
          'Just type any message, send a photo/video/PDF/document (or multi-file album), or record a voice/video note to work in your active Antigravity session.',
          'Antigravity can also send generated files, images, audio, and videos directly back to this chat/topic.',
          'All permissions, next-action options, plans, and replies happen right here.',
          '',
          '<b>Session &amp; Workspace Commands:</b>',
          '• /status — live diagnostics, workspace, model, mode, context &amp; quotas',
          '• /limits — live Gemini &amp; Claude/GPT quotas &amp; reset timers (zero tokens)',
          '• /project [name|path] — list or switch workspace directory',
          '• /files [subpath|mkdir &lt;path&gt;|rmdir &lt;path&gt;] — browse, download, upload, copy paths &amp; add/delete VPS folders (zero LLM)',
          '• /remind [5m|18:30 &lt;text&gt;|list|cancel|status] — voice call reminders (zero LLM)',
          '• /role [role_id] — view or switch active role &amp; isolated MCP profile',
          '• /sessions — list &amp; resume recent Antigravity sessions',
          '• /new — start a fresh session in the current workspace',
          '• /fork [note] — branch a new chat with full cloned history (alias: /branch, /fork here)',
          '• /cancel — abort the running turn &amp; pending prompts',
          '',
          '<b>Controls:</b>',
          '• /model — switch AI model',
          '• /mode — switch permission mode (<code>default</code> / <code>accept-edits</code> / <code>auto</code> / <code>plan</code>)',
          '• /autonomy — toggle 3-Zone Autonomy policy (<code>prompt</code> / <code>three-zone</code>)',
          '• /effort — switch thinking effort level',
          '• /verbose — set tool updates (<code>compact</code> / <code>quiet</code> / <code>verbose</code>)',
          '• /voice — configure voice notes (<code>auto</code> / <code>acp</code> / <code>stt</code> &amp; transcript echo)',
          '• /md [auto|always|off] — send long/table replies as <code>.md</code> files (<code>auto</code> / <code>always</code> / <code>off</code>)',
          '',
          ...(commandRegistry.acpEntries.length > 0
            ? [
                `<b>Antigravity Commands &amp; Skills (${commandRegistry.acpEntries.length} synced):</b>`,
                `<i>${commandRegistry.acpEntries
                  .slice(0, 12)
                  .map((entry) => `/${escapeHtml(entry.tgCommand)}`)
                  .join(', ')}${
                  commandRegistry.acpEntries.length > 12
                    ? ` (+${commandRegistry.acpEntries.length - 12} more)`
                    : ''
                }</i>`,
                '<i>Hyphenated commands use underscores in Telegram (e.g. /grill_me or /grillme → /grill-me).</i>',
              ]
            : [
                '<i>Native Antigravity commands like /plan, /compact, /goal, /grill-me pass straight through to the agent.</i>',
              ]),
        ];
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: lines.join('\n'),
          disableNotification: true,
        });
        return { handled: true, command: cmd.command };
      }

      case 'status': {
        const diag = acpClient.getDiagnostics();
        const binding = getTopicBinding(chatId, messageThreadId, stateDir);
        const cwd = binding?.cwd || resolveInitialCwd(chatId, messageThreadId);
        const projectName = path.basename(cwd) || cwd;
        const turn = activeTurns.get(topicKey);
        const queuedForkCount = pendingForks.get(topicKey)?.length || 0;
        const topicPerms = Array.from(pendingPermissions.values()).filter((p) => p.topicKey === topicKey);
        const usage = binding?.usage;
        const usageStr =
          usage && usage.size > 0
            ? `${formatTokenCount(usage.used)} / ${formatTokenCount(usage.size)} (${((usage.used / usage.size) * 100).toFixed(1)}%)`
            : 'n/a';

        let quotaSummary = 'n/a';
        try {
          const snap = await limits.getLimits({ timeoutMs: 8000 });
          quotaSummary = formatLimitsCompactSummary(snap);
        } catch {
          quotaSummary = 'unavailable (run /limits)';
        }

        const editsUnlocked = isSessionEditGrantActive(binding?.sessionId, binding);
        const zoneAUnlocked = isSessionZoneAGrantActive(binding?.sessionId, binding);
        const autonomyPolicy = getAutonomyPolicy(binding);
        const grantBadges = [];
        if (editsUnlocked) grantBadges.push('🔓 <i>edits unlocked this session</i>');
        if (zoneAUnlocked) grantBadges.push('⚡ <i>Zone A commands unlocked</i>');
        const grantSuffix = grantBadges.length > 0 ? ` (${grantBadges.join(', ')})` : '';
        const { voiceCfg, resolved: voiceResolved } = getVoiceState(binding);
        const voicePreSuffix =
          voiceResolved.mode === 'acp' && voiceResolved.echoTranscript && voiceResolved.acpPreTranscribe
            ? ' (2-step)'
            : '';
        const voiceSummary = !voiceCfg.enabled
          ? 'disabled'
          : `${voiceResolved.provider} -> ${voiceResolved.mode} · echo ${voiceResolved.echoTranscript ? 'on' : 'off'}${voicePreSuffix}`;
        const videoCfg = getVideoConfig();
        const videoSummary = !videoCfg.enabled
          ? 'disabled'
          : `enabled · max ${formatBytesCompact(videoCfg.maxBytes)} / ${formatDurationCompact(videoCfg.maxDurationSeconds)}`;
        const docCfg = getDocumentConfig();
        const docAllowSuffix =
          Array.isArray(docCfg.allowedExtensions) && docCfg.allowedExtensions.length > 0
            ? ` · allow(${docCfg.allowedExtensions.length})`
            : '';
        const docSummary = !docCfg.enabled
          ? 'disabled'
          : `enabled · max ${formatBytesCompact(docCfg.maxBytes)}${docAllowSuffix}`;
        const outboundCfg = getOutboundConfig();
        const outboundSummary = !outboundCfg.enabled
          ? 'disabled'
          : `enabled · max ${formatBytesCompact(outboundCfg.maxBytes)} · ${outboundCfg.maxFilesPerTurn}/turn`;
        const { effective: mdFileEffective } = getMarkdownFileState(binding);
        const mdFileSummary = formatMarkdownFileConfigSummary(mdFileEffective);
        const regHit =
          messageThreadId != null && config.registry?.enabled
            ? findTelegramTopicInRegistry({ chatId, messageThreadId }, config)
            : null;
        const regSummary = formatRegistrySummary(config);
        const regTopicTag = regHit?.active
          ? ` · topic=<code>${escapeHtml(regHit.bindingId)}</code>`
          : '';
        const statusRole = resolveEffectiveRole(chatId, messageThreadId, cwd, binding);
        const statusMcpServers = statusRole.profileName
          ? loadRoleMcpServers(statusRole.profileName, config)
          : [];
        const roleSummaryLine = statusRole.roleId
          ? `<code>${escapeHtml(statusRole.roleId)}</code> (<code>${escapeHtml(statusRole.source)}</code> · <code>${statusMcpServers.length} MCP</code>)`
          : '<code>none</code>';
        let callerSvcSummary = 'not installed';
        try {
          const callerSvc = inspectCallerService();
          if (callerSvc?.active) {
            callerSvcSummary = '✅ active';
          } else if (callerSvc?.installed) {
            callerSvcSummary = `⚠️ ${callerSvc.state || 'inactive'}`;
          }
        } catch {
          callerSvcSummary = 'unavailable';
        }
        const lines = [
          `📊 <b>TgSync Status</b> <code>v${escapeHtml(APP_VERSION)}</code>`,
          '',
          `<b>ACP Engine:</b> ${diag.alive ? `✅ Running (PID ${diag.pid})` : '⏸ Idle (starts on demand)'}${diag.serverInfo?.version ? ` · <code>agy acp ${escapeHtml(diag.serverInfo.version)}</code>` : ''}`,
          `<b>Telegram API:</b> <code>${escapeHtml(formatTelegramApiSummary(config))}</code>`,
          `<b>Registry:</b> <code>${escapeHtml(regSummary)}</code>${regTopicTag}`,
          `<b>Runtime:</b> <code>Node ${escapeHtml(process.version)}</code> · <code>${escapeHtml(process.platform)}</code>`,
          `<b>Workspace:</b> <code>${escapeHtml(projectName)}</code> (<code>${escapeHtml(cwd)}</code>)`,
          `<b>Role:</b> ${roleSummaryLine}`,
          `<b>Session:</b> <code>#${escapeHtml(shortId(binding?.sessionId))}</code>${binding?.title ? ` — ${escapeHtml(binding.title)}` : ''}`,
          ...(binding?.parentSessionId
            ? [
                `<b>Branched From:</b> <code>#${escapeHtml(shortId(binding.parentSessionId))}</code>${
                  binding.parentDeepLink
                    ? ` · <a href="${escapeHtml(binding.parentDeepLink)}">Jump to fork point</a>`
                    : ''
                }`,
              ]
            : []),
          `<b>State:</b> ${turn ? `⏳ Running (${Math.floor((Date.now() - turn.startedAt) / 1000)}s)` : '🟢 Idle'}${topicPerms.length > 0 ? ` · 🛡 ${topicPerms.length} pending approval` : ''}${queuedForkCount > 0 ? ` · 🌿 ${queuedForkCount} queued /fork` : ''}`,
          `<b>Model:</b> <code>${escapeHtml(binding?.model || config.acp?.defaultModel || 'server default')}</code> · <b>Effort:</b> <code>${escapeHtml(binding?.thoughtLevel || 'default')}</code>`,
          `<b>Mode:</b> <code>${escapeHtml(binding?.mode || config.acp?.defaultMode || 'default')}</code>${grantSuffix} · <b>Autonomy:</b> <code>${escapeHtml(autonomyPolicy)}</code> · <b>Edit Scope:</b> <code>${escapeHtml(config.acp?.editScope || 'workspace')}</code> · <b>Verbosity:</b> <code>${escapeHtml(getVerbosity(topicKey, binding))}</code>`,
          `<b>Voice:</b> <code>${escapeHtml(voiceSummary)}</code> · <b>Video:</b> <code>${escapeHtml(videoSummary)}</code>`,
          `<b>Docs:</b> <code>${escapeHtml(docSummary)}</code> · <b>Outbound:</b> <code>${escapeHtml(outboundSummary)}</code>`,
          `<b>MD Replies (/md):</b> <code>${escapeHtml(mdFileSummary)}</code>`,
          `<b>Files (/files):</b> <code>${escapeHtml(formatFilesStatusSummary())}</code>`,
          `<b>Reminders (/remind):</b> <code>${escapeHtml(formatRemindConfigSummary(config.remind ?? {}, config.rootDir))}</code> · <b>Caller Service:</b> <code>${escapeHtml(callerSvcSummary)}</code>`,
          `<b>Context:</b> <code>${escapeHtml(usageStr)}</code>`,
          `<b>Quotas:</b> <code>${escapeHtml(quotaSummary)}</code>`,
        ];

        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: lines.join('\n'),
          disableNotification: true,
        });
        return { handled: true, command: 'status' };
      }

      case 'files': {
        return openFreshFileNavigator({
          chatId,
          messageThreadId,
          rawArg: cmd.args,
        });
      }

      case 'remind': {
        if (config.remind?.enabled === false) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '⚠️ <b>Voice reminders are disabled</b> (<code>TGSYNC_REMIND_ENABLED=false</code>).',
            disableNotification: true,
          });
          return { handled: true, command: 'remind', reason: 'disabled' };
        }

        const parsed = parseRemindCommandArgs(cmd.args, {
          defaultLang: config.remind?.defaultLang || '',
        });
        const tz = config.remind?.timezone || remind.defaultTimezone || 'Europe/Kyiv';

        if (parsed.action === 'help') {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: formatRemindHelpHtml(),
            replyMarkup: buildRemindPostCancelKeyboard(),
            disableNotification: true,
          });
          return { handled: true, command: 'remind', subaction: 'help' };
        }

        if (parsed.action === 'error') {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `⚠️ ${parsed.message}`,
            disableNotification: true,
          });
          return { handled: true, command: 'remind', subaction: 'error' };
        }

        if (parsed.action === 'status') {
          const [serviceStatus, authStatus] = await Promise.all([
            remind.serviceStatus(),
            remind.authStatus(),
          ]);
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: formatRemindStatusHtml({
              serviceStatus,
              authStatus,
              binPath: remind.binPath || 'tg-remind',
              timezone: tz,
            }),
            replyMarkup: buildRemindPostCancelKeyboard(),
            disableNotification: true,
          });
          return { handled: true, command: 'remind', subaction: 'status', serviceStatus };
        }

        if (parsed.action === 'list') {
          try {
            const [reminders, serviceStatus] = await Promise.all([
              remind.list({ includeAll: parsed.includeAll }),
              remind.serviceStatus(),
            ]);
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: formatRemindListHtml({
                reminders,
                includeAll: parsed.includeAll,
                serviceStatus,
                timezone: tz,
              }),
              replyMarkup: buildRemindListKeyboard(reminders),
              disableNotification: true,
            });
            return { handled: true, command: 'remind', subaction: 'list', count: reminders.length };
          } catch (err) {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `❌ <b>Failed to list voice reminders:</b> <code>${escapeHtml(err?.message || err)}</code>`,
              disableNotification: true,
            });
            return { handled: true, command: 'remind', subaction: 'list', error: true };
          }
        }

        if (parsed.action === 'cancel') {
          try {
            const res = await remind.cancel(parsed.reminderId);
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: formatRemindCancelledHtml({
                reminderId: res.id,
                cancelled: res.cancelled,
              }),
              replyMarkup: buildRemindPostCancelKeyboard(),
              disableNotification: true,
            });
            return {
              handled: true,
              command: 'remind',
              subaction: 'cancel',
              cancelled: res.cancelled,
            };
          } catch (err) {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `❌ <b>Failed to cancel reminder:</b> <code>${escapeHtml(err?.message || err)}</code>`,
              disableNotification: true,
            });
            return { handled: true, command: 'remind', subaction: 'cancel', error: true };
          }
        }

        // Schedule new voice reminder (add)
        try {
          const [created, serviceStatus] = await Promise.all([
            remind.add({
              mode: parsed.mode,
              timingSpec: parsed.timingSpec,
              text: parsed.text,
              lang: parsed.lang,
              tz,
            }),
            remind.serviceStatus(),
          ]);
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: formatRemindCreatedHtml({
              reminder: created,
              serviceStatus,
              timezone: tz,
            }),
            replyMarkup: buildRemindCreatedKeyboard(created.id),
            disableNotification: false,
          });
          return {
            handled: true,
            command: 'remind',
            subaction: 'add',
            reminderId: created.id,
            serviceActive: Boolean(serviceStatus?.active),
          };
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed to schedule voice reminder:</b> <code>${escapeHtml(err?.message || err)}</code>`,
            disableNotification: true,
          });
          return { handled: true, command: 'remind', subaction: 'add', error: true };
        }
      }

      case 'limits': {
        const forceRefresh = /^(refresh|--refresh|-r|live|force)$/i.test(cmd.args);
        if (typeof tgClient.sendChatAction === 'function') {
          tgClient.sendChatAction({ chatId, messageThreadId, action: 'typing' }).catch(() => {});
        }
        try {
          const snap = await limits.getLimits({ forceRefresh });
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: formatLimitsTelegramHtml(snap),
            replyMarkup: buildLimitsKeyboard(),
            disableNotification: true,
          });
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed to fetch Antigravity quotas:</b> <code>${escapeHtml(err?.message || err)}</code>`,
            replyMarkup: buildLimitsKeyboard(),
            disableNotification: true,
          });
        }
        return { handled: true, command: 'limits' };
      }

      case 'cancel': {
        const turn = activeTurns.get(topicKey);
        const voicePrep = activeVoicePrep.get(topicKey);
        const mediaFlush = activeMediaGroupFlushes.get(topicKey);
        let cancelledMediaGroup = false;
        for (const [groupKey, entry] of pendingMediaGroups) {
          if (entry.topicKey === topicKey) {
            clearMediaGroupTimers(entry);
            entry.cancelled = true;
            pendingMediaGroups.delete(groupKey);
            cancelledMediaGroup = true;
            entry.resolveFlush({
              handled: true,
              reason: 'media_group_cancelled',
              mediaGroupId: entry.mediaGroupId,
            });
          }
        }
        if (mediaFlush) {
          mediaFlush.cancelled = true;
          cancelledMediaGroup = true;
          await mediaFlush.cancel?.();
        }
        const topicPerms = Array.from(pendingPermissions.values()).filter((p) => p.topicKey === topicKey);
        for (const perm of topicPerms) {
          await resolvePermissionAction(perm.reqId, { cancelled: true });
        }
        const qId = topicActiveQuestion.get(topicKey);
        if (qId) {
          pendingQuestions.delete(qId);
          topicActiveQuestion.delete(topicKey);
        }

        if (voicePrep) {
          voicePrep.cancelled = true;
          await voicePrep.cancel().catch(() => {});
        }

        if (turn) {
          turn.cancelled = true;
          turn.pendingGuidance = null;
          await acpClient.cancel({ sessionId: turn.sessionId });
        }

        const cancelledPendingForks = await cancelPendingForksForTopic(topicKey);
        const armedMkdir = fileNavStore.getArmedMkdir(topicKey);
        if (armedMkdir) {
          fileNavStore.disarmMkdir(topicKey);
          await refreshLinkedNavigatorMessage(armedMkdir.navId);
        }

        if (turn || voicePrep || cancelledMediaGroup || cancelledPendingForks > 0) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '🛑 <b>Cancellation requested…</b>',
            disableNotification: true,
          });
        } else if (armedMkdir) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '🛑 <b>Cancelled new folder mode.</b>',
            disableNotification: true,
          });
        } else {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: 'ℹ️ <b>Nothing is currently running in this chat.</b>',
            disableNotification: true,
          });
        }
        return { handled: true, command: 'cancel' };
      }

      case 'new': {
        if (activeTurns.has(topicKey) || activeMediaGroupFlushes.has(topicKey)) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '⏳ A turn is currently running. Run /cancel first before starting a new session.',
            disableNotification: true,
          });
          return { handled: true, command: 'new' };
        }
        try {
          const info = await ensureSession(chatId, messageThreadId, { forceNew: true });
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html:
              `🚀 <b>New Antigravity Session</b> <code>[${escapeHtml(info.projectName)}]</code>\n` +
              `<b>Session:</b> <code>#${escapeHtml(shortId(info.sessionId))}</code>\n` +
              `<b>Workspace:</b> <code>${escapeHtml(info.cwd)}</code>\n` +
              `<b>Mode:</b> <code>${escapeHtml(info.binding?.mode || config.acp?.defaultMode || 'default')}</code>`,
            disableNotification: true,
          });
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed to create session:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          });
        }
        return { handled: true, command: 'new' };
      }

      case 'fork':
      case 'branch': {
        return executeForkCommand({ chatId, messageThreadId, cmdArgs: cmd.args, msg });
      }

      case 'project': {
        if (cmd.args) {
          const resolved = resolveWorkspaceInput(cmd.args, config);
          if (!resolved) {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `❌ <b>Workspace not found:</b> <code>${escapeHtml(cmd.args)}</code>\nRun /project without arguments to pick from available folders.`,
              disableNotification: true,
            });
            return { handled: true, command: 'project' };
          }
          const info = await ensureSession(chatId, messageThreadId, {
            forceNew: true,
            overrideCwd: resolved.path,
          });
          const regLine = persistProjectSwitchToRegistry(
            chatId,
            messageThreadId,
            info.cwd,
            info.projectName
          );
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html:
              `📂 <b>Switched Workspace</b> → <code>${escapeHtml(info.projectName)}</code>\n` +
              `<b>Path:</b> <code>${escapeHtml(info.cwd)}</code>\n` +
              `<b>Session:</b> <code>#${escapeHtml(shortId(info.sessionId))}</code>${regLine}`,
            disableNotification: true,
          });
          return { handled: true, command: 'project' };
        }

        const workspaces = discoverWorkspaces(config).slice(0, 16);
        if (workspaces.length === 0) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `📂 No workspaces found under <code>${escapeHtml(config.acp?.projectsRoot || '')}</code>. Pass a path: <code>/project /path/to/repo</code>`,
            disableNotification: true,
          });
          return { handled: true, command: 'project' };
        }

        pruneOldMenus();
        const menuId = crypto.randomBytes(4).toString('hex');
        menuCache.set(menuId, { createdAt: Date.now(), chatId: String(chatId), messageThreadId, items: workspaces });
        const currentCwd = resolveInitialCwd(chatId, messageThreadId);
        const rows = workspaces.map((ws, idx) => [
          {
            text: `${ws.path === currentCwd ? '✅ ' : '📂 '}${ws.name}`,
            callback_data: `ac:proj:${menuId}:${idx}`,
          },
        ]);

        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `📂 <b>Choose Project Workspace</b>\n<i>Current:</i> <code>${escapeHtml(currentCwd)}</code>`,
          replyMarkup: { inline_keyboard: rows },
          disableNotification: true,
        });
        return { handled: true, command: 'project' };
      }

      case 'sessions': {
        try {
          const res = await acpClient.listSessions();
          const rawSessions = Array.isArray(res?.sessions) ? res.sessions : [];
          const sessions = rawSessions
            .filter((s) => {
              const sid = String(s?.sessionId ?? '');
              const scwd = String(s?.cwd ?? '');
              return !internalTranscribeSessionIds.has(sid) && scwd !== voiceSttCwd;
            })
            .slice(0, 10);
          if (sessions.length === 0) {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: 'ℹ️ No saved Antigravity sessions found. Send any message or run /new to start one.',
              disableNotification: true,
            });
            return { handled: true, command: 'sessions' };
          }

          pruneOldMenus();
          const menuId = crypto.randomBytes(4).toString('hex');
          menuCache.set(menuId, { createdAt: Date.now(), chatId: String(chatId), messageThreadId, items: sessions });
          const binding = getTopicBinding(chatId, messageThreadId, stateDir);

          const rows = sessions.map((s, idx) => {
            const activeMark = binding?.sessionId === s.sessionId ? '✅ ' : '';
            const wsName = s.cwd ? path.basename(s.cwd) : 'global';
            const title = String(s.title || shortId(s.sessionId)).trim();
            const label = `${activeMark}[${wsName}] ${title}`;
            return [
              {
                text: label.length > 56 ? `${label.slice(0, 53)}…` : label,
                callback_data: `ac:sess:${menuId}:${idx}`,
              },
            ];
          });

          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '🗂 <b>Recent Antigravity Sessions</b>\n<i>Tap a session to resume it in this chat:</i>',
            replyMarkup: { inline_keyboard: rows },
            disableNotification: true,
          });
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed to list sessions:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          });
        }
        return { handled: true, command: 'sessions' };
      }

      case 'model':
      case 'mode':
      case 'effort': {
        const configId = cmd.command === 'effort' ? 'thought_level' : cmd.command;
        try {
          const info = await ensureSession(chatId, messageThreadId);
          let options = topicConfigOptions.get(topicKey) ?? [];
          if (options.length === 0) {
            const probe = await acpClient.setConfigOption({
              sessionId: info.sessionId,
              configId: 'mode',
              value: info.binding?.mode || config.acp?.defaultMode || 'default',
            });
            if (Array.isArray(probe?.configOptions)) {
              options = probe.configOptions;
              updateConfigMetadata(topicKey, chatId, messageThreadId, options);
            }
          }

          const optGroup = findConfigOption(options, configId);
          if (!optGroup || !Array.isArray(optGroup.options) || optGroup.options.length === 0) {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `ℹ️ No selectable options available for <code>${escapeHtml(configId)}</code> on the current model.`,
              disableNotification: true,
            });
            return { handled: true, command: cmd.command };
          }

          if (cmd.args) {
            const match = optGroup.options.find(
              (o) =>
                o.value.toLowerCase() === cmd.args.toLowerCase() ||
                o.name.toLowerCase() === cmd.args.toLowerCase()
            );
            if (!match) {
              await tgClient.sendMessage({
                chatId,
                messageThreadId,
                html: `❌ Unknown ${escapeHtml(optGroup.name)}: <code>${escapeHtml(cmd.args)}</code>. Run /${cmd.command} to choose from buttons.`,
                disableNotification: true,
              });
              return { handled: true, command: cmd.command };
            }
            const res = await acpClient.setConfigOption({
              sessionId: info.sessionId,
              configId,
              value: match.value,
            });
            if (Array.isArray(res?.configOptions)) {
              updateConfigMetadata(topicKey, chatId, messageThreadId, res.configOptions);
            }
            let revokeNote = '';
            if (configId === 'mode' && (match.value === 'default' || match.value === 'plan')) {
              const currentBinding = getTopicBinding(chatId, messageThreadId, stateDir);
              const hadEditGrant = isSessionEditGrantActive(info.sessionId, currentBinding);
              const hadZoneAGrant = isSessionZoneAGrantActive(info.sessionId, currentBinding);
              revokeSessionEdits(info.sessionId, chatId, messageThreadId);
              revokeSessionZoneA(info.sessionId, chatId, messageThreadId);
              const revoked = [];
              if (hadEditGrant) revoked.push('session file-edit grant revoked');
              if (hadZoneAGrant) revoked.push('session Zone A grant revoked');
              if (revoked.length > 0) {
                revokeNote = ` (🔒 ${revoked.join('; ')})`;
              }
            }
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `✅ <b>${escapeHtml(optGroup.name)}</b> set to <code>${escapeHtml(match.name)}</code>${revokeNote}`,
              disableNotification: true,
            });
            return { handled: true, command: cmd.command };
          }

          pruneOldMenus();
          const menuId = crypto.randomBytes(4).toString('hex');
          menuCache.set(menuId, {
            createdAt: Date.now(),
            chatId: String(chatId),
            messageThreadId,
            configId,
            groupName: optGroup.name,
            sessionId: info.sessionId,
            items: optGroup.options,
          });

          const rows = optGroup.options.map((o, idx) => [
            {
              text: `${o.value === optGroup.currentValue ? '✅ ' : ''}${o.name}`,
              callback_data: `ac:cfg:${menuId}:${idx}`,
            },
          ]);

          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `⚙️ <b>Select ${escapeHtml(optGroup.name)}</b>\n<i>Current:</i> <code>${escapeHtml(optGroup.currentValue || 'default')}</code>`,
            replyMarkup: { inline_keyboard: rows },
            disableNotification: true,
          });
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed to update ${escapeHtml(cmd.command)}:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          });
        }
        return { handled: true, command: cmd.command };
      }

      case 'role': {
        const roles = listRegisteredRoles(config);
        if (roles.length === 0) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '⚠️ <b>No roles registered</b> in <code>~/.gemini/config/registry/roles.json</code>.',
            disableNotification: true,
          });
          return { handled: true, command: 'role' };
        }

        const arg = cmd.args.trim().toLowerCase();
        if (arg) {
          const match = roles.find(
            (r) => r.roleId.toLowerCase() === arg || r.label.toLowerCase() === arg
          );
          if (!match) {
            const validIds = roles.map((r) => `<code>${escapeHtml(r.roleId)}</code>`).join(', ');
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `❌ <b>Unknown role:</b> <code>${escapeHtml(arg)}</code>\nAvailable roles: ${validIds}`,
              disableNotification: true,
            });
            return { handled: true, command: 'role' };
          }
          const switched = await applyRoleSwitch(chatId, messageThreadId, match.roleId);
          const mcpLabel =
            switched.mcpServers.length > 0
              ? switched.mcpServers.map((s) => s.name).join(', ')
              : 'none (0)';
          const persistNote = switched.regRes.persistedToRegistry
            ? `\n<b>Registry:</b> saved <code>default_role=${escapeHtml(match.roleId)}</code> for <code>${escapeHtml(switched.regRes.projectId)}</code>`
            : '\n<b>Scope:</b> saved as topic-level override';
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html:
              `🎭 <b>Active Role</b> → <code>${escapeHtml(match.roleId)}</code> (${escapeHtml(match.label)})\n` +
              `<b>Session:</b> <code>#${escapeHtml(shortId(switched.info.sessionId))}</code> (fresh)\n` +
              `<b>MCP Profile:</b> <code>${escapeHtml(match.mcpProfile)}</code> · <code>${escapeHtml(mcpLabel)}</code>${persistNote}`,
            disableNotification: true,
          });
          return { handled: true, command: 'role' };
        }

        const binding = getTopicBinding(chatId, messageThreadId, stateDir);
        const cwd = binding?.cwd || resolveInitialCwd(chatId, messageThreadId);
        const current = resolveEffectiveRole(chatId, messageThreadId, cwd, binding);
        const currentMcp = current.profileName ? loadRoleMcpServers(current.profileName, config) : [];
        const rows = roles.map((r) => [
          {
            text: `${r.roleId === current.roleId ? '✅ ' : '🎭 '}${r.label} (${r.roleId})`,
            callback_data: `ac:role:${r.roleId}`,
          },
        ]);
        const catalogLines = roles.map(
          (r) => `• <code>${escapeHtml(r.roleId)}</code> — ${escapeHtml(r.summary || r.label)}`
        );
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html:
            `🎭 <b>Role Gate &amp; MCP Profile</b>\n` +
            `<b>Current:</b> <code>${escapeHtml(current.roleId || 'none')}</code> (<code>${escapeHtml(current.source)}</code> · <code>${currentMcp.length} MCP</code>)\n\n` +
            `${catalogLines.join('\n')}\n\n` +
            `<i>Pick a role to update this topic's default role and start a fresh isolated session:</i>`,
          replyMarkup: { inline_keyboard: rows },
          disableNotification: true,
        });
        return { handled: true, command: 'role' };
      }

      case 'autonomy': {
        const binding = getTopicBinding(chatId, messageThreadId, stateDir);
        const current = getAutonomyPolicy(binding);
        const choices = [
          {
            value: 'three-zone',
            label: '⚡ Three-Zone (Auto Zone A/B; ask Zone C)',
          },
          {
            value: 'prompt',
            label: '🛡 Prompt (Ask before commands & edits)',
          },
        ];

        const arg = cmd.args.toLowerCase();
        if (arg === 'three-zone' || arg === 'prompt') {
          upsertTopicBinding(chatId, messageThreadId, { autonomyPolicy: arg }, stateDir);
          let extra = '';
          if (arg === 'prompt' && binding?.sessionId) {
            const hadZoneA = isSessionZoneAGrantActive(binding.sessionId, binding);
            revokeSessionZoneA(binding.sessionId, chatId, messageThreadId);
            if (hadZoneA) extra = ' (🔒 session Zone A grant revoked)';
          }
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `✅ <b>3-Zone Autonomy Policy</b> set to <code>${escapeHtml(arg)}</code>${extra}.`,
            disableNotification: true,
          });
          return { handled: true, command: 'autonomy' };
        }

        const rows = choices.map((c) => [
          {
            text: `${c.value === current ? '✅ ' : ''}${c.label}`,
            callback_data: `ac:auto:${c.value}`,
          },
        ]);

        const activeEditScope = String(config.acp?.editScope || 'workspace');
        const editScopeDesc =
          activeEditScope === 'projects-root'
            ? `edits inside <code>${escapeHtml(config.acp?.projectsRoot || 'projectsRoot')}</code>`
            : 'workspace edits';
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html:
            `⚡ <b>3-Zone Autonomy Policy</b>\n` +
            `<i>Current:</i> <code>${escapeHtml(current)}</code> · <i>Edit Scope:</i> <code>${escapeHtml(activeEditScope)}</code>\n` +
            `<i>In <code>three-zone</code>, Zone A/B dev commands, ${editScopeDesc} &amp; safe reads auto-approve while Zone C (sudo, rm -rf, force/main push, sensitive files, deletions) still prompts.</i>`,
          replyMarkup: { inline_keyboard: rows },
          disableNotification: true,
        });
        return { handled: true, command: 'autonomy' };
      }

      case 'verbose': {
        const binding = getTopicBinding(chatId, messageThreadId, stateDir);
        const current = getVerbosity(topicKey, binding);
        const choices = [
          { value: 'compact', label: 'Compact (1 live "Working…" status line)' },
          { value: 'quiet', label: 'Quiet (replies, options, permissions & errors only)' },
          { value: 'verbose', label: 'Verbose (individual tool call log lines)' },
        ];

        if (cmd.args && ['compact', 'quiet', 'verbose'].includes(cmd.args.toLowerCase())) {
          const val = cmd.args.toLowerCase();
          upsertTopicBinding(chatId, messageThreadId, { verbosity: val }, stateDir);
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `✅ Tool activity verbosity set to <code>${escapeHtml(val)}</code>.`,
            disableNotification: true,
          });
          return { handled: true, command: 'verbose' };
        }

        const rows = choices.map((c) => [
          {
            text: `${c.value === current ? '✅ ' : ''}${c.label}`,
            callback_data: `ac:verb:${c.value}`,
          },
        ]);

        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `🔊 <b>Tool Activity Verbosity</b>\n<i>Current:</i> <code>${escapeHtml(current)}</code>`,
          replyMarkup: { inline_keyboard: rows },
          disableNotification: true,
        });
        return { handled: true, command: 'verbose' };
      }

      case 'voice': {
        const argParts = cmd.args.trim().toLowerCase().split(/\s+/).filter(Boolean);
        if (argParts.length > 0) {
          if (['auto', 'acp', 'stt', 'whisper'].includes(argParts[0])) {
            const nextProv = normalizeVoiceProvider(argParts[0], 'auto');
            const updated = upsertTopicBinding(chatId, messageThreadId, { voiceProvider: nextProv }, stateDir);
            const { resolved } = getVoiceState(updated);
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `✅ <b>Voice provider</b> set to <code>${escapeHtml(nextProv)}</code> (effective: <code>${escapeHtml(resolved.mode)}</code>).`,
              disableNotification: true,
            });
            return { handled: true, command: 'voice' };
          }
          if (argParts[0] === 'echo' && ['on', 'off', 'true', 'false'].includes(argParts[1] ?? '')) {
            const nextEcho = argParts[1] === 'on' || argParts[1] === 'true';
            upsertTopicBinding(chatId, messageThreadId, { voiceEchoTranscript: nextEcho }, stateDir);
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `✅ <b>Voice transcript echo</b> set to <code>${nextEcho ? 'ON' : 'OFF'}</code>.`,
              disableNotification: true,
            });
            return { handled: true, command: 'voice' };
          }
          if (
            ['pretranscribe', 'pre', 'fast', '2step'].includes(argParts[0]) &&
            ['on', 'off', 'true', 'false'].includes(argParts[1] ?? '')
          ) {
            const nextPre = argParts[1] === 'on' || argParts[1] === 'true';
            upsertTopicBinding(chatId, messageThreadId, { voiceAcpPreTranscribe: nextPre }, stateDir);
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `✅ <b>2-step ACP voice pre-transcription</b> set to <code>${nextPre ? 'ON' : 'OFF'}</code>.`,
              disableNotification: true,
            });
            return { handled: true, command: 'voice' };
          }
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html:
              '⚠️ Usage: <code>/voice [auto|acp|stt]</code>, <code>/voice echo [on|off]</code>, or <code>/voice pretranscribe [on|off]</code>',
            disableNotification: true,
          });
          return { handled: true, command: 'voice' };
        }

        const binding = getTopicBinding(chatId, messageThreadId, stateDir);
        const menuPayload = buildVoiceMenuPayload(binding);
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: menuPayload.html,
          replyMarkup: menuPayload.replyMarkup,
          disableNotification: true,
        });
        return { handled: true, command: 'voice' };
      }

      case 'md': {
        const arg = cmd.args.trim().toLowerCase();
        if (arg) {
          if (arg === 'default' || arg === 'reset') {
            const updated = upsertTopicBinding(
              chatId,
              messageThreadId,
              { markdownFileMode: '' },
              stateDir
            );
            const { effective } = getMarkdownFileState(updated);
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `✅ <b>Markdown (.md) reply mode</b> reset to global default (<code>${escapeHtml(effective.mode)}</code>).`,
              disableNotification: true,
            });
            return { handled: true, command: 'md' };
          }
          const normalized = normalizeMarkdownFileMode(arg, '');
          if (normalized) {
            const updated = upsertTopicBinding(
              chatId,
              messageThreadId,
              { markdownFileMode: normalized },
              stateDir
            );
            const { effective } = getMarkdownFileState(updated);
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `✅ <b>Markdown (.md) reply mode</b> set to <code>${escapeHtml(formatMarkdownFileConfigSummary(effective))}</code>.`,
              disableNotification: true,
            });
            return { handled: true, command: 'md' };
          }
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '⚠️ Usage: <code>/md [auto|always|off|default]</code>',
            disableNotification: true,
          });
          return { handled: true, command: 'md' };
        }

        const binding = getTopicBinding(chatId, messageThreadId, stateDir);
        const menuPayload = buildMarkdownFileMenuPayload(binding);
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: menuPayload.html,
          replyMarkup: menuPayload.replyMarkup,
          disableNotification: true,
        });
        return { handled: true, command: 'md' };
      }

      default:
        return { handled: false };
    }
  }

  // ---- Update Dispatchers ----

  async function handleCallbackQuery(cq) {
    const dataStr = String(cq?.data ?? '');
    const chat = cq?.message?.chat;
    const from = cq?.from;
    const chatId = chat?.id != null ? String(chat.id) : '';
    const messageThreadId = cq?.message?.message_thread_id != null ? Number(cq.message.message_thread_id) : null;
    const messageId = cq?.message?.message_id ?? null;

    if (!isAuthorizedTelegramSender({ chat, from }, config)) {
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: '⛔ Unauthorized user or chat',
        showAlert: true,
      }).catch(() => {});
      return { handled: true, reason: 'unauthorized' };
    }

    // 1. ACP Permission decision: ap:<reqId>:<optIdx|session_edits>
    if (dataStr.startsWith('ap:')) {
      const [, reqId, idxStr] = dataStr.split(':');
      const rec = pendingPermissions.get(reqId);
      if (!rec) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚠️ Permission already resolved or expired',
        }).catch(() => {});
        return { handled: true, reason: 'expired' };
      }
      if (idxStr === 'session_edits') {
        if (!rec.allowSessionEdits) {
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: '⚠️ Session edit grant is not allowed for this action',
            showAlert: true,
          }).catch(() => {});
          return { handled: true, reason: 'not_eligible' };
        }
        const res = await resolvePermissionAction(reqId, { grantSessionEditsFlag: true });
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '🔓 Allowed all workspace edits (this session)',
        }).catch(() => {});
        return { handled: true, kind: 'permission_session_edits', resolution: res };
      }
      if (idxStr === 'session_zone_a') {
        if (!rec.allowSessionZoneA) {
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: '⚠️ Zone A session grant is not allowed for this Zone C action',
            showAlert: true,
          }).catch(() => {});
          return { handled: true, reason: 'not_eligible' };
        }
        const res = await resolvePermissionAction(reqId, { grantSessionZoneAFlag: true });
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚡ Allowed Zone A commands (this session)',
        }).catch(() => {});
        return { handled: true, kind: 'permission_session_zone_a', resolution: res };
      }
      const optIdx = Number.parseInt(idxStr, 10);
      const res = await resolvePermissionAction(reqId, { optionIndex: optIdx });
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: res?.optionName ? `Selected: ${res.optionName}` : 'Resolved',
      }).catch(() => {});
      return { handled: true, kind: 'permission', resolution: res };
    }

    // 2. ACP Interactive Question option: aq:<questionId>:<optIdx|submit>
    if (dataStr.startsWith('aq:')) {
      const [, questionId, action] = dataStr.split(':');
      const wizard = pendingQuestions.get(questionId);
      if (!wizard) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚠️ Question already answered or expired',
        }).catch(() => {});
        return { handled: true, reason: 'expired' };
      }
      const q = wizard.questions[wizard.currentIndex];
      const options = Array.isArray(q?.options) ? q.options : [];
      const isMulti = Boolean(q?.is_multi_select);

      if (action === 'submit') {
        if (wizard.selectedIndices.length === 0) {
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: 'Select at least one option first',
            showAlert: false,
          }).catch(() => {});
          return { handled: true, kind: 'question_empty' };
        }
        const chosen = wizard.selectedIndices
          .sort((a, b) => a - b)
          .map((i) => options[i])
          .filter(Boolean)
          .join(', ');
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '✅ Submitted',
        }).catch(() => {});
        await advanceQuestionWizard(wizard, chosen);
        return { handled: true, kind: 'question_submit', answer: chosen };
      }

      const idx = Number.parseInt(action, 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= options.length) {
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: 'Invalid option' }).catch(() => {});
        return { handled: true };
      }

      if (isMulti) {
        const pos = wizard.selectedIndices.indexOf(idx);
        if (pos === -1) wizard.selectedIndices.push(idx);
        else wizard.selectedIndices.splice(pos, 1);

        const html = formatAcpQuestionHtml({
          workspaceLabel: wizard.projectName,
          question: q,
          questionIndex: wizard.currentIndex,
          totalQuestions: wizard.questions.length,
          selectedIndices: wizard.selectedIndices,
        });
        const replyMarkup = buildAcpQuestionKeyboard(wizard.questionId, q, wizard.selectedIndices);
        if (wizard.messageId) {
          await tgClient.editMessageText({
            chatId: wizard.chatId,
            messageId: wizard.messageId,
            html,
            replyMarkup,
          }).catch(() => {});
        }
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: 'Updated selection' }).catch(() => {});
        return { handled: true, kind: 'question_toggle' };
      }

      const chosenText = String(options[idx]);
      await tgClient.answerCallbackQuery({
        callbackQueryId: cq.id,
        text: `✅ ${chosenText.slice(0, 40)}`,
      }).catch(() => {});
      await advanceQuestionWizard(wizard, chosenText);
      return { handled: true, kind: 'question_select', answer: chosenText };
    }

    // 3. ACP Control Menus: ac:<subkind>:...
    if (dataStr.startsWith('ac:')) {
      const parts = dataStr.split(':');
      const subkind = parts[1];

      if (subkind === 'fs') {
        return handleFilesCallback({ cq, parts, chatId, messageThreadId, messageId });
      }

      if (subkind === 'fork') {
        const forkAction = parts[2] || '';
        const queueId = parts[3] || '';
        const forkTopicKey = makeTopicKey(chatId, messageThreadId);
        if (forkAction === 'cancel') {
          const entry = pendingForkById.get(queueId);
          if (!entry || entry.cancelled || entry.topicKey !== forkTopicKey) {
            await tgClient
              .answerCallbackQuery({
                callbackQueryId: cq.id,
                text: 'ℹ️ Queued fork already ran or was cancelled.',
              })
              .catch(() => {});
            return { handled: true, kind: 'fork_cancel', cancelled: false };
          }
          entry.cancelled = true;
          removePendingForkEntry(entry);
          await tgClient
            .answerCallbackQuery({
              callbackQueryId: cq.id,
              text: '🛑 Queued fork cancelled',
            })
            .catch(() => {});
          const targetMsgId = messageId || entry.statusMessageId;
          if (targetMsgId && typeof tgClient.editMessageText === 'function') {
            await tgClient
              .editMessageText({
                chatId,
                messageId: targetMsgId,
                html: '🛑 <b>Queued /fork cancelled.</b>',
                replyMarkup: { inline_keyboard: [] },
              })
              .catch(() => {});
          }
          return { handled: true, kind: 'fork_cancel', cancelled: true, queueId };
        }
      }

      if (subkind === 'rem') {
        if (config.remind?.enabled === false) {
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: '⚠️ Voice reminders are disabled',
            showAlert: true,
          }).catch(() => {});
          return { handled: true, kind: 'remind', reason: 'disabled' };
        }
        const remAction = parts[2] || '';
        const tz = config.remind?.timezone || remind.defaultTimezone || 'Europe/Kyiv';

        if (remAction === 'cancel') {
          const reminderId = parts[3] || '';
          if (!isValidReminderId(reminderId)) {
            await tgClient.answerCallbackQuery({
              callbackQueryId: cq.id,
              text: '⚠️ Invalid reminder ID',
              showAlert: true,
            }).catch(() => {});
            return { handled: true, kind: 'remind_cancel', reason: 'invalid_id' };
          }
          try {
            const res = await remind.cancel(reminderId);
            await tgClient.answerCallbackQuery({
              callbackQueryId: cq.id,
              text: res.cancelled ? '🗑 Reminder cancelled' : '⚠️ Already inactive',
            }).catch(() => {});
            const html = formatRemindCancelledHtml({
              reminderId: res.id,
              cancelled: res.cancelled,
            });
            if (messageId) {
              await tgClient.editMessageText({
                chatId,
                messageId,
                html,
                replyMarkup: buildRemindPostCancelKeyboard(),
              }).catch(() => {});
            } else {
              await tgClient.sendMessage({
                chatId,
                messageThreadId,
                html,
                replyMarkup: buildRemindPostCancelKeyboard(),
                disableNotification: true,
              }).catch(() => {});
            }
            return { handled: true, kind: 'remind_cancel', cancelled: res.cancelled, reminderId: res.id };
          } catch (err) {
            await tgClient.answerCallbackQuery({
              callbackQueryId: cq.id,
              text: `❌ ${String(err?.message || err).slice(0, 140)}`,
              showAlert: true,
            }).catch(() => {});
            return { handled: true, kind: 'remind_cancel', error: true };
          }
        }

        if (remAction === 'list') {
          try {
            const [reminders, serviceStatus] = await Promise.all([
              remind.list({ includeAll: false }),
              remind.serviceStatus(),
            ]);
            await tgClient.answerCallbackQuery({
              callbackQueryId: cq.id,
              text: `📋 ${reminders.length} active reminder(s)`,
            }).catch(() => {});
            const html = formatRemindListHtml({
              reminders,
              includeAll: false,
              serviceStatus,
              timezone: tz,
            });
            const replyMarkup = buildRemindListKeyboard(reminders);
            if (messageId) {
              await tgClient.editMessageText({
                chatId,
                messageId,
                html,
                replyMarkup,
              }).catch(() => {});
            } else {
              await tgClient.sendMessage({
                chatId,
                messageThreadId,
                html,
                replyMarkup,
                disableNotification: true,
              }).catch(() => {});
            }
            return { handled: true, kind: 'remind_list', count: reminders.length };
          } catch (err) {
            await tgClient.answerCallbackQuery({
              callbackQueryId: cq.id,
              text: `❌ ${String(err?.message || err).slice(0, 140)}`,
              showAlert: true,
            }).catch(() => {});
            return { handled: true, kind: 'remind_list', error: true };
          }
        }

        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚠️ Unknown reminder action',
        }).catch(() => {});
        return { handled: true, kind: 'remind', reason: 'unknown' };
      }

      if (subkind === 'limits') {
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: '🔄 Refreshing quotas…' }).catch(() => {});
        try {
          const snap = await limits.getLimits({ forceRefresh: true });
          const html = formatLimitsTelegramHtml(snap);
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html,
              replyMarkup: buildLimitsKeyboard(),
            }).catch(() => {});
          } else {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html,
              replyMarkup: buildLimitsKeyboard(),
              disableNotification: true,
            }).catch(() => {});
          }
        } catch (err) {
          const errHtml = `❌ <b>Failed to refresh Antigravity quotas:</b> <code>${escapeHtml(err?.message || err)}</code>`;
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html: errHtml,
              replyMarkup: buildLimitsKeyboard(),
            }).catch(() => {});
          } else {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: errHtml,
              replyMarkup: buildLimitsKeyboard(),
              disableNotification: true,
            }).catch(() => {});
          }
        }
        return { handled: true, kind: 'limits_refresh' };
      }

      if (subkind === 'auto') {
        const val = parts[2];
        if (val === 'prompt' || val === 'three-zone') {
          const prev = getTopicBinding(chatId, messageThreadId, stateDir);
          upsertTopicBinding(chatId, messageThreadId, { autonomyPolicy: val }, stateDir);
          let extra = '';
          if (val === 'prompt' && prev?.sessionId) {
            const hadZoneA = isSessionZoneAGrantActive(prev.sessionId, prev);
            revokeSessionZoneA(prev.sessionId, chatId, messageThreadId);
            if (hadZoneA) extra = ' (🔒 session Zone A grant revoked)';
          }
          await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: `Autonomy: ${val}` }).catch(() => {});
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html: `✅ <b>3-Zone Autonomy Policy</b> set to <code>${escapeHtml(val)}</code>${extra}.`,
              replyMarkup: { inline_keyboard: [] },
            }).catch(() => {});
          }
        }
        return { handled: true, kind: 'autonomy' };
      }

      if (subkind === 'role') {
        const targetRoleId = parts[2] || '';
        const roles = listRegisteredRoles(config);
        const match = roles.find((r) => r.roleId === targetRoleId);
        if (!match) {
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: '⚠️ Unknown role — run /role again',
          }).catch(() => {});
          return { handled: true, kind: 'role', reason: 'unknown' };
        }
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: `Switching role to ${match.roleId}…`,
        }).catch(() => {});
        try {
          const switched = await applyRoleSwitch(chatId, messageThreadId, match.roleId);
          const mcpLabel =
            switched.mcpServers.length > 0
              ? switched.mcpServers.map((s) => s.name).join(', ')
              : 'none (0)';
          const persistNote = switched.regRes.persistedToRegistry
            ? `\n<b>Registry:</b> saved <code>default_role=${escapeHtml(match.roleId)}</code> for <code>${escapeHtml(switched.regRes.projectId)}</code>`
            : '\n<b>Scope:</b> saved as topic-level override';
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html:
                `🎭 <b>Active Role:</b> <code>${escapeHtml(match.roleId)}</code> (${escapeHtml(match.label)})\n` +
                `<b>Session:</b> <code>#${escapeHtml(shortId(switched.info.sessionId))}</code> (fresh)\n` +
                `<b>MCP Profile:</b> <code>${escapeHtml(match.mcpProfile)}</code> · <code>${escapeHtml(mcpLabel)}</code>${persistNote}`,
              replyMarkup: { inline_keyboard: [] },
            }).catch(() => {});
          }
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed switching role:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          }).catch(() => {});
        }
        return { handled: true, kind: 'role', value: match.roleId };
      }

      if (subkind === 'verb') {
        const val = parts[2];
        if (['compact', 'quiet', 'verbose'].includes(val)) {
          upsertTopicBinding(chatId, messageThreadId, { verbosity: val }, stateDir);
          await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: `Verbosity: ${val}` }).catch(() => {});
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html: `✅ Tool activity verbosity set to <code>${escapeHtml(val)}</code>.`,
              replyMarkup: { inline_keyboard: [] },
            }).catch(() => {});
          }
        }
        return { handled: true, kind: 'verbosity' };
      }

      if (subkind === 'voice') {
        const action = parts[2];
        const val = parts[3];
        if (action === 'prov' && ['auto', 'acp', 'stt'].includes(val)) {
          const updated = upsertTopicBinding(chatId, messageThreadId, { voiceProvider: val }, stateDir);
          await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: `Voice: ${val}` }).catch(() => {});
          if (messageId) {
            const menuPayload = buildVoiceMenuPayload(updated);
            await tgClient.editMessageText({
              chatId,
              messageId,
              html: menuPayload.html,
              replyMarkup: menuPayload.replyMarkup,
            }).catch(() => {});
          }
          return { handled: true, kind: 'voice_provider', value: val };
        }
        if (action === 'echo' && (val === 'on' || val === 'off')) {
          const nextEcho = val === 'on';
          const updated = upsertTopicBinding(chatId, messageThreadId, { voiceEchoTranscript: nextEcho }, stateDir);
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: `Transcript echo: ${nextEcho ? 'ON' : 'OFF'}`,
          }).catch(() => {});
          if (messageId) {
            const menuPayload = buildVoiceMenuPayload(updated);
            await tgClient.editMessageText({
              chatId,
              messageId,
              html: menuPayload.html,
              replyMarkup: menuPayload.replyMarkup,
            }).catch(() => {});
          }
          return { handled: true, kind: 'voice_echo', value: nextEcho };
        }
        if (action === 'pre' && (val === 'on' || val === 'off')) {
          const nextPre = val === 'on';
          const updated = upsertTopicBinding(chatId, messageThreadId, { voiceAcpPreTranscribe: nextPre }, stateDir);
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: `2-step pre-transcript: ${nextPre ? 'ON' : 'OFF'}`,
          }).catch(() => {});
          if (messageId) {
            const menuPayload = buildVoiceMenuPayload(updated);
            await tgClient.editMessageText({
              chatId,
              messageId,
              html: menuPayload.html,
              replyMarkup: menuPayload.replyMarkup,
            }).catch(() => {});
          }
          return { handled: true, kind: 'voice_pretranscribe', value: nextPre };
        }
        return { handled: true, kind: 'voice' };
      }

      if (subkind === 'md') {
        const val = normalizeMarkdownFileMode(parts[2], '');
        if (val) {
          const updated = upsertTopicBinding(
            chatId,
            messageThreadId,
            { markdownFileMode: val },
            stateDir
          );
          await tgClient.answerCallbackQuery({
            callbackQueryId: cq.id,
            text: `MD file mode: ${val}`,
          }).catch(() => {});
          if (messageId) {
            const menuPayload = buildMarkdownFileMenuPayload(updated);
            await tgClient.editMessageText({
              chatId,
              messageId,
              html: menuPayload.html,
              replyMarkup: menuPayload.replyMarkup,
            }).catch(() => {});
          }
          return { handled: true, kind: 'markdown_file_mode', value: val };
        }
        return { handled: true, kind: 'markdown_file_mode' };
      }

      const menuId = parts[2];
      const idx = Number.parseInt(parts[3], 10);
      const menu = menuCache.get(menuId);
      if (!menu || !Number.isInteger(idx) || !menu.items?.[idx]) {
        await tgClient.answerCallbackQuery({
          callbackQueryId: cq.id,
          text: '⚠️ Menu expired — run the command again',
        }).catch(() => {});
        return { handled: true, reason: 'expired' };
      }

      if (subkind === 'proj') {
        const ws = menu.items[idx];
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: `Switching to ${ws.name}…` }).catch(() => {});
        try {
          const info = await ensureSession(chatId, messageThreadId, {
            forceNew: true,
            overrideCwd: ws.path,
          });
          const regLine = persistProjectSwitchToRegistry(
            chatId,
            messageThreadId,
            info.cwd,
            info.projectName
          );
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html:
                `📂 <b>Active Workspace:</b> <code>${escapeHtml(info.projectName)}</code>\n` +
                `<b>Path:</b> <code>${escapeHtml(info.cwd)}</code>\n` +
                `<b>Session:</b> <code>#${escapeHtml(shortId(info.sessionId))}</code>${regLine}`,
              replyMarkup: { inline_keyboard: [] },
            }).catch(() => {});
          }
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed switching project:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          }).catch(() => {});
        }
        return { handled: true, kind: 'project' };
      }

      if (subkind === 'sess') {
        const sess = menu.items[idx];
        const topicKey = makeTopicKey(chatId, messageThreadId);
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: 'Resuming session…' }).catch(() => {});
        const cwd = sess.cwd && fs.existsSync(sess.cwd) ? sess.cwd : resolveInitialCwd(chatId, messageThreadId);
        resumingSessions.add(sess.sessionId);
        try {
          const prevBinding = getTopicBinding(chatId, messageThreadId, stateDir);
          const keepGrant =
            prevBinding?.editGrantSessionId && prevBinding.editGrantSessionId === sess.sessionId;
          const keepZoneAGrant =
            prevBinding?.zoneAGrantSessionId && prevBinding.zoneAGrantSessionId === sess.sessionId;
          const res = await acpClient.resumeSession({ sessionId: sess.sessionId, cwd });
          liveSessions.add(sess.sessionId);
          sessionToTopic.set(sess.sessionId, topicKey);
          if (keepGrant) {
            sessionEditGrants.add(sess.sessionId);
          }
          if (keepZoneAGrant) {
            sessionZoneAGrants.add(sess.sessionId);
          }
          upsertTopicBinding(
            chatId,
            messageThreadId,
            {
              sessionId: sess.sessionId,
              cwd,
              projectName: path.basename(cwd) || cwd,
              editGrantSessionId: keepGrant ? sess.sessionId : '',
              zoneAGrantSessionId: keepZoneAGrant ? sess.sessionId : '',
              title: sess.title || '',
            },
            stateDir
          );
          if (Array.isArray(res?.configOptions)) {
            updateConfigMetadata(topicKey, chatId, messageThreadId, res.configOptions);
          }
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html:
                `🔄 <b>Resumed Session</b> <code>#${escapeHtml(shortId(sess.sessionId))}</code>\n` +
                `<b>Workspace:</b> <code>${escapeHtml(path.basename(cwd) || cwd)}</code>\n` +
                (sess.title ? `<b>Title:</b> ${escapeHtml(sess.title)}` : ''),
              replyMarkup: { inline_keyboard: [] },
            }).catch(() => {});
          }
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed to resume session:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          }).catch(() => {});
        } finally {
          resumingSessions.delete(sess.sessionId);
        }
        return { handled: true, kind: 'resume_session' };
      }

      if (subkind === 'cfg') {
        const opt = menu.items[idx];
        const topicKey = makeTopicKey(chatId, messageThreadId);
        await tgClient.answerCallbackQuery({ callbackQueryId: cq.id, text: `Setting ${opt.name}…` }).catch(() => {});
        try {
          const res = await acpClient.setConfigOption({
            sessionId: menu.sessionId,
            configId: menu.configId,
            value: opt.value,
          });
          if (Array.isArray(res?.configOptions)) {
            updateConfigMetadata(topicKey, chatId, messageThreadId, res.configOptions);
          }
          let revokeNote = '';
          if (menu.configId === 'mode' && (opt.value === 'default' || opt.value === 'plan')) {
            const currentBinding = getTopicBinding(chatId, messageThreadId, stateDir);
            const hadEditGrant = isSessionEditGrantActive(menu.sessionId, currentBinding);
            const hadZoneAGrant = isSessionZoneAGrantActive(menu.sessionId, currentBinding);
            revokeSessionEdits(menu.sessionId, chatId, messageThreadId);
            revokeSessionZoneA(menu.sessionId, chatId, messageThreadId);
            const revoked = [];
            if (hadEditGrant) revoked.push('session file-edit grant revoked');
            if (hadZoneAGrant) revoked.push('session Zone A grant revoked');
            if (revoked.length > 0) {
              revokeNote = ` (🔒 ${revoked.join('; ')})`;
            }
          }
          if (messageId) {
            await tgClient.editMessageText({
              chatId,
              messageId,
              html: `✅ <b>${escapeHtml(menu.groupName || menu.configId)}</b> set to <code>${escapeHtml(opt.name)}</code>${revokeNote}`,
              replyMarkup: { inline_keyboard: [] },
            }).catch(() => {});
          }
        } catch (err) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed updating ${escapeHtml(menu.configId)}:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          }).catch(() => {});
        }
        return { handled: true, kind: 'config_option' };
      }
    }

    return { handled: false };
  }

  function getMediaGroupConfig() {
    const rawDebounce = Number(config.acp?.mediaGroupDebounceMs ?? DEFAULT_MEDIA_GROUP_DEBOUNCE_MS);
    const debounceMs = Number.isFinite(rawDebounce)
      ? Math.min(5000, Math.max(10, Math.round(rawDebounce)))
      : DEFAULT_MEDIA_GROUP_DEBOUNCE_MS;
    const rawMaxWait = Number(config.acp?.mediaGroupMaxWaitMs ?? DEFAULT_MEDIA_GROUP_MAX_WAIT_MS);
    const maxWaitMs = Number.isFinite(rawMaxWait)
      ? Math.min(15_000, Math.max(debounceMs, Math.round(rawMaxWait)))
      : Math.max(debounceMs, DEFAULT_MEDIA_GROUP_MAX_WAIT_MS);
    const rawMaxItems = Number(config.acp?.mediaGroupMaxItems ?? DEFAULT_MEDIA_GROUP_MAX_ITEMS);
    const maxItems = Number.isFinite(rawMaxItems)
      ? Math.min(20, Math.max(2, Math.round(rawMaxItems)))
      : DEFAULT_MEDIA_GROUP_MAX_ITEMS;
    return { debounceMs, maxWaitMs, maxItems };
  }

  function clearMediaGroupTimers(entry) {
    if (!entry) return;
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    if (entry.maxWaitTimer) {
      clearTimeout(entry.maxWaitTimer);
      entry.maxWaitTimer = null;
    }
  }

  function pruneRejectedMediaGroups(nowMs = Date.now()) {
    for (const [key, expiresAtMs] of rejectedMediaGroups) {
      if (expiresAtMs <= nowMs) {
        rejectedMediaGroups.delete(key);
      }
    }
  }

  async function downloadPhotoBuffer(photoMeta) {
    if (typeof tgClient.downloadFileBuffer === 'function') {
      const fileMeta = await tgClient.getFile({ fileId: photoMeta.fileId });
      if (!fileMeta?.file_path) {
        throw new Error('Telegram did not return a downloadable file_path');
      }
      return tgClient.downloadFileBuffer({ filePath: fileMeta.file_path });
    }
    if (typeof tgClient.downloadFileToPath === 'function') {
      const fileMeta = await tgClient.getFile({ fileId: photoMeta.fileId });
      if (!fileMeta?.file_path) {
        throw new Error('Telegram did not return a downloadable file_path');
      }
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-photo-dl-'));
      fs.chmodSync(tempDir, 0o700);
      const tempPath = path.join(tempDir, 'photo.jpg');
      try {
        await tgClient.downloadFileToPath({
          filePath: fileMeta.file_path,
          destPath: tempPath,
        });
        return fs.readFileSync(tempPath);
      } finally {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      }
    }
    throw new Error('Photo downloads are not available in this Telegram client instance.');
  }

  async function flushMediaGroup(groupKey) {
    const entry = pendingMediaGroups.get(groupKey);
    if (!entry) return null;
    pendingMediaGroups.delete(groupKey);
    clearMediaGroupTimers(entry);

    const { chatId, messageThreadId, topicKey, mediaGroupId, resolveFlush } = entry;
    if (entry.cancelled || controllerShuttingDown) {
      const res = { handled: true, reason: 'media_group_cancelled', mediaGroupId };
      resolveFlush(res);
      return res;
    }

    if (
      activeTurns.has(topicKey) ||
      activeVoicePrep.has(topicKey) ||
      activeMediaGroupFlushes.has(topicKey)
    ) {
      rejectedMediaGroups.set(groupKey, Date.now() + 15_000);
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: '⏳ <b>A turn is already running in this chat.</b> Wait for it to finish, answer any pending permission card, or tap /cancel.',
        disableNotification: true,
      }).catch(() => {});
      const res = { started: false, reason: 'busy', mediaGroupId };
      resolveFlush(res);
      return res;
    }

    const flushState = {
      mediaGroupId,
      cancelled: false,
      cancel: () => {
        flushState.cancelled = true;
      },
    };
    activeMediaGroupFlushes.set(topicKey, flushState);

    const stagedMedia = [];
    let stagedOwnershipTransferred = false;
    const cleanupAllStaged = () => {
      for (const item of stagedMedia) {
        try {
          if (typeof item?.cleanup === 'function') item.cleanup();
        } catch {
          // Best-effort cleanup
        }
      }
    };

    let prepStatusMsgId = null;
    let prepStatusPromise = null;
    const clearPrepStatus = async () => {
      if (prepStatusPromise) {
        await prepStatusPromise.catch(() => {});
        prepStatusPromise = null;
      }
      if (!prepStatusMsgId || typeof tgClient.deleteMessage !== 'function') return;
      const msgId = prepStatusMsgId;
      prepStatusMsgId = null;
      await tgClient.deleteMessage({ chatId, messageId: msgId }).catch(() => {});
    };

    const sortedMessages = sortMediaGroupMessages(entry.messages);
    const classified = sortedMessages.map((m, index) => ({
      index,
      msg: m,
      item: classifyMediaGroupMessage(m),
    }));

    try {
      if (typeof tgClient.sendChatAction === 'function') {
        tgClient.sendChatAction({ chatId, messageThreadId, action: 'typing' }).catch(() => {});
      }

      const canDownload = Boolean(
        tgClient.getFile && (tgClient.downloadFileToPath || tgClient.downloadFileBuffer)
      );
      if (!canDownload) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: '⚠️ <b>Media downloads are not available in this Telegram client instance.</b>',
          disableNotification: true,
        }).catch(() => {});
        const res = { handled: false, reason: 'media_group_download_unsupported', mediaGroupId };
        resolveFlush(res);
        return res;
      }

      const binding = getTopicBinding(chatId, messageThreadId, stateDir);
      const workspaceLabel =
        binding?.projectName || path.basename(resolveInitialCwd(chatId, messageThreadId)) || 'workspace';
      const hasPhoto = classified.some((c) => c.item.kind === 'photo');
      const hasVideo = classified.some((c) => c.item.kind === 'video');
      const hasDoc = classified.some((c) => c.item.kind === 'document' || c.item.kind === 'audio');
      const totalItems = classified.length;

      if (totalItems > 1 || hasVideo || hasDoc) {
        const label =
          hasPhoto && !hasVideo && !hasDoc
            ? `🖼️ <b>Downloading ${totalItems} images…</b>`
            : hasDoc && !hasVideo && !hasPhoto
              ? `📎 <b>Downloading ${totalItems} files…</b>`
              : `🎬 <b>Downloading ${totalItems} media items…</b>`;
        prepStatusPromise = (async () => {
          try {
            const sent = await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `${label} <code>[${escapeHtml(workspaceLabel)}]</code>`,
              disableNotification: true,
            });
            prepStatusMsgId = sent?.message_id ?? null;
          } catch {
            prepStatusMsgId = null;
          }
        })();
      }

      const videoCfg = getVideoConfig();
      const docCfg = getDocumentConfig();
      const { voiceCfg, resolved: voiceResolved } = getVoiceState(binding);

      const inlineImages = [];
      const stagedItems = [];
      const skippedItems = [];

      const processOne = async ({ index, item }) => {
        if (flushState.cancelled || controllerShuttingDown) return;
        const label = item.meta?.fileName || `${item.kind} #${index + 1}`;

        if (item.kind === 'unsupported') {
          skippedItems.push({
            index,
            label,
            reason: 'unsupported',
            message: 'unsupported media type',
            policyRejected: true,
          });
          return;
        }

        if (item.kind === 'photo') {
          try {
            const buf = await downloadPhotoBuffer(item.meta);
            inlineImages.push({
              index,
              mimeType: 'image/jpeg',
              base64: buf.toString('base64'),
              bytes: buf.length,
            });
          } catch (err) {
            skippedItems.push({
              index,
              label,
              reason: 'photo_download_error',
              message: err?.message || String(err),
              policyRejected: false,
            });
          }
          return;
        }

        if (item.kind === 'video') {
          const validation = validateTelegramVideo(item.meta, videoCfg);
          if (!validation.ok) {
            skippedItems.push({
              index,
              label,
              reason: validation.reason,
              message: validation.userMessage,
              policyRejected: true,
            });
            return;
          }
          let staged = null;
          if (typeof tgClient.downloadFileToPath === 'function') {
            let target = null;
            try {
              const fileMeta = await tgClient.getFile({ fileId: item.meta.fileId });
              if (!fileMeta?.file_path) {
                throw new Error('Telegram did not return a downloadable file_path');
              }
              target = prepareVideoStagingTarget({
                mimeType: item.meta.mimeType,
                fileName: item.meta.fileName,
                kind: item.meta.kind,
              });
              const dl = await tgClient.downloadFileToPath({
                filePath: fileMeta.file_path,
                destPath: target.filePath,
                maxBytes: videoCfg.maxBytes,
              });
              staged = target.finalize(dl.bytes);
            } catch (err) {
              target?.cleanup();
              skippedItems.push({
                index,
                label,
                reason: err?.code === 'FILE_TOO_LARGE' ? 'video_too_large' : 'video_download_error',
                message: err?.message || String(err),
                policyRejected: err?.code === 'FILE_TOO_LARGE',
              });
              return;
            }
          } else {
            let videoBuffer;
            try {
              const fileMeta = await tgClient.getFile({ fileId: item.meta.fileId });
              if (!fileMeta?.file_path) {
                throw new Error('Telegram did not return a downloadable file_path');
              }
              videoBuffer = await tgClient.downloadFileBuffer({ filePath: fileMeta.file_path });
            } catch (err) {
              skippedItems.push({
                index,
                label,
                reason: 'video_download_error',
                message: err?.message || String(err),
                policyRejected: false,
              });
              return;
            }
            if (videoBuffer.length > videoCfg.maxBytes) {
              skippedItems.push({
                index,
                label,
                reason: 'video_too_large',
                message: `${formatBytesCompact(videoBuffer.length)} (max ${formatBytesCompact(videoCfg.maxBytes)})`,
                policyRejected: true,
              });
              return;
            }
            try {
              staged = stageTelegramVideoFile({
                videoBuffer,
                mimeType: item.meta.mimeType,
                fileName: item.meta.fileName,
                kind: item.meta.kind,
              });
            } catch (err) {
              skippedItems.push({
                index,
                label,
                reason: 'video_stage_error',
                message: err?.message || String(err),
                policyRejected: false,
              });
              return;
            }
          }
          stagedMedia.push(staged);
          stagedItems.push({
            index,
            kind: 'video',
            staged,
            videoMeta: item.meta,
            bytes: staged.bytes,
          });
          return;
        }

        if (item.kind === 'document') {
          const validation = validateTelegramDocument(item.meta, docCfg);
          if (!validation.ok) {
            skippedItems.push({
              index,
              label,
              reason: validation.reason,
              message: validation.userMessage,
              policyRejected: true,
            });
            return;
          }
          let staged = null;
          let classification = null;
          if (typeof tgClient.downloadFileToPath === 'function') {
            let target = null;
            try {
              const fileMeta = await tgClient.getFile({ fileId: item.meta.fileId });
              if (!fileMeta?.file_path) {
                throw new Error('Telegram did not return a downloadable file_path');
              }
              target = prepareDocumentStagingTarget({
                mimeType: item.meta.mimeType,
                fileName: item.meta.fileName,
              });
              const dl = await tgClient.downloadFileToPath({
                filePath: fileMeta.file_path,
                destPath: target.filePath,
                maxBytes: docCfg.maxBytes,
              });
              staged = target.finalize(dl.bytes);
              classification = classifyDocumentTypeFromFile({
                filePath: staged.canonicalPath,
                mimeType: item.meta.mimeType,
                fileName: item.meta.fileName,
              });
            } catch (err) {
              target?.cleanup();
              skippedItems.push({
                index,
                label,
                reason: err?.code === 'FILE_TOO_LARGE' ? 'document_too_large' : 'document_download_error',
                message: err?.message || String(err),
                policyRejected: err?.code === 'FILE_TOO_LARGE',
              });
              return;
            }
          } else {
            let documentBuffer;
            try {
              const fileMeta = await tgClient.getFile({ fileId: item.meta.fileId });
              if (!fileMeta?.file_path) {
                throw new Error('Telegram did not return a downloadable file_path');
              }
              documentBuffer = await tgClient.downloadFileBuffer({ filePath: fileMeta.file_path });
            } catch (err) {
              skippedItems.push({
                index,
                label,
                reason: 'document_download_error',
                message: err?.message || String(err),
                policyRejected: false,
              });
              return;
            }
            if (documentBuffer.length > docCfg.maxBytes) {
              skippedItems.push({
                index,
                label,
                reason: 'document_too_large',
                message: `${formatBytesCompact(documentBuffer.length)} (max ${formatBytesCompact(docCfg.maxBytes)})`,
                policyRejected: true,
              });
              return;
            }
            try {
              staged = stageTelegramDocumentFile({
                documentBuffer,
                mimeType: item.meta.mimeType,
                fileName: item.meta.fileName,
              });
            } catch (err) {
              skippedItems.push({
                index,
                label,
                reason: 'document_stage_error',
                message: err?.message || String(err),
                policyRejected: false,
              });
              return;
            }
            classification = classifyDocumentType({
              mimeType: item.meta.mimeType,
              fileName: item.meta.fileName,
              buffer: documentBuffer,
            });
          }
          stagedMedia.push(staged);
          stagedItems.push({
            index,
            kind: 'document',
            staged,
            docMeta: item.meta,
            classification,
            bytes: staged.bytes,
          });
          return;
        }

        if (item.kind === 'audio') {
          const validation = validateTelegramAudio(item.meta, voiceCfg);
          if (!validation.ok) {
            skippedItems.push({
              index,
              label,
              reason: validation.reason,
              message: validation.userMessage,
              policyRejected: true,
            });
            return;
          }
          let staged = null;
          if (typeof tgClient.downloadFileToPath === 'function') {
            let target = null;
            try {
              const fileMeta = await tgClient.getFile({ fileId: item.meta.fileId });
              if (!fileMeta?.file_path) {
                throw new Error('Telegram did not return a downloadable file_path');
              }
              target = prepareDocumentStagingTarget({
                mimeType: item.meta.mimeType,
                fileName: item.meta.fileName,
              });
              const dl = await tgClient.downloadFileToPath({
                filePath: fileMeta.file_path,
                destPath: target.filePath,
                maxBytes: voiceCfg.maxBytes,
              });
              staged = target.finalize(dl.bytes);
            } catch (err) {
              target?.cleanup();
              skippedItems.push({
                index,
                label,
                reason: err?.code === 'FILE_TOO_LARGE' ? 'voice_too_large' : 'audio_download_error',
                message: err?.message || String(err),
                policyRejected: err?.code === 'FILE_TOO_LARGE',
              });
              return;
            }
          } else {
            let audioBuffer;
            try {
              const fileMeta = await tgClient.getFile({ fileId: item.meta.fileId });
              if (!fileMeta?.file_path) {
                throw new Error('Telegram did not return a downloadable file_path');
              }
              audioBuffer = await tgClient.downloadFileBuffer({ filePath: fileMeta.file_path });
            } catch (err) {
              skippedItems.push({
                index,
                label,
                reason: 'audio_download_error',
                message: err?.message || String(err),
                policyRejected: false,
              });
              return;
            }
            if (audioBuffer.length > voiceCfg.maxBytes) {
              skippedItems.push({
                index,
                label,
                reason: 'voice_too_large',
                message: `${formatBytesCompact(audioBuffer.length)} (max ${formatBytesCompact(voiceCfg.maxBytes)})`,
                policyRejected: true,
              });
              return;
            }
            try {
              staged = stageTelegramDocumentFile({
                documentBuffer: audioBuffer,
                mimeType: item.meta.mimeType,
                fileName: item.meta.fileName,
              });
            } catch (err) {
              skippedItems.push({
                index,
                label,
                reason: 'audio_stage_error',
                message: err?.message || String(err),
                policyRejected: false,
              });
              return;
            }
          }
          stagedMedia.push(staged);
          stagedItems.push({
            index,
            kind: 'audio',
            staged,
            audioMeta: item.meta,
            bytes: staged.bytes,
          });
        }
      };

      // Bounded concurrency (4) while preserving sorted index order after completion
      const concurrency = Math.min(4, classified.length);
      let cursor = 0;
      const workers = Array.from({ length: concurrency }, async () => {
        while (cursor < classified.length) {
          const idx = cursor;
          cursor += 1;
          await processOne(classified[idx]);
        }
      });
      await Promise.all(workers);

      inlineImages.sort((a, b) => a.index - b.index);
      stagedItems.sort((a, b) => a.index - b.index);
      skippedItems.sort((a, b) => a.index - b.index);

      await clearPrepStatus();

      if (flushState.cancelled || controllerShuttingDown) {
        cleanupAllStaged();
        const res = { handled: true, reason: 'media_group_cancelled', mediaGroupId };
        resolveFlush(res);
        return res;
      }

      if (inlineImages.length === 0 && stagedItems.length === 0) {
        cleanupAllStaged();
        const detail = skippedItems
          .map((s) => `${escapeHtml(s.label)}: ${escapeHtml(s.message || s.reason)}`)
          .join('; ');
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `⚠️ <b>Could not process album items:</b> ${detail || 'no valid files'}`,
          disableNotification: true,
        }).catch(() => {});
        const res = {
          handled: skippedItems.every((s) => s.policyRejected),
          reason: 'media_group_failed',
          mediaGroupId,
          skippedCount: skippedItems.length,
        };
        resolveFlush(res);
        return res;
      }

      if (skippedItems.length > 0) {
        const detail = skippedItems
          .map((s) => `${escapeHtml(s.label)}: ${escapeHtml(s.message || s.reason)}`)
          .join('; ');
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `⚠️ <b>Skipped ${skippedItems.length} album item(s):</b> ${detail}`,
          disableNotification: true,
        }).catch(() => {});
      }

      const combinedCaption = combineMediaGroupCaptions(sortedMessages);
      const rewrittenCaption = combinedCaption
        ? rewriteInboundSlashCommand(combinedCaption, commandRegistry)
        : '';
      const promptBlocks = buildMediaGroupPromptBlocks({
        inlineImages,
        stagedItems,
        caption: rewrittenCaption,
        skippedItems,
        echoTranscript: voiceResolved.echoTranscript,
      });

      // Remove flush marker BEFORE launchPromptTurn so it does not reject its own turn as busy
      if (activeMediaGroupFlushes.get(topicKey) === flushState) {
        activeMediaGroupFlushes.delete(topicKey);
      }

      stagedOwnershipTransferred = true;
      const turnRes = await launchPromptTurn({
        chatId,
        messageThreadId,
        promptBlocks,
        stagedMedia,
      });
      const res = {
        ...turnRes,
        mediaGroupId,
        itemCount: inlineImages.length + stagedItems.length,
        inlineImageCount: inlineImages.length,
        stagedCount: stagedItems.length,
        skippedCount: skippedItems.length,
      };
      resolveFlush(res);
      return res;
    } catch (err) {
      await clearPrepStatus();
      if (!stagedOwnershipTransferred) cleanupAllStaged();
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: `❌ <b>Failed processing media album:</b> <code>${escapeHtml(err?.message || err)}</code>`,
        disableNotification: true,
      }).catch(() => {});
      const res = { handled: false, reason: 'media_group_error', mediaGroupId, error: err?.message };
      resolveFlush(res);
      return res;
    } finally {
      await clearPrepStatus().catch(() => {});
      if (activeMediaGroupFlushes.get(topicKey) === flushState) {
        activeMediaGroupFlushes.delete(topicKey);
      }
      if (!stagedOwnershipTransferred) {
        cleanupAllStaged();
      }
      if (
        !controllerShuttingDown &&
        !activeTurns.has(topicKey) &&
        !activeMediaGroupFlushes.has(topicKey)
      ) {
        void drainPendingForks(topicKey);
      }
    }
  }

  async function enqueueMediaGroupMessage(msg, { chatId, messageThreadId, topicKey, mediaGroupId }) {
    const groupKey = `${topicKey}:${mediaGroupId}`;
    pruneRejectedMediaGroups();

    if (rejectedMediaGroups.has(groupKey)) {
      return { started: false, reason: 'busy_dedup', mediaGroupId };
    }

    let entry = pendingMediaGroups.get(groupKey);
    if (
      !entry &&
      (activeTurns.has(topicKey) || activeVoicePrep.has(topicKey) || activeMediaGroupFlushes.has(topicKey))
    ) {
      rejectedMediaGroups.set(groupKey, Date.now() + 15_000);
      await tgClient.sendMessage({
        chatId,
        messageThreadId,
        html: '⏳ <b>A turn is already running in this chat.</b> Wait for it to finish, answer any pending permission card, or tap /cancel.',
        disableNotification: true,
      }).catch(() => {});
      return { started: false, reason: 'busy', mediaGroupId };
    }

    const { debounceMs, maxWaitMs, maxItems } = getMediaGroupConfig();

    if (!entry) {
      let resolveFlush = null;
      const flushPromise = new Promise((resolve) => {
        resolveFlush = resolve;
      });
      entry = {
        groupKey,
        topicKey,
        chatId,
        messageThreadId,
        mediaGroupId,
        messages: [],
        cancelled: false,
        debounceTimer: null,
        maxWaitTimer: null,
        flushPromise,
        resolveFlush,
      };
      pendingMediaGroups.set(groupKey, entry);

      // Pre-warm ACP session in parallel with album debounce window
      ensureSession(chatId, messageThreadId).catch(() => {});

      entry.maxWaitTimer = setTimeout(() => {
        flushMediaGroup(groupKey).catch(() => {});
      }, maxWaitMs);
    }

    entry.messages.push(msg);

    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }

    if (entry.messages.length >= maxItems) {
      clearMediaGroupTimers(entry);
      queueMicrotask(() => {
        flushMediaGroup(groupKey).catch(() => {});
      });
    } else {
      entry.debounceTimer = setTimeout(() => {
        flushMediaGroup(groupKey).catch(() => {});
      }, debounceMs);
    }

    return {
      handled: true,
      buffered: true,
      reason: 'media_group_buffered',
      mediaGroupId,
      count: entry.messages.length,
      flushPromise: entry.flushPromise,
    };
  }

  async function handleMessage(msg) {
    if (!msg || msg.from?.is_bot) return { handled: false, reason: 'bot' };

    if (!isAuthorizedTelegramSender({ chat: msg.chat, from: msg.from }, config)) {
      const chatType = String(msg.chat?.type ?? '');
      const chatId = String(msg.chat?.id ?? '');
      const knownChats = getKnownChatIds(config);
      if ((chatType === 'group' || chatType === 'supergroup') && knownChats.has(chatId)) {
        console.error(
          `[tgsync] Ignored unauthorized message in chat ${chatId} from user ${msg.from?.id}. Configure TELEGRAM_ALLOWED_USER_IDS in .env.`
        );
      }
      return { handled: false, reason: 'unauthorized' };
    }

    const chatId = String(msg.chat.id);
    const messageThreadId = msg.message_thread_id != null ? Number(msg.message_thread_id) : null;
    const topicKey = makeTopicKey(chatId, messageThreadId);
    let text = String(msg.text ?? msg.caption ?? '').trim();
    const replyToId = msg.reply_to_message?.message_id ?? null;

    // Passively cache live Telegram Forum Topic metadata (name + icon) without letting
    // stale historical `reply_to_message.forum_topic_created` clobber `forum_topic_edited`.
    const liveTopicMeta = extractLiveTopicMetaFromMessage(msg);
    if (liveTopicMeta && messageThreadId != null) {
      const existingForMeta = getTopicBinding(chatId, messageThreadId, stateDir);
      const mergedMeta = mergeTopicMetadata(
        readStoredTopicMeta(topicKey, existingForMeta),
        liveTopicMeta
      );
      topicMetaCache.set(topicKey, mergedMeta);
      if (
        existingForMeta &&
        (existingForMeta.topicName !== mergedMeta.topicName ||
          (existingForMeta.topicNameSource || '') !== mergedMeta.topicNameSource ||
          (existingForMeta.topicIconColor ?? null) !== mergedMeta.topicIconColor ||
          (existingForMeta.topicIconCustomEmojiId || '') !== mergedMeta.topicIconCustomEmojiId ||
          (existingForMeta.topicIconSource || '') !== mergedMeta.topicIconSource)
      ) {
        upsertTopicBinding(chatId, messageThreadId, mergedMeta, stateDir);
      }
    }

    // -1. Zero-LLM VPS File Navigator upload dropzone (armed mode or reply-to-navigator) (REQ-ACP-022)
    // Intercepted strictly before audio/video/document/photo ACP ingestion so zero LLM calls occur.
    const fileNavUploadResult = await handleZeroLlmFileUpload(msg, {
      chatId,
      messageThreadId,
      topicKey,
      replyToId,
    });
    if (fileNavUploadResult) {
      return fileNavUploadResult;
    }

    // -0.5. Universal Telegram media_group_id album coalescing (REQ-ACP-031)
    // Non-blocking enqueue so sequential polling receives all album items without head-of-line blocking.
    const mediaGroupId = extractMediaGroupId(msg);
    if (mediaGroupId && classifyMediaGroupMessage(msg).kind !== 'unsupported') {
      return enqueueMediaGroupMessage(msg, {
        chatId,
        messageThreadId,
        topicKey,
        mediaGroupId,
      });
    }

    // 0. Hybrid Voice-Note / Audio ingestion (REQ-ACP-011 & REQ-ACP-023)
    let preTranscribedVoiceMeta = null;
    const audioMeta = extractTelegramAudio(msg);
    if (audioMeta) {
      const binding = getTopicBinding(chatId, messageThreadId, stateDir);
      const { voiceCfg, detectedBinary, resolved } = getVoiceState(binding);
      const validation = validateTelegramAudio(audioMeta, voiceCfg);
      if (!validation.ok) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `⚠️ <b>Voice message rejected:</b> ${escapeHtml(validation.userMessage)}`,
          disableNotification: true,
        }).catch(() => {});
        return { handled: true, reason: validation.reason };
      }

      if (resolved.mode === 'unavailable') {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `⚠️ <b>Voice message unavailable:</b> ${escapeHtml(resolved.userMessage)}`,
          disableNotification: true,
        }).catch(() => {});
        return { handled: true, reason: resolved.reason };
      }

      const canDownloadVoice = Boolean(
        tgClient.getFile && (tgClient.downloadFileToPath || tgClient.downloadFileBuffer)
      );
      if (!canDownloadVoice) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: '⚠️ <b>Voice downloads are not available in this Telegram client instance.</b>',
          disableNotification: true,
        }).catch(() => {});
        return { handled: false, reason: 'voice_download_unsupported' };
      }

      const willUseAcpPreTranscribe =
        resolved.mode === 'acp' && resolved.echoTranscript && resolved.acpPreTranscribe;

      let matchingPerm = null;
      if (replyToId) {
        for (const perm of pendingPermissions.values()) {
          if (perm.messageId === replyToId && String(perm.chatId) === chatId) {
            matchingPerm = perm;
            break;
          }
        }
      }

      // Single-turn ACP audio cannot extract text before routing to a permission card
      if (resolved.mode === 'acp' && !willUseAcpPreTranscribe && matchingPerm && !text) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html:
            '💡 <b>Voice replies to permission cards require 2-step ACP pre-transcription or local STT</b> ' +
            '(<code>/voice pretranscribe on</code> or <code>/voice stt</code>). ' +
            'Tap a button on the card or reply with text.',
          disableNotification: true,
        }).catch(() => {});
        return { handled: true, reason: 'voice_permission_requires_stt' };
      }

      if (
        activeVoicePrep.has(topicKey) ||
        activeMediaGroupFlushes.has(topicKey) ||
        (activeTurns.has(topicKey) && !matchingPerm)
      ) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: '⏳ <b>A turn is already running in this chat.</b> Wait for it to finish, answer any pending permission card, or tap /cancel.',
          disableNotification: true,
        }).catch(() => {});
        return { started: false, reason: 'busy' };
      }

      if (typeof tgClient.sendChatAction === 'function') {
        tgClient.sendChatAction({ chatId, messageThreadId, action: 'typing' }).catch(() => {});
      }

      const workspaceLabel = binding?.projectName || path.basename(resolveInitialCwd(chatId, messageThreadId)) || 'workspace';
      let prepStatusMsgId = null;
      let prepStatusPromise = null;
      const sendPrepStatus = (label) => {
        prepStatusPromise = (async () => {
          try {
            const sent = await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `${label} <code>[${escapeHtml(workspaceLabel)}]</code>`,
              disableNotification: true,
            });
            prepStatusMsgId = sent?.message_id ?? null;
          } catch {
            prepStatusMsgId = null;
          }
        })();
        return prepStatusPromise;
      };
      const clearPrepStatus = async () => {
        if (prepStatusPromise) {
          await prepStatusPromise.catch(() => {});
          prepStatusPromise = null;
        }
        if (!prepStatusMsgId || typeof tgClient.deleteMessage !== 'function') return;
        const msgId = prepStatusMsgId;
        prepStatusMsgId = null;
        await tgClient.deleteMessage({ chatId, messageId: msgId }).catch(() => {});
      };

      // REQ-ACP-028: Pre-warm main ACP session in parallel with Telegram audio download
      // (deduplicated via inFlightEnsureSession; skipped for permission replies that need no new turn)
      if (!matchingPerm && !topicActiveQuestion.has(topicKey)) {
        ensureSession(chatId, messageThreadId).catch(() => {});
      }

      let audioBuffer = null;
      let streamedAudioDir = '';
      let streamedAudioPath = '';
      const cleanupStreamedAudio = () => {
        if (!streamedAudioDir) return;
        const dir = streamedAudioDir;
        streamedAudioDir = '';
        streamedAudioPath = '';
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      };

      try {
        if (resolved.mode === 'stt') {
          sendPrepStatus('🎙️ <b>Downloading &amp; transcribing voice note…</b>');
        }
        const fileMeta = await tgClient.getFile({ fileId: audioMeta.fileId });
        if (!fileMeta?.file_path) {
          throw new Error('Telegram did not return a downloadable file_path');
        }

        if (resolved.mode === 'stt' && typeof tgClient.downloadFileToPath === 'function') {
          streamedAudioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-voice-dl-'));
          fs.chmodSync(streamedAudioDir, 0o700);
          const ext = extensionForAudioMimeType(audioMeta.mimeType, audioMeta.fileName);
          streamedAudioPath = path.join(streamedAudioDir, `voice${ext}`);
          await tgClient.downloadFileToPath({
            filePath: fileMeta.file_path,
            destPath: streamedAudioPath,
            maxBytes: voiceCfg.maxBytes,
          });
        } else {
          audioBuffer = await tgClient.downloadFileBuffer({
            filePath: fileMeta.file_path,
            maxBytes: voiceCfg.maxBytes,
          });
        }
      } catch (err) {
        cleanupStreamedAudio();
        await clearPrepStatus();
        if (err?.code === 'FILE_TOO_LARGE') {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `⚠️ <b>Audio file is too large:</b> ${escapeHtml(err.message)}`,
            disableNotification: true,
          }).catch(() => {});
          return { handled: true, reason: 'voice_too_large' };
        }
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `⚠️ <b>Could not download voice message from Telegram:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          disableNotification: true,
        }).catch(() => {});
        return { handled: false, reason: 'voice_download_error' };
      }

      // Post-download size guardrail in case Telegram omitted file_size
      if (audioBuffer && audioBuffer.length > voiceCfg.maxBytes) {
        cleanupStreamedAudio();
        await clearPrepStatus();
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `⚠️ <b>Audio file is too large:</b> ${escapeHtml(formatBytesCompact(audioBuffer.length))} (max ${escapeHtml(formatBytesCompact(voiceCfg.maxBytes))}).`,
          disableNotification: true,
        }).catch(() => {});
        return { handled: true, reason: 'voice_too_large' };
      }

      if (resolved.mode === 'acp') {
        cleanupStreamedAudio();
        if (willUseAcpPreTranscribe) {
          const hasActiveQuestion = topicActiveQuestion.has(topicKey);
          const canParallelPreTranscribe =
            voiceCfg.parallelPreTranscribe !== false &&
            !matchingPerm &&
            !hasActiveQuestion;

          if (canParallelPreTranscribe) {
            // REQ-ACP-027: Run Stage 1 fast STT echo and Stage 2 main native-audio turn in parallel (0ms delay)
            const prepEntry = {
              sessionId: '',
              cancelled: false,
              cancel: async () => {
                prepEntry.cancelled = true;
                if (prepEntry.sessionId) {
                  const active = activeTranscribeSessions.get(prepEntry.sessionId);
                  if (active) active.cancelled = true;
                  await acpClient.cancel({ sessionId: prepEntry.sessionId }).catch(() => {});
                }
              },
            };
            activeVoicePrep.set(topicKey, prepEntry);

            const prepPromise = (async () => {
              try {
                const acpSttResult = await transcribeWithAcp({
                  audioBuffer,
                  mimeType: audioMeta.mimeType,
                  duration: audioMeta.duration,
                  language: voiceCfg.language,
                  voiceConfig: voiceCfg,
                  topicKey,
                  prepEntry,
                });
                if (acpSttResult?.cancelled || prepEntry.cancelled) {
                  return { cancelled: true };
                }
                const preTranscript = String(acpSttResult?.text ?? '').trim();
                if (preTranscript) {
                  await tgClient.sendMessage({
                    chatId,
                    messageThreadId,
                    html: formatVoiceTranscriptHtml({
                      workspaceLabel,
                      transcript: preTranscript,
                      duration: audioMeta.duration,
                      engine: acpSttResult?.engine || 'ACP Gemini',
                    }),
                    disableNotification: true,
                  }).catch(() => {});
                }
                return { cancelled: false, transcript: preTranscript };
              } catch (err) {
                console.error(
                  '[tgsync] Parallel Stage 1 ACP voice pre-transcription failed (non-fatal):',
                  err?.message || err
                );
                return { cancelled: false, error: err?.message || String(err) };
              } finally {
                if (activeVoicePrep.get(topicKey) === prepEntry) {
                  activeVoicePrep.delete(topicKey);
                }
              }
            })();

            const promptBlocks = buildAcpAudioPromptBlocks({
              audioBuffer,
              mimeType: audioMeta.mimeType,
              caption: text,
              duration: audioMeta.duration,
              echoTranscript: false,
              separateTranscriptSent: true,
              language: voiceCfg.language,
            });
            const turnRes = await launchPromptTurn({ chatId, messageThreadId, promptBlocks });
            if (!turnRes?.started) {
              prepEntry.cancelled = true;
              await prepEntry.cancel().catch(() => {});
            }
            return { ...turnRes, parallelPreTranscribe: true, prepPromise };
          }

          await sendPrepStatus('🎙️ <b>Transcribing voice note…</b>');
          const prepEntry = {
            sessionId: '',
            cancelled: false,
            cancel: async () => {
              prepEntry.cancelled = true;
              if (prepEntry.sessionId) {
                const active = activeTranscribeSessions.get(prepEntry.sessionId);
                if (active) active.cancelled = true;
                await acpClient.cancel({ sessionId: prepEntry.sessionId }).catch(() => {});
              }
            },
          };
          activeVoicePrep.set(topicKey, prepEntry);

          let acpSttResult = null;
          let acpSttError = null;
          try {
            acpSttResult = await transcribeWithAcp({
              audioBuffer,
              mimeType: audioMeta.mimeType,
              duration: audioMeta.duration,
              language: voiceCfg.language,
              voiceConfig: voiceCfg,
              topicKey,
              prepEntry,
            });
          } catch (err) {
            acpSttError = err;
            console.error('[tgsync] Stage 1 ACP voice pre-transcription failed; falling back:', err?.message || err);
          } finally {
            activeVoicePrep.delete(topicKey);
            await clearPrepStatus();
          }

          if (acpSttResult?.cancelled || prepEntry.cancelled) {
            return { handled: true, reason: 'voice_cancelled' };
          }

          const preTranscript = String(acpSttResult?.text ?? '').trim();
          if (preTranscript) {
            // Immediately deliver Message #1 so the user can read/verify while Stage 2 runs
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: formatVoiceTranscriptHtml({
                workspaceLabel,
                transcript: preTranscript,
                duration: audioMeta.duration,
                engine: acpSttResult?.engine || 'ACP Gemini',
              }),
              disableNotification: true,
            }).catch(() => {});

            preTranscribedVoiceMeta = {
              transcript: preTranscript,
              caption: text,
              duration: audioMeta.duration,
            };
            text = text ? `${preTranscript}\n\n${text}` : preTranscript;
          } else if (matchingPerm) {
            const detail = acpSttError ? ` (${escapeHtml(acpSttError.message || acpSttError)})` : '';
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `⚠️ <b>Could not transcribe voice reply for permission card${detail}.</b> Please tap a button or reply with text.`,
              disableNotification: true,
            }).catch(() => {});
            return { handled: false, reason: 'voice_pretranscribe_error' };
          } else {
            // Graceful fallback to single-turn native ACP audio so the voice note is never lost
            const fallbackBlocks = buildAcpAudioPromptBlocks({
              audioBuffer,
              mimeType: audioMeta.mimeType,
              caption: text,
              duration: audioMeta.duration,
              echoTranscript: resolved.echoTranscript,
              language: voiceCfg.language,
            });
            return launchPromptTurn({ chatId, messageThreadId, promptBlocks: fallbackBlocks });
          }
        } else {
          const promptBlocks = buildAcpAudioPromptBlocks({
            audioBuffer,
            mimeType: audioMeta.mimeType,
            caption: text,
            duration: audioMeta.duration,
            echoTranscript: resolved.echoTranscript,
            language: voiceCfg.language,
          });
          return launchPromptTurn({ chatId, messageThreadId, promptBlocks });
        }
      } else {
        // Local STT path: transcribe -> optionally echo transcript immediately -> route into normal text flow
        let sttResult;
        try {
          sttResult = await transcribeVoice({
            audioBuffer,
            audioFilePath: streamedAudioPath,
            mimeType: audioMeta.mimeType,
            fileName: audioMeta.fileName,
            voiceConfig: voiceCfg,
            detectedBinary,
          });
        } catch (err) {
          await clearPrepStatus();
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Voice transcription failed:</b> <code>${escapeHtml(err?.message || err)}</code>`,
            disableNotification: true,
          }).catch(() => {});
          return { handled: false, reason: 'voice_stt_error' };
        } finally {
          cleanupStreamedAudio();
        }

        await clearPrepStatus();
        const transcript = String(sttResult?.text ?? '').trim();
        if (!transcript) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: '⚠️ <b>Voice message transcript was empty.</b> Please try speaking closer to the mic or send text.',
            disableNotification: true,
          }).catch(() => {});
          return { handled: true, reason: 'voice_empty' };
        }

        if (resolved.echoTranscript) {
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: formatVoiceTranscriptHtml({
              workspaceLabel,
              transcript,
              duration: audioMeta.duration,
              engine: sttResult?.engine || 'local STT',
            }),
            disableNotification: true,
          }).catch(() => {});
        }

        text = text ? `${transcript}\n\n${text}` : transcript;
      }
    }

    // 0b. Telegram Video / Video-Note / Animation / Video-Document ingestion (REQ-ACP-012)
    const videoMeta = !audioMeta ? extractTelegramVideo(msg) : null;
    if (videoMeta) {
      const videoCfg = getVideoConfig();
      const validation = validateTelegramVideo(videoMeta, videoCfg);
      if (!validation.ok) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `⚠️ <b>Video rejected:</b> ${escapeHtml(validation.userMessage)}`,
          disableNotification: true,
        }).catch(() => {});
        return { handled: true, reason: validation.reason };
      }

      if (activeTurns.has(topicKey) || activeMediaGroupFlushes.has(topicKey)) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: '⏳ <b>A turn is already running in this chat.</b> Wait for it to finish, answer any pending permission card, or tap /cancel.',
          disableNotification: true,
        }).catch(() => {});
        return { started: false, reason: 'busy' };
      }

      if (!tgClient.getFile || (!tgClient.downloadFileToPath && !tgClient.downloadFileBuffer)) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: '⚠️ <b>Video downloads are not available in this Telegram client instance.</b>',
          disableNotification: true,
        }).catch(() => {});
        return { handled: false, reason: 'video_download_unsupported' };
      }

      const binding = getTopicBinding(chatId, messageThreadId, stateDir);
      const workspaceLabel = binding?.projectName || path.basename(resolveInitialCwd(chatId, messageThreadId)) || 'workspace';
      let prepStatusMsgId = null;
      try {
        const sent = await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `🎬 <b>Downloading video…</b> <code>[${escapeHtml(workspaceLabel)}]</code>`,
          disableNotification: true,
        });
        prepStatusMsgId = sent?.message_id ?? null;
      } catch {
        prepStatusMsgId = null;
      }
      const clearPrepStatus = async () => {
        if (!prepStatusMsgId || typeof tgClient.deleteMessage !== 'function') return;
        const msgId = prepStatusMsgId;
        prepStatusMsgId = null;
        await tgClient.deleteMessage({ chatId, messageId: msgId }).catch(() => {});
      };

      let staged;
      if (typeof tgClient.downloadFileToPath === 'function') {
        let target = null;
        try {
          const fileMeta = await tgClient.getFile({ fileId: videoMeta.fileId });
          if (!fileMeta?.file_path) {
            throw new Error('Telegram did not return a downloadable file_path');
          }
          target = prepareVideoStagingTarget({
            mimeType: videoMeta.mimeType,
            fileName: videoMeta.fileName,
            kind: videoMeta.kind,
          });
          const dl = await tgClient.downloadFileToPath({
            filePath: fileMeta.file_path,
            destPath: target.filePath,
            maxBytes: videoCfg.maxBytes,
          });
          staged = target.finalize(dl.bytes);
        } catch (err) {
          target?.cleanup();
          await clearPrepStatus();
          if (err?.code === 'FILE_TOO_LARGE') {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html:
                `⚠️ <b>Video file is too large:</b> ${escapeHtml(err.message)}`,
              disableNotification: true,
            }).catch(() => {});
            return { handled: true, reason: 'video_too_large' };
          }
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `⚠️ <b>Could not download video from Telegram:</b> <code>${escapeHtml(err?.message || err)}</code>`,
            disableNotification: true,
          }).catch(() => {});
          return { handled: false, reason: 'video_download_error' };
        }
      } else {
        let videoBuffer;
        try {
          const fileMeta = await tgClient.getFile({ fileId: videoMeta.fileId });
          if (!fileMeta?.file_path) {
            throw new Error('Telegram did not return a downloadable file_path');
          }
          videoBuffer = await tgClient.downloadFileBuffer({ filePath: fileMeta.file_path });
        } catch (err) {
          await clearPrepStatus();
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `⚠️ <b>Could not download video from Telegram:</b> <code>${escapeHtml(err?.message || err)}</code>`,
            disableNotification: true,
          }).catch(() => {});
          return { handled: false, reason: 'video_download_error' };
        }

        if (videoBuffer.length > videoCfg.maxBytes) {
          await clearPrepStatus();
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html:
              `⚠️ <b>Video file is too large:</b> ${escapeHtml(formatBytesCompact(videoBuffer.length))} ` +
              `(max ${escapeHtml(formatBytesCompact(videoCfg.maxBytes))}).`,
            disableNotification: true,
          }).catch(() => {});
          return { handled: true, reason: 'video_too_large' };
        }

        try {
          staged = stageTelegramVideoFile({
            videoBuffer,
            mimeType: videoMeta.mimeType,
            fileName: videoMeta.fileName,
            kind: videoMeta.kind,
          });
        } catch (err) {
          await clearPrepStatus();
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed staging video file:</b> <code>${escapeHtml(err?.message || err)}</code>`,
            disableNotification: true,
          }).catch(() => {});
          return { handled: false, reason: 'video_stage_error' };
        }
      }

      await clearPrepStatus();
      const { resolved: voiceResolved } = getVoiceState(binding);
      const promptBlocks = buildVideoPromptBlocks({
        stagedPath: staged.canonicalPath,
        videoMeta,
        caption: text,
        bytes: staged.bytes,
        echoTranscript: voiceResolved.echoTranscript,
      });
      return launchPromptTurn({
        chatId,
        messageThreadId,
        promptBlocks,
        stagedMedia: [staged],
      });
    }

    // 0c. Telegram Document / PDF / Uncompressed Image / Text File ingestion (REQ-ACP-013)
    const docMeta = !audioMeta && !videoMeta ? extractTelegramDocument(msg) : null;
    if (docMeta) {
      const docCfg = getDocumentConfig();
      const validation = validateTelegramDocument(docMeta, docCfg);
      if (!validation.ok) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `⚠️ <b>Document rejected:</b> ${escapeHtml(validation.userMessage)}`,
          disableNotification: true,
        }).catch(() => {});
        return { handled: true, reason: validation.reason };
      }

      if (activeTurns.has(topicKey) || activeMediaGroupFlushes.has(topicKey)) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: '⏳ <b>A turn is already running in this chat.</b> Wait for it to finish, answer any pending permission card, or tap /cancel.',
          disableNotification: true,
        }).catch(() => {});
        return { started: false, reason: 'busy' };
      }

      if (!tgClient.getFile || (!tgClient.downloadFileToPath && !tgClient.downloadFileBuffer)) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: '⚠️ <b>Document downloads are not available in this Telegram client instance.</b>',
          disableNotification: true,
        }).catch(() => {});
        return { handled: false, reason: 'document_download_unsupported' };
      }

      const binding = getTopicBinding(chatId, messageThreadId, stateDir);
      const workspaceLabel = binding?.projectName || path.basename(resolveInitialCwd(chatId, messageThreadId)) || 'workspace';
      let prepStatusMsgId = null;
      try {
        const displayName = docMeta.fileName ? ` <code>${escapeHtml(docMeta.fileName)}</code>` : '';
        const sent = await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `📎 <b>Downloading document…</b>${displayName} <code>[${escapeHtml(workspaceLabel)}]</code>`,
          disableNotification: true,
        });
        prepStatusMsgId = sent?.message_id ?? null;
      } catch {
        prepStatusMsgId = null;
      }
      const clearPrepStatus = async () => {
        if (!prepStatusMsgId || typeof tgClient.deleteMessage !== 'function') return;
        const msgId = prepStatusMsgId;
        prepStatusMsgId = null;
        await tgClient.deleteMessage({ chatId, messageId: msgId }).catch(() => {});
      };

      let staged;
      let classification;
      if (typeof tgClient.downloadFileToPath === 'function') {
        let target = null;
        try {
          const fileMeta = await tgClient.getFile({ fileId: docMeta.fileId });
          if (!fileMeta?.file_path) {
            throw new Error('Telegram did not return a downloadable file_path');
          }
          target = prepareDocumentStagingTarget({
            mimeType: docMeta.mimeType,
            fileName: docMeta.fileName,
          });
          const dl = await tgClient.downloadFileToPath({
            filePath: fileMeta.file_path,
            destPath: target.filePath,
            maxBytes: docCfg.maxBytes,
          });
          staged = target.finalize(dl.bytes);
          classification = classifyDocumentTypeFromFile({
            filePath: staged.canonicalPath,
            mimeType: docMeta.mimeType,
            fileName: docMeta.fileName,
          });
        } catch (err) {
          target?.cleanup();
          await clearPrepStatus();
          if (err?.code === 'FILE_TOO_LARGE') {
            await tgClient.sendMessage({
              chatId,
              messageThreadId,
              html: `⚠️ <b>Document is too large:</b> ${escapeHtml(err.message)}`,
              disableNotification: true,
            }).catch(() => {});
            return { handled: true, reason: 'document_too_large' };
          }
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `⚠️ <b>Could not download document from Telegram:</b> <code>${escapeHtml(err?.message || err)}</code>`,
            disableNotification: true,
          }).catch(() => {});
          return { handled: false, reason: 'document_download_error' };
        }
      } else {
        let documentBuffer;
        try {
          const fileMeta = await tgClient.getFile({ fileId: docMeta.fileId });
          if (!fileMeta?.file_path) {
            throw new Error('Telegram did not return a downloadable file_path');
          }
          documentBuffer = await tgClient.downloadFileBuffer({ filePath: fileMeta.file_path });
        } catch (err) {
          await clearPrepStatus();
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `⚠️ <b>Could not download document from Telegram:</b> <code>${escapeHtml(err?.message || err)}</code>`,
            disableNotification: true,
          }).catch(() => {});
          return { handled: false, reason: 'document_download_error' };
        }

        if (documentBuffer.length > docCfg.maxBytes) {
          await clearPrepStatus();
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html:
              `⚠️ <b>Document is too large:</b> ${escapeHtml(formatBytesCompact(documentBuffer.length))} ` +
              `(max ${escapeHtml(formatBytesCompact(docCfg.maxBytes))}).`,
            disableNotification: true,
          }).catch(() => {});
          return { handled: true, reason: 'document_too_large' };
        }

        try {
          staged = stageTelegramDocumentFile({
            documentBuffer,
            mimeType: docMeta.mimeType,
            fileName: docMeta.fileName,
          });
        } catch (err) {
          await clearPrepStatus();
          await tgClient.sendMessage({
            chatId,
            messageThreadId,
            html: `❌ <b>Failed staging document file:</b> <code>${escapeHtml(err?.message || err)}</code>`,
            disableNotification: true,
          }).catch(() => {});
          return { handled: false, reason: 'document_stage_error' };
        }

        classification = classifyDocumentType({
          mimeType: docMeta.mimeType,
          fileName: docMeta.fileName,
          buffer: documentBuffer,
        });
      }

      await clearPrepStatus();
      const promptBlocks = buildDocumentPromptBlocks({
        stagedPath: staged.canonicalPath,
        docMeta,
        caption: text,
        bytes: staged.bytes,
        classification,
      });
      return launchPromptTurn({
        chatId,
        messageThreadId,
        promptBlocks,
        stagedMedia: [staged],
      });
    }

    // 1. Reply to a pending permission card -> approve ('yes') or reject + guide agent
    if (replyToId && text) {
      for (const perm of pendingPermissions.values()) {
        if (perm.messageId === replyToId && String(perm.chatId) === chatId) {
          const isApprove = /^(y|yes|ok|approve|allow|proceed)$/i.test(text);
          if (isApprove) {
            const allowIdx = perm.options.findIndex((o) => String(o.kind || '').includes('allow'));
            await resolvePermissionAction(perm.reqId, { optionIndex: allowIdx >= 0 ? allowIdx : 0 });
          } else {
            await resolvePermissionAction(perm.reqId, { feedback: text });
          }
          return { handled: true, kind: 'permission_reply' };
        }
      }
    }

    // 2. Built-in TgSync slash commands (only when typed directly, never triggered accidentally by voice)
    const slash = !audioMeta ? parseSlashCommand(text) : null;
    if (
      slash &&
      (slash.command === 'start' || slash.command === 'branch' || BUILTIN_COMMANDS.has(slash.command))
    ) {
      return handleCommand(slash, { chatId, messageThreadId, msg });
    }

    // 2.5. Zero-LLM armed New Folder text input (REQ-ACP-022)
    // Intercepted strictly after permission-card replies & built-in slash commands, before ask_question/ACP.
    const fileNavMkdirResult = await handleZeroLlmFileMkdir(msg, {
      chatId,
      messageThreadId,
      topicKey,
      text,
    });
    if (fileNavMkdirResult) {
      return fileNavMkdirResult;
    }

    // 3. Free-text answer to an active ask_question wizard (either direct reply or normal chat message)
    const activeQid = topicActiveQuestion.get(topicKey);
    if (activeQid && text && !slash) {
      const wizard = pendingQuestions.get(activeQid);
      if (wizard) {
        await advanceQuestionWizard(wizard, text);
        return { handled: true, kind: 'question_text_answer' };
      }
    }

    // 4. Photo prompt (with optional caption) or standard text / native Antigravity slash command prompt
    const promptBlocks = [];

    if (Array.isArray(msg.photo) && msg.photo.length > 0 && tgClient.getFile && tgClient.downloadFileBuffer) {
      try {
        const largest = msg.photo[msg.photo.length - 1];
        const fileMeta = await tgClient.getFile({ fileId: largest.file_id });
        if (fileMeta?.file_path) {
          const buf = await tgClient.downloadFileBuffer({ filePath: fileMeta.file_path });
          promptBlocks.push({
            type: 'image',
            mimeType: 'image/jpeg',
            data: buf.toString('base64'),
          });
        }
      } catch (err) {
        await tgClient.sendMessage({
          chatId,
          messageThreadId,
          html: `⚠️ <b>Could not download image from Telegram:</b> <code>${escapeHtml(err?.message || err)}</code>`,
          disableNotification: true,
        }).catch(() => {});
        if (!text) return { handled: false, reason: 'photo_error' };
      }
    }

    if (text) {
      const promptText = preTranscribedVoiceMeta
        ? buildPreTranscribedVoicePrompt(preTranscribedVoiceMeta)
        : !audioMeta
          ? rewriteInboundSlashCommand(text, commandRegistry)
          : text;
      promptBlocks.push({ type: 'text', text: promptText });
    } else if (promptBlocks.length > 0) {
      promptBlocks.push({ type: 'text', text: 'Analyze this image and help me with it.' });
    } else {
      return { handled: false, reason: 'empty' };
    }

    return launchPromptTurn({ chatId, messageThreadId, promptBlocks });
  }

  async function processTelegramUpdate(update) {
    if (update?.callback_query) {
      return handleCallbackQuery(update.callback_query);
    }
    if (update?.message) {
      return handleMessage(update.message);
    }
    return { handled: false };
  }

  async function shutdown() {
    controllerShuttingDown = true;
    for (const [groupKey, entry] of pendingMediaGroups) {
      clearMediaGroupTimers(entry);
      entry.cancelled = true;
      pendingMediaGroups.delete(groupKey);
      entry.resolveFlush({
        handled: true,
        reason: 'media_group_cancelled',
        mediaGroupId: entry.mediaGroupId,
      });
    }
    for (const flushState of activeMediaGroupFlushes.values()) {
      flushState.cancelled = true;
      flushState.cancel?.();
    }
    rejectedMediaGroups.clear();
    fileNavMediaGroupTargets.clear();
    if (warmTranscribeSlot) {
      const staleWarmId = warmTranscribeSlot.sessionId;
      warmTranscribeSlot = null;
      if (typeof acpClient.closeSession === 'function') {
        await acpClient.closeSession({ sessionId: staleWarmId }).catch(() => {});
      }
    }
    if (warmTranscribeInFlight) {
      const slot = await warmTranscribeInFlight.catch(() => null);
      if (slot?.sessionId && typeof acpClient.closeSession === 'function') {
        await acpClient.closeSession({ sessionId: slot.sessionId }).catch(() => {});
      }
    }
    for (const [reqId] of pendingPermissions) {
      await resolvePermissionAction(reqId, { cancelled: true }).catch(() => {});
    }
    for (const prep of activeVoicePrep.values()) {
      prep.cancelled = true;
      await prep.cancel().catch(() => {});
    }
    activeVoicePrep.clear();
    activeTranscribeSessions.clear();
    for (const turn of activeTurns.values()) {
      turn.cancelled = true;
      if (turn.activeSegment) {
        turn.activeSegment.sealed = true;
        if (turn.activeSegment.streamTimer) {
          clearTimeout(turn.activeSegment.streamTimer);
          turn.activeSegment.streamTimer = null;
        }
      }
      await cleanupWorkingStatus(turn).catch(() => {});
      await acpClient.cancel({ sessionId: turn.sessionId }).catch(() => {});
      if (typeof turn.cleanupStagedMedia === 'function') {
        turn.cleanupStagedMedia();
      }
    }
    for (const entry of pendingForkById.values()) {
      entry.cancelled = true;
    }
    pendingForks.clear();
    pendingForkById.clear();
    activeTurns.clear();
    await acpClient.close();
  }

  return {
    processTelegramUpdate,
    handleMessage,
    handleCallbackQuery,
    handleSessionUpdate,
    handlePermissionRequest,
    ensureSession,
    prewarmTranscribeSession,
    syncTelegramCommands,
    getCommandRegistry: () => commandRegistry,
    shutdown,
    _internal: {
      activeTurns,
      pendingForks,
      pendingMediaGroups,
      activeMediaGroupFlushes,
      activeVoicePrep,
      activeTranscribeSessions,
      internalTranscribeSessionIds,
      pendingPermissions,
      sessionEditGrants,
      sessionZoneAGrants,
      pendingQuestions,
      topicActiveQuestion,
      seenAskIdsBySession,
      liveSessions,
      sessionToTopic,
    },
  };
}

export async function runAcpDaemon(
  config,
  {
    tgClient: providedTgClient = null,
    acpClient: providedAcpClient = null,
    limitsProvider: providedLimitsProvider = null,
    signal = null,
  } = {}
) {
  if (!config.botToken) {
    throw new Error('TELEGRAM_BOT_TOKEN is missing. Run `npm run setup` first.');
  }

  const tgClient = providedTgClient ?? createTelegramClientFromConfig(config);
  const acpClient =
    providedAcpClient ??
    new AcpClient({
      agyBin: config.acp?.agyBin || 'agy',
      sandbox: Boolean(config.acp?.sandbox),
      clientInfo: { name: 'tgsync', version: config.version || APP_VERSION },
    });

  const stateDir = config.stateDir;
  ensureStateDirs(stateDir);

  const lockFile = path.join(stateDir, 'poller.lock');
  const offsetFile = path.join(stateDir, 'offset.json');
  const pidFile = path.join(stateDir, 'daemon.pid');

  // Pre-warm ACP server so startup errors surface immediately
  const initInfo = await acpClient.ensureReady();
  const serverVersion = initInfo?.agentInfo?.version || acpClient.serverInfo?.version || '';
  console.error(
    `[tgsync] Connected to Antigravity ACP Server${serverVersion ? ` v${serverVersion}` : ''} ` +
    `(mode=${config.acp?.defaultMode || 'default'}, verbosity=${config.acp?.verbosity || 'compact'})`
  );

  // Reboot-safe readiness wait when connected to a loopback Local Telegram Bot API Server (REQ-ACP-017)
  if (
    !providedTgClient &&
    config.telegram?.isCustomApiBase &&
    config.telegram?.isLoopback &&
    (config.telegram?.readyWaitMs ?? 15_000) > 0
  ) {
    const waitRes = await waitForLocalBotApiReady({
      apiBase: config.telegram.apiBase,
      timeoutMs: config.telegram.readyWaitMs,
    });
    if (waitRes.ready && waitRes.attempts > 1) {
      console.error(
        `[tgsync] Local Bot API Server (${config.telegram.apiBase}) became ready after ${waitRes.elapsedMs}ms.`
      );
    } else if (!waitRes.ready) {
      console.error(
        `[tgsync] Local Bot API Server (${config.telegram.apiBase}) not ready after ${waitRes.elapsedMs}ms (${waitRes.error || 'timeout'}) — continuing with poll retries.`
      );
    }
  }

  // Automatic fail-closed pruning of stale cached media in Local Bot API Server storage (REQ-ACP-017)
  let cachePruneTimer = null;
  const runCachePrune = () => {
    try {
      const res = pruneLocalBotApiCache({
        localFileRoots: config.telegram?.localFileRoots ?? [],
        maxAgeHours: config.telegram?.cacheMaxAgeHours ?? 24,
      });
      if (res.deleted > 0) {
        console.error(
          `[tgsync] Pruned ${res.deleted} stale Local Bot API media file(s) (freed ${formatBytesCompact(res.freedBytes)}).`
        );
      }
    } catch (err) {
      console.error('[tgsync] Local Bot API cache prune error:', err?.message || err);
    }
  };
  if (
    config.telegram?.localMode &&
    config.telegram?.cachePruneEnabled &&
    Array.isArray(config.telegram?.localFileRoots) &&
    config.telegram.localFileRoots.length > 0 &&
    (config.telegram?.cacheMaxAgeHours ?? 24) > 0
  ) {
    runCachePrune();
    cachePruneTimer = setInterval(runCachePrune, DEFAULT_LOCAL_CACHE_PRUNE_INTERVAL_MS);
    cachePruneTimer.unref?.();
  }

  writeDaemonPid(
    {
      pid: process.pid,
      engine: 'acp',
      lsAddress: serverVersion ? `agy-acp:${serverVersion}` : 'agy-acp',
      model: config.acp?.defaultModel || 'default',
    },
    pidFile
  );

  const controller = createAcpTelegramController({
    config,
    tgClient,
    acpClient,
    limitsProvider: providedLimitsProvider,
  });

  // Register Telegram slash-command autocomplete menu (built-ins + cached/discovered ACP commands, REQ-ACP-020)
  await controller.syncTelegramCommands({ force: true }).catch((err) => {
    console.error('[tgsync] Could not register Telegram bot commands:', err?.message || err);
  });

  // REQ-ACP-030: Pre-warm 1 clean ephemeral STT session in background on daemon startup
  if (
    config.voice?.enabled !== false &&
    config.voice?.acpPreTranscribe !== false &&
    config.voice?.warmSttPool !== false
  ) {
    controller.prewarmTranscribeSession().catch(() => {});
  }

  // Lightweight runtime watchdog for tgsync-caller.service state transitions (REQ-OPS-001)
  let serviceWatchdog = null;
  if (config.serviceWatchdog?.enabled !== false && process.platform === 'linux') {
    serviceWatchdog = createServiceWatchdog({
      config,
      tgClient,
    });
    serviceWatchdog.start();
  }

  let stopping = Boolean(signal?.aborted);
  const onStop = () => {
    stopping = true;
  };
  if (signal) signal.addEventListener('abort', onStop, { once: true });
  process.once('SIGINT', onStop);
  process.once('SIGTERM', onStop);

  let holdsLock = false;
  let primedOffset = false;
  let printedLockNotice = false;

  try {
    while (!stopping) {
      if (!holdsLock) {
        holdsLock = tryAcquirePollerLock(lockFile);
      } else {
        holdsLock = refreshPollerLock(lockFile);
      }

      if (!holdsLock) {
        if (!printedLockNotice) {
          console.error('[tgsync] Waiting for poller.lock (another TgSync instance may be running)...');
          printedLockNotice = true;
        }
        await sleep(300);
        continue;
      }
      printedLockNotice = false;

      if (!primedOffset && readOffset(offsetFile) === null) {
        try {
          const initial = await tgClient.getUpdates({ offset: -1, timeoutSeconds: 0 });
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
          timeoutSeconds: config.acp?.pollTimeoutSeconds ?? 10,
          allowedUpdates: ['callback_query', 'message', 'my_chat_member'],
        });

        if (Array.isArray(updates) && updates.length > 0) {
          saveOffset(offsetFile, updates[updates.length - 1].update_id + 1);
          for (const update of updates) {
            if (stopping) break;
            await controller.processTelegramUpdate(update).catch((err) => {
              console.error('[tgsync] Update handling error:', err?.message || err);
            });
          }
        }
      } catch (err) {
        const isConflict =
          err?.statusCode === 409 ||
          err?.errorCode === 409 ||
          /Conflict:/i.test(String(err?.message ?? ''));
        if (isConflict) {
          console.error('[tgsync] Telegram 409 Conflict — yielding lock briefly...');
          releasePollerLock(lockFile);
          holdsLock = false;
          await sleep(2000);
        } else {
          console.error('[tgsync] Telegram poll error:', err?.message || err);
          await sleep(1000);
        }
      }
    }
  } finally {
    if (cachePruneTimer) clearInterval(cachePruneTimer);
    if (serviceWatchdog) serviceWatchdog.stop();
    process.removeListener('SIGINT', onStop);
    process.removeListener('SIGTERM', onStop);
    if (signal) signal.removeEventListener('abort', onStop);
    await controller.shutdown().catch(() => {});
    if (holdsLock) releasePollerLock(lockFile);
    removeDaemonPid(process.pid, pidFile);
  }
}

export { BOT_COMMANDS };
