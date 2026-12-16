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
export const DEFAULT_LOCAL_BOT_API_DATA_DIR = './.state/telegram-bot-api';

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
 * Generates a loopback-only (`127.0.0.1:8081`) Docker Compose snippet for running
 * the official Local Telegram Bot API Server (`tdlib/telegram-bot-api`) in `--local` mode.
 * Never embeds credentials — reads `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` from `.env`.
 */
export function generateLocalBotApiCompose({
  host = DEFAULT_LOCAL_BOT_API_HOST,
  port = DEFAULT_LOCAL_BOT_API_PORT,
  dataDir = DEFAULT_LOCAL_BOT_API_DATA_DIR,
  image = 'aiogram/telegram-bot-api:latest',
} = {}) {
  const safePort = Number.isInteger(Number(port)) && Number(port) > 0 ? Number(port) : DEFAULT_LOCAL_BOT_API_PORT;
  const safeHost = String(host || DEFAULT_LOCAL_BOT_API_HOST).trim() || DEFAULT_LOCAL_BOT_API_HOST;
  const safeDataDir = String(dataDir || DEFAULT_LOCAL_BOT_API_DATA_DIR).trim() || DEFAULT_LOCAL_BOT_API_DATA_DIR;

  return [
    '# Local Telegram Bot API Server (loopback-only, up to 2 GiB uploads & downloads)',
    '# Prerequisites: obtain free TELEGRAM_API_ID & TELEGRAM_API_HASH at https://my.telegram.org',
    '# and add them to your local (git-ignored) .env file.',
    'services:',
    '  telegram-bot-api:',
    `    image: ${image}`,
    '    container_name: tgsync-telegram-bot-api',
    '    restart: unless-stopped',
    '    environment:',
    '      TELEGRAM_API_ID: "${TELEGRAM_API_ID:?Set TELEGRAM_API_ID in .env}"',
    '      TELEGRAM_API_HASH: "${TELEGRAM_API_HASH:?Set TELEGRAM_API_HASH in .env}"',
    '      TELEGRAM_LOCAL: "1"',
    '      TELEGRAM_HTTP_IP_ADDRESS: "0.0.0.0"',
    `      TELEGRAM_HTTP_PORT: "${safePort}"`,
    '    ports:',
    `      - "${safeHost}:${safePort}:${safePort}"`,
    '    volumes:',
    `      - "${safeDataDir}:/var/lib/telegram-bot-api"`,
    '',
  ].join('\n');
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
 * Probes the configured Telegram Bot API endpoint and reports active ceilings, mode,
 * and connectivity (`REQ-ACP-015`).
 */
export async function inspectLocalBotApiStatus(config = {}, { fetchImpl = globalThis.fetch } = {}) {
  const tg = config.telegram ?? {};
  const rawBase = tg.apiBase || DEFAULT_TELEGRAM_API_BASE;
  const validation = validateTelegramApiBase(rawBase);

  const report = {
    apiBase: validation.ok ? validation.apiBase : rawBase,
    valid: validation.ok,
    validationError: validation.ok ? '' : validation.message,
    isCloud: validation.ok ? validation.isCloud : true,
    isCustomApiBase: validation.ok ? validation.isCustomApiBase : false,
    isLoopback: validation.ok ? validation.isLoopback : false,
    localMode: Boolean(tg.localMode),
    localFileRoots: Array.isArray(tg.localFileRoots) ? tg.localFileRoots : [],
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
