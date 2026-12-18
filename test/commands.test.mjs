import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  TELEGRAM_MAX_COMMANDS,
  TELEGRAM_MAX_COMMAND_LENGTH,
  TELEGRAM_MAX_DESCRIPTION_LENGTH,
  buildMergedTelegramCommands,
  discoverSharedSkillCommands,
  loadCachedAcpCommands,
  normalizeCompactCommandKey,
  rewriteInboundSlashCommand,
  sanitizeTelegramCommandDescription,
  sanitizeTelegramCommandName,
  saveCachedAcpCommands,
} from '../src/commands.mjs';
import { BOT_COMMANDS, createAcpTelegramController } from '../src/acp-daemon.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeTgClient() {
  const sentMessages = [];
  const setMyCommandsCalls = [];
  let nextMsgId = 100;

  return {
    sentMessages,
    setMyCommandsCalls,
    async sendMessage(payload) {
      const message_id = nextMsgId++;
      sentMessages.push({ ...payload, message_id });
      return { message_id };
    },
    async editMessageText(payload) {
      return { message_id: payload.messageId };
    },
    async deleteMessage() {
      return true;
    },
    async sendChatAction() {
      return true;
    },
    async answerCallbackQuery() {
      return true;
    },
    async setMyCommands({ commands }) {
      setMyCommandsCalls.push(commands);
      return true;
    },
  };
}

class FakeAcpClient extends EventEmitter {
  constructor() {
    super();
    this.prompts = [];
    this.sessionCounter = 0;
    this.serverInfo = { name: 'Fake ACP', version: '1.6.0' };
  }

  isAlive() {
    return true;
  }

  getDiagnostics() {
    return { alive: true, pid: 1234, initialized: true, serverInfo: this.serverInfo, recentStderr: [] };
  }

  onPermissionRequest() {}
  onServerRequest() {}

  async ensureReady() {
    return { agentInfo: this.serverInfo };
  }

  async newSession() {
    const sessionId = `sess-${++this.sessionCounter}`;
    return { sessionId, configOptions: [] };
  }

  async resumeSession({ sessionId }) {
    // Emit available_commands_update during session/resume while resumingSessions is active
    this.emit('session_update', {
      sessionId,
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'plan', description: 'Plan carefully before executing a task.' },
          { name: 'grill-me', description: 'Interview me to align on a plan.' },
          { name: 'grill-me', description: 'Duplicate skill entry should be deduped.' },
          { name: 'ai-slop-text-check', description: 'Evaluate text for AI writing patterns.' },
        ],
      },
    });
    return { sessionId, configOptions: [] };
  }

  async prompt({ sessionId, prompt }) {
    this.prompts.push({ sessionId, prompt });
    this.emit('session_update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Echo: ${prompt[0]?.text || ''}` },
      },
    });
    return { stopReason: 'end_turn' };
  }

  async cancel() {}
  async close() {}
}

test('REQ-ACP-020: sanitizeTelegramCommandName & description enforce Telegram Bot API rules', () => {
  assert.equal(sanitizeTelegramCommandName('grill-me'), 'grill_me');
  assert.equal(sanitizeTelegramCommandName('/AI-Slop-Text-Check'), 'ai_slop_text_check');
  assert.equal(sanitizeTelegramCommandName('foo..bar---baz'), 'foo_bar_baz');
  assert.equal(sanitizeTelegramCommandName('---'), '');
  assert.equal(sanitizeTelegramCommandName(''), '');

  const veryLong = sanitizeTelegramCommandName('this-is-a-very-long-skill-name-exceeding-telegram-limits');
  assert.ok(veryLong.length <= TELEGRAM_MAX_COMMAND_LENGTH);
  assert.match(veryLong, /^[a-z0-9_]{1,32}$/);
  assert.ok(!veryLong.endsWith('_'));

  assert.equal(normalizeCompactCommandKey('grill-me'), 'grillme');
  assert.equal(normalizeCompactCommandKey('ai_slop-text-check'), 'aisloptextcheck');

  const desc = sanitizeTelegramCommandDescription('Line 1\n\t  Line 2   '.repeat(30), 'grill-me');
  assert.ok(desc.length <= TELEGRAM_MAX_DESCRIPTION_LENGTH);
  assert.ok(!desc.includes('\n'));
  assert.ok(desc.endsWith('…'));
  assert.equal(sanitizeTelegramCommandDescription('', 'grill-me'), 'Antigravity /grill-me');
});

