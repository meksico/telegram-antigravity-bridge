import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ROOT_DIR, loadConfig } from '../src/config.mjs';
import {
  buildRemindCreatedKeyboard,
  buildRemindListKeyboard,
  createRemindClient,
  detectReminderLanguage,
  formatLocalTriggerTime,
  formatRemindCreatedHtml,
  formatRemindListHtml,
  formatRemindStatusHtml,
  isValidReminderId,
  normalizeAtSpec,
  normalizeDurationSpec,
  parseRemindCommandArgs,
  resolveTgRemindBin,
} from '../src/remind.mjs';

test('normalizeDurationSpec handles EN, UK, and RU duration tokens (#60, REQ-CALL-004)', () => {
  assert.equal(normalizeDurationSpec('5m'), '5m');
  assert.equal(normalizeDurationSpec('30s'), '30s');
  assert.equal(normalizeDurationSpec('1h30m'), '1h30m');
  assert.equal(normalizeDurationSpec('2d'), '2d');
  assert.equal(normalizeDurationSpec('10хв'), '10m');
  assert.equal(normalizeDurationSpec('1год30хв'), '1h30m');
  assert.equal(normalizeDurationSpec('5мин'), '5m');
  assert.equal(normalizeDurationSpec('2ч'), '2h');
  assert.equal(normalizeDurationSpec('45сек'), '45s');
  assert.equal(normalizeDurationSpec('0m'), null);
  assert.equal(normalizeDurationSpec('abc'), null);
  assert.equal(normalizeDurationSpec('5x'), null);
});

test('normalizeAtSpec validates wall-clock and ISO-8601 timestamps (#60, REQ-CALL-004)', () => {
  assert.equal(normalizeAtSpec('9:05'), '09:05');
  assert.equal(normalizeAtSpec('18:30'), '18:30');
  assert.equal(normalizeAtSpec('23:59:59'), '23:59:59');
  assert.equal(normalizeAtSpec('2026-12-22T09:00'), '2026-12-22T09:00');
  assert.equal(normalizeAtSpec('2026-12-22T09:00:00Z'), '2026-12-22T09:00:00Z');
  assert.equal(normalizeAtSpec('25:00'), null);
  assert.equal(normalizeAtSpec('18:99'), null);
  assert.equal(normalizeAtSpec('tomorrow'), null);
});

test('parseRemindCommandArgs parses scheduling, list, cancel, status, and errors (#60, REQ-CALL-004)', () => {
  assert.deepEqual(parseRemindCommandArgs(''), { action: 'help' });
  assert.deepEqual(parseRemindCommandArgs('help'), { action: 'help' });
  assert.deepEqual(parseRemindCommandArgs('status'), { action: 'status' });
  assert.deepEqual(parseRemindCommandArgs('list'), { action: 'list', includeAll: false });
  assert.deepEqual(parseRemindCommandArgs('ls --all'), { action: 'list', includeAll: true });

  assert.deepEqual(parseRemindCommandArgs('cancel abc123def456'), {
    action: 'cancel',
    reminderId: 'abc123def456',
  });
  // Reject leading-dash flag injection on cancel
  assert.equal(parseRemindCommandArgs('cancel --all').action, 'error');
  assert.equal(parseRemindCommandArgs('cancel').action, 'error');

  // Relative UK shorthand + language detection
  assert.deepEqual(parseRemindCommandArgs('5m Перевірити воду'), {
    action: 'add',
    mode: 'in',
    timingSpec: '5m',
    text: 'Перевірити воду',
    lang: 'uk',
  });

  // Natural separated RU duration + prep word (auto-detects ru from "мин")
  assert.deepEqual(parseRemindCommandArgs('через 10 мин Проверить чайник'), {
    action: 'add',
    mode: 'in',
    timingSpec: '10m',
    text: 'Проверить чайник',
    lang: 'ru',
  });
  assert.deepEqual(parseRemindCommandArgs('через 1 год 30 хв Вимкнути духовку'), {
    action: 'add',
    mode: 'in',
    timingSpec: '1h30m',
    text: 'Вимкнути духовку',
    lang: 'uk',
  });

  // Wall-clock with explicit --lang
  assert.deepEqual(parseRemindCommandArgs('--lang ru в 18:30 Позвонить маме'), {
    action: 'add',
    mode: 'at',
    timingSpec: '18:30',
    text: 'Позвонить маме',
    lang: 'ru',
  });

  // Russian script auto-detection
  assert.equal(detectReminderLanguage('Выключить газ'), 'ru');
  assert.equal(detectReminderLanguage('Перевірити газ'), 'uk');

  // Validation errors
  assert.equal(parseRemindCommandArgs('5m').action, 'error');
  assert.equal(parseRemindCommandArgs('nonsense text').action, 'error');
  assert.equal(parseRemindCommandArgs('--lang fr 5m test').action, 'error');
  assert.equal(isValidReminderId('abc123def456'), true);
  assert.equal(isValidReminderId('-bad'), false);
});

