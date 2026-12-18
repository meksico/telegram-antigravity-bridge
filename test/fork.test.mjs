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
  extractLiveTopicNameFromMessage,
  generateForkShortId,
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
      const topic = { message_thread_id: id, name: req.name };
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

test('REQ-ACP-021: generateForkShortId, stripForkDecorations & buildForkTopicName format compact 🔥AL-AS2Rs titles', () => {
  const id1 = generateForkShortId();
  const id2 = generateForkShortId();
  assert.match(id1, /^[A-Za-z0-9]{5}$/);
  assert.match(id2, /^[A-Za-z0-9]{5}$/);

  // Compact format requested by user
  assert.equal(buildForkTopicName({ baseName: 'AL', shortId: 'AS2Rs' }), '🔥AL-AS2Rs');
  assert.equal(
    buildForkTopicName({ baseName: 'AL', shortId: 'AS2Rs', note: 'redis cache' }),
    '🔥AL-AS2Rs · redis cache'
  );

  // Nested fork hygiene: never stack 🔥 or old IDs
  assert.equal(stripForkDecorations('🔥AL-AS2Rs'), 'AL');
  assert.equal(stripForkDecorations('🔥AL-AS2Rs · redis cache'), 'AL');
  assert.equal(
    buildForkTopicName({ baseName: '🔥AL-AS2Rs', shortId: 'K7m9Q' }),
    '🔥AL-K7m9Q'
  );
  assert.equal(
    buildForkTopicName({ baseName: '🔥AL-AS2Rs · old note', shortId: 'K7m9Q', note: 'new note' }),
    '🔥AL-K7m9Q · new note'
  );

  // Regular project names with a 5-char hyphenated suffix are NOT truncated
  assert.equal(stripForkDecorations('my-app12'), 'my-app12');
  assert.equal(stripForkDecorations('agentic-library'), 'agentic-library');
  assert.equal(
    buildForkTopicName({ baseName: 'my-app12', shortId: 'AS2Rs' }),
    '🔥my-app12-AS2Rs'
  );

  // 128-char Telegram limit enforcement keeps 🔥 and -shortId intact
  const longTitle = buildForkTopicName({
    baseName: 'A'.repeat(140),
    shortId: 'AS2Rs',
    note: 'extra detail',
  });
  assert.ok(longTitle.length <= 128);
  assert.ok(longTitle.startsWith('🔥'));
  assert.ok(longTitle.endsWith('-AS2Rs'));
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

test('REQ-ACP-021: /fork creates 🔥<Topic>-<ID> branch with full role/MCP parity, hook sync, fail-closed grants & bidirectional deep links', async () => {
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
      forum_topic_created: { name: 'AL' },
    },
    text: '/fork',
  });

  assert.equal(res.handled, true);
  assert.equal(res.command, 'fork');
  assert.equal(res.mode, 'topic');
  assert.equal(res.sessionId, 'sess-fork-1');
  assert.match(res.branchTitle, /^🔥AL-[A-Za-z0-9]{5}$/);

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

  // 3. New Telegram Forum Topic created with compact 🔥AL-<ID> title
  assert.equal(tgClient.createdTopics.length, 1);
  assert.equal(tgClient.createdTopics[0].name, res.branchTitle);
  const newThreadId = tgClient.createdTopics[0].message_thread_id;

  // 4. Forked topic binding inherits role + prefs, resets temporary grants fail-closed, stores provenance
  const forkedBinding = getTopicBinding('-1002345678901', newThreadId, stateDir);
  assert.equal(forkedBinding.sessionId, 'sess-fork-1');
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

  // 8. Nested /fork with note inside 🔥AL-<ID> strips old prefix/ID cleanly & anchors explicit reply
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
  assert.match(nested.branchTitle, /^🔥AL-[A-Za-z0-9]{5} · redis$/);
  assert.equal(nested.parentDeepLink, `https://t.me/c/2345678901/${newThreadId}/4835`);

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
  assert.match(urlFork.branchTitle, /^🔥AL-[A-Za-z0-9]{5}$/);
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
  assert.match(fallbackRes.branchTitle, /^🔥demo-[A-Za-z0-9]{5} · experiment$/);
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
  assert.match(hereRes.branchTitle, /^🔥RENAMED-[A-Za-z0-9]{5}$/);

  // 4. Active turn guard blocks /fork while a prompt is in-flight
  const turnPromise = controller2.handleMessage({
    message_id: 52,
    chat: { id: -100555, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 77,
    text: 'run something long',
  });
  await new Promise((r) => setTimeout(r, 15));

  const blocked = await controller2.handleMessage({
    message_id: 53,
    chat: { id: -100555, type: 'supergroup', is_forum: true },
    from: { id: 42, is_bot: false },
    message_thread_id: 77,
    text: '/fork',
  });
  assert.equal(blocked.reason, 'active_turn');
  assert.match(tgClient2.sent[tgClient2.sent.length - 1].html, /Cannot fork while a turn is running/i);

  // Finish in-flight turn cleanly
  for (const r of acpClient.promptResolvers) {
    r.resolve({ stopReason: 'end_turn' });
  }
  await turnPromise;

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
