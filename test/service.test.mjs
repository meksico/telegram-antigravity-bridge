import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  discoverWorkspaces,
  getTopicBinding,
  resolveWorkspaceInput,
  upsertTopicBinding,
} from '../src/session-store.mjs';
import { loadConfig } from '../src/config.mjs';
import {
  ALERT_SYSTEMD_ON_FAILURE,
  CALLER_SYSTEMD_SERVICE_NAME,
  buildServicePath,
  collectServiceFailureDiagnostics,
  createServiceWatchdog,
  generateAlertSystemdUnit,
  generateSystemdUnit,
  inspectCallerSystemdService,
  inspectSystemdService,
  installSystemdService,
  isSafeUnitName,
  redactSensitiveLogText,
  sendServiceFailureAlert,
  uninstallSystemdService,
} from '../src/service.mjs';

test('session-store persists topic bindings and discovers/resolves workspaces', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-store-'));
  const projectsRoot = path.join(tmpDir, 'projects');
  const alphaDir = path.join(projectsRoot, 'AlphaApp');
  const betaDir = path.join(projectsRoot, 'BetaApi');
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(alphaDir, { recursive: true });
  fs.mkdirSync(betaDir, { recursive: true });

  try {
    const saved = upsertTopicBinding(
      '-100123',
      42,
      { sessionId: 'sid-1', cwd: alphaDir, mode: 'default' },
      stateDir
    );
    assert.equal(saved.projectName, 'AlphaApp');
    const loaded = getTopicBinding('-100123', 42, stateDir);
    assert.equal(loaded.sessionId, 'sid-1');
    assert.equal(loaded.cwd, alphaDir);

    const cfg = { acp: { projectsRoot, defaultWorkspace: alphaDir }, routing: { projects: {} } };
    const found = discoverWorkspaces(cfg);
    assert.deepEqual(
      found.map((w) => w.name),
      ['AlphaApp', 'BetaApi']
    );

    assert.equal(resolveWorkspaceInput('betaapi', cfg)?.name, 'BetaApi');
    assert.equal(resolveWorkspaceInput(alphaDir, cfg)?.name, 'AlphaApp');
    assert.equal(resolveWorkspaceInput('does-not-exist', cfg), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('service.mjs generates valid systemd unit and installs/inspects/uninstalls cleanly', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-svc-'));
  try {
    const svcPath = buildServicePath({
      nodePath: '/usr/bin/node',
      agyPath: '/home/dev/.local/bin/agy',
      currentPath: '/usr/bin:/bin',
    });
    assert.ok(svcPath.includes('/home/dev/.local/bin'));
    assert.ok(svcPath.includes('/usr/bin'));

    const unit = generateSystemdUnit({
      rootDir: '/home/dev/projects/TgSync',
      nodePath: '/usr/bin/node',
      agyPath: '/home/dev/.local/bin/agy',
    });
    assert.ok(unit.includes('ExecStart=/usr/bin/node /home/dev/projects/TgSync/bin/tgsync.mjs daemon'));
    assert.ok(unit.includes('Environment="TGSYNC_DAEMON_ENGINE=acp"'));
    assert.ok(unit.includes('Restart=always'));
    assert.ok(unit.includes(`Wants=network-online.target ${CALLER_SYSTEMD_SERVICE_NAME}`));
    assert.ok(unit.includes(`OnFailure=${ALERT_SYSTEMD_ON_FAILURE}`));

    const alertUnit = generateAlertSystemdUnit({
      rootDir: '/home/dev/projects/TgSync',
      nodePath: '/usr/bin/node',
      agyPath: '/home/dev/.local/bin/agy',
    });
    assert.ok(alertUnit.includes('Type=oneshot'));
    assert.ok(
      alertUnit.includes('ExecStart=/usr/bin/node /home/dev/projects/TgSync/bin/tgsync.mjs service-alert %i')
    );

    const execCalls = [];
    const mockExec = (cmd, args) => {
      execCalls.push([cmd, ...args]);
      if (cmd === 'which') return '/usr/local/bin/agy\n';
      if (args.includes('is-active')) return 'active\n';
      return '';
    };

    if (process.platform === 'linux') {
      const installed = installSystemdService({
        rootDir: '/home/dev/projects/TgSync',
        homeDir: tmpHome,
        execImpl: mockExec,
      });
      assert.equal(installed.systemctlActive, true);
      assert.ok(fs.existsSync(installed.unitPath));
      assert.ok(fs.existsSync(installed.alertUnitPath));

      const status = inspectSystemdService({ homeDir: tmpHome, execImpl: mockExec });
      assert.equal(status.installed, true);
      assert.equal(status.active, true);

      const callerStatus = inspectCallerSystemdService({ homeDir: tmpHome, execImpl: mockExec });
      assert.equal(callerStatus.installed, false);
      assert.equal(callerStatus.active, false);

      const removed = uninstallSystemdService({ homeDir: tmpHome, execImpl: mockExec });
      assert.equal(removed.removed, true);
      assert.equal(removed.alertRemoved, true);
      assert.equal(fs.existsSync(installed.unitPath), false);
      assert.equal(fs.existsSync(installed.alertUnitPath), false);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('REQ-OPS-001 (#69): failure diagnostics redact secrets, enforce cooldown & support dry-run', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-alert-'));
  try {
    assert.equal(isSafeUnitName('tgsync-caller.service'), true);
    assert.equal(isSafeUnitName('bad;rm -rf /'), false);

    const redacted = redactSensitiveLogText(
      'Failed TG_API_HASH=abc123secret bot 123456789:AAH_super_secret_token_value Bearer eyJhbGciOiJ9'
    );
    assert.ok(!redacted.includes('abc123secret'));
    assert.ok(!redacted.includes('AAH_super_secret_token_value'));
    assert.ok(!redacted.includes('eyJhbGciOiJ9'));
    assert.ok(redacted.includes('<REDACTED>'));
    assert.ok(redacted.includes('<REDACTED_TOKEN>'));

    const mockExec = (cmd) => {
      if (cmd === 'systemctl') {
        return 'ActiveState=failed\nSubState=failed\nResult=exit-code\nExecMainStatus=1\nNRestarts=3\n';
      }
      if (cmd === 'journalctl') {
        return '2026-12-21T14:00:00Z host tg-remind: crash FALLBACK_BOT_TOKEN=987654321:XYZ_very_secret_bot_token_1234\n';
      }
      return '';
    };

    const diag = collectServiceFailureDiagnostics({
      unitName: 'tgsync-caller.service',
      execImpl: mockExec,
    });
    assert.equal(diag.activeState, 'failed');
    assert.equal(diag.exitStatus, '1');
    assert.ok(!diag.logExcerpt.includes('XYZ_very_secret_bot_token_1234'));

    const sent = [];
    const mockTg = {
      async sendMessage(payload) {
        sent.push(payload);
        return { message_id: sent.length };
      },
    };
    const cfg = {
      stateDir: tmpState,
      chatId: '777',
      routing: { defaultThreadId: null },
      serviceWatchdog: { alertCooldownSeconds: 300 },
    };

    // 1. Dry run returns HTML without sending or setting cooldown
    const dryRes = await sendServiceFailureAlert({
      unitName: 'tgsync-caller.service',
      config: cfg,
      dryRun: true,
      execImpl: mockExec,
      tgClient: mockTg,
    });
    assert.equal(dryRes.sent, false);
    assert.equal(dryRes.dryRun, true);
    assert.ok(dryRes.html.includes('Service Alert'));
    assert.equal(sent.length, 0);

    // 2. First real alert dispatches and writes cooldown state
    const t0 = 1_700_000_000_000;
    const first = await sendServiceFailureAlert({
      unitName: 'tgsync-caller.service',
      config: cfg,
      nowMs: t0,
      execImpl: mockExec,
      tgClient: mockTg,
    });
    assert.equal(first.sent, true);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].html.includes('tgsync-caller.service'));

    // 3. Repeat alert within cooldown is suppressed
    const second = await sendServiceFailureAlert({
      unitName: 'tgsync-caller.service',
      config: cfg,
      nowMs: t0 + 60_000,
      execImpl: mockExec,
      tgClient: mockTg,
    });
    assert.equal(second.sent, false);
    assert.equal(second.reason, 'cooldown');
    assert.equal(sent.length, 1);

    // 4. Recovery notice bypasses cooldown
    const recovered = await sendServiceFailureAlert({
      unitName: 'tgsync-caller.service',
      config: cfg,
      reason: 'recovered',
      nowMs: t0 + 70_000,
      execImpl: mockExec,
      tgClient: mockTg,
    });
    assert.equal(recovered.sent, true);
    assert.equal(sent.length, 2);
    assert.ok(sent[1].html.includes('Service Recovered'));
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('REQ-OPS-001 (#69): createServiceWatchdog alerts on active->down and recovery only', async () => {
  let state = { installed: false, active: false, state: 'not_installed' };
  const alerts = [];

  const wd = createServiceWatchdog({
    config: { chatId: '777' },
    tgClient: {},
    inspectImpl: () => state,
    sendAlertImpl: async (opts) => {
      alerts.push(opts.reason);
      return { sent: true };
    },
  });

  // Not installed -> noop
  assert.equal((await wd.tick()).action, 'noop');
  assert.equal(alerts.length, 0);

  // Installed & active -> silent baseline
  state = { installed: true, active: true, state: 'active' };
  assert.equal((await wd.tick()).action, 'became_active');
  assert.equal(alerts.length, 0);

  // Drops -> fires one down alert
  state = { installed: true, active: false, state: 'failed' };
  assert.equal((await wd.tick()).action, 'alert_down');
  assert.deepEqual(alerts, ['down']);

  // Still down -> stays debounced
  assert.equal((await wd.tick()).action, 'unchanged');
  assert.deepEqual(alerts, ['down']);

  // Recovers -> fires recovery notice
  state = { installed: true, active: true, state: 'active' };
  assert.equal((await wd.tick()).action, 'alert_recovered');
  assert.deepEqual(alerts, ['down', 'recovered']);

  // Verify loadConfig reads TGSYNC_WATCHDOG_* overrides
  const cfg = loadConfig({
    envFile: '/nonexistent-env',
    localConfigFile: '/nonexistent-local',
    env: {
      TGSYNC_WATCHDOG_ENABLED: 'false',
      TGSYNC_WATCHDOG_INTERVAL_MS: '30000',
      TGSYNC_ALERT_COOLDOWN_SECONDS: '120',
    },
  });
  assert.equal(cfg.serviceWatchdog.enabled, false);
  assert.equal(cfg.serviceWatchdog.intervalMs, 30000);
  assert.equal(cfg.serviceWatchdog.alertCooldownSeconds, 120);
});
