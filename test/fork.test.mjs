import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BOT_COMMANDS, createAcpTelegramController } from '../src/acp-daemon.mjs';
import {
  buildForkTopicName,
  buildTelegramMessageDeepLink,
  extractLiveTopicMetaFromMessage,
  extractLiveTopicNameFromMessage,
  generateForkShortId,
  mergeTopicMetadata,
  parseForkCommandArgs,
  resolveForkAnchorMessageId,
  stripForkDecorations,
} from '../src/fork.mjs';
import { getTopicBinding, upsertTopicBinding } from '../src/session-store.mjs';

function createMockTgClient({ createForumTopicImpl = null } = {}) {
  let nextMsgId = 500;
  let nextThreadId = 9000;
  const sent = [];
  const edited = [];
  const deleted = [];
  const createdTopics = [];

  return {
    sent,
    edited,
    deleted,
    createdTopics,
    async createForumTopic(req) {
      if (typeof createForumTopicImpl === 'function') {
        return createForumTopicImpl(req);
      }
      const id = ++nextThreadId;
      const topic = {
        message_thread_id: id,
        name: req.name,
        ...(req.iconColor != null ? { icon_color: req.iconColor } : {}),
        ...(req.iconCustomEmojiId ? { icon_custom_emoji_id: req.iconCustomEmojiId } : {}),
      };
      createdTopics.push({ ...req, message_thread_id: id });
      return topic;
    },
    async sendMessage(msg) {
      const id = ++nextMsgId;
      sent.push({ message_id: id, ...msg });
      return { message_id: id };
    },
    async editMessageText(msg) {
      edited.push(msg);
      return { message_id: msg.messageId };
    },
    async deleteMessage(msg) {
      deleted.push(msg);
      return true;
    },
    async answerCallbackQuery() {
      return true;
    },
    async sendChatAction() {
      return true;
    },
    async setMyCommands() {
      return true;
    },
  };
}

function createMockAcpClient() {
  const client = new EventEmitter();
  let sessionCounter = 0;
  let forkCounter = 0;
  const calls = {
    newSession: [],
    resumeSession: [],
    forkSession: [],
    closeSession: [],
    prompt: [],
    setConfigOption: [],
  };
  const promptResolvers = [];

  const defaultConfigOptions = [
    {
      id: 'model',
      name: 'Model',
      currentValue: 'gemini-4-neon',
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
    {
      id: 'mode',
      name: 'Mode',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'plan', name: 'Plan' },
      ],
    },
  ];

  client.serverInfo = { name: 'Antigravity ACP Server', version: '1.6.0' };
  client.agentCapabilities = { sessionCapabilities: { fork: {}, resume: {}, list: {} } };
  client.calls = calls;
  client.promptResolvers = promptResolvers;
  client.ensureReady = async () => {};
  client.isAlive = () => true;
  client.onPermissionRequest = () => {};
  client.getDiagnostics = () => ({ alive: true, pid: 1234, serverInfo: client.serverInfo });

  client.newSession = async (params) => {
    calls.newSession.push(params);
    sessionCounter += 1;
    return {
      sessionId: `sess-parent-${sessionCounter}`,
      configOptions: structuredClone(defaultConfigOptions),
    };
  };

  client.resumeSession = async (params) => {
    calls.resumeSession.push(params);
    return {
      sessionId: params.sessionId,
      configOptions: structuredClone(defaultConfigOptions),
    };
  };

  client.forkSession = async (params) => {
    calls.forkSession.push(params);
    forkCounter += 1;
    return {
      sessionId: `sess-fork-${forkCounter}`,
      configOptions: structuredClone(defaultConfigOptions),
    };
  };

  client.closeSession = async (params) => {
    calls.closeSession.push(params);
  };

  const sessionConfigState = new Map();
  const getSessionOptions = (sessionId) => {
    if (!sessionConfigState.has(sessionId)) {
      sessionConfigState.set(sessionId, structuredClone(defaultConfigOptions));
    }
    return sessionConfigState.get(sessionId);
  };

  client.setConfigOption = async (params) => {
    calls.setConfigOption.push(params);
    const opts = getSessionOptions(params.sessionId);
    const updated = opts.map((opt) =>
      opt.id === params.configId ? { ...opt, currentValue: params.value } : opt
    );
    sessionConfigState.set(params.sessionId, updated);
    return { configOptions: structuredClone(updated) };
  };

  client.prompt = async (params) => {
    calls.prompt.push(params);
    return new Promise((resolve) => {
      promptResolvers.push({ params, resolve });
    });
  };

  client.cancel = async () => {};

  return client;
}

function setupRoleRegistryFixture(tmpRoot, workspaceDir) {
  const configRoot = path.join(tmpRoot, 'gemini-config');
  const registryDir = path.join(configRoot, 'registry');
  const profilesDir = path.join(configRoot, 'profiles');
  fs.mkdirSync(registryDir, { recursive: true });
  fs.mkdirSync(path.join(profilesDir, 'dev'), { recursive: true });
  fs.mkdirSync(path.join(profilesDir, 'assistant'), { recursive: true });

  fs.writeFileSync(
    path.join(registryDir, 'roles.json'),
    JSON.stringify({
      schema_version: 1,
      default_fallback_role: 'dev',
      roles: {
        dev: {
          display_name: 'Software Engineer',
          mcp_profile: 'dev',
          description: 'SDLC role',
        },
        assistant: {
          display_name: 'Personal Assistant',
          mcp_profile: 'assistant',
          description: 'Productivity role',
        },
      },
    })
  );

  fs.writeFileSync(
    path.join(registryDir, 'transports.json'),
    JSON.stringify({
      schema_version: 1,
      transports: {
        'tg-main': { provider: 'telegram' },
      },
    })
  );

  fs.writeFileSync(
    path.join(registryDir, 'projects.json'),
    JSON.stringify({
      schema_version: 1,
      projects: {
        'agentic-library': {
          name: 'agentic-library',
          default_role: 'dev',
          folder_hints: [path.basename(workspaceDir)],
          channels: [
            {
              binding_id: 'tg-main:2580',
              transport: 'tg-main',
              provider: 'telegram',
              target: { thread_id: 2580 },
              roles: ['interactive', 'notifications'],
              status: 'active',
            },
          ],
        },
      },
    })
  );

  fs.writeFileSync(
    path.join(profilesDir, 'assistant', 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        gws: {
          command: 'node',
          args: ['/opt/gws/server.mjs'],
        },
      },
    })
  );

  fs.writeFileSync(
    path.join(profilesDir, 'dev', 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        github: {
          command: 'node',
          args: ['/opt/github/server.mjs'],
        },
      },
    })
  );

  return { configRoot, registryDir };
}