test('createRemindClient passes safe argv without shell interpolation and handles fail-soft status (#60)', async () => {
  const calls = [];
  const fakeExec = async (file, args) => {
    calls.push({ file, args });
    if (args.includes('add')) {
      return {
        stdout: JSON.stringify({
          id: 'rem123456789',
          target_user_id: 777,
          fire_at_utc: '2026-12-21T13:30:00+00:00',
          text: '-5 degrees check',
          lang: 'uk',
          status: 'scheduled',
        }),
        stderr: '',
      };
    }
    if (args.includes('service')) {
      const err = new Error('systemctl unavailable');
      err.stderr = 'Error: systemctl not found';
      throw err;
    }
    if (args.includes('cancel')) {
      const err = new Error('exit 1');
      err.code = 1;
      err.stdout = JSON.stringify({ id: 'missing12345', cancelled: false });
      err.stderr = 'Reminder missing12345 not found';
      throw err;
    }
    return { stdout: '[]', stderr: '' };
  };

  const client = createRemindClient({
    config: {
      remind: {
        bin: '/opt/tg-remind',
        envFile: '/tmp/caller.env',
        dbPath: '/tmp/rem.db',
        timezone: 'Europe/Kyiv',
      },
    },
    execFileImpl: fakeExec,
  });

  const created = await client.add({
    mode: 'in',
    timingSpec: '5m',
    text: '-5 degrees check',
    lang: 'uk',
  });
  assert.equal(created.id, 'rem123456789');
  assert.equal(calls[0].file, '/opt/tg-remind');
  assert.ok(calls[0].args.includes('--text=-5 degrees check'));
  assert.ok(calls[0].args.includes('--in=5m'));
  assert.ok(calls[0].args.includes('--env-file=/tmp/caller.env'));
  assert.ok(calls[0].args.includes('--db=/tmp/rem.db'));

  // Fail-soft service status never throws
  const svc = await client.serviceStatus();
  assert.equal(svc.ok, false);
  assert.equal(svc.active, false);
  assert.equal(svc.state, 'unavailable');

  // Non-zero JSON cancel returns cancelled=false cleanly
  const cancelRes = await client.cancel('missing12345');
  assert.deepEqual(cancelRes, { id: 'missing12345', cancelled: false });
});