test('REQ-ACP-020: buildMergedTelegramCommands preserves builtins, deduplicates, enforces 100-cap & guards ambiguous compact aliases', () => {
  const builtins = [
    { command: 'status', description: 'Show status' },
    { command: 'help', description: 'Show help' },
  ];
  const acpCommands = [
    { name: 'status', description: 'Should NOT override TgSync builtin' },
    { name: 'plan', description: 'Plan carefully' },
    { name: 'grill-me', description: 'Interview me to align on a plan.' },
    { name: 'grill-me', description: 'A relentless interview to sharpen a plan or design.' },
    { name: 'foo-bar', description: 'First ambiguous compact candidate' },
    { name: 'foob-ar', description: 'Second ambiguous compact candidate' },
    { name: 'bad name with spaces', description: 'Should be skipped' },
  ];

  // Add >100 dynamic commands to verify Telegram 100-command cap while retaining rewrite maps
  for (let i = 1; i <= 105; i++) {
    acpCommands.push({ name: `custom-skill-${i}`, description: `Skill ${i}` });
  }

  const merged = buildMergedTelegramCommands({ builtinCommands: builtins, acpCommands });

  assert.equal(merged.commands.length, TELEGRAM_MAX_COMMANDS);
  assert.equal(merged.commands[0].command, 'status');
  assert.equal(merged.commands[0].description, 'Show status');
  assert.equal(merged.commands[1].command, 'help');

  const grillEntry = merged.commands.find((c) => c.command === 'grill_me');
  assert.ok(grillEntry, 'grill-me should be registered as grill_me');
  assert.equal(grillEntry.description, 'Interview me to align on a plan.');
  assert.equal(merged.commands.filter((c) => c.command === 'grill_me').length, 1);

  assert.equal(merged.tgToAcp.get('grill_me'), 'grill-me');
  assert.equal(merged.compactToAcp.get('grillme'), 'grill-me');
  assert.equal(merged.compactToAcp.has('foobar'), false, 'ambiguous compact alias must not guess');
  assert.equal(merged.tgToAcp.get('custom_skill_105'), 'custom-skill-105');
});

test('REQ-ACP-020: rewriteInboundSlashCommand handles underscores, compact aliases, @BotName mentions & ignores paths', () => {
  const registry = buildMergedTelegramCommands({
    builtinCommands: BOT_COMMANDS,
    acpCommands: [
      { name: 'plan', description: 'Plan carefully' },
      { name: 'grill-me', description: 'Interview me' },
      { name: 'academic-pptx', description: 'Build academic slides' },
    ],
  });

  assert.equal(rewriteInboundSlashCommand('/grill_me review my SRS', registry), '/grill-me review my SRS');
  assert.equal(rewriteInboundSlashCommand('/grillme review my SRS', registry), '/grill-me review my SRS');
  assert.equal(rewriteInboundSlashCommand('/grill_me@MyBot review my SRS', registry), '/grill-me review my SRS');
  assert.equal(rewriteInboundSlashCommand('/grill-me@MyBot review my SRS', registry), '/grill-me review my SRS');
  assert.equal(rewriteInboundSlashCommand('/grill_me', registry), '/grill-me');
  assert.equal(rewriteInboundSlashCommand('/plan@MyBot\nline 2', registry), '/plan\nline 2');
  assert.equal(rewriteInboundSlashCommand('/academic_pptx make deck', registry), '/academic-pptx make deck');

  // Non-matching commands & filesystem paths stay completely untouched
  assert.equal(rewriteInboundSlashCommand('/home/dev/projects/TgSync/README.md', registry), '/home/dev/projects/TgSync/README.md');
  assert.equal(rewriteInboundSlashCommand('/unknown_cmd hello', registry), '/unknown_cmd hello');
  assert.equal(rewriteInboundSlashCommand('regular message text', registry), 'regular message text');
});