test('REQ-ACP-021: generateForkShortId, stripForkDecorations & buildForkTopicName format compact AL-AS2Rs titles without 🔥', () => {
  const id1 = generateForkShortId();
  const id2 = generateForkShortId();
  assert.match(id1, /^[A-Za-z0-9]{5}$/);
  assert.match(id2, /^[A-Za-z0-9]{5}$/);

  // Compact format requested by user: <Topic>-<Hash> (icon inherited via Telegram API, no 🔥)
  assert.equal(buildForkTopicName({ baseName: 'AL', shortId: 'AS2Rs' }), 'AL-AS2Rs');
  assert.equal(
    buildForkTopicName({ baseName: 'AL', shortId: 'AS2Rs', note: 'redis cache' }),
    'AL-AS2Rs · redis cache'
  );

  // Nested fork hygiene: never stack old IDs (both current knownShortId & legacy 🔥 branches)
  assert.equal(stripForkDecorations('AL-AS2Rs', { knownShortId: 'AS2Rs' }), 'AL');
  assert.equal(stripForkDecorations('AL-AS2Rs · redis cache', { knownShortId: 'AS2Rs' }), 'AL');
  assert.equal(stripForkDecorations('🔥AL-AS2Rs'), 'AL');
  assert.equal(stripForkDecorations('🔥AL-AS2Rs · redis cache'), 'AL');
  assert.equal(
    buildForkTopicName({ baseName: 'AL-AS2Rs', knownShortId: 'AS2Rs', shortId: 'K7m9Q' }),
    'AL-K7m9Q'
  );
  assert.equal(
    buildForkTopicName({
      baseName: 'AL-AS2Rs · old note',
      knownShortId: 'AS2Rs',
      shortId: 'K7m9Q',
      note: 'new note',
    }),
    'AL-K7m9Q · new note'
  );
  assert.equal(
    buildForkTopicName({ baseName: '🔥AL-AS2Rs', shortId: 'K7m9Q' }),
    'AL-K7m9Q'
  );

  // Renamed fork whose title no longer carries knownShortId keeps its custom name intact
  assert.equal(stripForkDecorations('CustomBranch', { knownShortId: 'AS2Rs' }), 'CustomBranch');

  // Regular project names with a 5-char hyphenated suffix are NOT truncated
  assert.equal(stripForkDecorations('my-app12'), 'my-app12');
  assert.equal(stripForkDecorations('agentic-library'), 'agentic-library');
  assert.equal(
    buildForkTopicName({ baseName: 'my-app12', shortId: 'AS2Rs' }),
    'my-app12-AS2Rs'
  );

  // 128-char Telegram limit enforcement keeps -shortId intact and never adds 🔥
  const longTitle = buildForkTopicName({
    baseName: 'A'.repeat(140),
    shortId: 'AS2Rs',
    note: 'extra detail',
  });
  assert.ok(longTitle.length <= 128);
  assert.ok(!longTitle.startsWith('🔥'));
  assert.ok(longTitle.endsWith('-AS2Rs'));
});

test('REQ-ACP-021: extractLiveTopicMetaFromMessage & mergeTopicMetadata preserve forum_topic_edited over stale reply_to_message.forum_topic_created', () => {
  // 1. Initial seed from historical reply_to_message.forum_topic_created
  let meta = mergeTopicMetadata(
    {},
    extractLiveTopicMetaFromMessage({
      reply_to_message: {
        message_id: 2057,
        forum_topic_created: { name: 'agentic-library', icon_color: 13338331 },
      },
    })
  );
  assert.deepEqual(meta, {
    topicName: 'agentic-library',
    topicNameSource: 'reply_created',
    topicIconColor: 13338331,
    topicIconCustomEmojiId: '',
    topicIconSource: '',
  });

  // 2. User edits topic name -> AL and icon -> baby custom emoji
  meta = mergeTopicMetadata(
    meta,
    extractLiveTopicMetaFromMessage({
      forum_topic_edited: { name: 'AL', icon_custom_emoji_id: '5312536423581202898' },
    })
  );
  assert.deepEqual(meta, {
    topicName: 'AL',
    topicNameSource: 'edited',
    topicIconColor: 13338331,
    topicIconCustomEmojiId: '5312536423581202898',
    topicIconSource: 'edited',
  });

  // 3. Subsequent normal message carries STALE reply_to_message.forum_topic_created: MUST NOT overwrite AL or baby icon
  meta = mergeTopicMetadata(
    meta,
    extractLiveTopicMetaFromMessage({
      reply_to_message: {
        message_id: 2057,
        forum_topic_created: { name: 'agentic-library', icon_color: 13338331 },
      },
    })
  );
  assert.equal(meta.topicName, 'AL');
  assert.equal(meta.topicIconCustomEmojiId, '5312536423581202898');
  assert.equal(meta.topicIconColor, 13338331);

  // 4. Name-only edit preserves existing custom emoji icon
  meta = mergeTopicMetadata(
    meta,
    extractLiveTopicMetaFromMessage({
      forum_topic_edited: { name: 'AL2' },
    })
  );
  assert.equal(meta.topicName, 'AL2');
  assert.equal(meta.topicIconCustomEmojiId, '5312536423581202898');

  // 5. Removing custom emoji icon (empty string '') clears it and prevents stale reply_created resurrection
  meta = mergeTopicMetadata(
    meta,
    extractLiveTopicMetaFromMessage({
      forum_topic_edited: { icon_custom_emoji_id: '' },
    })
  );
  assert.equal(meta.topicName, 'AL2');
  assert.equal(meta.topicIconCustomEmojiId, '');
  assert.equal(meta.topicIconSource, 'edited');

  meta = mergeTopicMetadata(
    meta,
    extractLiveTopicMetaFromMessage({
      reply_to_message: {
        message_id: 2057,
        forum_topic_created: {
          name: 'agentic-library',
          icon_color: 13338331,
          icon_custom_emoji_id: '9999999999',
        },
      },
    })
  );
  assert.equal(meta.topicName, 'AL2');
  assert.equal(meta.topicIconCustomEmojiId, '');
});