test('HTML formatters include local trigger time, cancel keyboard, and stopped-daemon warning (#60)', () => {
  const reminder = {
    id: 'a1b2c3d4e5f6',
    fire_at_utc: '2026-12-21T13:30:00+00:00',
    text: 'Перевірити <воду>',
    lang: 'uk',
    status: 'scheduled',
  };
  const localStr = formatLocalTriggerTime(reminder.fire_at_utc, 'Europe/Kyiv');
  assert.ok(localStr.includes('2026-12-21 15:30:00'));

  const htmlStopped = formatRemindCreatedHtml({
    reminder,
    serviceStatus: { ok: true, active: false, installed: true, state: 'inactive', service: 'tgsync-caller.service' },
    timezone: 'Europe/Kyiv',
    nowMs: Date.parse('2026-12-21T13:25:00Z'),
  });
  assert.ok(htmlStopped.includes('2026-12-21 15:30:00'));
  assert.ok(htmlStopped.includes('in 5m'));
  assert.ok(htmlStopped.includes('Перевірити &lt;воду&gt;'));
  assert.ok(htmlStopped.includes('Caller daemon is stopped'));

  const kb = buildRemindCreatedKeyboard(reminder.id);
  assert.equal(kb.inline_keyboard[0][0].callback_data, 'ac:rem:cancel:a1b2c3d4e5f6');
  assert.equal(kb.inline_keyboard[0][1].callback_data, 'ac:rem:list');

  const listHtml = formatRemindListHtml({
    reminders: [reminder],
    serviceStatus: { ok: true, active: true, installed: true, state: 'active' },
    timezone: 'Europe/Kyiv',
  });
  assert.ok(!listHtml.includes('Caller daemon is stopped'));
  const listKb = buildRemindListKeyboard([reminder]);
  assert.equal(listKb.inline_keyboard[0][0].callback_data, 'ac:rem:cancel:a1b2c3d4e5f6');
  assert.equal(listKb.inline_keyboard[1][0].callback_data, 'ac:rem:list');

  const statusHtml = formatRemindStatusHtml({
    serviceStatus: { ok: true, active: false, installed: false, state: 'not-found', service: 'tgsync-caller.service' },
    authStatus: { ok: true, exists: false, securePermissions: false },
    binPath: '/tmp/tg-remind',
    timezone: 'Europe/Kyiv',
  });
  assert.ok(statusHtml.includes('Not installed'));
  assert.ok(statusHtml.includes('Not authenticated'));
});

test('loadConfig reads TGSYNC_REMIND_* overrides (#60, REQ-CALL-004)', () => {
  const cfg = loadConfig({
    envFile: '/nonexistent-env-file',
    localConfigFile: '/nonexistent-local.json',
    env: {
      TGSYNC_REMIND_ENABLED: 'false',
      TGSYNC_REMIND_BIN: '/custom/tg-remind',
      TGSYNC_REMIND_DEFAULT_LANG: 'ru',
      TGSYNC_REMIND_TIMEZONE: 'UTC',
      TGSYNC_REMIND_TIMEOUT_MS: '15000',
    },
  });
  assert.equal(cfg.remind.enabled, false);
  assert.equal(cfg.remind.bin, '/custom/tg-remind');
  assert.equal(cfg.remind.defaultLang, 'ru');
  assert.equal(cfg.remind.timezone, 'UTC');
  assert.equal(cfg.remind.timeoutMs, 15000);
});

test('integration: createRemindClient schedules, lists, and cancels against real tg-remind CLI + temp SQLite DB (#60)', async (t) => {
  const binPath = resolveTgRemindBin({ rootDir: ROOT_DIR });
  if (!binPath.includes(path.sep) || !fs.existsSync(binPath)) {
    t.skip('Local services/voice-caller/.venv/bin/tg-remind not installed');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-remind-int-'));
  const dbPath = path.join(tmpDir, 'reminders.db');
  const envFile = path.join(tmpDir, 'caller.env');
  fs.writeFileSync(envFile, 'TARGET_USER_ID=987654321\nTG_CALLER_DEFAULT_LANG=uk\n', { mode: 0o600 });

  try {
    const client = createRemindClient({
      config: {
        rootDir: ROOT_DIR,
        remind: {
          bin: binPath,
          envFile,
          dbPath,
          timezone: 'Europe/Kyiv',
        },
      },
    });

    const created = await client.add({
      mode: 'in',
      timingSpec: '15m',
      text: 'Перевірити воду після інтеграційного тесту',
      lang: 'uk',
    });
    assert.ok(isValidReminderId(created.id));
    assert.equal(created.status, 'scheduled');
    assert.equal(created.lang, 'uk');

    const listed = await client.list({ includeAll: false });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, created.id);

    const cancelled = await client.cancel(created.id);
    assert.deepEqual(cancelled, { id: created.id, cancelled: true });

    const listedAfter = await client.list({ includeAll: false });
    assert.equal(listedAfter.length, 0);

    // Second cancel returns cancelled=false cleanly
    const cancelledAgain = await client.cancel(created.id);
    assert.deepEqual(cancelledAgain, { id: created.id, cancelled: false });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