test('REQ-ACP-020: cache persistence and shared-only cold-start skill discovery', () => {
  const tmpDir = makeTempDir('tgsync-cmd-store-');
  const stateDir = path.join(tmpDir, 'state');
  const skillsDir = path.join(tmpDir, 'skills');

  try {
    fs.mkdirSync(path.join(skillsDir, 'grill-me'), { recursive: true });
    fs.writeFileSync(
      path.join(skillsDir, 'grill-me', 'SKILL.md'),
      '---\nname: grill-me\ndescription: "A relentless interview to sharpen a plan."\ndisable-model-invocation: true\n---\n'
    );
    fs.mkdirSync(path.join(skillsDir, 'academic-pptx'), { recursive: true });
    fs.writeFileSync(
      path.join(skillsDir, 'academic-pptx', 'SKILL.md'),
      '---\nname: academic-pptx\ndescription: Create academic slide decks.\n---\n'
    );

    const seeded = discoverSharedSkillCommands(skillsDir);
    assert.deepEqual(
      seeded.map((c) => c.name),
      ['academic-pptx', 'grill-me']
    );

    assert.deepEqual(loadCachedAcpCommands(stateDir), []);
    saveCachedAcpCommands(
      [
        { name: 'plan', description: 'Plan carefully' },
        { name: 'grill-me', description: 'Interview me' },
      ],
      stateDir
    );
    const loaded = loadCachedAcpCommands(stateDir);
    assert.deepEqual(
      loaded.map((c) => c.name),
      ['plan', 'grill-me']
    );
    const stat = fs.statSync(path.join(stateDir, 'acp_commands.json'));
    assert.equal(stat.mode & 0o777, 0o600);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-020: controller syncs available_commands_update (including during resume), rewrites inbound commands, updates /help & survives restarts', async () => {
  const tmpDir = makeTempDir('tgsync-cmd-ctrl-');
  const stateDir = path.join(tmpDir, 'state');
  const skillsDir = path.join(tmpDir, 'skills');
  const workspaceDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(path.join(skillsDir, 'grill-me'), { recursive: true });
  fs.writeFileSync(
    path.join(skillsDir, 'grill-me', 'SKILL.md'),
    '---\nname: grill-me\ndescription: Relentless interview.\n---\n'
  );

  try {
    const config = {
      botToken: 'test-token',
      chatId: '42',
      allowedUserIds: ['7'],
      stateDir,
      rootDir: workspaceDir,
      acp: { defaultWorkspace: workspaceDir, defaultMode: 'default', verbosity: 'quiet' },
      registry: { enabled: false },
    };

    const tgClient = makeFakeTgClient();
    const acpClient = new FakeAcpClient();
    const controller = createAcpTelegramController({
      config,
      tgClient,
      acpClient,
      sharedSkillsDir: skillsDir,
    });

    // 1. Cold-start sync registers BOT_COMMANDS + shared skill seed (grill_me)
    const initialSync = await controller.syncTelegramCommands({ force: true });
    assert.equal(initialSync.synced, true);
    assert.equal(tgClient.setMyCommandsCalls.length, 1);
    assert.ok(tgClient.setMyCommandsCalls[0].some((c) => c.command === 'grill_me'));

    // 2. ACP emits available_commands_update (even before topic/session mapping exists)
    acpClient.emit('session_update', {
      sessionId: 'sess-unmapped',
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'plan', description: 'Plan carefully before executing.' },
          { name: 'grill-me', description: 'Interview me to align on a plan.' },
          { name: 'future-super-skill', description: 'Dynamically discovered skill.' },
        ],
      },
    });
    await controller.syncTelegramCommands();

    assert.equal(tgClient.setMyCommandsCalls.length, 2);
    const latestMenu = tgClient.setMyCommandsCalls[1];
    assert.ok(latestMenu.some((c) => c.command === 'plan'));
    assert.ok(latestMenu.some((c) => c.command === 'grill_me'));
    assert.ok(latestMenu.some((c) => c.command === 'future_super_skill'));

    // 3. Re-emitting identical commands does NOT spam Telegram setMyCommands
    acpClient.emit('session_update', {
      sessionId: 'sess-unmapped',
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'plan', description: 'Plan carefully before executing.' },
          { name: 'grill-me', description: 'Interview me to align on a plan.' },
          { name: 'future-super-skill', description: 'Dynamically discovered skill.' },
        ],
      },
    });
    await controller.syncTelegramCommands();
    assert.equal(tgClient.setMyCommandsCalls.length, 2);

    // 4. Inbound /grill_me, /grillme, /grill_me@Bot, and /futuresuperskill rewrite cleanly
    for (const rawText of [
      '/grill_me stress test this',
      '/grillme stress test this',
      '/grill_me@TgSyncBot stress test this',
      '/futuresuperskill run now',
    ]) {
      const turn = await controller.handleMessage({
        chat: { id: 42, type: 'private' },
        from: { id: 7, is_bot: false },
        text: rawText,
      });
      await turn.turnPromise;
    }

    assert.deepEqual(
      acpClient.prompts.map((p) => p.prompt[0].text),
      [
        '/grill-me stress test this',
        '/grill-me stress test this',
        '/grill-me stress test this',
        '/future-super-skill run now',
      ]
    );

    // 5. /help displays dynamically synced Antigravity commands
    await controller.handleMessage({
      chat: { id: 42, type: 'private' },
      from: { id: 7, is_bot: false },
      text: '/help',
    });
    const helpMsg = tgClient.sentMessages.at(-1);
    assert.match(helpMsg.html, /Antigravity Commands &amp; Skills \(3 synced\)/);
    assert.match(helpMsg.html, /\/grill_me/);
    assert.match(helpMsg.html, /\/future_super_skill/);

    // 6. Fresh controller restart immediately loads cached .state/acp_commands.json
    //    AND captures new available_commands_update emitted during session/resume
    const tgClient2 = makeFakeTgClient();
    const acpClient2 = new FakeAcpClient();
    const controller2 = createAcpTelegramController({
      config,
      tgClient: tgClient2,
      acpClient: acpClient2,
      sharedSkillsDir: path.join(tmpDir, 'nonexistent-skills'),
    });
    assert.equal(
      controller2.getCommandRegistry().tgToAcp.get('future_super_skill'),
      'future-super-skill',
      'restarted controller must hydrate cached ACP commands before first turn'
    );

    const resumedTurn = await controller2.handleMessage({
      chat: { id: 42, type: 'private' },
      from: { id: 7, is_bot: false },
      text: '/grillme after restart',
    });
    await resumedTurn.turnPromise;
    assert.equal(acpClient2.prompts[0].prompt[0].text, '/grill-me after restart');
    // resumeSession emitted ai-slop-text-check while resumingSessions was active
    assert.equal(
      controller2.getCommandRegistry().tgToAcp.get('ai_slop_text_check'),
      'ai-slop-text-check'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