test('REQ-ACP-021: parseForkCommandArgs, live topic extraction, anchor resolution & deep links', () => {
  assert.deepEqual(parseForkCommandArgs(''), {
    mode: 'auto',
    note: '',
    anchorUrl: '',
    anchorMessageId: null,
  });
  assert.deepEqual(parseForkCommandArgs('redis refactor'), {
    mode: 'auto',
    note: 'redis refactor',
    anchorUrl: '',
    anchorMessageId: null,
  });
  assert.deepEqual(parseForkCommandArgs('here'), {
    mode: 'inplace',
    note: '',
    anchorUrl: '',
    anchorMessageId: null,
  });
  assert.deepEqual(parseForkCommandArgs('--here fix bug'), {
    mode: 'inplace',
    note: 'fix bug',
    anchorUrl: '',
    anchorMessageId: null,
  });
  assert.deepEqual(parseForkCommandArgs('https://t.me/c/5885874447/2580/2666'), {
    mode: 'auto',
    note: '',
    anchorUrl: 'https://t.me/c/5885874447/2580/2666',
    anchorMessageId: 2666,
  });
  assert.deepEqual(parseForkCommandArgs('https://t.me/c/5885874447/2580/2666 redis'), {
    mode: 'auto',
    note: 'redis',
    anchorUrl: 'https://t.me/c/5885874447/2580/2666',
    anchorMessageId: 2666,
  });
  assert.deepEqual(parseForkCommandArgs('here t.me/my_forum/2580/2666.'), {
    mode: 'inplace',
    note: '',
    anchorUrl: 'https://t.me/my_forum/2580/2666',
    anchorMessageId: 2666,
  });

  // Live topic name extraction priority
  assert.equal(
    extractLiveTopicNameFromMessage({
      reply_to_message: { message_id: 2580, forum_topic_created: { name: 'AL' } },
    }),
    'AL'
  );
  assert.equal(
    extractLiveTopicNameFromMessage({ forum_topic_edited: { name: 'AL-v2' } }),
    'AL-v2'
  );

  // Anchor resolution: ignore Telegram's implicit forum_topic_created reply
  assert.deepEqual(
    resolveForkAnchorMessageId(
      {
        message_id: 4821,
        reply_to_message: { message_id: 2580, forum_topic_created: { name: 'AL' } },
      },
      2580
    ),
    { messageId: 4821, isExplicitReply: false }
  );

  // Explicit user reply targets the replied-to message
  assert.deepEqual(
    resolveForkAnchorMessageId(
      {
        message_id: 4821,
        reply_to_message: { message_id: 4790, text: 'original request' },
      },
      2580
    ),
    { messageId: 4790, isExplicitReply: true }
  );

  // Deep link builder across private supergroup, General topic, public supergroup & DM
  assert.equal(
    buildTelegramMessageDeepLink({
      chatId: '-1002345678901',
      messageThreadId: 2580,
      messageId: 4821,
    }),
    'https://t.me/c/2345678901/2580/4821'
  );
  assert.equal(
    buildTelegramMessageDeepLink({
      chatId: '-1002345678901',
      messageThreadId: 1,
      messageId: 4821,
    }),
    'https://t.me/c/2345678901/4821'
  );
  assert.equal(
    buildTelegramMessageDeepLink({
      chatId: '-1002345678901',
      chatUsername: 'my_forum',
      messageThreadId: 2580,
      messageId: 4821,
    }),
    'https://t.me/my_forum/2580/4821'
  );
  assert.equal(
    buildTelegramMessageDeepLink({
      chatId: '423098794',
      messageThreadId: 12,
      messageId: 99,
    }),
    ''
  );
});

