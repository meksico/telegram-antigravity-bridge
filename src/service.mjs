import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT_DIR, STATE_DIR } from './config.mjs';
import { createTelegramClientFromConfig, escapeHtml } from './telegram.mjs';

export const SYSTEMD_SERVICE_NAME = 'tgsync.service';
export const CALLER_SYSTEMD_SERVICE_NAME = 'tgsync-caller.service';
export const ALERT_SYSTEMD_UNIT_NAME = 'tgsync-alert@.service';
export const ALERT_SYSTEMD_ON_FAILURE = 'tgsync-alert@%n.service';
export const DEFAULT_SERVICE_ALERT_COOLDOWN_SECONDS = 300;
export const DEFAULT_SERVICE_WATCHDOG_INTERVAL_MS = 60_000;

const SAFE_UNIT_NAME_RE = /^[a-zA-Z0-9_.@-]{1,128}$/;
const TELEGRAM_TOKEN_RE = /\b\d{8,12}:[A-Za-z0-9_-]{20,}\b/g;
const SECRET_KV_RE =
  /\b([A-Z0-9_]*(?:TOKEN|HASH|SECRET|PASSWORD|API_KEY|AUTH_KEY)[A-Z0-9_]*)\s*([=:])\s*([^\s"',;]+)/gi;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;

export function getSystemdUnitPath(homeDir = os.homedir(), serviceName = SYSTEMD_SERVICE_NAME) {
  return path.join(homeDir, '.config', 'systemd', 'user', serviceName);
}

export function getAlertSystemdUnitPath(homeDir = os.homedir()) {
  return getSystemdUnitPath(homeDir, ALERT_SYSTEMD_UNIT_NAME);
}

export function getCallerSystemdUnitPath(homeDir = os.homedir()) {
  return getSystemdUnitPath(homeDir, CALLER_SYSTEMD_SERVICE_NAME);
}

export function isSafeUnitName(unitName) {
  return SAFE_UNIT_NAME_RE.test(String(unitName ?? '').trim());
}

export function resolveExecutable(binName = 'agy', execImpl = execFileSync) {
  try {
    const out = execImpl('which', [binName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return String(out ?? '').trim();
  } catch {
    return '';
  }
}

export function buildServicePath({
  nodePath = process.execPath,
  agyPath = '',
  currentPath = process.env.PATH || '',
} = {}) {
  const dirs = [];
  const addDir = (d) => {
    if (d && !dirs.includes(d)) dirs.push(d);
  };
  if (nodePath) addDir(path.dirname(nodePath));
  if (agyPath) addDir(path.dirname(agyPath));
  for (const part of String(currentPath).split(':')) {
    if (part) addDir(part);
  }
  addDir('/usr/local/bin');
  addDir('/usr/bin');
  addDir('/bin');
  return dirs.join(':');
}

/**
 * Generates the `tgsync.service` (`systemd --user`) unit with soft `Wants=tgsync-caller.service`
 * stack coupling and `OnFailure=tgsync-alert@%n.service` alerting (`REQ-OPS-001`).
 */
export function generateSystemdUnit({
  rootDir = ROOT_DIR,
  nodePath = process.execPath,
  agyPath = '',
  envPath = '',
  wantCaller = true,
  enableAlertUnit = true,
} = {}) {
  const servicePath = envPath || buildServicePath({ nodePath, agyPath });
  const entry = path.join(rootDir, 'bin', 'tgsync.mjs');
  const wantsLine = wantCaller
    ? `Wants=network-online.target ${CALLER_SYSTEMD_SERVICE_NAME}`
    : 'Wants=network-online.target';
  return [
    '[Unit]',
    'Description=TgSync ACP-First Telegram Host for Google Antigravity',
    'After=network-online.target',
    wantsLine,
    ...(enableAlertUnit ? [`OnFailure=${ALERT_SYSTEMD_ON_FAILURE}`] : []),
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${rootDir}`,
    `Environment="PATH=${servicePath}"`,
    'Environment="TGSYNC_DAEMON_ENGINE=acp"',
    `ExecStart=${nodePath} ${entry} daemon`,
    'Restart=always',
    'RestartSec=3',
    'StandardOutput=journal',
    'StandardError=journal',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/**
 * Generates the independent oneshot `tgsync-alert@.service` template unit invoked by systemd
 * `OnFailure=tgsync-alert@%n.service` even if `tgsync.service` itself crashes (`REQ-OPS-001`).
 */
export function generateAlertSystemdUnit({
  rootDir = ROOT_DIR,
  nodePath = process.execPath,
  agyPath = '',
  envPath = '',
} = {}) {
  const servicePath = envPath || buildServicePath({ nodePath, agyPath });
  const entry = path.join(rootDir, 'bin', 'tgsync.mjs');
  return [
    '[Unit]',
    'Description=TgSync Telegram Service Failure Alert for %i',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=oneshot',
    `WorkingDirectory=${rootDir}`,
    `Environment="PATH=${servicePath}"`,
    `ExecStart=${nodePath} ${entry} service-alert %i`,
    'StandardOutput=journal',
    'StandardError=journal',
    '',
  ].join('\n');
}

export function buildSystemctlEnv(env = process.env) {
  if (env.XDG_RUNTIME_DIR || typeof process.getuid !== 'function') {
    return env;
  }
  const candidate = `/run/user/${process.getuid()}`;
  if (fs.existsSync(path.join(candidate, 'bus'))) {
    return { ...env, XDG_RUNTIME_DIR: candidate };
  }
  return env;
}

export function installSystemdService({
  rootDir = ROOT_DIR,
  nodePath = process.execPath,
  agyBin = 'agy',
  homeDir = os.homedir(),
  execImpl = execFileSync,
  enableNow = true,
} = {}) {
  if (process.platform !== 'linux') {
    throw new Error(
      `systemd --user service installation is supported on Linux (current platform: ${process.platform})`
    );
  }

  const agyPath = resolveExecutable(agyBin, execImpl);
  const unitPath = getSystemdUnitPath(homeDir);
  const alertUnitPath = getAlertSystemdUnitPath(homeDir);
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  const content = generateSystemdUnit({ rootDir, nodePath, agyPath });
  const alertContent = generateAlertSystemdUnit({ rootDir, nodePath, agyPath });
  fs.writeFileSync(unitPath, content, { mode: 0o644 });
  fs.writeFileSync(alertUnitPath, alertContent, { mode: 0o644 });

  let systemctlActive = false;
  let systemctlError = '';
  if (enableNow) {
    const sysEnv = buildSystemctlEnv();
    try {
      execImpl('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe', env: sysEnv });
      execImpl('systemctl', ['--user', 'enable', '--now', SYSTEMD_SERVICE_NAME], {
        stdio: 'pipe',
        env: sysEnv,
      });
      systemctlActive = true;
    } catch (err) {
      systemctlError = String(err?.stderr?.toString?.() || err?.message || err).trim();
    }
  }

  return {
    unitPath,
    alertUnitPath,
    agyPath,
    systemctlActive,
    systemctlError,
  };
}

export function uninstallSystemdService({
  homeDir = os.homedir(),
  execImpl = execFileSync,
} = {}) {
  const unitPath = getSystemdUnitPath(homeDir);
  const alertUnitPath = getAlertSystemdUnitPath(homeDir);
  const sysEnv = buildSystemctlEnv();
  if (process.platform === 'linux') {
    try {
      execImpl('systemctl', ['--user', 'disable', '--now', SYSTEMD_SERVICE_NAME], {
        stdio: 'pipe',
        env: sysEnv,
      });
    } catch {
      // Ignore if not loaded
    }
  }
  let removed = false;
  if (fs.existsSync(unitPath)) {
    fs.unlinkSync(unitPath);
    removed = true;
  }
  let alertRemoved = false;
  if (fs.existsSync(alertUnitPath)) {
    fs.unlinkSync(alertUnitPath);
    alertRemoved = true;
  }
  if (process.platform === 'linux') {
    try {
      execImpl('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe', env: sysEnv });
    } catch {
      // Ignore
    }
  }
  return { unitPath, alertUnitPath, removed, alertRemoved };
}

export function inspectSystemdService({
  serviceName = SYSTEMD_SERVICE_NAME,
  homeDir = os.homedir(),
  execImpl = execFileSync,
} = {}) {
  const unitPath = getSystemdUnitPath(homeDir, serviceName);
  const installed = fs.existsSync(unitPath);
  if (!installed || process.platform !== 'linux') {
    return {
      serviceName,
      installed,
      active: false,
      state: installed ? 'installed' : 'not_installed',
      unitPath,
    };
  }
  try {
    const out = execImpl('systemctl', ['--user', 'is-active', serviceName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildSystemctlEnv(),
    });
    const state = String(out ?? '').trim() || 'unknown';
    return { serviceName, installed, active: state === 'active', state, unitPath };
  } catch (err) {
    const state = String(err?.stdout?.toString?.() || '').trim() || 'inactive';
    return { serviceName, installed, active: false, state, unitPath };
  }
}

export function inspectCallerSystemdService(opts = {}) {
  return inspectSystemdService({ ...opts, serviceName: CALLER_SYSTEMD_SERVICE_NAME });
}

/**
 * Redacts Telegram bot tokens, Bearer tokens, and secret KEY=VALUE assignments from log excerpts.
 */
export function redactSensitiveLogText(rawText) {
  return String(rawText ?? '')
    .replace(TELEGRAM_TOKEN_RE, '<REDACTED_TOKEN>')
    .replace(SECRET_KV_RE, '$1$2<REDACTED>')
    .replace(BEARER_RE, '$1 <REDACTED>');
}

/**
 * Collects sanitized systemd unit state and recent journal lines for a failing service (`REQ-OPS-001`).
 */
export function collectServiceFailureDiagnostics({
  unitName,
  maxLogLines = 8,
  execImpl = execFileSync,
} = {}) {
  const cleaned = String(unitName ?? '').trim();
  if (!isSafeUnitName(cleaned)) {
    throw new Error(`Invalid systemd unit name: ${cleaned}`);
  }
  const sysEnv = buildSystemctlEnv();
  const props = {
    ActiveState: 'unknown',
    SubState: 'unknown',
    Result: 'unknown',
    ExecMainStatus: '',
    NRestarts: '0',
  };

  try {
    const out = execImpl(
      'systemctl',
      [
        '--user',
        'show',
        cleaned,
        '--property=ActiveState,SubState,Result,ExecMainStatus,NRestarts',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: sysEnv }
    );
    for (const line of String(out ?? '').split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      if (key in props) props[key] = val;
    }
  } catch {
    // Fail-soft when systemctl is unavailable (e.g. non-systemd test host)
  }

  let logLines = [];
  const lineLimit = Math.max(1, Math.min(20, Number(maxLogLines) || 8));
  try {
    const out = execImpl(
      'journalctl',
      ['--user', '-u', cleaned, '-n', String(lineLimit), '--no-pager', '-o', 'short-iso'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: sysEnv }
    );
    logLines = redactSensitiveLogText(out)
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean)
      .slice(-lineLimit);
  } catch {
    logLines = [];
  }

  return {
    unitName: cleaned,
    activeState: props.ActiveState,
    subState: props.SubState,
    result: props.Result,
    exitStatus: props.ExecMainStatus,
    restarts: props.NRestarts,
    logExcerpt: logLines.join('\n').slice(0, 1800),
  };
}

export function formatServiceAlertHtml({
  unitName,
  diagnostics = null,
  hostname = os.hostname(),
  reason = 'failed',
} = {}) {
  const isRecovered = reason === 'recovered';
  const heading = isRecovered
    ? `✅ <b>Service Recovered:</b> <code>${escapeHtml(unitName)}</code>`
    : `🚨 <b>Service Alert:</b> <code>${escapeHtml(unitName)}</code>`;

  const stateSummary = diagnostics
    ? `${diagnostics.activeState}/${diagnostics.subState}`
    : isRecovered
      ? 'active/running'
      : 'inactive';

  const lines = [
    heading,
    '',
    `<b>Host:</b> <code>${escapeHtml(hostname)}</code>`,
    `<b>State:</b> <code>${escapeHtml(stateSummary)}</code>` +
      (diagnostics?.result && diagnostics.result !== 'unknown'
        ? ` · <b>Result:</b> <code>${escapeHtml(diagnostics.result)}</code>`
        : '') +
      (diagnostics?.exitStatus ? ` · <b>Exit:</b> <code>${escapeHtml(diagnostics.exitStatus)}</code>` : '') +
      (diagnostics?.restarts && diagnostics.restarts !== '0'
        ? ` · <b>Restarts:</b> <code>${escapeHtml(diagnostics.restarts)}</code>`
        : ''),
  ];

  if (!isRecovered && diagnostics?.logExcerpt) {
    lines.push('', '<b>Recent logs:</b>', `<pre>${escapeHtml(diagnostics.logExcerpt)}</pre>`);
  }

  if (!isRecovered) {
    lines.push(
      '',
      `<b>Recover:</b> <code>systemctl --user restart ${escapeHtml(unitName)}</code>`
    );
  }

  return lines.join('\n');
}

function getAlertStateFile(stateDir = STATE_DIR) {
  return path.join(stateDir, 'service_alerts.json');
}

function readAlertState(stateDir = STATE_DIR) {
  const filePath = getAlertStateFile(stateDir);
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeAlertState(state, stateDir = STATE_DIR) {
  const filePath = getAlertStateFile(stateDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/**
 * Sends a rate-limited Telegram alert for a failed or recovered systemd unit (`REQ-OPS-001`).
 */
export async function sendServiceFailureAlert({
  unitName,
  config,
  reason = 'failed',
  dryRun = false,
  force = false,
  nowMs = Date.now(),
  execImpl = execFileSync,
  tgClient = null,
} = {}) {
  const cleanedUnit = String(unitName ?? '').trim();
  if (!isSafeUnitName(cleanedUnit)) {
    throw new Error(`Invalid systemd unit name: ${cleanedUnit}`);
  }

  const stateDir = config?.stateDir || STATE_DIR;
  const cooldownSeconds =
    Number.isInteger(config?.serviceWatchdog?.alertCooldownSeconds) &&
    config.serviceWatchdog.alertCooldownSeconds >= 30
      ? config.serviceWatchdog.alertCooldownSeconds
      : DEFAULT_SERVICE_ALERT_COOLDOWN_SECONDS;

  const diagnostics = collectServiceFailureDiagnostics({
    unitName: cleanedUnit,
    execImpl,
  });
  const html = formatServiceAlertHtml({
    unitName: cleanedUnit,
    diagnostics,
    reason,
  });

  if (dryRun) {
    return { sent: false, dryRun: true, reason: 'dry_run', unitName: cleanedUnit, html, diagnostics };
  }

  const state = readAlertState(stateDir);
  const lastEntry = state[cleanedUnit];
  const elapsedMs = lastEntry?.lastSentAt ? nowMs - Number(lastEntry.lastSentAt) : Infinity;
  if (!force && reason !== 'recovered' && elapsedMs < cooldownSeconds * 1000) {
    return {
      sent: false,
      dryRun: false,
      reason: 'cooldown',
      unitName: cleanedUnit,
      nextAllowedAt: Number(lastEntry.lastSentAt) + cooldownSeconds * 1000,
    };
  }

  const chatId = String(config?.chatId ?? '').trim();
  if (!chatId || (!tgClient && !config?.botToken)) {
    return {
      sent: false,
      dryRun: false,
      reason: 'missing_telegram_config',
      unitName: cleanedUnit,
      html,
    };
  }

  const client = tgClient ?? createTelegramClientFromConfig(config);
  const threadId = config?.routing?.defaultThreadId ?? null;
  await client.sendMessage({
    chatId,
    messageThreadId: threadId,
    html,
    disableNotification: reason === 'recovered',
  });

  state[cleanedUnit] = {
    lastSentAt: nowMs,
    lastReason: reason,
    lastState: diagnostics.activeState,
  };
  writeAlertState(state, stateDir);

  return {
    sent: true,
    dryRun: false,
    reason,
    unitName: cleanedUnit,
    html,
    diagnostics,
  };
}

/**
 * Lightweight runtime watchdog monitoring `tgsync-caller.service` inside `tgsync.service`
 * (`REQ-OPS-001`). Fires once on `active -> down` transition and once on `down -> active` recovery.
 */
export function createServiceWatchdog({
  config,
  tgClient,
  serviceName = CALLER_SYSTEMD_SERVICE_NAME,
  inspectImpl = () => inspectSystemdService({ serviceName }),
  sendAlertImpl = sendServiceFailureAlert,
  intervalMs = null,
  logger = console,
} = {}) {
  let timer = null;
  let initialized = false;
  let lastActive = null;
  let downAlerted = false;
  let inFlight = false;

  async function tick() {
    if (inFlight) return { skipped: true, reason: 'in_flight' };
    inFlight = true;
    try {
      const status = inspectImpl();
      if (!status?.installed) {
        initialized = true;
        lastActive = null;
        downAlerted = false;
        return { installed: false, active: false, action: 'noop' };
      }

      if (!initialized) {
        initialized = true;
        lastActive = Boolean(status.active);
        if (!status.active) {
          downAlerted = true;
          await sendAlertImpl({
            unitName: serviceName,
            config,
            tgClient,
            reason: 'down',
          }).catch((err) => {
            logger?.error?.('[tgsync] Service watchdog alert failed:', err?.message || err);
          });
          return { installed: true, active: false, action: 'alert_initial_down' };
        }
        return { installed: true, active: true, action: 'baseline_active' };
      }

      if (lastActive && !status.active) {
        lastActive = false;
        downAlerted = true;
        await sendAlertImpl({
          unitName: serviceName,
          config,
          tgClient,
          reason: 'down',
        }).catch((err) => {
          logger?.error?.('[tgsync] Service watchdog alert failed:', err?.message || err);
        });
        return { installed: true, active: false, action: 'alert_down' };
      }

      if (!lastActive && status.active) {
        lastActive = true;
        if (downAlerted) {
          downAlerted = false;
          await sendAlertImpl({
            unitName: serviceName,
            config,
            tgClient,
            reason: 'recovered',
            force: true,
          }).catch((err) => {
            logger?.error?.('[tgsync] Service watchdog recovery notice failed:', err?.message || err);
          });
          return { installed: true, active: true, action: 'alert_recovered' };
        }
        return { installed: true, active: true, action: 'became_active' };
      }

      return { installed: true, active: Boolean(status.active), action: 'unchanged' };
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if (timer) return;
    const ms =
      Number.isInteger(intervalMs) && intervalMs >= 1000
        ? intervalMs
        : config?.serviceWatchdog?.intervalMs ?? DEFAULT_SERVICE_WATCHDOG_INTERVAL_MS;
    // Initial check after a short grace period so Wants=tgsync-caller.service can finish booting.
    const initialTimer = setTimeout(() => {
      tick().catch(() => {});
    }, Math.min(15_000, ms));
    initialTimer.unref?.();
    timer = setInterval(() => {
      tick().catch(() => {});
    }, ms);
    timer.unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    tick,
    start,
    stop,
    getState: () => ({ initialized, lastActive, downAlerted }),
  };
}
