import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAcpTelegramController } from '../src/acp-daemon.mjs';
import { loadConfig } from '../src/config.mjs';
import {
  bindTelegramTopicInRegistry,
  findTelegramTargetForWorkspace,
  findTelegramTopicInRegistry,
  formatRegistrySummary,
  listRegisteredRoles,
  listTelegramRegistryTopics,
  loadGlobalRegistry,
  loadRoleMcpServers,
  migrateLegacyTopicsToRegistry,
  parseGitRemoteSlug,
  resolveProjectLocalPath,
  resolveSessionRole,
  setProjectDefaultRole,
} from '../src/registry.mjs';
import { resolveTelegramTarget, sendMessageWithTopicRecovery } from '../src/routing.mjs';
import { resolveWorkspaceInput } from '../src/session-store.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRegistryFixture(regDir, { transports, projects, history = [] } = {}) {
  fs.mkdirSync(regDir, { recursive: true });
  fs.writeFileSync(
    path.join(regDir, 'transports.json'),
    `${JSON.stringify(
      {
        schema_version: '1.0',
        transports: transports ?? {
          'tg-main': {
            provider: 'telegram',
            mode: 'forum_topics',
            scope: { chat_id: '-100500' },
            enabled: true,
          },
          'dc-hq': {
            provider: 'discord',
            mode: 'forum_threads',
            scope: { guild_id: '999', parent_channel_id: '888' },
            enabled: true,
          },
        },
      },
      null,
      2
    )}\n`
  );
  fs.writeFileSync(
    path.join(regDir, 'projects.json'),
    `${JSON.stringify(
      {
        schema_version: '1.0',
        defaults: {
          workspace_roots: ['~/projects'],
          registry_sync: { mode: 'manual', remote: 'origin', branch: 'main' },
        },
        projects: projects ?? {},
      },
      null,
      2
    )}\n`
  );
  fs.writeFileSync(
    path.join(regDir, 'history.jsonl'),
    history.map((h) => JSON.stringify(h)).join('\n') + (history.length ? '\n' : '')
  );
}

function initGitOrigin(dir, remoteUrl) {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.git', 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${remoteUrl}\n`
  );
}

