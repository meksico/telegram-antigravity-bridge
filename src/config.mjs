import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_BLOCKED_DOCUMENT_EXTENSIONS,
  DEFAULT_DOCUMENT_MAX_BYTES,
  normalizeExtensionList,
} from './document.mjs';
import {
  DEFAULT_MD_FILE_MIN_CHARS,
  DEFAULT_MD_FILE_MIN_HEADINGS,
  DEFAULT_MD_FILE_MODE,
  DEFAULT_MD_FILE_TABLES_AS_FILE,
  normalizeMarkdownFileMode,
} from './markdown.mjs';
import {
  DEFAULT_MEDIA_GROUP_DEBOUNCE_MS,
  DEFAULT_MEDIA_GROUP_MAX_ITEMS,
  DEFAULT_MEDIA_GROUP_MAX_WAIT_MS,
} from './media-group.mjs';
import {
  DEFAULT_OUTBOUND_MAX_BYTES,
  DEFAULT_OUTBOUND_MAX_FILES_PER_TURN,
  OUTBOUND_MAX_FILES_CEILING,
} from './outbound.mjs';
import {
  DEFAULT_REMIND_TIMEOUT_MS,
  DEFAULT_REMIND_TIMEZONE,
  VALID_REMIND_LANGS,
} from './remind.mjs';
import {
  DEFAULT_MACHINE_LOCAL_FILE,
  DEFAULT_REGISTRY_DIR,
  VALID_REGISTRY_SYNC_MODES,
} from './registry.mjs';
import {
  DEFAULT_CLOUD_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_CLOUD_UPLOAD_TIMEOUT_MS,
  DEFAULT_LOCAL_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_LOCAL_UPLOAD_TIMEOUT_MS,
  DEFAULT_TELEGRAM_API_BASE,
  TELEGRAM_CLOUD_MAX_DOWNLOAD_BYTES,
  TELEGRAM_CLOUD_MAX_UPLOAD_BYTES,
  TELEGRAM_LOCAL_DEFAULT_DOWNLOAD_BYTES,
  TELEGRAM_LOCAL_DEFAULT_VOICE_BYTES,
  TELEGRAM_LOCAL_MAX_DOWNLOAD_BYTES,
  TELEGRAM_LOCAL_MAX_UPLOAD_BYTES,
  validateTelegramApiBase,
} from './telegram.mjs';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(SRC_DIR, '..');
export const APP_VERSION = '2.30.0';
export const STATE_DIR = path.join(ROOT_DIR, '.state');
export const PENDING_DIR = path.join(STATE_DIR, 'pending');
export const RESPONSES_DIR = path.join(STATE_DIR, 'responses');
export const CURSORS_DIR = path.join(STATE_DIR, 'cursors');
export const TOPICS_FILE = path.join(STATE_DIR, 'topics.json');
export const TOPICS_LOCK_FILE = path.join(STATE_DIR, 'topics.lock');
export const RUNTIME_FILE = path.join(STATE_DIR, 'runtime.json');
export const ACP_SESSIONS_FILE = path.join(STATE_DIR, 'acp_sessions.json');
export const ACP_COMMANDS_FILE = path.join(STATE_DIR, 'acp_commands.json');
export const FILE_NAV_STATE_FILE = path.join(STATE_DIR, 'file_nav.json');
export const FILE_NAV_STAGING_DIR = path.join(STATE_DIR, 'file_nav_staging');
export const DAEMON_PID_FILE = path.join(STATE_DIR, 'daemon.pid');
export const GRANTS_FILE = path.join(STATE_DIR, 'grants.json');
export const OFFSET_FILE = path.join(STATE_DIR, 'offset.json');
export const POLLER_LOCK_FILE = path.join(STATE_DIR, 'poller.lock');
export const ENV_FILE = path.join(ROOT_DIR, '.env');
export const DEFAULT_CONFIG_FILE = path.join(ROOT_DIR, 'config.default.json');
export const LOCAL_CONFIG_FILE = path.join(ROOT_DIR, 'config.local.json');
export const GLOBAL_HOOKS_FILE = path.join(os.homedir(), '.gemini', 'config', 'hooks.json');

