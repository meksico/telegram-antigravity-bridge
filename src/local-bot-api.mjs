import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_TELEGRAM_API_BASE,
  TELEGRAM_CLOUD_MAX_DOWNLOAD_BYTES,
  TELEGRAM_CLOUD_MAX_UPLOAD_BYTES,
  createTelegramClientFromConfig,
  validateTelegramApiBase,
} from './telegram.mjs';
import { formatBytesCompact } from './voice.mjs';

export const DEFAULT_LOCAL_BOT_API_PORT = 8081;
export const DEFAULT_LOCAL_BOT_API_HOST = '127.0.0.1';
export const DEFAULT_LOCAL_BOT_API_DATA_DIR = '/var/lib/telegram-bot-api';
export const DEFAULT_LOCAL_BOT_API_COMPOSE_REL = path.join('.state', 'docker-compose.local-api.yml');
export const DEFAULT_LOCAL_CACHE_MAX_AGE_HOURS = 24;
export const DEFAULT_LOCAL_CACHE_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Only files inside these Telegram Bot API media/temp directories are ever eligible for cache pruning.
 * TDLib database/state files (`td.binlog`, `db.sqlite`, `*.sqlite*`, secrets) at bot root are strictly preserved.
 */
export const PRUNABLE_MEDIA_SUBDIRS = new Set([
  'documents',
  'videos',
  'video_notes',
  'voice',
  'photos',
  'animations',
  'music',
  'thumbnails',
  'temp',
  '.tmp',
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveCanonicalSafe(targetPath) {
  const abs = path.resolve(String(targetPath ?? ''));
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function isWithinCanonicalRoot(candidate, root) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Formats a concise one-line summary of the active Telegram Bot API transport mode
 * for Telegram `/status` and CLI `npm run status` (`REQ-ACP-015`).
 */
export function formatTelegramApiSummary(config = {}) {
  const tg = config.telegram ?? {};
  const apiBase = String(tg.apiBase || DEFAULT_TELEGRAM_API_BASE).trim() || DEFAULT_TELEGRAM_API_BASE;
  const isCustom = Boolean(tg.isCustomApiBase) || apiBase !== DEFAULT_TELEGRAM_API_BASE;
  if (!isCustom) {
    return 'cloud (api.telegram.org · 20 MiB in / 50 MiB out)';
  }
  const modeTag = tg.localMode ? ' · --local' : '';
  const maxIn = formatBytesCompact(tg.maxDownloadBytes ?? config.document?.maxBytes ?? 0);
  const maxOut = formatBytesCompact(tg.maxUploadBytes ?? config.outbound?.maxBytes ?? 0);
  return `local (${apiBase}${modeTag} · up to ${maxIn} in / ${maxOut} out)`;
}

/**
 * Generates a loopback-only (`127.0.0.1:8081`) non-root Docker Compose file for running
 * the official Local Telegram Bot API Server (`tdlib/telegram-bot-api`) in `--local` mode.
 * Mounts `dataDir` at the identical path inside the container so `--local` `getFile` paths
 * resolve directly on the host without copying through RAM (`REQ-ACP-015`, `REQ-ACP-017`).
 * Never embeds credentials — reads `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` from `.env`.
 */
export function generateLocalBotApiCompose({
  host = DEFAULT_LOCAL_BOT_API_HOST,
  port = DEFAULT_LOCAL_BOT_API_PORT,
  dataDir = DEFAULT_LOCAL_BOT_API_DATA_DIR,
  image = 'aiogram/telegram-bot-api:latest',
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  gid = typeof process.getgid === 'function' ? process.getgid() : null,
} = {}) {
  const safePort = Number.isInteger(Number(port)) && Number(port) > 0 ? Number(port) : DEFAULT_LOCAL_BOT_API_PORT;
  const safeHost = String(host || DEFAULT_LOCAL_BOT_API_HOST).trim() || DEFAULT_LOCAL_BOT_API_HOST;
  const safeDataDir = String(dataDir || DEFAULT_LOCAL_BOT_API_DATA_DIR).trim() || DEFAULT_LOCAL_BOT_API_DATA_DIR;
  const containerDir = path.isAbsolute(safeDataDir) ? safeDataDir : DEFAULT_LOCAL_BOT_API_DATA_DIR;

  const lines = [
    '# Local Telegram Bot API Server (loopback-only, non-root, up to 2 GiB uploads & downloads)',
    '# Prerequisites: obtain free TELEGRAM_API_ID & TELEGRAM_API_HASH at https://my.telegram.org',
    '# and add them to your local (git-ignored) .env file.',
    'services:',
    '  telegram-bot-api:',
    `    image: ${image}`,
    '    container_name: tgsync-telegram-bot-api',
    '    restart: unless-stopped',
  ];

  if (Number.isInteger(uid) && Number.isInteger(gid) && uid > 0) {
    lines.push(`    user: "${uid}:${gid}"`);
  }

  lines.push(
    '    entrypoint: ["telegram-bot-api"]',
    '    command:',
    '      - "--local"',
    `      - "--dir=${containerDir}"`,
    `      - "--temp-dir=${containerDir}/.tmp"`,
    '      - "--http-ip-address=0.0.0.0"',
    `      - "--http-port=${safePort}"`,
    '    environment:',
    '      TELEGRAM_API_ID: "${TELEGRAM_API_ID:?Set TELEGRAM_API_ID in .env}"',
    '      TELEGRAM_API_HASH: "${TELEGRAM_API_HASH:?Set TELEGRAM_API_HASH in .env}"',
    '      TELEGRAM_LOCAL: "1"',
    '    ports:',
    `      - "${safeHost}:${safePort}:${safePort}"`,
    '    volumes:',
    `      - "${safeDataDir}:${containerDir}"`,
    ''
  );

  return lines.join('\n');
}

/**
 * Generates a loopback-only `systemd --user` unit template for a natively compiled
 * `telegram-bot-api` binary running with `--local` on `127.0.0.1:8081`.
 */
export function generateLocalBotApiSystemdUnit({
  binaryPath = '/usr/local/bin/telegram-bot-api',
  host = DEFAULT_LOCAL_BOT_API_HOST,
  port = DEFAULT_LOCAL_BOT_API_PORT,
  dataDir = '%h/.local/share/tgsync/telegram-bot-api',
  envFile = '%h/.config/tgsync/telegram-bot-api.env',
} = {}) {
  const safePort = Number.isInteger(Number(port)) && Number(port) > 0 ? Number(port) : DEFAULT_LOCAL_BOT_API_PORT;
  const safeHost = String(host || DEFAULT_LOCAL_BOT_API_HOST).trim() || DEFAULT_LOCAL_BOT_API_HOST;

  return [
    '[Unit]',
    'Description=TgSync Local Telegram Bot API Server (Loopback, --local mode)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `EnvironmentFile=${envFile}`,
    `ExecStartPre=/usr/bin/mkdir -p ${dataDir}`,
    `ExecStart=${binaryPath} --local --http-ip-address=${safeHost} --http-port=${safePort} --dir=${dataDir}`,
    'Restart=on-failure',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/**
 * Waits up to `timeoutMs` for a loopback Local Bot API Server to accept HTTP connections
 * after a host/container restart (`REQ-ACP-017`). Any HTTP status (including Telegram's 404 JSON)
 * indicates the server is listening and ready.
 */
export async function waitForLocalBotApiReady({
  apiBase = '',
  timeoutMs = 15_000,
  intervalMs = 300,
  fetchImpl = globalThis.fetch,
} = {}) {
  const validation = validateTelegramApiBase(apiBase);
  if (!validation.ok || validation.isCloud) {
    return { ready: true, attempts: 0, elapsedMs: 0, skipped: true };
  }

  const startedAt = Date.now();
  const maxWait = Math.max(0, Number(timeoutMs) || 0);
  const pollDelay = Math.max(50, Number(intervalMs) || 300);
  const probeUrl = `${validation.apiBase}/`;

  let attempts = 0;
  let lastError = '';

  while (true) {
    attempts += 1;
    try {
      await fetchImpl(probeUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(Math.min(2000, Math.max(500, maxWait || 2000))),
      });
      return {
        ready: true,
        attempts,
        elapsedMs: Date.now() - startedAt,
        skipped: false,
      };
    } catch (err) {
      lastError = String(err?.message || err);
    }

    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs >= maxWait) {
      return {
        ready: false,
        attempts,
        elapsedMs,
        skipped: false,
        error: lastError,
      };
    }
    await sleep(Math.min(pollDelay, maxWait - elapsedMs));
  }
}

/**
 * Collects candidate media files strictly inside known Telegram Bot API media/temp subdirectories
 * under configured `localFileRoots`. Ignores symlinks and never touches TDLib database files.
 */
function collectPrunableMediaEntries(localFileRoots = []) {
  const normalizedRoots = Array.isArray(localFileRoots)
    ? localFileRoots.map((r) => String(r ?? '').trim()).filter(Boolean)
    : [];

  const entries = [];
  const inspectedRoots = [];

  for (const rawRoot of normalizedRoots) {
    if (!path.isAbsolute(rawRoot) || !fs.existsSync(rawRoot)) continue;
    const canonicalRoot = resolveCanonicalSafe(rawRoot);
    let rootStat;
    try {
      rootStat = fs.statSync(canonicalRoot);
    } catch {
      continue;
    }
    if (!rootStat.isDirectory()) continue;
    inspectedRoots.push(canonicalRoot);

    const walkMediaDir = (dirPath) => {
      let dirItems;
      try {
        dirItems = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of dirItems) {
        if (item.isSymbolicLink()) continue;
        const fullPath = path.join(dirPath, item.name);
        if (item.isDirectory()) {
          walkMediaDir(fullPath);
        } else if (item.isFile()) {
          const canonicalFile = resolveCanonicalSafe(fullPath);
          if (!isWithinCanonicalRoot(canonicalFile, canonicalRoot)) continue;
          try {
            const st = fs.statSync(canonicalFile);
            if (st.isFile()) {
              entries.push({
                path: canonicalFile,
                sizeBytes: st.size,
                mtimeMs: st.mtimeMs,
              });
            }
          } catch {
            // Skip unreadable entry
          }
        }
      }
    };

    // Inspect top-level `.tmp` / `temp` AND per-bot `<token>/<media_subdir>` directories
    let topEntries;
    try {
      topEntries = fs.readdirSync(canonicalRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const top of topEntries) {
      if (top.isSymbolicLink() || !top.isDirectory()) continue;
      const topPath = path.join(canonicalRoot, top.name);
      if (PRUNABLE_MEDIA_SUBDIRS.has(top.name)) {
        walkMediaDir(topPath);
        continue;
      }

      // Per-bot token directory: descend ONLY into known media subdirectories
      let botSubdirs;
      try {
        botSubdirs = fs.readdirSync(topPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const sub of botSubdirs) {
        if (sub.isSymbolicLink() || !sub.isDirectory()) continue;
        if (!PRUNABLE_MEDIA_SUBDIRS.has(sub.name)) continue;
        walkMediaDir(path.join(topPath, sub.name));
      }
    }
  }

  return { entries, inspectedRoots };
}

/**
 * Inspects cached Telegram media file count & disk usage under `localFileRoots` (`REQ-ACP-017`).
 */
export function inspectLocalBotApiCacheStats({ localFileRoots = [] } = {}) {
  const { entries, inspectedRoots } = collectPrunableMediaEntries(localFileRoots);
  let totalBytes = 0;
  for (const e of entries) {
    totalBytes += e.sizeBytes;
  }
  return {
    roots: inspectedRoots,
    fileCount: entries.length,
    totalBytes,
  };
}

/**
 * Fail-closed pruner for stale cached Telegram media files inside configured `localFileRoots`
 * (`REQ-ACP-017`). Strictly preserves TDLib database/state files (`td.binlog`, `*.sqlite*`),
 * ignores symlinks, and requires explicit non-empty `localFileRoots`.
 */
export function pruneLocalBotApiCache({
  localFileRoots = [],
  maxAgeHours = DEFAULT_LOCAL_CACHE_MAX_AGE_HOURS,
  dryRun = false,
  nowMs = Date.now(),
} = {}) {
  const { entries, inspectedRoots } = collectPrunableMediaEntries(localFileRoots);
  const ageHours = Number.isFinite(Number(maxAgeHours)) && Number(maxAgeHours) >= 0
    ? Number(maxAgeHours)
    : DEFAULT_LOCAL_CACHE_MAX_AGE_HOURS;
  const cutoffMs = nowMs - ageHours * 60 * 60 * 1000;

  let deleted = 0;
  let freedBytes = 0;
  let skipped = 0;
  const deletedPaths = [];
  const errors = [];

  for (const entry of entries) {
    if (entry.mtimeMs > cutoffMs) {
      skipped += 1;
      continue;
    }
    if (dryRun) {
      deleted += 1;
      freedBytes += entry.sizeBytes;
      deletedPaths.push(entry.path);
      continue;
    }
    try {
      fs.unlinkSync(entry.path);
      deleted += 1;
      freedBytes += entry.sizeBytes;
      deletedPaths.push(entry.path);
    } catch (err) {
      errors.push(`${entry.path}: ${err?.message || err}`);
    }
  }

  return {
    roots: inspectedRoots,
    scanned: entries.length,
    deleted,
    freedBytes,
    skipped,
    dryRun: Boolean(dryRun),
    maxAgeHours: ageHours,
    deletedPaths,
    errors,
  };
}

const VALID_COMPOSE_ACTIONS = new Set(['up', 'down', 'restart', 'logs']);

/**
 * Executes unified Local Bot API Docker Compose lifecycle actions (`up`, `down`, `restart`, `logs`)
 * without shell interpolation (`REQ-ACP-017`). Auto-generates `.state/docker-compose.local-api.yml`
 * if absent during `up`.
 */
export function runLocalBotApiComposeAction(
  action,
  {
    rootDir = process.cwd(),
    composeFile = '',
    envFile = '',
    port = DEFAULT_LOCAL_BOT_API_PORT,
    dataDir = DEFAULT_LOCAL_BOT_API_DATA_DIR,
    tail = 50,
    execImpl = execFileSync,
  } = {}
) {
  const normalizedAction = String(action ?? '').trim().toLowerCase();
  if (!VALID_COMPOSE_ACTIONS.has(normalizedAction)) {
    throw new Error(`Unsupported local-api compose action "${action}".`);
  }

  const resolvedCompose = composeFile
    ? path.resolve(composeFile)
    : path.join(rootDir, DEFAULT_LOCAL_BOT_API_COMPOSE_REL);
  const resolvedEnv = envFile ? path.resolve(envFile) : path.join(rootDir, '.env');

  let generated = false;
  if (!fs.existsSync(resolvedCompose)) {
    if (normalizedAction !== 'up') {
      throw new Error(
        `Compose file not found at ${resolvedCompose}. Run \`npm run local-api -- up\` or \`generate-compose\` first.`
      );
    }
    fs.mkdirSync(path.dirname(resolvedCompose), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      resolvedCompose,
      generateLocalBotApiCompose({ port, dataDir }),
      { mode: 0o600 }
    );
    generated = true;
  }

  const baseArgs = ['compose'];
  if (fs.existsSync(resolvedEnv)) {
    baseArgs.push('--env-file', resolvedEnv);
  }
  baseArgs.push('-f', resolvedCompose);

  if (normalizedAction === 'up') {
    baseArgs.push('up', '-d');
  } else if (normalizedAction === 'down') {
    baseArgs.push('down');
  } else if (normalizedAction === 'restart') {
    baseArgs.push('restart');
  } else if (normalizedAction === 'logs') {
    const safeTail = Number.isInteger(Number(tail)) && Number(tail) > 0 ? String(Number(tail)) : '50';
    baseArgs.push('logs', '--tail', safeTail);
  }

  const runWith = (bin, args) =>
    execImpl(bin, args, {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  let stdout = '';
  let usedSudo = false;
  try {
    stdout = String(runWith('docker', baseArgs) ?? '');
  } catch (err) {
    const combined = `${err?.stderr?.toString?.() || ''} ${err?.message || ''}`;
    if (/permission denied/i.test(combined)) {
      stdout = String(runWith('sudo', ['-n', 'docker', ...baseArgs]) ?? '');
      usedSudo = true;
    } else {
      const detail = String(err?.stderr?.toString?.() || err?.message || err).trim();
      throw new Error(`docker compose ${normalizedAction} failed: ${detail}`);
    }
  }

  return {
    action: normalizedAction,
    composeFile: resolvedCompose,
    generated,
    usedSudo,
    output: stdout.trim(),
  };
}

/**
 * Probes the configured Telegram Bot API endpoint and reports active ceilings, mode,
 * cache disk usage, and connectivity (`REQ-ACP-015`, `REQ-ACP-017`).
 */
export async function inspectLocalBotApiStatus(config = {}, { fetchImpl = globalThis.fetch } = {}) {
  const tg = config.telegram ?? {};
  const rawBase = tg.apiBase || DEFAULT_TELEGRAM_API_BASE;
  const validation = validateTelegramApiBase(rawBase);
  const localFileRoots = Array.isArray(tg.localFileRoots) ? tg.localFileRoots : [];
  const cache = localFileRoots.length > 0
    ? inspectLocalBotApiCacheStats({ localFileRoots })
    : { roots: [], fileCount: 0, totalBytes: 0 };

  const report = {
    apiBase: validation.ok ? validation.apiBase : rawBase,
    valid: validation.ok,
    validationError: validation.ok ? '' : validation.message,
    isCloud: validation.ok ? validation.isCloud : true,
    isCustomApiBase: validation.ok ? validation.isCustomApiBase : false,
    isLoopback: validation.ok ? validation.isLoopback : false,
    localMode: Boolean(tg.localMode),
    localFileRoots,
    cache: {
      ...cache,
      pruneEnabled: Boolean(tg.cachePruneEnabled),
      maxAgeHours: tg.cacheMaxAgeHours ?? DEFAULT_LOCAL_CACHE_MAX_AGE_HOURS,
    },
    limits: {
      voiceMaxBytes: config.voice?.maxBytes ?? TELEGRAM_CLOUD_MAX_DOWNLOAD_BYTES,
      videoMaxBytes: config.video?.maxBytes ?? TELEGRAM_CLOUD_MAX_DOWNLOAD_BYTES,
      documentMaxBytes: config.document?.maxBytes ?? TELEGRAM_CLOUD_MAX_DOWNLOAD_BYTES,
      outboundMaxBytes: config.outbound?.maxBytes ?? TELEGRAM_CLOUD_MAX_UPLOAD_BYTES,
      downloadTimeoutMs: tg.downloadTimeoutMs ?? 20_000,
      uploadTimeoutMs: tg.uploadTimeoutMs ?? 60_000,
    },
    reachable: false,
    botUsername: '',
    error: '',
  };

  if (!validation.ok) {
    report.error = validation.message;
    return report;
  }

  if (!config.botToken) {
    report.error = 'TELEGRAM_BOT_TOKEN is missing';
    return report;
  }

  try {
    const client = createTelegramClientFromConfig(config, { fetchImpl });
    const me = await client.getMe();
    report.reachable = true;
    report.botUsername = String(me?.username || '');
  } catch (err) {
    report.reachable = false;
    report.error = String(err?.message || err);
  }

  return report;
}

/**
 * Builds recommended `.env` lines for connecting TgSync to the local server.
 */
export function buildLocalBotApiEnvSnippet({
  host = DEFAULT_LOCAL_BOT_API_HOST,
  port = DEFAULT_LOCAL_BOT_API_PORT,
  localMode = true,
  localFileRoot = '',
} = {}) {
  const safePort = Number.isInteger(Number(port)) && Number(port) > 0 ? Number(port) : DEFAULT_LOCAL_BOT_API_PORT;
  const safeHost = String(host || DEFAULT_LOCAL_BOT_API_HOST).trim() || DEFAULT_LOCAL_BOT_API_HOST;
  const lines = [
    `TELEGRAM_API_BASE=http://${safeHost}:${safePort}`,
    `TELEGRAM_API_LOCAL_MODE=${localMode ? 'true' : 'false'}`,
  ];
  if (localFileRoot) {
    lines.push(`TELEGRAM_API_LOCAL_FILE_ROOTS=${path.resolve(localFileRoot)}`);
  }
  return lines.join('\n');
}