test('REQ-ACP-016 (#32): parseGitRemoteSlug extracts owner/repo across HTTPS, SSH, and ssh:// URLs', () => {
  const root = makeTmpDir('tgsync-slug-');
  try {
    const a = path.join(root, 'a');
    const b = path.join(root, 'b');
    const c = path.join(root, 'c');
    const d = path.join(root, 'd');
    fs.mkdirSync(d, { recursive: true });

    initGitOrigin(a, 'https://github.com/meksico/TgSync.git');
    initGitOrigin(b, 'git@github.com:meksico/agentic-library.git');
    initGitOrigin(c, 'ssh://git@github.com/org/MyRepo');

    assert.equal(parseGitRemoteSlug(a), 'meksico/TgSync');
    assert.equal(parseGitRemoteSlug(b), 'meksico/agentic-library');
    assert.equal(parseGitRemoteSlug(c), 'org/MyRepo');
    assert.equal(parseGitRemoteSlug(d), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('REQ-ACP-016 (#32): resolveProjectLocalPath respects machine.local override > repo_slug > folder_hints with zero OS paths in registry', () => {
  const root = makeTmpDir('tgsync-reg-resolve-');
  try {
    const regDir = path.join(root, 'registry');
    const wsRoot = path.join(root, 'workspaces');
    const customOverrideDir = path.join(root, 'custom', 'overridden-alpha');
    const betaDir = path.join(wsRoot, 'different-folder-name');
    const gammaDir = path.join(wsRoot, 'GammaHint');
    fs.mkdirSync(customOverrideDir, { recursive: true });
    fs.mkdirSync(betaDir, { recursive: true });
    fs.mkdirSync(gammaDir, { recursive: true });
    initGitOrigin(betaDir, 'https://github.com/meksico/beta-service.git');

    writeRegistryFixture(regDir, {
      projects: {
        alpha: {
          name: 'Alpha',
          repo_slug: 'meksico/alpha',
          folder_hints: ['Alpha'],
          aliases: ['alp'],
          status: 'active',
          channels: [
            {
              binding_id: 'tg-main:10',
              transport: 'tg-main',
              provider: 'telegram',
              target: { thread_id: 10 },
              roles: ['interactive'],
              status: 'active',
            },
          ],
        },
        beta: {
          name: 'Beta',
          repo_slug: 'meksico/beta-service',
          folder_hints: ['Beta'],
          aliases: ['b-svc'],
          status: 'active',
          channels: [],
        },
        gamma: {
          name: 'Gamma',
          repo_slug: null,
          folder_hints: ['GammaHint'],
          aliases: ['gam'],
          status: 'active',
          channels: [],
        },
      },
    });

    const machineLocalFile = path.join(root, 'machine.local.json');
    fs.writeFileSync(
      machineLocalFile,
      JSON.stringify({
        schema_version: '1.0',
        workspace_roots: [wsRoot],
        project_paths: { alpha: customOverrideDir },
      })
    );

    const cfg = {
      stateDir: path.join(root, 'state'),
      registry: { enabled: true, dir: regDir, machineLocalFile },
    };
    const reg = loadGlobalRegistry(cfg);
    assert.equal(reg.available, true);

    assert.equal(
      resolveProjectLocalPath('alpha', reg.projects.alpha, reg, cfg),
      fs.realpathSync(customOverrideDir)
    );
    assert.equal(
      resolveProjectLocalPath('beta', reg.projects.beta, reg, cfg),
      fs.realpathSync(betaDir)
    );
    assert.equal(
      resolveProjectLocalPath('gamma', reg.projects.gamma, reg, cfg),
      fs.realpathSync(gammaDir)
    );

    // Alias lookup via resolveWorkspaceInput
    const byAlias = resolveWorkspaceInput('b-svc', cfg);
    assert.ok(byAlias);
    assert.equal(byAlias.path, fs.realpathSync(betaDir));

    // Topic lookup resolves local path cleanly
    const hit = findTelegramTopicInRegistry({ chatId: '-100500', messageThreadId: 10 }, cfg);
    assert.equal(hit.active, true);
    assert.equal(hit.projectId, 'alpha');
    assert.equal(hit.workspacePath, fs.realpathSync(customOverrideDir));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('REQ-ACP-016 (#32): bindTelegramTopicInRegistry preserves Discord channels, archives superseded/conflicting threads, writes history.jsonl, and stores zero OS paths', () => {
  const root = makeTmpDir('tgsync-reg-bind-');
  try {
    const regDir = path.join(root, 'registry');
    const stateDir = path.join(root, 'state');
    const wsRoot = path.join(root, 'projects');
    const alphaDir = path.join(wsRoot, 'AlphaRepo');
    const betaDir = path.join(wsRoot, 'BetaRepo');
    fs.mkdirSync(alphaDir, { recursive: true });
    fs.mkdirSync(betaDir, { recursive: true });
    initGitOrigin(alphaDir, 'git@github.com:meksico/AlphaRepo.git');
    initGitOrigin(betaDir, 'git@github.com:meksico/BetaRepo.git');

    writeRegistryFixture(regDir, {
      projects: {
        alpha: {
          name: 'AlphaRepo',
          repo_slug: 'meksico/AlphaRepo',
          folder_hints: ['AlphaRepo'],
          aliases: [],
          status: 'active',
          channels: [
            {
              binding_id: 'tg-main:101',
              transport: 'tg-main',
              provider: 'telegram',
              target: { thread_id: 101 },
              roles: ['interactive'],
              status: 'active',
            },
            {
              binding_id: 'dc-hq:7777',
              transport: 'dc-hq',
              provider: 'discord',
              target: { thread_id: '7777' },
              roles: ['notifications'],
              status: 'active',
            },
          ],
        },
      },
    });

    const machineLocalFile = path.join(root, 'machine.local.json');
    fs.writeFileSync(
      machineLocalFile,
      JSON.stringify({ schema_version: '1.0', workspace_roots: [wsRoot], project_paths: {} })
    );
    const cfg = { stateDir, registry: { enabled: true, dir: regDir, machineLocalFile } };

    // 1. Rebind AlphaRepo to thread 202 -> archives 101, keeps Discord 7777 active
    const rebindRes = bindTelegramTopicInRegistry(
      { chatId: '-100500', messageThreadId: 202, workspacePath: alphaDir },
      cfg
    );
    assert.equal(rebindRes.ok, true);
    assert.equal(rebindRes.changed, true);
    assert.equal(rebindRes.projectId, 'alpha');
    assert.equal(rebindRes.bindingId, 'tg-main:202');

    // Archived thread 101 lookup returns superseded metadata
    const oldLookup = findTelegramTopicInRegistry({ chatId: '-100500', messageThreadId: 101 }, cfg);
    assert.equal(oldLookup.active, false);
    assert.equal(oldLookup.archived, true);
    assert.equal(oldLookup.supersededBy, 'tg-main:202');
    assert.equal(oldLookup.activeThreadId, 202);

    // 2. Reassign thread 202 to BetaRepo -> archives alpha's 202 and binds beta to 202
    const stealRes = bindTelegramTopicInRegistry(
      { chatId: '-100500', messageThreadId: 202, workspacePath: betaDir },
      cfg
    );
    assert.equal(stealRes.ok, true);
    assert.equal(stealRes.projectId, 'betarepo');

    const rawProjectsText = fs.readFileSync(path.join(regDir, 'projects.json'), 'utf8');
    // Ensure zero OS absolute paths leaked into projects.json!
    assert.equal(rawProjectsText.includes(root), false);

    const parsed = JSON.parse(rawProjectsText);
    const alphaDiscord = parsed.projects.alpha.channels.find((c) => c.provider === 'discord');
    assert.equal(alphaDiscord.status, 'active');
    const alphaActiveTg = parsed.projects.alpha.channels.filter(
      (c) => c.provider === 'telegram' && c.status === 'active'
    );
    assert.equal(alphaActiveTg.length, 0);

    const activeList = listTelegramRegistryTopics(cfg);
    assert.equal(activeList.length, 1);
    assert.equal(activeList[0].projectId, 'betarepo');
    assert.equal(activeList[0].messageThreadId, 202);

    const historyLines = fs
      .readFileSync(path.join(regDir, 'history.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.ok(historyLines.some((h) => h.event === 'rebound' && h.binding_id === 'tg-main:202'));
    assert.ok(historyLines.some((h) => h.event === 'archived' && h.project_id === 'alpha'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('REQ-ACP-016 (#32): resolveTelegramTarget & sendMessageWithTopicRecovery read and update global registry', async () => {
  const root = makeTmpDir('tgsync-reg-routing-');
  try {
    const regDir = path.join(root, 'registry');
    const stateDir = path.join(root, 'state');
    const wsRoot = path.join(root, 'projects');
    const appDir = path.join(wsRoot, 'RocketApp');
    fs.mkdirSync(appDir, { recursive: true });
    initGitOrigin(appDir, 'https://github.com/meksico/RocketApp.git');

    writeRegistryFixture(regDir, { projects: {} });
    const machineLocalFile = path.join(root, 'machine.local.json');
    fs.writeFileSync(
      machineLocalFile,
      JSON.stringify({ schema_version: '1.0', workspace_roots: [wsRoot], project_paths: {} })
    );

    let nextThread = 500;
    const sendCalls = [];
    const tgClient = {
      async createForumTopic({ name }) {
        nextThread += 1;
        return { message_thread_id: nextThread, name };
      },
      async sendMessage({ chatId, messageThreadId, html }) {
        sendCalls.push({ chatId, messageThreadId, html });
        if (messageThreadId === 501) {
          throw new Error('Bad Request: message thread not found');
        }
        return { message_id: 42, message_thread_id: messageThreadId };
      },
    };

    const config = {
      stateDir,
      chatId: '-100500',
      routing: { mode: 'auto_topics', defaultThreadId: null, topicNamePrefix: '', projects: {} },
      registry: { enabled: true, dir: regDir, machineLocalFile },
    };

    // First call creates 501 and writes to global registry
    const first = await resolveTelegramTarget({ workspacePaths: [appDir] }, config, tgClient);
    assert.equal(first.messageThreadId, 501);
    assert.equal(first.source, 'registry');

    // Second call hits global registry directly (even if local topics.json is deleted!)
    fs.rmSync(path.join(stateDir, 'topics.json'), { force: true });
    const fromReg = await resolveTelegramTarget({ workspacePaths: [appDir] }, config, tgClient);
    assert.equal(fromReg.messageThreadId, 501);
    assert.equal(fromReg.source, 'registry');
    assert.equal(nextThread, 501);

    // Deleted topic triggers recovery -> creates 502 and updates registry (archiving 501)
    await sendMessageWithTopicRecovery(fromReg, { html: 'hi' }, { workspacePaths: [appDir] }, config, tgClient);
    assert.equal(fromReg.messageThreadId, 502);
    const updatedTarget = findTelegramTargetForWorkspace(
      { chatId: '-100500', workspacePath: appDir },
      config
    );
    assert.equal(updatedTarget.messageThreadId, 502);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('REQ-ACP-016 (#32): opt-in registry_sync stages only config/registry/*, supports auto_commit & auto_push, and fails soft on push error', () => {
  const root = makeTmpDir('tgsync-reg-git-');
  try {
    const bareRemote = path.join(root, 'remote.git');
    const repoDir = path.join(root, 'agentic-library');
    const regDir = path.join(repoDir, 'config', 'registry');
    const stateDir = path.join(root, 'state');
    const wsDir = path.join(root, 'ws', 'DemoApp');
    fs.mkdirSync(wsDir, { recursive: true });
    initGitOrigin(wsDir, 'https://github.com/meksico/DemoApp.git');

    execFileSync('git', ['init', '--bare', '-b', 'main', bareRemote], { stdio: 'ignore' });
    execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'bot@example.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'TgSync Test'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', bareRemote], { stdio: 'ignore' });

    writeRegistryFixture(regDir, { projects: {} });
    fs.writeFileSync(path.join(repoDir, 'UNRELATED.md'), 'initial\n');
    execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

    // Dirty an unrelated file to prove auto-sync NEVER sweeps it into the registry commit
    fs.writeFileSync(path.join(repoDir, 'UNRELATED.md'), 'dirty-wip\n');

    const cfgCommit = {
      stateDir,
      registry: {
        enabled: true,
        dir: regDir,
        machineLocalFile: path.join(root, 'missing-machine.local.json'),
        syncMode: 'auto_push',
        syncRemote: 'origin',
        syncBranch: 'main',
      },
    };

    const res = bindTelegramTopicInRegistry(
      { chatId: '-100500', messageThreadId: 77, workspacePath: wsDir },
      cfgCommit
    );
    assert.equal(res.ok, true);
    assert.equal(res.sync.committed, true);
    assert.equal(res.sync.pushed, true);

    // Verify UNRELATED.md is still dirty (not committed!) and remote HEAD matches local HEAD
    const status = execFileSync('git', ['-C', repoDir, 'status', '--short'], { encoding: 'utf8' });
    assert.match(status, /M UNRELATED\.md/);
    const localHead = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const remoteHead = execFileSync('git', ['--git-dir', bareRemote, 'rev-parse', 'refs/heads/main'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(localHead, remoteHead);

    // Fail-soft push test with nonexistent remote
    const failPushRes = bindTelegramTopicInRegistry(
      { chatId: '-100500', messageThreadId: 88, workspacePath: wsDir },
      {
        ...cfgCommit,
        registry: { ...cfgCommit.registry, syncRemote: 'nonexistent-remote' },
      }
    );
    assert.equal(failPushRes.ok, true);
    assert.equal(failPushRes.sync.committed, true);
    assert.equal(failPushRes.sync.pushed, false);
    assert.ok(failPushRes.sync.error);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('REQ-ACP-016 (#32): loadConfig parses TGSYNC_REGISTRY_* overrides & migrateLegacyTopicsToRegistry imports legacy entries', () => {
  const root = makeTmpDir('tgsync-reg-cfg-');
  try {
    const regDir = path.join(root, 'registry');
    const stateDir = path.join(root, 'state');
    const wsDir = path.join(root, 'projects', 'LegacyApp');
    fs.mkdirSync(wsDir, { recursive: true });
    writeRegistryFixture(regDir, { projects: {} });

    const cfg = loadConfig({
      stateDir,
      envFile: path.join(root, 'missing.env'),
      localConfigFile: path.join(root, 'missing.local.json'),
      env: {
        TGSYNC_REGISTRY_ENABLED: 'true',
        TGSYNC_REGISTRY_DIR: regDir,
        TGSYNC_MACHINE_LOCAL_FILE: path.join(root, 'machine.local.json'),
        TGSYNC_REGISTRY_SYNC_MODE: 'auto_commit',
        TGSYNC_REGISTRY_SYNC_REMOTE: 'upstream',
        TGSYNC_REGISTRY_SYNC_BRANCH: 'sync-branch',
      },
    });
    assert.equal(cfg.registry.enabled, true);
    assert.equal(cfg.registry.dir, regDir);
    assert.equal(cfg.registry.syncMode, 'auto_commit');
    assert.equal(cfg.registry.syncRemote, 'upstream');
    assert.equal(cfg.registry.syncBranch, 'sync-branch');

    const mig = migrateLegacyTopicsToRegistry(
      {
        '-100500::legacy': {
          chatId: '-100500',
          projectKey: wsDir,
          projectName: 'LegacyApp',
          messageThreadId: 333,
          iconColor: 9367192,
        },
      },
      { stateDir, registry: { enabled: true, dir: regDir, machineLocalFile: path.join(root, 'none.json'), syncMode: 'manual' } }
    );
    assert.equal(mig.migrated.length, 1);
    assert.equal(mig.migrated[0].projectId, 'legacyapp');
    assert.match(formatRegistrySummary({ registry: { enabled: true, dir: regDir, machineLocalFile: path.join(root, 'none.json') } }), /active · 1 projects \/ 1 tg bindings/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('REQ-ACP-016 (#32): ACP daemon resolves initial topic cwd from global registry, persists /project switch & shows Registry in /status', async () => {
  const root = makeTmpDir('tgsync-reg-acp-');
  try {
    const regDir = path.join(root, 'registry');
    const stateDir = path.join(root, 'state');
    const wsRoot = path.join(root, 'projects');
    const alphaDir = path.join(wsRoot, 'Alpha');
    const betaDir = path.join(wsRoot, 'Beta');
    fs.mkdirSync(alphaDir, { recursive: true });
    fs.mkdirSync(betaDir, { recursive: true });

    writeRegistryFixture(regDir, {
      projects: {
        alpha: {
          name: 'Alpha',
          repo_slug: null,
          folder_hints: ['Alpha'],
          aliases: ['a'],
          status: 'active',
          channels: [
            {
              binding_id: 'tg-main:900',
              transport: 'tg-main',
              provider: 'telegram',
              target: { thread_id: 900 },
              roles: ['interactive'],
              status: 'active',
            },
          ],
        },
        beta: {
          name: 'Beta',
          repo_slug: null,
          folder_hints: ['Beta'],
          aliases: ['b-alias'],
          status: 'active',
          channels: [],
        },
      },
    });

    const machineLocalFile = path.join(root, 'machine.local.json');
    fs.writeFileSync(
      machineLocalFile,
      JSON.stringify({ schema_version: '1.0', workspace_roots: [wsRoot], project_paths: {} })
    );

    const sent = [];
    const tgClient = {
      async sendMessage(msg) {
        sent.push(msg);
        return { message_id: sent.length + 10 };
      },
      async editMessageText() {
        return { message_id: 1 };
      },
      async sendChatAction() {
        return true;
      },
    };

    const acpClient = new EventEmitter();
    const newSessionCalls = [];
    acpClient.isAlive = () => true;
    acpClient.getDiagnostics = () => ({ alive: true, pid: 123, initialized: true, serverInfo: { version: '1.0' } });
    acpClient.ensureReady = async () => ({});
    acpClient.onPermissionRequest = () => {};
    acpClient.newSession = async ({ cwd }) => {
      newSessionCalls.push(cwd);
      return { sessionId: `sess-${newSessionCalls.length}`, configOptions: [] };
    };

    const config = {
      stateDir,
      rootDir: root,
      chatId: '-100500',
      allowedUserIds: ['42'],
      acp: { projectsRoot: wsRoot, defaultWorkspace: alphaDir, defaultMode: 'default', verbosity: 'compact' },
      registry: { enabled: true, dir: regDir, machineLocalFile, syncMode: 'manual' },
    };

    const controller = createAcpTelegramController({
      config,
      tgClient,
      acpClient,
      limitsProvider: { getLimits: async () => ({ buckets: [] }) },
    });

    // 1. /status inside topic #900 resolves Alpha from global registry and shows Registry status
    await controller.processTelegramUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        from: { id: 42 },
        chat: { id: -100500, type: 'supergroup' },
        message_thread_id: 900,
        text: '/status',
      },
    });
    assert.match(sent[0].html, /<b>Workspace:<\/b> <code>Alpha<\/code>/);
    assert.match(sent[0].html, /<b>Registry:<\/b> <code>active · 2 projects \/ 1 tg bindings/);
    assert.match(sent[0].html, /tg-main:900/);

    // 2. /project b-alias resolves Beta by registry alias, starts session in Beta, and updates registry!
    await controller.processTelegramUpdate({
      update_id: 2,
      message: {
        message_id: 2,
        from: { id: 42 },
        chat: { id: -100500, type: 'supergroup' },
        message_thread_id: 900,
        text: '/project b-alias',
      },
    });
    assert.equal(newSessionCalls[0], fs.realpathSync(betaDir));
    assert.match(sent[1].html, /Switched Workspace/);
    assert.match(sent[1].html, /<b>Registry:<\/b> <code>tg-main:900<\/code>/);

    const lookupAfter = findTelegramTopicInRegistry({ chatId: '-100500', messageThreadId: 900 }, config);
    assert.equal(lookupAfter.active, true);
    assert.equal(lookupAfter.projectId, 'beta');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('REQ-ACP-018: resolveSessionRole + loadRoleMcpServers mount isolated per-role MCP servers on ACP sessions', async () => {
  const root = makeTmpDir('tgsync-role-mcp-');
  const writeJson = (p, data) => fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
  try {
    const cfgRoot = path.join(root, 'gemini-config');
    const regDir = path.join(cfgRoot, 'registry');
    const profilesDir = path.join(cfgRoot, 'profiles');
    const wsRoot = path.join(root, 'projects');
    const devDir = path.join(wsRoot, 'DevRepo');
    const asstDir = path.join(wsRoot, 'personal-assistant');
    const stateDir = path.join(root, 'state');

    fs.mkdirSync(regDir, { recursive: true });
    fs.mkdirSync(path.join(profilesDir, 'dev'), { recursive: true });
    fs.mkdirSync(path.join(profilesDir, 'assistant'), { recursive: true });
    fs.mkdirSync(devDir, { recursive: true });
    fs.mkdirSync(asstDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    writeJson(path.join(regDir, 'transports.json'), {
      schema_version: '1.0',
      transports: {
        'tg-main': {
          provider: 'telegram',
          mode: 'forum_topics',
          scope: { chat_id: '-100777' },
          enabled: true,
        },
      },
    });
    writeJson(path.join(regDir, 'roles.json'), {
      schema_version: '1.0',
      settings: { default_fallback_role: 'dev' },
      roles: {
        dev: {
          label: 'Dev',
          summary: 'Software engineering.',
          mcp_profile: 'dev',
          triggers: { workspace_markers: ['.git'] },
        },
        assistant: {
          label: 'Assistant',
          summary: 'Google Workspace.',
          mcp_profile: 'assistant',
          triggers: { workspace_markers: ['.assistant-workspace'] },
        },
      },
    });
    writeJson(path.join(regDir, 'projects.json'), {
      schema_version: '1.0',
      defaults: {
        default_role: 'dev',
        workspace_roots: [wsRoot],
        registry_sync: { mode: 'manual', remote: 'origin', branch: 'main' },
      },
      projects: {
        devrepo: {
          name: 'DevRepo',
          repo_slug: 'org/devrepo',
          default_role: 'dev',
          folder_hints: ['DevRepo'],
          status: 'active',
          channels: [
            {
              binding_id: 'tg-main:101',
              transport: 'tg-main',
              provider: 'telegram',
              target: { thread_id: 101 },
              roles: ['interactive'],
              status: 'active',
            },
          ],
        },
        assistant: {
          name: 'Personal Assistant',
          repo_slug: null,
          default_role: 'assistant',
          folder_hints: ['personal-assistant'],
          status: 'active',
          channels: [
            {
              binding_id: 'tg-main:202',
              transport: 'tg-main',
              provider: 'telegram',
              target: { thread_id: 202 },
              roles: ['interactive'],
              status: 'active',
            },
          ],
        },
      },
    });
    fs.writeFileSync(path.join(regDir, 'history.jsonl'), '', 'utf8');

    writeJson(path.join(profilesDir, 'dev', 'mcp_config.json'), {
      mcpServers: {
        github: {
          command: 'npx',
          args: ['-y', '@mcp/github'],
          env: { GITHUB_TOKEN: 'dev-only' },
        },
        disabled_srv: {
          command: 'npx',
          args: ['skip'],
          disabled: true,
        },
      },
    });
    writeJson(path.join(profilesDir, 'assistant', 'mcp_config.json'), {
      mcpServers: {
        'google-workspace': {
          command: 'node',
          args: ['gws-mcp.js'],
          env: { GOOGLE_ACCOUNT: 'personal@example.com' },
        },
        'remote-cal': {
          url: 'https://mcp.example.com/cal',
          headers: { 'X-Profile': 'assistant' },
        },
      },
    });

    const config = {
      stateDir,
      rootDir: root,
      chatId: '-100777',
      allowedUserIds: ['42'],
      acp: { projectsRoot: wsRoot, defaultWorkspace: devDir, defaultMode: 'default', verbosity: 'compact' },
      registry: { enabled: true, dir: regDir, machineLocalFile: path.join(root, 'machine.local.json'), syncMode: 'manual' },
    };

    const devRole = resolveSessionRole({ chatId: '-100777', messageThreadId: 101, cwd: devDir }, config);
    assert.equal(devRole.roleId, 'dev');
    assert.equal(devRole.profileName, 'dev');
    const devMcp = loadRoleMcpServers(devRole.profileName, config);
    assert.equal(devMcp.length, 1);
    assert.equal(devMcp[0].name, 'github');
    assert.deepEqual(devMcp[0].env, [{ name: 'GITHUB_TOKEN', value: 'dev-only' }]);

    const asstRole = resolveSessionRole({ chatId: '-100777', messageThreadId: 202, cwd: asstDir }, config);
    assert.equal(asstRole.roleId, 'assistant');
    const asstMcp = loadRoleMcpServers(asstRole.profileName, config);
    assert.equal(asstMcp.length, 2);
    assert.equal(asstMcp[0].name, 'google-workspace');
    assert.equal(asstMcp[1].type, 'http');
    assert.equal(asstMcp[1].name, 'remote-cal');

    assert.deepEqual(loadRoleMcpServers('../dev', config), []);
    assert.deepEqual(loadRoleMcpServers('nonexistent', config), []);

    const newSessionCalls = [];
    const acpClient = new EventEmitter();
    acpClient.isAlive = () => true;
    acpClient.getDiagnostics = () => ({ alive: true, pid: 1, initialized: true, serverInfo: { version: '1.0' } });
    acpClient.ensureReady = async () => ({});
    acpClient.onPermissionRequest = () => {};
    acpClient.newSession = async (params) => {
      newSessionCalls.push(params);
      return { sessionId: `sess-${newSessionCalls.length}`, configOptions: [] };
    };
    const tgClient = {
      async sendMessage() {
        return { message_id: 1 };
      },
      async sendMessageHtml() {
        return { message_id: 1 };
      },
      async editMessageText() {
        return { message_id: 1 };
      },
      async sendChatAction() {
        return true;
      },
    };
    const controller = createAcpTelegramController({
      config,
      tgClient,
      acpClient,
      limitsProvider: { getLimits: async () => ({ buckets: [] }) },
    });

    await controller.processTelegramUpdate({
      update_id: 10,
      message: {
        message_id: 10,
        from: { id: 42 },
        chat: { id: -100777, type: 'supergroup' },
        message_thread_id: 101,
        text: '/new',
      },
    });
    await controller.processTelegramUpdate({
      update_id: 11,
      message: {
        message_id: 11,
        from: { id: 42 },
        chat: { id: -100777, type: 'supergroup' },
        message_thread_id: 202,
        text: '/new',
      },
    });

    assert.equal(newSessionCalls.length, 2);
    assert.deepEqual(
      newSessionCalls[0].mcpServers.map((s) => s.name),
      ['github']
    );
    assert.deepEqual(
      newSessionCalls[1].mcpServers.map((s) => s.name),
      ['google-workspace', 'remote-cal']
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('REQ-ACP-019: Telegram /role menu, /role <id>, inline callback & /status switch default_role and MCP profile', async () => {
  const root = makeTmpDir('tgsync-role-cmd-');
  const writeJson = (p, data) => fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
  try {
    const cfgRoot = path.join(root, 'gemini-config');
    const regDir = path.join(cfgRoot, 'registry');
    const profilesDir = path.join(cfgRoot, 'profiles');
    const wsRoot = path.join(root, 'projects');
    const projDir = path.join(wsRoot, 'MyProject');
    const stateDir = path.join(root, 'state');

    fs.mkdirSync(regDir, { recursive: true });
    fs.mkdirSync(path.join(profilesDir, 'dev'), { recursive: true });
    fs.mkdirSync(path.join(profilesDir, 'assistant'), { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    writeJson(path.join(regDir, 'transports.json'), {
      schema_version: '1.0',
      transports: {
        'tg-main': {
          provider: 'telegram',
          mode: 'forum_topics',
          scope: { chat_id: '-100888' },
          enabled: true,
        },
      },
    });
    writeJson(path.join(regDir, 'roles.json'), {
      schema_version: '1.0',
      settings: { default_fallback_role: 'assistant' },
      roles: {
        dev: {
          label: 'Software Engineer',
          summary: 'SDLC and GitHub PRs.',
          mcp_profile: 'dev',
          triggers: { workspace_markers: ['.git'] },
        },
        assistant: {
          label: 'Personal Assistant',
          summary: 'Personal Google Workspace.',
          mcp_profile: 'assistant',
          triggers: { workspace_markers: ['.assistant-workspace'] },
        },
      },
    });
    writeJson(path.join(regDir, 'projects.json'), {
      schema_version: '1.0',
      defaults: {
        default_role: 'assistant',
        workspace_roots: [wsRoot],
        registry_sync: { mode: 'manual', remote: 'origin', branch: 'main' },
      },
      projects: {
        myproject: {
          name: 'MyProject',
          repo_slug: null,
          default_role: 'dev',
          folder_hints: ['MyProject'],
          status: 'active',
          channels: [
            {
              binding_id: 'tg-main:303',
              transport: 'tg-main',
              provider: 'telegram',
              target: { thread_id: 303 },
              roles: ['interactive'],
              status: 'active',
            },
          ],
        },
      },
    });
    fs.writeFileSync(path.join(regDir, 'history.jsonl'), '', 'utf8');
    writeJson(path.join(profilesDir, 'dev', 'mcp_config.json'), {
      mcpServers: { github: { command: 'npx', args: ['-y', '@mcp/github'] } },
    });
    writeJson(path.join(profilesDir, 'assistant', 'mcp_config.json'), {
      mcpServers: { gws: { command: 'node', args: ['gws.js'] } },
    });

    const config = {
      stateDir,
      rootDir: root,
      chatId: '-100888',
      allowedUserIds: ['42'],
      acp: { projectsRoot: wsRoot, defaultWorkspace: projDir, defaultMode: 'default', verbosity: 'compact' },
      registry: { enabled: true, dir: regDir, machineLocalFile: path.join(root, 'machine.local.json'), syncMode: 'manual' },
    };

    assert.equal(listRegisteredRoles(config).length, 2);
    assert.equal(setProjectDefaultRole({ roleId: '../evil' }, config).ok, false);

    const sent = [];
    const edited = [];
    const callbacks = [];
    const newSessionCalls = [];
    const tgClient = {
      async sendMessage(msg) {
        sent.push(msg);
        return { message_id: sent.length + 50 };
      },
      async editMessageText(msg) {
        edited.push(msg);
        return { message_id: msg.messageId };
      },
      async answerCallbackQuery(cq) {
        callbacks.push(cq);
        return true;
      },
      async sendChatAction() {
        return true;
      },
    };
    const acpClient = new EventEmitter();
    acpClient.isAlive = () => true;
    acpClient.getDiagnostics = () => ({ alive: true, pid: 2, initialized: true, serverInfo: { version: '1.0' } });
    acpClient.ensureReady = async () => ({});
    acpClient.onPermissionRequest = () => {};
    acpClient.newSession = async (params) => {
      newSessionCalls.push(params);
      return { sessionId: `sess-${newSessionCalls.length}`, configOptions: [] };
    };

    const controller = createAcpTelegramController({
      config,
      tgClient,
      acpClient,
      limitsProvider: { getLimits: async () => ({ buckets: [] }) },
    });

    // 1. /role renders inline keyboard with both registered roles
    await controller.processTelegramUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        from: { id: 42 },
        chat: { id: -100888, type: 'supergroup' },
        message_thread_id: 303,
        text: '/role',
      },
    });
    assert.match(sent[0].html, /Role Gate/);
    assert.match(sent[0].html, /<code>dev<\/code>/);
    const cbData = sent[0].replyMarkup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.deepEqual(cbData, ['ac:role:dev', 'ac:role:assistant']);

    // 2. /role assistant switches default_role in projects.json & mounts ONLY gws MCP
    await controller.processTelegramUpdate({
      update_id: 2,
      message: {
        message_id: 2,
        from: { id: 42 },
        chat: { id: -100888, type: 'supergroup' },
        message_thread_id: 303,
        text: '/role assistant',
      },
    });
    assert.equal(newSessionCalls.length, 1);
    assert.deepEqual(newSessionCalls[0].mcpServers.map((s) => s.name), ['gws']);
    assert.match(sent[1].html, /Active Role.*assistant/);
    const projectsAfter = JSON.parse(fs.readFileSync(path.join(regDir, 'projects.json'), 'utf8'));
    assert.equal(projectsAfter.projects.myproject.default_role, 'assistant');

    // 3. /status shows active Role line (assistant · 1 MCP)
    await controller.processTelegramUpdate({
      update_id: 3,
      message: {
        message_id: 3,
        from: { id: 42 },
        chat: { id: -100888, type: 'supergroup' },
        message_thread_id: 303,
        text: '/status',
      },
    });
    assert.match(sent[2].html, /<b>Role:<\/b> <code>assistant<\/code>.*1 MCP/);

    // 4. Inline button ac:role:dev switches back to dev & mounts ONLY github MCP
    await controller.processTelegramUpdate({
      update_id: 4,
      callback_query: {
        id: 'cb-role-1',
        from: { id: 42 },
        data: 'ac:role:dev',
        message: {
          message_id: 51,
          chat: { id: -100888, type: 'supergroup' },
          message_thread_id: 303,
        },
      },
    });
    assert.equal(newSessionCalls.length, 2);
    assert.deepEqual(newSessionCalls[1].mcpServers.map((s) => s.name), ['github']);
    assert.match(edited[0].html, /Active Role:.*dev/);
    const projectsFinal = JSON.parse(fs.readFileSync(path.join(regDir, 'projects.json'), 'utf8'));
    assert.equal(projectsFinal.projects.myproject.default_role, 'dev');

    // 5. Unknown role rejects cleanly without creating a session
    await controller.processTelegramUpdate({
      update_id: 5,
      message: {
        message_id: 5,
        from: { id: 42 },
        chat: { id: -100888, type: 'supergroup' },
        message_thread_id: 303,
        text: '/role ghost',
      },
    });
    assert.equal(newSessionCalls.length, 2);
    assert.match(sent[3].html, /Unknown role/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('REQ-ACP-019: /role on an unbound topic syncs .session_role_overrides.json for Role Gate hooks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-role-override-sync-'));
  const writeJson = (file, obj) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  };
  try {
    const configDir = path.join(root, 'config');
    const regDir = path.join(configDir, 'registry');
    const profilesDir = path.join(configDir, 'profiles');
    const stateDir = path.join(root, '.state');
    const wsRoot = path.join(root, 'projects');
    const unboundDir = path.join(wsRoot, 'scratch-unbound');
    fs.mkdirSync(unboundDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    writeJson(path.join(regDir, 'transports.json'), {
      schema_version: '1.0',
      transports: {
        'tg-main': { provider: 'telegram', mode: 'forum_topics', scope: { chat_id: '-100889' }, enabled: true },
      },
    });
    writeJson(path.join(regDir, 'roles.json'), {
      schema_version: '1.0',
      settings: { default_fallback_role: 'assistant' },
      roles: {
        dev: { label: 'Dev', summary: 'SDLC.', mcp_profile: 'dev', triggers: { workspace_markers: ['.git'] } },
        assistant: { label: 'Assistant', summary: 'GWS.', mcp_profile: 'assistant', triggers: { workspace_markers: [] } },
      },
    });
    writeJson(path.join(regDir, 'projects.json'), {
      schema_version: '1.0',
      defaults: { default_role: 'assistant', workspace_roots: [wsRoot], registry_sync: { mode: 'manual', remote: 'origin', branch: 'main' } },
      projects: {},
    });
    fs.writeFileSync(path.join(regDir, 'history.jsonl'), '', 'utf8');
    writeJson(path.join(profilesDir, 'dev', 'mcp_config.json'), {
      mcpServers: { github: { command: 'npx', args: ['-y', '@mcp/github'] } },
    });

    const config = {
      stateDir,
      rootDir: root,
      chatId: '-100889',
      allowedUserIds: ['42'],
      acp: { projectsRoot: wsRoot, defaultWorkspace: unboundDir, defaultMode: 'default', verbosity: 'compact' },
      registry: { enabled: true, dir: regDir, machineLocalFile: path.join(root, 'machine.local.json'), syncMode: 'manual' },
    };

    const overrideFile = path.join(configDir, '.session_role_overrides.json');
    let snapshotDuringNewSession = null;
    const tgClient = {
      async sendMessage() { return { message_id: 1 }; },
      async editMessageText() { return { message_id: 1 }; },
      async answerCallbackQuery() { return true; },
      async sendChatAction() { return true; },
    };
    const acpClient = new EventEmitter();
    acpClient.isAlive = () => true;
    acpClient.getDiagnostics = () => ({ alive: true, pid: 3, initialized: true, serverInfo: { version: '1.0' } });
    acpClient.ensureReady = async () => ({});
    acpClient.onPermissionRequest = () => {};
    acpClient.newSession = async () => {
      // Simulate SessionStart hook reading .session_role_overrides.json during session/new
      snapshotDuringNewSession = JSON.parse(fs.readFileSync(overrideFile, 'utf8'));
      return { sessionId: 'sess-unbound-1', configOptions: [] };
    };

    const controller = createAcpTelegramController({
      config,
      tgClient,
      acpClient,
      limitsProvider: { getLimits: async () => ({ buckets: [] }) },
    });

    await controller.processTelegramUpdate({
      update_id: 10,
      message: {
        message_id: 10,
        from: { id: 42 },
        chat: { id: -100889, type: 'supergroup' },
        message_thread_id: 999,
        text: '/role dev',
      },
    });

    const canonicalUnbound = fs.realpathSync(unboundDir);
    assert.equal(snapshotDuringNewSession?.by_cwd?.[canonicalUnbound]?.role, 'dev');

    const snapshotAfterNewSession = JSON.parse(fs.readFileSync(overrideFile, 'utf8'));
    assert.equal(snapshotAfterNewSession.by_cwd?.[canonicalUnbound], undefined);
    assert.equal(snapshotAfterNewSession.by_session?.['sess-unbound-1']?.role, 'dev');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