test('REQ-ACP-021: /fork creates <Topic>-<ID> branch inheriting parent icon with full role/MCP parity, hook sync, fail-closed grants & bidirectional deep links', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-fork-test-'));
  const stateDir = path.join(tmpDir, 'state');
  const workspaceDir = path.join(tmpDir, 'agentic-library');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const { configRoot, registryDir } = setupRoleRegistryFixture(tmpDir, workspaceDir);
  const tgClient = createMockTgClient();
  const acpClient = createMockAcpClient();

  const config = {
    chatId: '-1002345678901',
    allowedUserIds: ['42'],
    stateDir,
    acp: {
      defaultWorkspace: workspaceDir,
      projectsRoot: tmpDir,
      defaultMode: 'default',
      defaultVerbosity: 'compact',
    },
    registry: {
      enabled: true,
      dir: registryDir,
      transport: 'tg-main',
    },
  };

  assert.ok(
    BOT_COMMANDS.some((c) => c.command === 'fork'),
    'BOT_COMMANDS should register /fork'
  );

  const controller = createAcpTelegramController({
    config,
    tgClient,
    acpClient,
    limitsProvider: { getLimits: async () => ({ groups: [] }) },
  });

  // Seed parent topic with an active session, assistant role override, custom prefs, and temporary grants
  upsertTopicBinding(
    '-1002345678901',
    2580,
    {
      sessionId: 'sess-parent-active',
      cwd: workspaceDir,
      projectName: 'agentic-library',
      roleId: 'assistant',
      roleOverride: 'assistant',
      model: 'claude-sonnet-5-5',
      thoughtLevel: 'high',
      mode: 'accept-edits',
      autonomyPolicy: 'three-zone',
      verbosity: 'verbose',
      voiceProvider: 'stt',
      voiceEchoTranscript: false,
      editGrantSessionId: 'sess-parent-active',
      zoneAGrantSessionId: 'sess-parent-active',
    },
    stateDir
  );

  const res = await controller.handleMessage({
    message_id: 4821,
    chat: { id: -1002345678901, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 2580,
    reply_to_message: {
      message_id: 2580,
      forum_topic_created: {
        name: 'AL',
        icon_color: 13338331,
        icon_custom_emoji_id: '5312536423581202898',
      },
    },
    text: '/fork',
  });

  assert.equal(res.handled, true);
  assert.equal(res.command, 'fork');
  assert.equal(res.mode, 'topic');
  assert.equal(res.sessionId, 'sess-fork-1');
  assert.match(res.branchTitle, /^AL-[A-Za-z0-9]{5}$/);

  // 1. ACP session/fork received parent sessionId, cwd, and assistant's isolated MCP servers
  assert.equal(acpClient.calls.forkSession.length, 1);
  assert.equal(acpClient.calls.forkSession[0].sessionId, 'sess-parent-active');
  assert.equal(acpClient.calls.forkSession[0].cwd, workspaceDir);
  assert.equal(acpClient.calls.forkSession[0].mcpServers.length, 1);
  assert.equal(acpClient.calls.forkSession[0].mcpServers[0].name, 'gws');

  // 2. Role Gate hook override file synced by_session for the forked sessionId
  const overridesPath = path.join(configRoot, '.session_role_overrides.json');
  const overrides = JSON.parse(fs.readFileSync(overridesPath, 'utf8'));
  assert.equal(overrides.by_session['sess-fork-1']?.role, 'assistant');

  // 3. New Telegram Forum Topic created with compact AL-<ID> title & inherited parent icon
  assert.equal(tgClient.createdTopics.length, 1);
  assert.equal(tgClient.createdTopics[0].name, res.branchTitle);
  assert.equal(tgClient.createdTopics[0].iconColor, 13338331);
  assert.equal(tgClient.createdTopics[0].iconCustomEmojiId, '5312536423581202898');
  const newThreadId = tgClient.createdTopics[0].message_thread_id;

  // 4. Forked topic binding inherits role + prefs + icon, resets temporary grants fail-closed, stores provenance
  const forkedBinding = getTopicBinding('-1002345678901', newThreadId, stateDir);
  assert.equal(forkedBinding.sessionId, 'sess-fork-1');
  assert.equal(forkedBinding.topicIconColor, 13338331);
  assert.equal(forkedBinding.topicIconCustomEmojiId, '5312536423581202898');
  assert.equal(forkedBinding.roleId, 'assistant');
  assert.equal(forkedBinding.roleOverride, 'assistant');
  assert.equal(forkedBinding.model, 'claude-sonnet-5-5');
  assert.equal(forkedBinding.mode, 'accept-edits');
  assert.equal(forkedBinding.autonomyPolicy, 'three-zone');
  assert.equal(forkedBinding.verbosity, 'verbose');
  assert.equal(forkedBinding.voiceProvider, 'stt');
  assert.equal(forkedBinding.voiceEchoTranscript, false);
  assert.equal(forkedBinding.editGrantSessionId, '');
  assert.equal(forkedBinding.zoneAGrantSessionId, '');
  assert.equal(forkedBinding.parentSessionId, 'sess-parent-active');
  assert.equal(forkedBinding.parentDeepLink, 'https://t.me/c/2345678901/2580/4821');

  // 5. Parent binding and projects.json remain completely untouched
  const parentBindingAfter = getTopicBinding('-1002345678901', 2580, stateDir);
  assert.equal(parentBindingAfter.sessionId, 'sess-parent-active');
  const projectsJson = JSON.parse(fs.readFileSync(path.join(registryDir, 'projects.json'), 'utf8'));
  assert.equal(projectsJson.projects['agentic-library'].channels.length, 1);
  assert.equal(projectsJson.projects['agentic-library'].channels[0].target.thread_id, 2580);

  // 6. Bidirectional zero-spam deep links: 1 welcome card in branch + 1 compact reply in parent
  assert.equal(tgClient.sent.length, 2);
  const branchWelcome = tgClient.sent[0];
  const parentReply = tgClient.sent[1];
  assert.equal(branchWelcome.messageThreadId, newThreadId);
  assert.equal(
    branchWelcome.replyMarkup.inline_keyboard[0][0].url,
    'https://t.me/c/2345678901/2580/4821'
  );
  assert.equal(parentReply.messageThreadId, 2580);
  assert.equal(parentReply.replyToMessageId, 4821);
  assert.equal(
    parentReply.replyMarkup.inline_keyboard[0][0].url,
    `https://t.me/c/2345678901/${newThreadId}/${branchWelcome.message_id}`
  );

  // 7. /status in forked topic shows Branched From link & exact inherited role
  await controller.handleMessage({
    message_id: 4830,
    chat: { id: -1002345678901, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: newThreadId,
    text: '/status',
  });
  const statusMsg = tgClient.sent[tgClient.sent.length - 1];
  assert.match(statusMsg.html, /Branched From:/);
  assert.match(statusMsg.html, /https:\/\/t\.me\/c\/2345678901\/2580\/4821/);
  assert.match(statusMsg.html, /assistant/);

  // 8. Nested /fork with note inside AL-<ID> strips old ID cleanly, preserves parent icon & anchors explicit reply
  const nested = await controller.handleMessage({
    message_id: 4840,
    chat: { id: -1002345678901, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: newThreadId,
    reply_to_message: {
      message_id: 4835,
      text: 'specific user message',
    },
    text: '/branch redis',
  });
  assert.equal(nested.mode, 'topic');
  assert.match(nested.branchTitle, /^AL-[A-Za-z0-9]{5} · redis$/);
  assert.equal(nested.parentDeepLink, `https://t.me/c/2345678901/${newThreadId}/4835`);
  assert.equal(tgClient.createdTopics[1].iconColor, 13338331);
  assert.equal(tgClient.createdTopics[1].iconCustomEmojiId, '5312536423581202898');

  // 9. Passing a Telegram message URL to `/fork <url>` strips the URL from topic title & anchors button to it
  const urlFork = await controller.handleMessage({
    message_id: 4850,
    chat: { id: -1002345678901, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 2580,
    reply_to_message: {
      message_id: 2580,
      forum_topic_created: { name: 'AL' },
    },
    text: '/fork https://t.me/c/5885874447/2580/2666',
  });
  assert.equal(urlFork.mode, 'topic');
  assert.match(urlFork.branchTitle, /^AL-[A-Za-z0-9]{5}$/);
  assert.ok(!urlFork.branchTitle.includes('t.me'), 'Topic title must never contain raw Telegram URLs');
  assert.equal(urlFork.parentDeepLink, 'https://t.me/c/5885874447/2580/2666');
  const urlForkWelcome = tgClient.sent[tgClient.sent.length - 2];
  assert.equal(
    urlForkWelcome.replyMarkup.inline_keyboard[0][0].url,
    'https://t.me/c/5885874447/2580/2666'
  );
  assert.ok(!urlForkWelcome.html.includes('<b>Note:</b>'), 'URL should not appear as a literal Note');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('REQ-ACP-021: /fork handles topic renames, in-place fallback, active-turn & no-session guards', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-fork-edge-'));
  const stateDir = path.join(tmpDir, 'state');
  const workspaceDir = path.join(tmpDir, 'demo');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const tgClient = createMockTgClient({
    createForumTopicImpl: async () => {
      throw new Error('Bad Request: the chat is not a forum');
    },
  });
  const acpClient = createMockAcpClient();

  const config = {
    chatId: '423098794',
    allowedUserIds: ['42'],
    stateDir,
    acp: {
      defaultWorkspace: workspaceDir,
      projectsRoot: tmpDir,
      defaultMode: 'default',
    },
    registry: { enabled: false },
  };

  const controller = createAcpTelegramController({
    config,
    tgClient,
    acpClient,
    limitsProvider: { getLimits: async () => ({ groups: [] }) },
  });

  // 1. No active session yet
  const noSession = await controller.handleMessage({
    message_id: 10,
    chat: { id: 423098794, type: 'private' },
    from: { id: 42, is_bot: false },
    text: '/fork',
  });
  assert.equal(noSession.reason, 'no_session');
  assert.match(tgClient.sent[tgClient.sent.length - 1].html, /No active session/i);

  // 2. Active session -> graceful in-place fallback when createForumTopic fails
  upsertTopicBinding(
    '423098794',
    null,
    {
      sessionId: 'sess-dm-1',
      cwd: workspaceDir,
      projectName: 'demo',
      editGrantSessionId: 'sess-dm-1',
    },
    stateDir
  );

  const fallbackRes = await controller.handleMessage({
    message_id: 11,
    chat: { id: 423098794, type: 'private' },
    from: { id: 42, is_bot: false },
    text: '/fork experiment',
  });
  assert.equal(fallbackRes.mode, 'inplace');
  assert.equal(fallbackRes.sessionId, 'sess-fork-1');
  assert.equal(fallbackRes.parentDeepLink, '');
  assert.match(fallbackRes.branchTitle, /^demo-[A-Za-z0-9]{5} · experiment$/);
  const updatedDm = getTopicBinding('423098794', null, stateDir);
  assert.equal(updatedDm.sessionId, 'sess-fork-1');
  assert.equal(updatedDm.editGrantSessionId, '');
  assert.match(tgClient.sent[tgClient.sent.length - 1].html, /Branched in-place/i);

  // 3. Explicit `/fork here` never calls createForumTopic
  let createCalls = 0;
  const tgClient2 = createMockTgClient({
    createForumTopicImpl: async () => {
      createCalls += 1;
      return { message_thread_id: 9999 };
    },
  });
  const controller2 = createAcpTelegramController({
    config: { ...config, chatId: '-100555' },
    tgClient: tgClient2,
    acpClient,
    limitsProvider: { getLimits: async () => ({ groups: [] }) },
  });
  upsertTopicBinding(
    '-100555',
    77,
    { sessionId: 'sess-group-1', cwd: workspaceDir, projectName: 'demo' },
    stateDir
  );

  // Passive rename via forum_topic_edited updates cached topic name
  const editRes = await controller2.handleMessage({
    message_id: 50,
    chat: { id: -100555, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 77,
    forum_topic_edited: { name: 'RENAMED' },
  });
  assert.equal(editRes.handled, false);
  assert.equal(getTopicBinding('-100555', 77, stateDir).topicName, 'RENAMED');

  const hereRes = await controller2.handleMessage({
    message_id: 51,
    chat: { id: -100555, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 77,
    text: '/fork here',
  });
  assert.equal(createCalls, 0);
  assert.equal(hereRes.mode, 'inplace');
  assert.match(hereRes.branchTitle, /^RENAMED-[A-Za-z0-9]{5}$/);

  // 4. Mid-turn /fork in a Forum Supergroup forks live into a new topic while parent turn stays active
  const turnPromise = controller2.handleMessage({
    message_id: 52,
    chat: { id: -100555, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 77,
    text: 'run something long',
  });
  await new Promise((r) => setTimeout(r, 15));

  const midTurnFork = await controller2.handleMessage({
    message_id: 53,
    chat: { id: -100555, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 77,
    text: '/fork',
  });
  assert.equal(midTurnFork.mode, 'topic');
  assert.equal(midTurnFork.midTurn, true);
  assert.equal(controller2._internal.activeTurns.has('-100555::77'), true);

  // Finish in-flight turn cleanly
  for (const r of acpClient.promptResolvers) {
    r.resolve({ stopReason: 'end_turn' });
  }
  await turnPromise;

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('REQ-ACP-021: /fork preserves renamed topic & baby icon despite stale reply_to_message.forum_topic_created and retries if custom emoji is rejected', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-fork-icon-'));
  const stateDir = path.join(tmpDir, 'state');
  const workspaceDir = path.join(tmpDir, 'agentic-library');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const tgClient = createMockTgClient();
  const acpClient = createMockAcpClient();
  const config = {
    chatId: '-1005885874447',
    allowedUserIds: ['42'],
    stateDir,
    acp: { defaultWorkspace: workspaceDir, projectsRoot: tmpDir, defaultMode: 'default' },
    registry: { enabled: false },
  };
  const controller = createAcpTelegramController({
    config,
    tgClient,
    acpClient,
    limitsProvider: { getLimits: async () => ({ groups: [] }) },
  });

  // Seed topic 2057 originally created as `agentic-library`
  upsertTopicBinding(
    '-1005885874447',
    2057,
    {
      sessionId: 'sess-2057',
      cwd: workspaceDir,
      projectName: 'agentic-library',
      topicName: 'agentic-library',
      topicIconColor: 13338331,
    },
    stateDir
  );

  // User renames topic 2057 to `AL` and sets baby custom emoji icon
  await controller.handleMessage({
    message_id: 2100,
    chat: { id: -1005885874447, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 2057,
    forum_topic_edited: { name: 'AL', icon_custom_emoji_id: '5417915203100613993' },
  });

  // Subsequent `/fork` carries Telegram's STALE historical `reply_to_message.forum_topic_created`
  const forkRes = await controller.handleMessage({
    message_id: 2200,
    chat: { id: -1005885874447, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 2057,
    reply_to_message: {
      message_id: 2057,
      forum_topic_created: { name: 'agentic-library', icon_color: 13338331 },
    },
    text: '/fork',
  });

  assert.equal(forkRes.mode, 'topic');
  assert.match(forkRes.branchTitle, /^AL-[A-Za-z0-9]{5}$/);
  assert.equal(tgClient.createdTopics.length, 1);
  assert.equal(tgClient.createdTopics[0].name, forkRes.branchTitle);
  assert.equal(tgClient.createdTopics[0].iconCustomEmojiId, '5417915203100613993');
  assert.equal(tgClient.createdTopics[0].iconColor, 13338331);

  // Binding for 2057 must remain `AL` + baby icon (never reverted to `agentic-library`)
  const parentAfter = getTopicBinding('-1005885874447', 2057, stateDir);
  assert.equal(parentAfter.topicName, 'AL');
  assert.equal(parentAfter.topicIconCustomEmojiId, '5417915203100613993');

  // Non-standard premium emoji rejected by Telegram -> gracefully retries without iconCustomEmojiId
  const retryAttempts = [];
  const retryTgClient = createMockTgClient({
    createForumTopicImpl: async (req) => {
      retryAttempts.push(req);
      if (req.iconCustomEmojiId) {
        throw new Error('Bad Request: TOPIC_ICON_INVALID');
      }
      return {
        message_thread_id: 9500,
        name: req.name,
        icon_color: req.iconColor,
      };
    },
  });
  const retryController = createAcpTelegramController({
    config,
    tgClient: retryTgClient,
    acpClient,
    limitsProvider: { getLimits: async () => ({ groups: [] }) },
  });

  const retryRes = await retryController.handleMessage({
    message_id: 2210,
    chat: { id: -1005885874447, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 2057,
    reply_to_message: {
      message_id: 2057,
      forum_topic_created: { name: 'agentic-library', icon_color: 13338331 },
    },
    text: '/fork',
  });

  assert.equal(retryRes.mode, 'topic');
  assert.equal(retryRes.messageThreadId, 9500);
  assert.match(retryRes.branchTitle, /^AL-[A-Za-z0-9]{5}$/);
  assert.equal(retryAttempts.length, 2);
  assert.equal(retryAttempts[0].iconCustomEmojiId, '5417915203100613993');
  assert.equal(retryAttempts[1].iconCustomEmojiId, undefined);
  assert.equal(retryAttempts[1].iconColor, 13338331);
  const retryBinding = getTopicBinding('-1005885874447', 9500, stateDir);
  assert.equal(retryBinding.topicIconCustomEmojiId, '');
  assert.equal(retryBinding.topicIconColor, 13338331);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function waitForCondition(predicate, { timeoutMs = 1000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(predicate());
}

test('REQ-ACP-021: live mid-turn /fork in Forum Supergroup isolates parent turn/grants and supports concurrent child prompt', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-fork-live-'));
  const stateDir = path.join(tmpDir, 'state');
  const workspaceDir = path.join(tmpDir, 'JodaChess');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const tgClient = createMockTgClient();
  const acpClient = createMockAcpClient();
  const config = {
    chatId: '-1005885874447',
    allowedUserIds: ['42'],
    stateDir,
    acp: { defaultWorkspace: workspaceDir, projectsRoot: tmpDir, defaultMode: 'default' },
    registry: { enabled: false },
  };
  const controller = createAcpTelegramController({
    config,
    tgClient,
    acpClient,
    limitsProvider: { getLimits: async () => ({ groups: [] }) },
  });

  upsertTopicBinding(
    '-1005885874447',
    21,
    {
      sessionId: 'sess-parent-live',
      cwd: workspaceDir,
      projectName: 'JodaChess',
      topicName: 'JC',
      topicNameSource: 'edited',
      editGrantSessionId: 'sess-parent-live',
      zoneAGrantSessionId: 'sess-parent-live',
    },
    stateDir
  );
  controller._internal.liveSessions.add('sess-parent-live');
  controller._internal.sessionToTopic.set('sess-parent-live', '-1005885874447::21');
  controller._internal.sessionEditGrants.add('sess-parent-live');
  controller._internal.sessionZoneAGrants.add('sess-parent-live');

  // Start long-running parent turn
  const parentTurnMsg = controller.handleMessage({
    message_id: 100,
    chat: { id: -1005885874447, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 21,
    text: 'long parent analysis',
  });
  await waitForCondition(() => acpClient.promptResolvers.length === 1);
  assert.equal(controller._internal.activeTurns.has('-1005885874447::21'), true);

  // Fork live while parent turn is still in-flight
  const forkRes = await controller.handleMessage({
    message_id: 101,
    chat: { id: -1005885874447, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 21,
    text: '/fork side-idea',
  });
  assert.equal(forkRes.mode, 'topic');
  assert.equal(forkRes.midTurn, true);
  assert.equal(forkRes.queuedExecution, false);
  assert.match(forkRes.branchTitle, /^JC-[A-Za-z0-9]{5} · side-idea$/);

  // Parent turn, binding, and grants must remain completely intact
  assert.equal(controller._internal.activeTurns.get('-1005885874447::21')?.sessionId, 'sess-parent-live');
  assert.equal(controller._internal.sessionEditGrants.has('sess-parent-live'), true);
  assert.equal(controller._internal.sessionZoneAGrants.has('sess-parent-live'), true);
  assert.equal(getTopicBinding('-1005885874447', 21, stateDir).sessionId, 'sess-parent-live');

  // Forked topic resets temporary session grants fail-closed
  const childBinding = getTopicBinding('-1005885874447', forkRes.messageThreadId, stateDir);
  assert.equal(childBinding.sessionId, forkRes.sessionId);
  assert.equal(childBinding.editGrantSessionId, '');
  assert.equal(childBinding.zoneAGrantSessionId, '');
  assert.equal(controller._internal.sessionEditGrants.has(forkRes.sessionId), false);
  assert.equal(controller._internal.sessionZoneAGrants.has(forkRes.sessionId), false);

  // Mid-turn wording appears in both child welcome card and parent reply
  const childWelcome = tgClient.sent.find((m) => m.messageThreadId === forkRes.messageThreadId);
  const parentNotice = tgClient.sent.find(
    (m) => m.messageThreadId === 21 && m.replyToMessageId === 101
  );
  assert.match(childWelcome.html, /parent turn is still running/i);
  assert.match(parentNotice.html, /Branch created \(mid-turn\)/i);
  assert.match(parentNotice.html, /parent turn continues undisturbed/i);

  // Prompting the forked topic concurrently succeeds while parent turn is still running
  const childTurnMsg = controller.handleMessage({
    message_id: 200,
    chat: { id: -1005885874447, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: forkRes.messageThreadId,
    text: 'parallel question in branch',
  });
  await waitForCondition(() => acpClient.promptResolvers.length === 2);
  assert.equal(controller._internal.activeTurns.size, 2);

  // Finish child first, then parent
  acpClient.promptResolvers[1].resolve({ stopReason: 'end_turn' });
  await childTurnMsg;
  await waitForCondition(() => !controller._internal.activeTurns.has(`-1005885874447::${forkRes.messageThreadId}`));
  assert.equal(controller._internal.activeTurns.has('-1005885874447::21'), true);

  acpClient.promptResolvers[0].resolve({ stopReason: 'end_turn' });
  await parentTurnMsg;
  await waitForCondition(() => controller._internal.activeTurns.size === 0);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('REQ-ACP-021: mid-turn ACP fork error queues with inline cancel and auto-drains after parent turn ends', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-fork-acp-q-'));
  const stateDir = path.join(tmpDir, 'state');
  const workspaceDir = path.join(tmpDir, 'demo');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const tgClient = createMockTgClient();
  const acpClient = createMockAcpClient();
  let failFork = true;
  const origFork = acpClient.forkSession;
  acpClient.forkSession = async (params) => {
    if (failFork) {
      throw new Error('session busy');
    }
    return origFork(params);
  };

  const config = {
    chatId: '-100777',
    allowedUserIds: ['42'],
    stateDir,
    acp: { defaultWorkspace: workspaceDir, projectsRoot: tmpDir, defaultMode: 'default' },
    registry: { enabled: false },
  };
  const controller = createAcpTelegramController({
    config,
    tgClient,
    acpClient,
    limitsProvider: { getLimits: async () => ({ groups: [] }) },
  });

  upsertTopicBinding(
    '-100777',
    10,
    { sessionId: 'sess-q-1', cwd: workspaceDir, projectName: 'demo', topicName: 'Demo' },
    stateDir
  );
  controller._internal.liveSessions.add('sess-q-1');
  controller._internal.sessionToTopic.set('sess-q-1', '-100777::10');

  const turnMsg = controller.handleMessage({
    message_id: 1,
    chat: { id: -100777, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 10,
    text: 'busy turn',
  });
  await waitForCondition(() => acpClient.promptResolvers.length === 1);

  const queuedRes = await controller.handleMessage({
    message_id: 2,
    chat: { id: -100777, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 10,
    text: '/fork deferred',
  });
  assert.equal(queuedRes.reason, 'queued');
  assert.equal(queuedRes.queueReason, 'acp_mid_turn_error');
  assert.equal(controller._internal.pendingForks.get('-100777::10')?.length, 1);

  const qMsg = tgClient.sent[tgClient.sent.length - 1];
  assert.match(qMsg.html, /Mid-turn \/fork deferred to queue/i);
  assert.equal(qMsg.replyMarkup.inline_keyboard[0][0].callback_data, `ac:fork:cancel:${queuedRes.queueId}`);

  // /status surfaces queued fork count
  await controller.handleMessage({
    message_id: 3,
    chat: { id: -100777, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 10,
    text: '/status',
  });
  assert.match(tgClient.sent[tgClient.sent.length - 1].html, /1 queued \/fork/);

  // Complete parent turn -> queue drains automatically and creates the topic
  failFork = false;
  acpClient.promptResolvers[0].resolve({ stopReason: 'end_turn' });
  await turnMsg;
  const drained = await waitForCondition(
    () => tgClient.createdTopics.length === 1 && !controller._internal.pendingForks.has('-100777::10')
  );
  assert.equal(drained, true);
  assert.match(tgClient.createdTopics[0].name, /^Demo-[A-Za-z0-9]{5} · deferred$/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('REQ-ACP-021: mid-turn createForumTopic failure closes unused session without corrupting parent and queues in-place fork', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-fork-topic-fail-'));
  const stateDir = path.join(tmpDir, 'state');
  const workspaceDir = path.join(tmpDir, 'demo');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const tgClient = createMockTgClient({
    createForumTopicImpl: async () => {
      throw new Error('Bad Request: not enough rights');
    },
  });
  const acpClient = createMockAcpClient();
  const config = {
    chatId: '-100888',
    allowedUserIds: ['42'],
    stateDir,
    acp: { defaultWorkspace: workspaceDir, projectsRoot: tmpDir, defaultMode: 'default' },
    registry: { enabled: false },
  };
  const controller = createAcpTelegramController({
    config,
    tgClient,
    acpClient,
    limitsProvider: { getLimits: async () => ({ groups: [] }) },
  });

  upsertTopicBinding(
    '-100888',
    12,
    {
      sessionId: 'sess-safe-parent',
      cwd: workspaceDir,
      projectName: 'demo',
      editGrantSessionId: 'sess-safe-parent',
    },
    stateDir
  );
  controller._internal.liveSessions.add('sess-safe-parent');
  controller._internal.sessionToTopic.set('sess-safe-parent', '-100888::12');
  controller._internal.sessionEditGrants.add('sess-safe-parent');

  const turnMsg = controller.handleMessage({
    message_id: 1,
    chat: { id: -100888, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 12,
    text: 'parent still running',
  });
  await waitForCondition(() => acpClient.promptResolvers.length === 1);

  const forkRes = await controller.handleMessage({
    message_id: 2,
    chat: { id: -100888, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 12,
    text: '/fork',
  });
  assert.equal(forkRes.reason, 'queued');
  assert.equal(forkRes.queueReason, 'topic_unavailable_busy');

  // Unused forked session was closed and parent binding + grants remain untouched
  assert.equal(acpClient.calls.closeSession.length, 1);
  assert.equal(acpClient.calls.closeSession[0].sessionId, 'sess-fork-1');
  assert.equal(getTopicBinding('-100888', 12, stateDir).sessionId, 'sess-safe-parent');
  assert.equal(controller._internal.sessionEditGrants.has('sess-safe-parent'), true);

  // When parent turn completes, queued fork runs in-place automatically
  acpClient.promptResolvers[0].resolve({ stopReason: 'end_turn' });
  await turnMsg;
  const drained = await waitForCondition(
    () => getTopicBinding('-100888', 12, stateDir).sessionId === 'sess-fork-2'
  );
  assert.equal(drained, true);
  assert.equal(getTopicBinding('-100888', 12, stateDir).editGrantSessionId, '');
  assert.equal(controller._internal.sessionEditGrants.has('sess-safe-parent'), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('REQ-ACP-021: mid-turn /fork here and non-forum DM /fork queue without calling forkSession until idle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-fork-inplace-q-'));
  const stateDir = path.join(tmpDir, 'state');
  const workspaceDir = path.join(tmpDir, 'demo');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const tgClient = createMockTgClient();
  const acpClient = createMockAcpClient();
  const config = {
    chatId: '42',
    allowedUserIds: ['42'],
    stateDir,
    acp: { defaultWorkspace: workspaceDir, projectsRoot: tmpDir, defaultMode: 'default' },
    registry: { enabled: false },
  };
  const controller = createAcpTelegramController({
    config,
    tgClient,
    acpClient,
    limitsProvider: { getLimits: async () => ({ groups: [] }) },
  });

  // 1. Non-forum DM
  upsertTopicBinding(
    '42',
    null,
    {
      sessionId: 'sess-dm-parent',
      cwd: workspaceDir,
      projectName: 'demo',
      editGrantSessionId: 'sess-dm-parent',
    },
    stateDir
  );
  controller._internal.liveSessions.add('sess-dm-parent');
  controller._internal.sessionToTopic.set('sess-dm-parent', '42::root');
  controller._internal.sessionEditGrants.add('sess-dm-parent');

  const dmTurn = controller.handleMessage({
    message_id: 1,
    chat: { id: 42, type: 'private', is_forum: false },
    from: { id: 42, is_bot: false },
    text: 'dm running',
  });
  await waitForCondition(() => acpClient.promptResolvers.length === 1);

  const dmFork = await controller.handleMessage({
    message_id: 2,
    chat: { id: 42, type: 'private', is_forum: false },
    from: { id: 42, is_bot: false },
    text: '/fork',
  });
  assert.equal(dmFork.reason, 'queued');
  assert.equal(dmFork.queueReason, 'inplace_busy');
  assert.equal(acpClient.calls.forkSession.length, 0);
  assert.equal(getTopicBinding('42', null, stateDir).sessionId, 'sess-dm-parent');
  assert.equal(controller._internal.sessionEditGrants.has('sess-dm-parent'), true);

  acpClient.promptResolvers[0].resolve({ stopReason: 'end_turn' });
  await dmTurn;
  const dmDrained = await waitForCondition(
    () => getTopicBinding('42', null, stateDir).sessionId === 'sess-fork-1'
  );
  assert.equal(dmDrained, true);

  // 2. Explicit `/fork here` in a Forum Supergroup
  const controllerGroup = createAcpTelegramController({
    config: { ...config, chatId: '-100999' },
    tgClient,
    acpClient,
    limitsProvider: { getLimits: async () => ({ groups: [] }) },
  });
  const groupTurn = controllerGroup.handleMessage({
    message_id: 3,
    chat: { id: -100999, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 55,
    text: 'group running',
  });
  const groupTurnStarted = await waitForCondition(() => acpClient.promptResolvers.length === 2);
  assert.equal(groupTurnStarted, true);
  const groupSessionId = controllerGroup._internal.activeTurns.get('-100999::55').sessionId;

  const hereFork = await controllerGroup.handleMessage({
    message_id: 4,
    chat: { id: -100999, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 55,
    text: '/fork here',
  });
  assert.equal(hereFork.reason, 'queued');
  assert.equal(hereFork.queueReason, 'inplace_busy');
  assert.equal(acpClient.calls.forkSession.length, 1); // unchanged from DM drain
  assert.equal(getTopicBinding('-100999', 55, stateDir).sessionId, groupSessionId);

  acpClient.promptResolvers[1].resolve({ stopReason: 'end_turn' });
  await groupTurn;
  const hereDrained = await waitForCondition(
    () => getTopicBinding('-100999', 55, stateDir).sessionId === 'sess-fork-2'
  );
  assert.equal(hereDrained, true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('REQ-ACP-021: queued /fork supports inline cancel, /cancel, queue cap (3), media flush guard, and shutdown cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-fork-cancel-q-'));
  const stateDir = path.join(tmpDir, 'state');
  const workspaceDir = path.join(tmpDir, 'demo');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const tgClient = createMockTgClient();
  const acpClient = createMockAcpClient();
  acpClient.cancel = async () => {};
  acpClient.close = async () => {};
  const config = {
    chatId: '-100321',
    allowedUserIds: ['42'],
    stateDir,
    acp: { defaultWorkspace: workspaceDir, projectsRoot: tmpDir, defaultMode: 'default' },
    registry: { enabled: false },
  };
  const controller = createAcpTelegramController({
    config,
    tgClient,
    acpClient,
    limitsProvider: { getLimits: async () => ({ groups: [] }) },
  });

  upsertTopicBinding(
    '-100321',
    8,
    { sessionId: 'sess-c-1', cwd: workspaceDir, projectName: 'demo' },
    stateDir
  );
  controller._internal.liveSessions.add('sess-c-1');
  controller._internal.sessionToTopic.set('sess-c-1', '-100321::8');

  // 1. Active mediaGroupFlush queues /fork
  controller._internal.activeMediaGroupFlushes.set('-100321::8', {
    mediaGroupId: 'mg-1',
    cancelled: false,
    cancel: async () => {},
  });
  const mgFork = await controller.handleMessage({
    message_id: 1,
    chat: { id: -100321, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 8,
    text: '/fork after-album',
  });
  assert.equal(mgFork.reason, 'queued');
  assert.equal(mgFork.queueReason, 'media_flush_busy');

  // Inline cancel removes ONLY the queued fork
  const cancelCb = await controller.handleCallbackQuery({
    id: 'cb-1',
    from: { id: 42, is_bot: false },
    data: `ac:fork:cancel:${mgFork.queueId}`,
    message: {
      message_id: 900,
      chat: { id: -100321, type: 'supergroup', is_forum: true },
      message_thread_id: 8,
    },
  });
  assert.equal(cancelCb.kind, 'fork_cancel');
  assert.equal(cancelCb.cancelled, true);
  assert.equal(controller._internal.pendingForks.has('-100321::8'), false);
  controller._internal.activeMediaGroupFlushes.delete('-100321::8');

  // 2. Queue cap of 3 + /cancel clears queued forks along with active turn
  const turnMsg = controller.handleMessage({
    message_id: 2,
    chat: { id: -100321, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 8,
    text: 'long turn',
  });
  await waitForCondition(() => acpClient.promptResolvers.length === 1);

  const q1 = await controller.handleMessage({
    message_id: 3,
    chat: { id: -100321, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 8,
    text: '/fork here 1',
  });
  const q2 = await controller.handleMessage({
    message_id: 4,
    chat: { id: -100321, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 8,
    text: '/fork here 2',
  });
  const q3 = await controller.handleMessage({
    message_id: 5,
    chat: { id: -100321, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 8,
    text: '/fork here 3',
  });
  const q4 = await controller.handleMessage({
    message_id: 6,
    chat: { id: -100321, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 8,
    text: '/fork here 4',
  });
  assert.equal(q1.reason, 'queued');
  assert.equal(q2.reason, 'queued');
  assert.equal(q3.reason, 'queued');
  assert.equal(q4.reason, 'queue_full');
  assert.equal(controller._internal.pendingForks.get('-100321::8')?.length, 3);

  // /cancel clears queued forks and cancels the turn
  await controller.handleMessage({
    message_id: 7,
    chat: { id: -100321, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 8,
    text: '/cancel',
  });
  assert.equal(controller._internal.pendingForks.has('-100321::8'), false);
  acpClient.promptResolvers[0].resolve({ stopReason: 'cancelled' });
  await turnMsg;
  const turn1Cleared = await waitForCondition(
    () => !controller._internal.activeTurns.has('-100321::8')
  );
  assert.equal(turn1Cleared, true);
  assert.equal(acpClient.calls.forkSession.length, 0);

  // 3. shutdown() clears queued forks cleanly
  const turn2 = controller.handleMessage({
    message_id: 8,
    chat: { id: -100321, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 8,
    text: 'second turn',
  });
  const turn2Started = await waitForCondition(() => acpClient.promptResolvers.length === 2);
  assert.equal(turn2Started, true);
  const qShutdown = await controller.handleMessage({
    message_id: 9,
    chat: { id: -100321, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 8,
    text: '/fork here shutdown',
  });
  assert.equal(qShutdown.reason, 'queued');
  await controller.shutdown();
  assert.equal(controller._internal.pendingForks.size, 0);
  acpClient.promptResolvers[1].resolve({ stopReason: 'cancelled' });
  await turn2;

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