export function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8');
  const env = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    env[key] = val;
  }
  return env;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function ensureStateDirs(stateDir = STATE_DIR) {
  fs.mkdirSync(path.join(stateDir, 'pending'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(stateDir, 'responses'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(stateDir, 'cursors'), { recursive: true, mode: 0o700 });
}

const VALID_TOOL_UPDATE_MODES = new Set(['summary', 'all', 'errors_only', 'off']);
const VALID_ROUTING_MODES = new Set(['auto_topics', 'single']);
const VALID_BACKFILL_MODES = new Set(['latest_turn', 'none', 'full']);
const VALID_ACP_MODES = new Set(['default', 'accept-edits', 'auto', 'plan']);
const VALID_ACP_AUTONOMY_POLICIES = new Set(['prompt', 'three-zone']);
const VALID_ACP_EDIT_SCOPES = new Set(['workspace', 'projects-root']);
const VALID_ACP_VERBOSITY = new Set(['compact', 'quiet', 'verbose']);
const VALID_DAEMON_ENGINES = new Set(['acp', 'legacy']);
const VALID_VOICE_PROVIDERS = new Set(['auto', 'acp', 'stt', 'whisper']);
const VALID_COMPRESSED_PHOTO_UPLOAD_POLICIES = new Set(['confirm', 'reject', 'allow']);

export function loadConfig(overrides = {}) {
  const fileEnv = parseEnvFile(overrides.envFile ?? ENV_FILE);
  const getEnv = (key) => overrides.env?.[key] ?? process.env[key] ?? fileEnv[key] ?? '';

  const defaultCfg = readJsonSafe(DEFAULT_CONFIG_FILE, {});
  const localCfg = readJsonSafe(overrides.localConfigFile ?? LOCAL_CONFIG_FILE, {});

  const triggers = {
    ...(defaultCfg.triggers ?? {}),
    ...(localCfg.triggers ?? {}),
    ...(overrides.triggers ?? {}),
  };

  const stream = {
    enabled: true,
    backfillOnAttach: 'latest_turn',
    sessionStart: true,
    userMessages: true,
    agentMessages: true,
    agentQuestions: true,
    includeThinking: false,
    toolUpdates: 'summary',
    stopErrors: true,
    disableNotificationForTools: true,
    ...(defaultCfg.stream ?? {}),
    ...(localCfg.stream ?? {}),
    ...(overrides.stream ?? {}),
  };

  const backfillMode = String(stream.backfillOnAttach ?? 'latest_turn').trim().toLowerCase();
  stream.backfillOnAttach = VALID_BACKFILL_MODES.has(backfillMode) ? backfillMode : 'latest_turn';

  const envStreamEnabled = getEnv('TGSYNC_STREAM_ENABLED').trim().toLowerCase();
  if (envStreamEnabled === 'false' || envStreamEnabled === '0') {
    stream.enabled = false;
  } else if (envStreamEnabled === 'true' || envStreamEnabled === '1') {
    stream.enabled = true;
  }

  const envToolUpdates = getEnv('TGSYNC_STREAM_TOOL_UPDATES').trim().toLowerCase();
  if (VALID_TOOL_UPDATE_MODES.has(envToolUpdates)) {
    stream.toolUpdates = envToolUpdates;
  } else if (!VALID_TOOL_UPDATE_MODES.has(String(stream.toolUpdates).toLowerCase())) {
    stream.toolUpdates = 'summary';
  } else {
    stream.toolUpdates = String(stream.toolUpdates).toLowerCase();
  }

  const botToken = getEnv('TELEGRAM_BOT_TOKEN').trim();
  const chatId = getEnv('TELEGRAM_CHAT_ID').trim();
  const allowedUserIdsRaw = getEnv('TELEGRAM_ALLOWED_USER_IDS').trim();
  const allowedUserIds = allowedUserIdsRaw
    ? allowedUserIdsRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  const rawTelegramCfg = {
    apiBase: DEFAULT_TELEGRAM_API_BASE,
    localMode: false,
    localFileRoots: [],
    ...(defaultCfg.telegram ?? {}),
    ...(localCfg.telegram ?? {}),
    ...(overrides.telegram ?? {}),
  };

  const envApiBase = getEnv('TELEGRAM_API_BASE').trim();
  const rawApiBase = envApiBase || String(rawTelegramCfg.apiBase ?? DEFAULT_TELEGRAM_API_BASE).trim();
  const apiBaseValidation = validateTelegramApiBase(rawApiBase);
  if (!apiBaseValidation.ok) {
    const err = new Error(apiBaseValidation.message);
    err.code = apiBaseValidation.reason;
    throw err;
  }

  const isCustomApiBase = apiBaseValidation.isCustomApiBase;
  const envLocalMode = getEnv('TELEGRAM_API_LOCAL_MODE').trim().toLowerCase();
  let localMode = rawTelegramCfg.localMode === true;
  if (envLocalMode === 'true' || envLocalMode === '1') localMode = true;
  else if (envLocalMode === 'false' || envLocalMode === '0') localMode = false;
  if (!isCustomApiBase) localMode = false;

  const envLocalRoots = getEnv('TELEGRAM_API_LOCAL_FILE_ROOTS').trim();
  const localFileRoots = envLocalRoots
    ? envLocalRoots.split(',').map((s) => s.trim()).filter(Boolean)
    : Array.isArray(rawTelegramCfg.localFileRoots)
      ? rawTelegramCfg.localFileRoots.map((s) => String(s ?? '').trim()).filter(Boolean)
      : [];

  const hasExplicitDownloadTimeout =
    Boolean(getEnv('TGSYNC_DOWNLOAD_TIMEOUT_MS').trim()) ||
    overrides.telegram?.downloadTimeoutMs != null ||
    localCfg.telegram?.downloadTimeoutMs != null;
  const defaultDownloadTimeoutMs = isCustomApiBase
    ? DEFAULT_LOCAL_DOWNLOAD_TIMEOUT_MS
    : DEFAULT_CLOUD_DOWNLOAD_TIMEOUT_MS;
  const parsedDownloadTimeout = Number.parseInt(
    getEnv('TGSYNC_DOWNLOAD_TIMEOUT_MS') ||
      String(hasExplicitDownloadTimeout ? rawTelegramCfg.downloadTimeoutMs : defaultDownloadTimeoutMs),
    10
  );
  const downloadTimeoutMs =
    Number.isInteger(parsedDownloadTimeout) && parsedDownloadTimeout >= 1000
      ? Math.min(3_600_000, parsedDownloadTimeout)
      : defaultDownloadTimeoutMs;

  const hasExplicitUploadTimeout =
    Boolean(getEnv('TGSYNC_UPLOAD_TIMEOUT_MS').trim()) ||
    overrides.telegram?.uploadTimeoutMs != null ||
    localCfg.telegram?.uploadTimeoutMs != null;
  const defaultUploadTimeoutMs = isCustomApiBase
    ? DEFAULT_LOCAL_UPLOAD_TIMEOUT_MS
    : DEFAULT_CLOUD_UPLOAD_TIMEOUT_MS;
  const parsedUploadTimeout = Number.parseInt(
    getEnv('TGSYNC_UPLOAD_TIMEOUT_MS') ||
      String(hasExplicitUploadTimeout ? rawTelegramCfg.uploadTimeoutMs : defaultUploadTimeoutMs),
    10
  );
  const uploadTimeoutMs =
    Number.isInteger(parsedUploadTimeout) && parsedUploadTimeout >= 1000
      ? Math.min(3_600_000, parsedUploadTimeout)
      : defaultUploadTimeoutMs;

  const parsedReadyWait = Number.parseInt(
    getEnv('TGSYNC_LOCAL_API_WAIT_MS') || String(rawTelegramCfg.readyWaitMs ?? 15_000),
    10
  );
  const readyWaitMs =
    Number.isInteger(parsedReadyWait) && parsedReadyWait >= 0
      ? Math.min(120_000, parsedReadyWait)
      : 15_000;

  const envCachePrune = getEnv('TELEGRAM_API_CACHE_PRUNE_ENABLED').trim().toLowerCase();
  let cachePruneEnabled = rawTelegramCfg.cachePruneEnabled !== false;
  if (envCachePrune === 'false' || envCachePrune === '0') cachePruneEnabled = false;
  else if (envCachePrune === 'true' || envCachePrune === '1') cachePruneEnabled = true;
  if (!localMode || localFileRoots.length === 0) {
    cachePruneEnabled = false;
  }

  const parsedCacheMaxAgeHours = Number(
    getEnv('TELEGRAM_API_CACHE_MAX_AGE_HOURS') || String(rawTelegramCfg.cacheMaxAgeHours ?? 24)
  );
  const cacheMaxAgeHours =
    Number.isFinite(parsedCacheMaxAgeHours) && parsedCacheMaxAgeHours >= 0
      ? Math.min(8760, parsedCacheMaxAgeHours)
      : 24;

  const maxDownloadCeiling = isCustomApiBase
    ? TELEGRAM_LOCAL_MAX_DOWNLOAD_BYTES
    : TELEGRAM_CLOUD_MAX_DOWNLOAD_BYTES;
  const maxUploadCeiling = isCustomApiBase
    ? TELEGRAM_LOCAL_MAX_UPLOAD_BYTES
    : TELEGRAM_CLOUD_MAX_UPLOAD_BYTES;

  const telegram = {
    apiBase: apiBaseValidation.apiBase,
    isCloud: apiBaseValidation.isCloud,
    isCustomApiBase,
    isLoopback: apiBaseValidation.isLoopback,
    localMode,
    localFileRoots,
    downloadTimeoutMs,
    uploadTimeoutMs,
    readyWaitMs,
    cachePruneEnabled,
    cacheMaxAgeHours,
    maxDownloadBytes: maxDownloadCeiling,
    maxUploadBytes: maxUploadCeiling,
  };

  const envTimeout = Number.parseInt(getEnv('TGSYNC_TIMEOUT_SECONDS'), 10);
  const timeoutSeconds = Number.isFinite(envTimeout) && envTimeout > 0
    ? envTimeout
    : (localCfg.timeoutSeconds ?? defaultCfg.timeoutSeconds ?? 280);

  const hookTimeoutSeconds = Math.max(
    timeoutSeconds + 20,
    localCfg.hookTimeoutSeconds ?? defaultCfg.hookTimeoutSeconds ?? 300
  );

  const onTimeoutRaw = (getEnv('TGSYNC_ON_TIMEOUT') || localCfg.onTimeout || defaultCfg.onTimeout || 'ide').toLowerCase();
  const onTimeout = onTimeoutRaw === 'deny' ? 'deny' : 'ide';

  const routing = {
    mode: 'auto_topics',
    defaultThreadId: null,
    topicNamePrefix: '',
    ...(defaultCfg.routing ?? {}),
    ...(localCfg.routing ?? {}),
    ...(overrides.routing ?? {}),
    projects: {
      ...(defaultCfg.routing?.projects ?? {}),
      ...(localCfg.routing?.projects ?? {}),
      ...(overrides.routing?.projects ?? {}),
    },
  };

  const envRoutingMode = getEnv('TGSYNC_ROUTING_MODE').trim().toLowerCase();
  if (VALID_ROUTING_MODES.has(envRoutingMode)) {
    routing.mode = envRoutingMode;
  } else if (!VALID_ROUTING_MODES.has(String(routing.mode).toLowerCase())) {
    routing.mode = 'auto_topics';
  } else {
    routing.mode = String(routing.mode).toLowerCase();
  }

  const envDefaultThreadId = Number.parseInt(getEnv('TGSYNC_DEFAULT_THREAD_ID'), 10);
  if (Number.isInteger(envDefaultThreadId) && envDefaultThreadId > 0) {
    routing.defaultThreadId = envDefaultThreadId;
  } else if (routing.defaultThreadId != null) {
    const parsedThreadId = Number.parseInt(String(routing.defaultThreadId), 10);
    routing.defaultThreadId = Number.isInteger(parsedThreadId) && parsedThreadId > 0 ? parsedThreadId : null;
  }

  const registry = {
    enabled: true,
    dir: DEFAULT_REGISTRY_DIR,
    machineLocalFile: DEFAULT_MACHINE_LOCAL_FILE,
    transportId: '',
    syncMode: '',
    syncRemote: '',
    syncBranch: '',
    ...(defaultCfg.registry ?? {}),
    ...(localCfg.registry ?? {}),
    ...(overrides.registry ?? {}),
  };
  const envRegEnabled = getEnv('TGSYNC_REGISTRY_ENABLED').trim().toLowerCase();
  if (envRegEnabled === 'true' || envRegEnabled === '1') registry.enabled = true;
  else if (envRegEnabled === 'false' || envRegEnabled === '0') registry.enabled = false;
  else registry.enabled = registry.enabled !== false;

  const envRegDir = (getEnv('TGSYNC_REGISTRY_DIR') || getEnv('AGENTIC_REGISTRY_DIR')).trim();
  if (envRegDir) registry.dir = envRegDir;
  if (!registry.dir) registry.dir = DEFAULT_REGISTRY_DIR;

  const envMachineLocal = getEnv('TGSYNC_MACHINE_LOCAL_FILE').trim();
  if (envMachineLocal) registry.machineLocalFile = envMachineLocal;
  if (!registry.machineLocalFile) registry.machineLocalFile = DEFAULT_MACHINE_LOCAL_FILE;

  const envTransportId = getEnv('TGSYNC_REGISTRY_TRANSPORT_ID').trim();
  if (envTransportId) registry.transportId = envTransportId;

  const envSyncMode = getEnv('TGSYNC_REGISTRY_SYNC_MODE').trim().toLowerCase();
  if (VALID_REGISTRY_SYNC_MODES.has(envSyncMode)) {
    registry.syncMode = envSyncMode;
  } else {
    const curMode = String(registry.syncMode ?? '').trim().toLowerCase();
    registry.syncMode = VALID_REGISTRY_SYNC_MODES.has(curMode) ? curMode : '';
  }

  const envSyncRemote = getEnv('TGSYNC_REGISTRY_SYNC_REMOTE').trim();
  if (envSyncRemote) registry.syncRemote = envSyncRemote;

  const envSyncBranch = getEnv('TGSYNC_REGISTRY_SYNC_BRANCH').trim();
  if (envSyncBranch) registry.syncBranch = envSyncBranch;

  const daemon = {
    engine: 'acp',
    defaultModel: 'flash',
    pollTimeoutSeconds: 4,
    ...(defaultCfg.daemon ?? {}),
    ...(localCfg.daemon ?? {}),
    ...(overrides.daemon ?? {}),
  };
  const envDaemonEngine = getEnv('TGSYNC_DAEMON_ENGINE').trim().toLowerCase();
  if (VALID_DAEMON_ENGINES.has(envDaemonEngine)) {
    daemon.engine = envDaemonEngine;
  } else if (!VALID_DAEMON_ENGINES.has(String(daemon.engine ?? 'acp').toLowerCase())) {
    daemon.engine = 'acp';
  } else {
    daemon.engine = String(daemon.engine).toLowerCase();
  }
  const envDaemonModel = getEnv('TGSYNC_DAEMON_MODEL').trim();
  if (envDaemonModel) {
    daemon.defaultModel = envDaemonModel;
  }
  const parsedPoll = Number.parseInt(String(daemon.pollTimeoutSeconds ?? 4), 10);
  daemon.pollTimeoutSeconds = Number.isInteger(parsedPoll)
    ? Math.min(25, Math.max(1, parsedPoll))
    : 4;

  const acp = {
    enabled: true,
    agyBin: 'agy',
    defaultMode: 'default',
    autonomyPolicy: 'prompt',
    editScope: 'workspace',
    defaultModel: '',
    defaultThoughtLevel: '',
    verbosity: 'compact',
    sandbox: false,
    projectsRoot: path.dirname(ROOT_DIR),
    defaultWorkspace: ROOT_DIR,
    statusThrottleMs: 1800,
    streamEnabled: true,
    streamNativeDraft: true,
    streamThrottleMs: 400,
    streamMinChars: 1,
    mediaGroupDebounceMs: DEFAULT_MEDIA_GROUP_DEBOUNCE_MS,
    mediaGroupMaxWaitMs: DEFAULT_MEDIA_GROUP_MAX_WAIT_MS,
    mediaGroupMaxItems: DEFAULT_MEDIA_GROUP_MAX_ITEMS,
    pollTimeoutSeconds: 10,
    ...(defaultCfg.acp ?? {}),
    ...(localCfg.acp ?? {}),
    ...(overrides.acp ?? {}),
  };
  const envAgyBin = getEnv('TGSYNC_AGY_BIN').trim();
  if (envAgyBin) acp.agyBin = envAgyBin;

  const envAcpMode = getEnv('TGSYNC_ACP_MODE').trim().toLowerCase();
  if (VALID_ACP_MODES.has(envAcpMode)) {
    acp.defaultMode = envAcpMode;
  } else if (!VALID_ACP_MODES.has(String(acp.defaultMode ?? 'default').toLowerCase())) {
    acp.defaultMode = 'default';
  } else {
    acp.defaultMode = String(acp.defaultMode).toLowerCase();
  }

  const envAcpAutonomy = getEnv('TGSYNC_ACP_AUTONOMY_POLICY').trim().toLowerCase();
  if (VALID_ACP_AUTONOMY_POLICIES.has(envAcpAutonomy)) {
    acp.autonomyPolicy = envAcpAutonomy;
  } else if (!VALID_ACP_AUTONOMY_POLICIES.has(String(acp.autonomyPolicy ?? 'prompt').toLowerCase())) {
    acp.autonomyPolicy = 'prompt';
  } else {
    acp.autonomyPolicy = String(acp.autonomyPolicy).toLowerCase();
  }

  const envAcpEditScope = getEnv('TGSYNC_ACP_EDIT_SCOPE').trim().toLowerCase();
  if (VALID_ACP_EDIT_SCOPES.has(envAcpEditScope)) {
    acp.editScope = envAcpEditScope;
  } else if (!VALID_ACP_EDIT_SCOPES.has(String(acp.editScope ?? 'workspace').toLowerCase())) {
    acp.editScope = 'workspace';
  } else {
    acp.editScope = String(acp.editScope).toLowerCase();
  }

  const envAcpVerbosity = getEnv('TGSYNC_ACP_VERBOSITY').trim().toLowerCase();
  if (VALID_ACP_VERBOSITY.has(envAcpVerbosity)) {
    acp.verbosity = envAcpVerbosity;
  } else if (!VALID_ACP_VERBOSITY.has(String(acp.verbosity ?? 'compact').toLowerCase())) {
    acp.verbosity = 'compact';
  } else {
    acp.verbosity = String(acp.verbosity).toLowerCase();
  }

  const envAcpModel = getEnv('TGSYNC_ACP_MODEL').trim();
  if (envAcpModel) acp.defaultModel = envAcpModel;
  const envAcpThought = getEnv('TGSYNC_ACP_THOUGHT_LEVEL').trim().toLowerCase();
  if (envAcpThought) acp.defaultThoughtLevel = envAcpThought;
  const envProjectsRoot = getEnv('TGSYNC_PROJECTS_ROOT').trim();
  if (envProjectsRoot) acp.projectsRoot = envProjectsRoot;
  if (!acp.projectsRoot) acp.projectsRoot = path.dirname(ROOT_DIR);
  const envDefaultWs = getEnv('TGSYNC_DEFAULT_WORKSPACE').trim();
  if (envDefaultWs) acp.defaultWorkspace = envDefaultWs;
  if (!acp.defaultWorkspace) acp.defaultWorkspace = ROOT_DIR;
  const envAcpSandbox = getEnv('TGSYNC_ACP_SANDBOX').trim().toLowerCase();
  if (envAcpSandbox === 'true' || envAcpSandbox === '1') acp.sandbox = true;
  else if (envAcpSandbox === 'false' || envAcpSandbox === '0') acp.sandbox = false;

  const parsedAcpPoll = Number.parseInt(String(acp.pollTimeoutSeconds ?? 10), 10);
  acp.pollTimeoutSeconds = Number.isInteger(parsedAcpPoll)
    ? Math.min(25, Math.max(1, parsedAcpPoll))
    : 10;
  const parsedThrottle = Number.parseInt(String(acp.statusThrottleMs ?? 1800), 10);
  acp.statusThrottleMs = Number.isInteger(parsedThrottle)
    ? Math.min(10_000, Math.max(250, parsedThrottle))
    : 1800;

  const envAcpStreamEnabled = getEnv('TGSYNC_ACP_STREAM_ENABLED').trim().toLowerCase();
  if (envAcpStreamEnabled === 'false' || envAcpStreamEnabled === '0') acp.streamEnabled = false;
  else if (envAcpStreamEnabled === 'true' || envAcpStreamEnabled === '1') acp.streamEnabled = true;
  else acp.streamEnabled = acp.streamEnabled !== false;

  const envAcpStreamNativeDraft = getEnv('TGSYNC_ACP_STREAM_NATIVE_DRAFT').trim().toLowerCase();
  if (envAcpStreamNativeDraft === 'false' || envAcpStreamNativeDraft === '0') acp.streamNativeDraft = false;
  else if (envAcpStreamNativeDraft === 'true' || envAcpStreamNativeDraft === '1') acp.streamNativeDraft = true;
  else acp.streamNativeDraft = acp.streamNativeDraft !== false;

  const parsedStreamThrottle = Number.parseInt(
    getEnv('TGSYNC_ACP_STREAM_THROTTLE_MS') || String(acp.streamThrottleMs ?? 400),
    10
  );
  acp.streamThrottleMs = Number.isInteger(parsedStreamThrottle)
    ? Math.min(10_000, Math.max(200, parsedStreamThrottle))
    : 400;

  const parsedStreamMinChars = Number.parseInt(
    getEnv('TGSYNC_ACP_STREAM_MIN_CHARS') || String(acp.streamMinChars ?? 1),
    10
  );
  acp.streamMinChars = Number.isInteger(parsedStreamMinChars)
    ? Math.min(500, Math.max(1, parsedStreamMinChars))
    : 1;

  const parsedMediaGroupDebounce = Number.parseInt(
    getEnv('TGSYNC_ACP_MEDIA_GROUP_DEBOUNCE_MS') ||
      String(acp.mediaGroupDebounceMs ?? DEFAULT_MEDIA_GROUP_DEBOUNCE_MS),
    10
  );
  acp.mediaGroupDebounceMs = Number.isInteger(parsedMediaGroupDebounce)
    ? Math.min(5000, Math.max(20, parsedMediaGroupDebounce))
    : DEFAULT_MEDIA_GROUP_DEBOUNCE_MS;

  const parsedMediaGroupMaxWait = Number.parseInt(
    getEnv('TGSYNC_ACP_MEDIA_GROUP_MAX_WAIT_MS') ||
      String(acp.mediaGroupMaxWaitMs ?? DEFAULT_MEDIA_GROUP_MAX_WAIT_MS),
    10
  );
  acp.mediaGroupMaxWaitMs = Number.isInteger(parsedMediaGroupMaxWait)
    ? Math.min(15_000, Math.max(Math.max(acp.mediaGroupDebounceMs, 200), parsedMediaGroupMaxWait))
    : Math.max(acp.mediaGroupDebounceMs, DEFAULT_MEDIA_GROUP_MAX_WAIT_MS);

  const parsedMediaGroupMaxItems = Number.parseInt(
    getEnv('TGSYNC_ACP_MEDIA_GROUP_MAX_ITEMS') ||
      String(acp.mediaGroupMaxItems ?? DEFAULT_MEDIA_GROUP_MAX_ITEMS),
    10
  );
  acp.mediaGroupMaxItems = Number.isInteger(parsedMediaGroupMaxItems)
    ? Math.min(20, Math.max(2, parsedMediaGroupMaxItems))
    : DEFAULT_MEDIA_GROUP_MAX_ITEMS;

  const voice = {
    enabled: true,
    provider: 'auto',
    echoTranscript: true,
    acpPreTranscribe: true,
    parallelPreTranscribe: true,
    warmSttPool: true,
    transcribeModel: '',
    transcribeTimeoutSeconds: 45,
    language: '',
    maxBytes: 20 * 1024 * 1024,
    maxDurationSeconds: 600,
    sttCommand: '',
    sttTimeoutSeconds: 120,
    ...(defaultCfg.voice ?? {}),
    ...(localCfg.voice ?? {}),
    ...(overrides.voice ?? {}),
  };

  const envVoiceEnabled = getEnv('TGSYNC_VOICE_ENABLED').trim().toLowerCase();
  if (envVoiceEnabled === 'false' || envVoiceEnabled === '0') voice.enabled = false;
  else if (envVoiceEnabled === 'true' || envVoiceEnabled === '1') voice.enabled = true;
  else voice.enabled = voice.enabled !== false;

  const envVoiceProvider = getEnv('TGSYNC_VOICE_PROVIDER').trim().toLowerCase();
  const rawVoiceProvider = envVoiceProvider || String(voice.provider ?? 'auto').trim().toLowerCase();
  if (VALID_VOICE_PROVIDERS.has(rawVoiceProvider)) {
    voice.provider = rawVoiceProvider === 'whisper' ? 'stt' : rawVoiceProvider;
  } else {
    voice.provider = 'auto';
  }

  const envVoiceEcho = getEnv('TGSYNC_VOICE_ECHO_TRANSCRIPT').trim().toLowerCase();
  if (envVoiceEcho === 'false' || envVoiceEcho === '0') voice.echoTranscript = false;
  else if (envVoiceEcho === 'true' || envVoiceEcho === '1') voice.echoTranscript = true;
  else voice.echoTranscript = voice.echoTranscript !== false;

  const envVoicePreTranscribe = getEnv('TGSYNC_VOICE_ACP_PRE_TRANSCRIBE').trim().toLowerCase();
  if (envVoicePreTranscribe === 'false' || envVoicePreTranscribe === '0') voice.acpPreTranscribe = false;
  else if (envVoicePreTranscribe === 'true' || envVoicePreTranscribe === '1') voice.acpPreTranscribe = true;
  else voice.acpPreTranscribe = voice.acpPreTranscribe !== false;

  const envVoiceParallelPreTranscribe = getEnv('TGSYNC_VOICE_PARALLEL_PRE_TRANSCRIBE').trim().toLowerCase();
  if (envVoiceParallelPreTranscribe === 'false' || envVoiceParallelPreTranscribe === '0') {
    voice.parallelPreTranscribe = false;
  } else if (envVoiceParallelPreTranscribe === 'true' || envVoiceParallelPreTranscribe === '1') {
    voice.parallelPreTranscribe = true;
  } else {
    voice.parallelPreTranscribe = voice.parallelPreTranscribe !== false;
  }

  const envVoiceWarmSttPool = getEnv('TGSYNC_VOICE_WARM_STT_POOL').trim().toLowerCase();
  if (envVoiceWarmSttPool === 'false' || envVoiceWarmSttPool === '0') {
    voice.warmSttPool = false;
  } else if (envVoiceWarmSttPool === 'true' || envVoiceWarmSttPool === '1') {
    voice.warmSttPool = true;
  } else {
    voice.warmSttPool = voice.warmSttPool !== false;
  }

  const envVoiceTranscribeModel = getEnv('TGSYNC_VOICE_TRANSCRIBE_MODEL').trim();
  if (envVoiceTranscribeModel) voice.transcribeModel = envVoiceTranscribeModel;
  else voice.transcribeModel = String(voice.transcribeModel ?? '').trim();

  const parsedVoiceTranscribeTimeout = Number.parseInt(
    getEnv('TGSYNC_VOICE_TRANSCRIBE_TIMEOUT_SECONDS') || String(voice.transcribeTimeoutSeconds ?? 45),
    10
  );
  voice.transcribeTimeoutSeconds =
    Number.isInteger(parsedVoiceTranscribeTimeout) && parsedVoiceTranscribeTimeout > 0
      ? Math.min(300, Math.max(5, parsedVoiceTranscribeTimeout))
      : 45;

  const envVoiceLang = getEnv('TGSYNC_VOICE_LANGUAGE').trim();
  if (envVoiceLang) voice.language = envVoiceLang;
  else voice.language = String(voice.language ?? '').trim();

  const envVoiceSttCmd = getEnv('TGSYNC_VOICE_STT_COMMAND').trim();
  if (envVoiceSttCmd) voice.sttCommand = envVoiceSttCmd;
  else voice.sttCommand = String(voice.sttCommand ?? '').trim();

  const defaultVoiceMaxBytes = isCustomApiBase
    ? TELEGRAM_LOCAL_DEFAULT_VOICE_BYTES
    : TELEGRAM_CLOUD_MAX_DOWNLOAD_BYTES;
  const hasExplicitVoiceMaxBytes =
    Boolean(getEnv('TGSYNC_VOICE_MAX_BYTES').trim()) ||
    overrides.voice?.maxBytes != null ||
    localCfg.voice?.maxBytes != null;
  const parsedVoiceMaxBytes = Number.parseInt(
    getEnv('TGSYNC_VOICE_MAX_BYTES') ||
      String(hasExplicitVoiceMaxBytes ? (voice.maxBytes ?? defaultVoiceMaxBytes) : defaultVoiceMaxBytes),
    10
  );
  voice.maxBytes = Number.isInteger(parsedVoiceMaxBytes) && parsedVoiceMaxBytes > 0
    ? Math.min(maxDownloadCeiling, parsedVoiceMaxBytes)
    : defaultVoiceMaxBytes;

  const parsedVoiceMaxDuration = Number.parseInt(
    getEnv('TGSYNC_VOICE_MAX_DURATION_SECONDS') || String(voice.maxDurationSeconds ?? 600),
    10
  );
  voice.maxDurationSeconds = Number.isInteger(parsedVoiceMaxDuration) && parsedVoiceMaxDuration > 0
    ? Math.min(3600, parsedVoiceMaxDuration)
    : 600;

  const parsedVoiceSttTimeout = Number.parseInt(
    getEnv('TGSYNC_VOICE_STT_TIMEOUT_SECONDS') || String(voice.sttTimeoutSeconds ?? 120),
    10
  );
  voice.sttTimeoutSeconds = Number.isInteger(parsedVoiceSttTimeout) && parsedVoiceSttTimeout > 0
    ? Math.min(600, parsedVoiceSttTimeout)
    : 120;

  const video = {
    enabled: true,
    maxBytes: 20 * 1024 * 1024,
    maxDurationSeconds: 300,
    ...(defaultCfg.video ?? {}),
    ...(localCfg.video ?? {}),
    ...(overrides.video ?? {}),
  };

  const envVideoEnabled = getEnv('TGSYNC_VIDEO_ENABLED').trim().toLowerCase();
  if (envVideoEnabled === 'false' || envVideoEnabled === '0') video.enabled = false;
  else if (envVideoEnabled === 'true' || envVideoEnabled === '1') video.enabled = true;
  else video.enabled = video.enabled !== false;

  const defaultVideoMaxBytes = isCustomApiBase
    ? TELEGRAM_LOCAL_DEFAULT_DOWNLOAD_BYTES
    : TELEGRAM_CLOUD_MAX_DOWNLOAD_BYTES;
  const hasExplicitVideoMaxBytes =
    Boolean(getEnv('TGSYNC_VIDEO_MAX_BYTES').trim()) ||
    overrides.video?.maxBytes != null ||
    localCfg.video?.maxBytes != null;
  const parsedVideoMaxBytes = Number.parseInt(
    getEnv('TGSYNC_VIDEO_MAX_BYTES') ||
      String(hasExplicitVideoMaxBytes ? (video.maxBytes ?? defaultVideoMaxBytes) : defaultVideoMaxBytes),
    10
  );
  video.maxBytes = Number.isInteger(parsedVideoMaxBytes) && parsedVideoMaxBytes > 0
    ? Math.min(maxDownloadCeiling, parsedVideoMaxBytes)
    : defaultVideoMaxBytes;

  const parsedVideoMaxDuration = Number.parseInt(
    getEnv('TGSYNC_VIDEO_MAX_DURATION_SECONDS') || String(video.maxDurationSeconds ?? 300),
    10
  );
  video.maxDurationSeconds = Number.isInteger(parsedVideoMaxDuration) && parsedVideoMaxDuration > 0
    ? Math.min(3600, parsedVideoMaxDuration)
    : 300;

  const document = {
    enabled: true,
    maxBytes: DEFAULT_DOCUMENT_MAX_BYTES,
    allowedExtensions: [],
    blockedExtensions: [...DEFAULT_BLOCKED_DOCUMENT_EXTENSIONS],
    ...(defaultCfg.document ?? {}),
    ...(localCfg.document ?? {}),
    ...(overrides.document ?? {}),
  };

  const envDocumentEnabled = getEnv('TGSYNC_DOCUMENT_ENABLED').trim().toLowerCase();
  if (envDocumentEnabled === 'false' || envDocumentEnabled === '0') document.enabled = false;
  else if (envDocumentEnabled === 'true' || envDocumentEnabled === '1') document.enabled = true;
  else document.enabled = document.enabled !== false;

  const defaultDocMaxBytes = isCustomApiBase
    ? TELEGRAM_LOCAL_DEFAULT_DOWNLOAD_BYTES
    : DEFAULT_DOCUMENT_MAX_BYTES;
  const hasExplicitDocMaxBytes =
    Boolean(getEnv('TGSYNC_DOCUMENT_MAX_BYTES').trim()) ||
    overrides.document?.maxBytes != null ||
    localCfg.document?.maxBytes != null;
  const parsedDocMaxBytes = Number.parseInt(
    getEnv('TGSYNC_DOCUMENT_MAX_BYTES') ||
      String(hasExplicitDocMaxBytes ? (document.maxBytes ?? defaultDocMaxBytes) : defaultDocMaxBytes),
    10
  );
  document.maxBytes = Number.isInteger(parsedDocMaxBytes) && parsedDocMaxBytes > 0
    ? Math.min(maxDownloadCeiling, parsedDocMaxBytes)
    : defaultDocMaxBytes;

  const envDocAllowed = getEnv('TGSYNC_DOCUMENT_ALLOWED_EXTENSIONS').trim();
  document.allowedExtensions = envDocAllowed
    ? normalizeExtensionList(envDocAllowed)
    : normalizeExtensionList(document.allowedExtensions);

  const envDocBlocked = getEnv('TGSYNC_DOCUMENT_BLOCKED_EXTENSIONS').trim();
  if (envDocBlocked) {
    document.blockedExtensions = normalizeExtensionList(envDocBlocked);
  } else if (Array.isArray(document.blockedExtensions)) {
    document.blockedExtensions = normalizeExtensionList(document.blockedExtensions);
  } else {
    document.blockedExtensions = [...DEFAULT_BLOCKED_DOCUMENT_EXTENSIONS];
  }

  const outbound = {
    enabled: true,
    maxBytes: DEFAULT_OUTBOUND_MAX_BYTES,
    maxFilesPerTurn: DEFAULT_OUTBOUND_MAX_FILES_PER_TURN,
    ...(defaultCfg.outbound ?? {}),
    ...(localCfg.outbound ?? {}),
    ...(overrides.outbound ?? {}),
  };

  const envOutboundEnabled = getEnv('TGSYNC_OUTBOUND_ENABLED').trim().toLowerCase();
  if (envOutboundEnabled === 'false' || envOutboundEnabled === '0') outbound.enabled = false;
  else if (envOutboundEnabled === 'true' || envOutboundEnabled === '1') outbound.enabled = true;
  else outbound.enabled = outbound.enabled !== false;

  const defaultOutboundMaxBytes = isCustomApiBase
    ? TELEGRAM_LOCAL_MAX_UPLOAD_BYTES
    : DEFAULT_OUTBOUND_MAX_BYTES;
  const hasExplicitOutboundMaxBytes =
    Boolean(getEnv('TGSYNC_OUTBOUND_MAX_BYTES').trim()) ||
    overrides.outbound?.maxBytes != null ||
    localCfg.outbound?.maxBytes != null;
  const parsedOutboundMaxBytes = Number.parseInt(
    getEnv('TGSYNC_OUTBOUND_MAX_BYTES') ||
      String(
        hasExplicitOutboundMaxBytes
          ? (outbound.maxBytes ?? defaultOutboundMaxBytes)
          : defaultOutboundMaxBytes
      ),
    10
  );
  outbound.maxBytes = Number.isInteger(parsedOutboundMaxBytes) && parsedOutboundMaxBytes > 0
    ? Math.min(maxUploadCeiling, parsedOutboundMaxBytes)
    : defaultOutboundMaxBytes;

  const parsedOutboundMaxFiles = Number.parseInt(
    getEnv('TGSYNC_OUTBOUND_MAX_FILES_PER_TURN') ||
      String(outbound.maxFilesPerTurn ?? DEFAULT_OUTBOUND_MAX_FILES_PER_TURN),
    10
  );
  outbound.maxFilesPerTurn = Number.isInteger(parsedOutboundMaxFiles) && parsedOutboundMaxFiles > 0
    ? Math.min(OUTBOUND_MAX_FILES_CEILING, parsedOutboundMaxFiles)
    : DEFAULT_OUTBOUND_MAX_FILES_PER_TURN;

  const rawMarkdownFile = {
    mode: DEFAULT_MD_FILE_MODE,
    minChars: DEFAULT_MD_FILE_MIN_CHARS,
    minHeadings: DEFAULT_MD_FILE_MIN_HEADINGS,
    tablesAsFile: DEFAULT_MD_FILE_TABLES_AS_FILE,
    ...(defaultCfg.outbound?.markdownFile ?? {}),
    ...(localCfg.outbound?.markdownFile ?? {}),
    ...(overrides.outbound?.markdownFile ?? {}),
  };

  const mdMode = normalizeMarkdownFileMode(
    getEnv('TGSYNC_OUTBOUND_MD_MODE') || rawMarkdownFile.mode,
    DEFAULT_MD_FILE_MODE
  );
  const parsedMdMinChars = Number.parseInt(
    getEnv('TGSYNC_OUTBOUND_MD_MIN_CHARS') ||
      String(rawMarkdownFile.minChars ?? DEFAULT_MD_FILE_MIN_CHARS),
    10
  );
  const mdMinChars = Number.isInteger(parsedMdMinChars) && parsedMdMinChars > 0
    ? Math.max(200, Math.min(20000, parsedMdMinChars))
    : DEFAULT_MD_FILE_MIN_CHARS;
  const parsedMdMinHeadings = Number.parseInt(
    getEnv('TGSYNC_OUTBOUND_MD_MIN_HEADINGS') ||
      String(rawMarkdownFile.minHeadings ?? DEFAULT_MD_FILE_MIN_HEADINGS),
    10
  );
  const mdMinHeadings = Number.isInteger(parsedMdMinHeadings) && parsedMdMinHeadings >= 0
    ? Math.min(50, parsedMdMinHeadings)
    : DEFAULT_MD_FILE_MIN_HEADINGS;
  const envMdTables = getEnv('TGSYNC_OUTBOUND_MD_TABLES_AS_FILE').trim().toLowerCase();
  let mdTablesAsFile = rawMarkdownFile.tablesAsFile !== false;
  if (envMdTables === 'false' || envMdTables === '0') mdTablesAsFile = false;
  else if (envMdTables === 'true' || envMdTables === '1') mdTablesAsFile = true;

  outbound.markdownFile = {
    mode: mdMode,
    minChars: mdMinChars,
    minHeadings: mdMinHeadings,
    tablesAsFile: mdTablesAsFile,
  };

  const files = {
    enabled: true,
    allowFolderOps: true,
    allowedRoots: [],
    pageSize: 10,
    largeFileConfirmBytes: 20 * 1024 * 1024,
    uploadArmedTtlSeconds: 300,
    compressedPhotoUpload: 'confirm',
    maxDownloadBytes: DEFAULT_OUTBOUND_MAX_BYTES,
    maxUploadBytes: DEFAULT_DOCUMENT_MAX_BYTES,
    maxStateEntries: 100,
    ...(defaultCfg.files ?? {}),
    ...(localCfg.files ?? {}),
    ...(overrides.files ?? {}),
  };

  const envFilesEnabled = getEnv('TGSYNC_FILES_ENABLED').trim().toLowerCase();
  if (envFilesEnabled === 'false' || envFilesEnabled === '0') files.enabled = false;
  else if (envFilesEnabled === 'true' || envFilesEnabled === '1') files.enabled = true;
  else files.enabled = files.enabled !== false;

  const envFilesFolderOps = getEnv('TGSYNC_FILES_ALLOW_FOLDER_OPS').trim().toLowerCase();
  if (envFilesFolderOps === 'false' || envFilesFolderOps === '0') files.allowFolderOps = false;
  else if (envFilesFolderOps === 'true' || envFilesFolderOps === '1') files.allowFolderOps = true;
  else files.allowFolderOps = files.allowFolderOps !== false;

  const envFilesRoots = getEnv('TGSYNC_FILES_ALLOWED_ROOTS').trim();
  if (envFilesRoots) {
    files.allowedRoots = envFilesRoots.split(',').map((s) => s.trim()).filter(Boolean);
  } else if (Array.isArray(files.allowedRoots)) {
    files.allowedRoots = files.allowedRoots.map((s) => String(s ?? '').trim()).filter(Boolean);
  } else {
    files.allowedRoots = [];
  }

  const parsedFilesPageSize = Number.parseInt(
    getEnv('TGSYNC_FILES_PAGE_SIZE') || String(files.pageSize ?? 10),
    10
  );
  files.pageSize = Number.isInteger(parsedFilesPageSize) && parsedFilesPageSize >= 4
    ? Math.min(25, parsedFilesPageSize)
    : 10;

  const parsedFilesConfirmBytes = Number.parseInt(
    getEnv('TGSYNC_FILES_CONFIRM_BYTES') || String(files.largeFileConfirmBytes ?? 20 * 1024 * 1024),
    10
  );
  files.largeFileConfirmBytes = Number.isInteger(parsedFilesConfirmBytes) && parsedFilesConfirmBytes >= 0
    ? parsedFilesConfirmBytes
    : 20 * 1024 * 1024;

  const parsedFilesUploadTtl = Number.parseInt(
    getEnv('TGSYNC_FILES_UPLOAD_TTL_SECONDS') || String(files.uploadArmedTtlSeconds ?? 300),
    10
  );
  files.uploadArmedTtlSeconds = Number.isInteger(parsedFilesUploadTtl) && parsedFilesUploadTtl >= 30
    ? Math.min(3600, parsedFilesUploadTtl)
    : 300;

  const rawCompressedPhotoUpload = String(
    getEnv('TGSYNC_FILES_COMPRESSED_PHOTO_UPLOAD') || files.compressedPhotoUpload || 'confirm'
  ).trim().toLowerCase();
  files.compressedPhotoUpload = VALID_COMPRESSED_PHOTO_UPLOAD_POLICIES.has(rawCompressedPhotoUpload)
    ? rawCompressedPhotoUpload
    : 'confirm';

  const defaultFilesMaxDownload = isCustomApiBase
    ? TELEGRAM_LOCAL_MAX_UPLOAD_BYTES
    : DEFAULT_OUTBOUND_MAX_BYTES;
  const hasExplicitFilesMaxDownload =
    Boolean(getEnv('TGSYNC_FILES_MAX_DOWNLOAD_BYTES').trim()) ||
    overrides.files?.maxDownloadBytes != null ||
    localCfg.files?.maxDownloadBytes != null;
  const parsedFilesMaxDownload = Number.parseInt(
    getEnv('TGSYNC_FILES_MAX_DOWNLOAD_BYTES') ||
      String(
        hasExplicitFilesMaxDownload
          ? (files.maxDownloadBytes ?? defaultFilesMaxDownload)
          : defaultFilesMaxDownload
      ),
    10
  );
  files.maxDownloadBytes = Number.isInteger(parsedFilesMaxDownload) && parsedFilesMaxDownload > 0
    ? Math.min(maxUploadCeiling, parsedFilesMaxDownload)
    : defaultFilesMaxDownload;

  const defaultFilesMaxUpload = isCustomApiBase
    ? TELEGRAM_LOCAL_DEFAULT_DOWNLOAD_BYTES
    : DEFAULT_DOCUMENT_MAX_BYTES;
  const hasExplicitFilesMaxUpload =
    Boolean(getEnv('TGSYNC_FILES_MAX_UPLOAD_BYTES').trim()) ||
    overrides.files?.maxUploadBytes != null ||
    localCfg.files?.maxUploadBytes != null;
  const parsedFilesMaxUpload = Number.parseInt(
    getEnv('TGSYNC_FILES_MAX_UPLOAD_BYTES') ||
      String(
        hasExplicitFilesMaxUpload
          ? (files.maxUploadBytes ?? defaultFilesMaxUpload)
          : defaultFilesMaxUpload
      ),
    10
  );
  files.maxUploadBytes = Number.isInteger(parsedFilesMaxUpload) && parsedFilesMaxUpload > 0
    ? Math.min(maxDownloadCeiling, parsedFilesMaxUpload)
    : defaultFilesMaxUpload;

  const parsedFilesMaxState = Number.parseInt(String(files.maxStateEntries ?? 100), 10);
  files.maxStateEntries = Number.isInteger(parsedFilesMaxState) && parsedFilesMaxState >= 10
    ? Math.min(500, parsedFilesMaxState)
    : 100;

  // Voice Reminder Caller (/remind) configuration (v2.20.0, REQ-CALL-004)
  const remind = {
    ...(defaultCfg.remind ?? {}),
    ...(localCfg.remind ?? {}),
    ...(overrides.remind ?? {}),
  };
  const envRemindEnabled = getEnv('TGSYNC_REMIND_ENABLED').trim().toLowerCase();
  if (envRemindEnabled === 'false' || envRemindEnabled === '0') remind.enabled = false;
  else if (envRemindEnabled === 'true' || envRemindEnabled === '1') remind.enabled = true;
  else remind.enabled = remind.enabled !== false;

  remind.bin = String(getEnv('TGSYNC_REMIND_BIN') || remind.bin || '').trim();
  remind.envFile = String(getEnv('TGSYNC_REMIND_ENV_FILE') || remind.envFile || '').trim();
  remind.dbPath = String(getEnv('TGSYNC_REMIND_DB_PATH') || remind.dbPath || '').trim();
  const rawRemindLang = String(
    getEnv('TGSYNC_REMIND_DEFAULT_LANG') || remind.defaultLang || ''
  ).trim().toLowerCase();
  remind.defaultLang = VALID_REMIND_LANGS.has(rawRemindLang) ? rawRemindLang : '';
  remind.timezone = String(
    getEnv('TGSYNC_REMIND_TIMEZONE') || remind.timezone || DEFAULT_REMIND_TIMEZONE
  ).trim() || DEFAULT_REMIND_TIMEZONE;
  const parsedRemindTimeout = Number.parseInt(
    getEnv('TGSYNC_REMIND_TIMEOUT_MS') || String(remind.timeoutMs ?? DEFAULT_REMIND_TIMEOUT_MS),
    10
  );
  remind.timeoutMs = Number.isInteger(parsedRemindTimeout) && parsedRemindTimeout >= 2000
    ? Math.min(60_000, parsedRemindTimeout)
    : DEFAULT_REMIND_TIMEOUT_MS;

  // Unified Systemd Stack Watchdog & Failure Alerts (v2.21.0, REQ-OPS-001)
  const serviceWatchdog = {
    ...(defaultCfg.serviceWatchdog ?? {}),
    ...(localCfg.serviceWatchdog ?? {}),
    ...(overrides.serviceWatchdog ?? {}),
  };
  const envWatchdogEnabled = getEnv('TGSYNC_WATCHDOG_ENABLED').trim().toLowerCase();
  if (envWatchdogEnabled === 'false' || envWatchdogEnabled === '0') {
    serviceWatchdog.enabled = false;
  } else if (envWatchdogEnabled === 'true' || envWatchdogEnabled === '1') {
    serviceWatchdog.enabled = true;
  } else {
    serviceWatchdog.enabled = serviceWatchdog.enabled !== false;
  }
  const parsedWatchdogInterval = Number.parseInt(
    getEnv('TGSYNC_WATCHDOG_INTERVAL_MS') || String(serviceWatchdog.intervalMs ?? 60_000),
    10
  );
  serviceWatchdog.intervalMs =
    Number.isInteger(parsedWatchdogInterval) && parsedWatchdogInterval >= 10_000
      ? Math.min(3_600_000, parsedWatchdogInterval)
      : 60_000;
  const parsedAlertCooldown = Number.parseInt(
    getEnv('TGSYNC_ALERT_COOLDOWN_SECONDS') || String(serviceWatchdog.alertCooldownSeconds ?? 300),
    10
  );
  serviceWatchdog.alertCooldownSeconds =
    Number.isInteger(parsedAlertCooldown) && parsedAlertCooldown >= 30
      ? Math.min(86_400, parsedAlertCooldown)
      : 300;

  return {
    version: APP_VERSION,
    rootDir: overrides.rootDir ?? ROOT_DIR,
    stateDir: overrides.stateDir ?? STATE_DIR,
    botToken,
    chatId,
    allowedUserIds,
    telegram,
    timeoutSeconds,
    hookTimeoutSeconds,
    onTimeout,
    acp,
    voice,
    video,
    document,
    outbound,
    files,
    remind,
    serviceWatchdog,
    daemon,
    routing,
    registry,
    stream,
    triggers,
    riskyCommandPatterns: localCfg.riskyCommandPatterns ?? defaultCfg.riskyCommandPatterns ?? [],
    sensitiveFilePatterns: localCfg.sensitiveFilePatterns ?? defaultCfg.sensitiveFilePatterns ?? [],
    neverGrantCommandBinaries: localCfg.neverGrantCommandBinaries ?? defaultCfg.neverGrantCommandBinaries ?? [],
    permanentAllowedPrefixes:
      overrides.permanentAllowedPrefixes ??
      localCfg.permanentAllowedPrefixes ??
      defaultCfg.permanentAllowedPrefixes ??
      [],
    permanentAllowedPaths:
      overrides.permanentAllowedPaths ??
      localCfg.permanentAllowedPaths ??
      defaultCfg.permanentAllowedPaths ??
      [],
  };
}

export function loadGrants(grantsFile = GRANTS_FILE) {
  const data = readJsonSafe(grantsFile, { sessions: {}, permanentPrefixes: [], permanentPaths: [] });
  return {
    sessions: data.sessions && typeof data.sessions === 'object' ? data.sessions : {},
    permanentPrefixes: Array.isArray(data.permanentPrefixes) ? data.permanentPrefixes : [],
    permanentPaths: Array.isArray(data.permanentPaths) ? data.permanentPaths : [],
  };
}

export function saveGrant(grant, { conversationId, grantsFile = GRANTS_FILE } = {}) {
  const dir = path.dirname(grantsFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const current = loadGrants(grantsFile);

  // Prune sessions older than 7 days
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const [cid, entry] of Object.entries(current.sessions)) {
    if ((entry?.updatedAt ?? 0) < cutoff) {
      delete current.sessions[cid];
    }
  }

  if (grant.scope === 'session' && conversationId) {
    const sess = current.sessions[conversationId] ?? { prefixes: [], paths: [], updatedAt: Date.now() };
    sess.updatedAt = Date.now();
    if (grant.type === 'prefix' && grant.value && !sess.prefixes.includes(grant.value)) {
      sess.prefixes.push(grant.value);
    }
    if (grant.type === 'path' && grant.value && !sess.paths.includes(grant.value)) {
      sess.paths.push(grant.value);
    }
    current.sessions[conversationId] = sess;
  } else if (grant.scope === 'permanent') {
    if (grant.type === 'prefix' && grant.value && !current.permanentPrefixes.includes(grant.value)) {
      current.permanentPrefixes.push(grant.value);
    }
    if (grant.type === 'path' && grant.value && !current.permanentPaths.includes(grant.value)) {
      current.permanentPaths.push(grant.value);
    }
  }

  const tmp = `${grantsFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, grantsFile);
  return current;
}
