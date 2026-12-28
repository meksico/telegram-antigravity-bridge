import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadConfig } from '../src/config.mjs';
import {
  DEFAULT_TELEGRAM_API_BASE,
  TELEGRAM_CLOUD_MAX_DOWNLOAD_BYTES,
  TELEGRAM_CLOUD_MAX_UPLOAD_BYTES,
  TELEGRAM_LOCAL_DEFAULT_DOWNLOAD_BYTES,
  TELEGRAM_LOCAL_DEFAULT_VOICE_BYTES,
  TELEGRAM_LOCAL_MAX_DOWNLOAD_BYTES,
  TELEGRAM_LOCAL_MAX_UPLOAD_BYTES,
  createTelegramClient,
  createTelegramClientFromConfig,
  validateLocalTelegramFilePath,
  validateTelegramApiBase,
} from '../src/telegram.mjs';
import {
  formatTelegramApiSummary,
  generateLocalBotApiCompose,
  generateLocalBotApiSystemdUnit,
  inspectLocalBotApiCacheStats,
  inspectLocalBotApiStatus,
  pruneLocalBotApiCache,
  runLocalBotApiComposeAction,
  waitForLocalBotApiReady,
} from '../src/local-bot-api.mjs';
import { validateOutboundFile } from '../src/outbound.mjs';
import { classifyDocumentTypeFromFile, prepareDocumentStagingTarget } from '../src/document.mjs';
import { createAcpTelegramController } from '../src/acp-daemon.mjs';

const execFileAsync = promisify(execFile);

function makeTmpDir(prefix = 'tgsync-local-api-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeAcpClient({ cwd }) {
  const client = new EventEmitter();
  const promptCalls = [];
  client.agentCapabilities = { promptCapabilities: { image: true, audio: true } };
  client.serverInfo = { name: 'agy-acp', version: 'test-1.0' };
  client.getDiagnostics = () => ({ alive: true, pid: 4242, serverInfo: { version: 'test-1.0' } });
  client.onPermissionRequest = () => {};
  client.ensureReady = async () => ({ agentInfo: { version: 'test-1.0' } });
  client.newSession = async () => ({
    sessionId: 'sess-local-api-1',
    modes: { currentModeId: 'default' },
    models: { currentModelId: 'gemini-4-neon' },
    cwd,
  });
  client.resumeSession = async ({ sessionId }) => ({ sessionId });
  client.prompt = async (params) => {
    promptCalls.push(params);
    client.emit('sessionUpdate', {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Processed large local-API file successfully.' },
      },
    });
    return { stopReason: 'end_turn' };
  };
  client.cancel = async () => {};
  client.close = async () => {};
  client.promptCalls = promptCalls;
  return client;
}

test('REQ-ACP-015 (#30): validateTelegramApiBase allows cloud, loopback http/https, remote https & rejects plaintext remote http', () => {
  const cloudDefault = validateTelegramApiBase('');
  assert.equal(cloudDefault.ok, true);
  assert.equal(cloudDefault.apiBase, DEFAULT_TELEGRAM_API_BASE);
  assert.equal(cloudDefault.isCloud, true);
  assert.equal(cloudDefault.isCustomApiBase, false);

  const loopback = validateTelegramApiBase('http://127.0.0.1:8081///');
  assert.equal(loopback.ok, true);
  assert.equal(loopback.apiBase, 'http://127.0.0.1:8081');
  assert.equal(loopback.isCloud, false);
  assert.equal(loopback.isCustomApiBase, true);
  assert.equal(loopback.isLoopback, true);

  const ipv6Loop = validateTelegramApiBase('http://[::1]:8081');
  assert.equal(ipv6Loop.ok, true);
  assert.equal(ipv6Loop.isLoopback, true);

  const remoteHttps = validateTelegramApiBase('https://bot-api.example.com/tg/');
  assert.equal(remoteHttps.ok, true);
  assert.equal(remoteHttps.apiBase, 'https://bot-api.example.com/tg');
  assert.equal(remoteHttps.isLoopback, false);
  assert.equal(remoteHttps.isCustomApiBase, true);

  const insecureRemote = validateTelegramApiBase('http://192.168.1.50:8081');
  assert.equal(insecureRemote.ok, false);
  assert.equal(insecureRemote.reason, 'insecure_non_loopback_http');

  const badScheme = validateTelegramApiBase('file:///etc/passwd');
  assert.equal(badScheme.ok, false);
  assert.equal(badScheme.reason, 'unsupported_protocol');

  const creds = validateTelegramApiBase('http://user:pass@127.0.0.1:8081');
  assert.equal(creds.ok, false);
  assert.equal(creds.reason, 'embedded_credentials');
});

test('REQ-ACP-015 (#30): loadConfig preserves cloud 20/50 MiB caps and unlocks up to 2000/4000 MiB ceilings on local Bot API', () => {
  const tmpDir = makeTmpDir();
  const emptyEnv = path.join(tmpDir, '.env.empty');
  const emptyLocal = path.join(tmpDir, 'local.json');
  fs.writeFileSync(emptyEnv, '');
  fs.writeFileSync(emptyLocal, '{}');

  try {
    // Cloud default clamps attempts to raise caps above 20 MiB / 50 MiB
    const cloudCfg = loadConfig({
      envFile: emptyEnv,
      localConfigFile: emptyLocal,
      env: {
        TGSYNC_DOCUMENT_MAX_BYTES: String(250 * 1024 * 1024),
        TGSYNC_VIDEO_MAX_BYTES: String(250 * 1024 * 1024),
        TGSYNC_OUTBOUND_MAX_BYTES: String(250 * 1024 * 1024),
        TELEGRAM_API_LOCAL_MODE: 'true',
      },
    });
    assert.equal(cloudCfg.telegram.isCloud, true);
    assert.equal(cloudCfg.telegram.isCustomApiBase, false);
    assert.equal(cloudCfg.telegram.localMode, false); // ignored on cloud
    assert.equal(cloudCfg.document.maxBytes, TELEGRAM_CLOUD_MAX_DOWNLOAD_BYTES);
    assert.equal(cloudCfg.video.maxBytes, TELEGRAM_CLOUD_MAX_DOWNLOAD_BYTES);
    assert.equal(cloudCfg.outbound.maxBytes, TELEGRAM_CLOUD_MAX_UPLOAD_BYTES);

    // Local Bot API automatically unlocks 2000 MiB defaults & 5-minute timeouts
    const localCfg = loadConfig({
      envFile: emptyEnv,
      localConfigFile: emptyLocal,
      env: {
        TELEGRAM_API_BASE: 'http://127.0.0.1:8081',
        TELEGRAM_API_LOCAL_MODE: 'true',
        TELEGRAM_API_LOCAL_FILE_ROOTS: '/var/lib/telegram-bot-api,/tmp/tg-api',
      },
    });
    assert.equal(localCfg.telegram.isCloud, false);
    assert.equal(localCfg.telegram.isCustomApiBase, true);
    assert.equal(localCfg.telegram.isLoopback, true);
    assert.equal(localCfg.telegram.localMode, true);
    assert.deepEqual(localCfg.telegram.localFileRoots, ['/var/lib/telegram-bot-api', '/tmp/tg-api']);
    assert.equal(localCfg.video.maxBytes, TELEGRAM_LOCAL_DEFAULT_DOWNLOAD_BYTES);
    assert.equal(localCfg.document.maxBytes, TELEGRAM_LOCAL_DEFAULT_DOWNLOAD_BYTES);
    assert.equal(localCfg.voice.maxBytes, TELEGRAM_LOCAL_DEFAULT_VOICE_BYTES);
    assert.equal(localCfg.outbound.maxBytes, TELEGRAM_LOCAL_MAX_UPLOAD_BYTES);
    assert.equal(localCfg.telegram.downloadTimeoutMs, 300_000);
    assert.equal(localCfg.telegram.uploadTimeoutMs, 300_000);

    // Explicit overrides above 2000 MiB respect 4000 MiB download & 2000 MiB upload ceilings
    const premiumCfg = loadConfig({
      envFile: emptyEnv,
      localConfigFile: emptyLocal,
      env: {
        TELEGRAM_API_BASE: 'http://127.0.0.1:8081',
        TGSYNC_DOCUMENT_MAX_BYTES: String(3500 * 1024 * 1024),
        TGSYNC_OUTBOUND_MAX_BYTES: String(3500 * 1024 * 1024),
      },
    });
    assert.equal(premiumCfg.document.maxBytes, 3500 * 1024 * 1024);
    assert.equal(premiumCfg.outbound.maxBytes, TELEGRAM_LOCAL_MAX_UPLOAD_BYTES);
    assert.equal(premiumCfg.telegram.maxDownloadBytes, TELEGRAM_LOCAL_MAX_DOWNLOAD_BYTES);

    // Insecure non-loopback http:// throws fail-closed
    assert.throws(
      () =>
        loadConfig({
          envFile: emptyEnv,
          localConfigFile: emptyLocal,
          env: { TELEGRAM_API_BASE: 'http://remote.example.com:8081' },
        }),
      /Refusing plaintext http/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-015 (#30): downloadFileToPath handles --local direct copy with fail-closed secret/root checks & HTTP stream abort on oversize', async () => {
  const tmpDir = makeTmpDir();
  const botApiRoot = path.join(tmpDir, 'bot-api-data');
  const outsideDir = path.join(tmpDir, 'outside');
  const destDir = path.join(tmpDir, 'staging');
  fs.mkdirSync(botApiRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(destDir, { recursive: true });

  const validLocalFile = path.join(botApiRoot, 'video_large.bin');
  fs.writeFileSync(validLocalFile, Buffer.alloc(128 * 1024, 0x41));
  const outsideFile = path.join(outsideDir, 'other.bin');
  fs.writeFileSync(outsideFile, 'outside data');
  const symlinkEscape = path.join(botApiRoot, 'escape.bin');
  fs.symlinkSync(outsideFile, symlinkEscape);
  const envSecret = path.join(botApiRoot, '.env');
  fs.writeFileSync(envSecret, 'TELEGRAM_BOT_TOKEN=secret');

  try {
    // 1. validateLocalTelegramFilePath fail-closed checks
    assert.equal(
      validateLocalTelegramFilePath(validLocalFile, { localFileRoots: [botApiRoot] }).ok,
      true
    );
    assert.equal(
      validateLocalTelegramFilePath(outsideFile, { localFileRoots: [botApiRoot] }).reason,
      'outside_local_roots'
    );
    assert.equal(
      validateLocalTelegramFilePath(symlinkEscape, { localFileRoots: [botApiRoot] }).reason,
      'outside_local_roots'
    );
    assert.equal(
      validateLocalTelegramFilePath(envSecret, { localFileRoots: [botApiRoot] }).reason,
      'sensitive_file'
    );

    // 2. --local direct copy succeeds without HTTP fetch
    let fetchCalled = false;
    const localClient = createTelegramClient('123:ABC', {
      apiBase: 'http://127.0.0.1:8081',
      localMode: true,
      localFileRoots: [botApiRoot],
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error('HTTP fetch should not be called for local_copy');
      },
    });
    const copiedDest = path.join(destDir, 'copied.bin');
    const copyRes = await localClient.downloadFileToPath({
      filePath: validLocalFile,
      destPath: copiedDest,
      maxBytes: 256 * 1024,
    });
    assert.equal(fetchCalled, false);
    assert.equal(copyRes.via, 'local_copy');
    assert.equal(copyRes.bytes, 128 * 1024);
    assert.equal(fs.statSync(copiedDest).size, 128 * 1024);

    // Blocked symlink fails closed
    await assert.rejects(
      () =>
        localClient.downloadFileToPath({
          filePath: symlinkEscape,
          destPath: path.join(destDir, 'escaped.bin'),
        }),
      (err) => err.code === 'LOCAL_FILE_BLOCKED'
    );

    // 3. HTTP streaming download succeeds and aborts mid-stream when exceeding maxBytes
    const streamClient = createTelegramClient('123:ABC', {
      apiBase: 'http://127.0.0.1:8081',
      localMode: false,
      fetchImpl: async (url) => {
        assert.match(url, /^http:\/\/127\.0\.0\.1:8081\/file\/bot123:ABC\/docs\/file\.bin$/);
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(64 * 1024).fill(0x42));
            controller.enqueue(new Uint8Array(64 * 1024).fill(0x43));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      },
    });

    const streamDest = path.join(destDir, 'streamed.bin');
    const streamRes = await streamClient.downloadFileToPath({
      filePath: 'docs/file.bin',
      destPath: streamDest,
      maxBytes: 200 * 1024,
    });
    assert.equal(streamRes.via, 'http_stream');
    assert.equal(streamRes.bytes, 128 * 1024);
    assert.equal(fs.statSync(streamDest).size, 128 * 1024);

    // Mid-stream abort when maxBytes is smaller than total stream bytes
    const abortedDest = path.join(destDir, 'aborted.bin');
    await assert.rejects(
      () =>
        streamClient.downloadFileToPath({
          filePath: 'docs/file.bin',
          destPath: abortedDest,
          maxBytes: 80 * 1024,
        }),
      (err) => err.code === 'FILE_TOO_LARGE'
    );
    assert.equal(fs.existsSync(abortedDest), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-015 (#30): --local uploads use zero-copy file:// URI with automatic multipart fallback & logOut/close helpers', async () => {
  const tmpDir = makeTmpDir();
  const sampleFile = path.join(tmpDir, 'report.pdf');
  fs.writeFileSync(sampleFile, '%PDF-1.7 test content');

  try {
    // 1. Zero-copy file:// URI succeeds in --local mode
    const requests = [];
    const client = createTelegramClient('123:ABC', {
      apiBase: 'http://127.0.0.1:8081',
      localMode: true,
      fetchImpl: async (url, init) => {
        requests.push({ url, init });
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { message_id: 901 } }),
        };
      },
    });

    const res = await client.sendDocument({
      chatId: '42',
      messageThreadId: 7,
      filePath: sampleFile,
      caption: 'Big PDF',
      disableContentTypeDetection: true,
    });
    assert.equal(res.message_id, 901);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://127.0.0.1:8081/bot123:ABC/sendDocument');
    const jsonBody = JSON.parse(requests[0].init.body);
    assert.ok(jsonBody.document.startsWith('file://'));
    assert.equal(jsonBody.message_thread_id, 7);
    assert.equal(jsonBody.disable_content_type_detection, true);

    // 2. Fallback to streaming multipart FormData when local server cannot see host path
    const fallbackCalls = [];
    const fallbackClient = createTelegramClient('123:ABC', {
      apiBase: 'http://127.0.0.1:8081',
      localMode: true,
      fetchImpl: async (url, init) => {
        fallbackCalls.push({ url, isFormData: init.body instanceof FormData });
        if (fallbackCalls.length === 1) {
          return {
            ok: false,
            status: 400,
            json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: failed to get HTTP URL content' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { message_id: 902 } }),
        };
      },
    });

    const fbRes = await fallbackClient.sendDocument({ chatId: '42', filePath: sampleFile });
    assert.equal(fbRes.message_id, 902);
    assert.equal(fallbackCalls.length, 2);
    assert.equal(fallbackCalls[0].isFormData, false);
    assert.equal(fallbackCalls[1].isFormData, true);

    // 2b. Fallback on Docker Local Bot API Server "Bad Request: can't find real file path"
    const dockerFallbackCalls = [];
    const dockerFallbackClient = createTelegramClient('123:ABC', {
      apiBase: 'http://127.0.0.1:8081',
      localMode: true,
      fetchImpl: async (url, init) => {
        dockerFallbackCalls.push({ url, isFormData: init.body instanceof FormData });
        if (dockerFallbackCalls.length === 1) {
          return {
            ok: false,
            status: 400,
            json: async () => ({
              ok: false,
              error_code: 400,
              description: "Bad Request: can't find real file path",
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { message_id: 903 } }),
        };
      },
    });

    const dockerFbRes = await dockerFallbackClient.sendDocument({
      chatId: '42',
      filePath: sampleFile,
    });
    assert.equal(dockerFbRes.message_id, 903);
    assert.equal(dockerFallbackCalls.length, 2);
    assert.equal(dockerFallbackCalls[0].isFormData, false);
    assert.equal(dockerFallbackCalls[1].isFormData, true);

    // 2c. sendVideo forwards explicit width, height, duration & supports_streaming for 9:16 playback
    const vidCalls = [];
    const vidClient = createTelegramClient('123:ABC', {
      apiBase: 'https://api.telegram.org',
      fetchImpl: async (url, init) => {
        vidCalls.push({ url, form: init.body });
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { message_id: 904 } }),
        };
      },
    });
    const vidRes = await vidClient.sendVideo({
      chatId: '42',
      filePath: sampleFile,
      width: 1080,
      height: 1920,
      duration: 129,
    });
    assert.equal(vidRes.message_id, 904);
    assert.equal(vidCalls[0].form.get('width'), '1080');
    assert.equal(vidCalls[0].form.get('height'), '1920');
    assert.equal(vidCalls[0].form.get('duration'), '129');
    assert.equal(vidCalls[0].form.get('supports_streaming'), 'true');

    // 3. logOut() & close() methods
    const lifecycleCalls = [];
    const lcClient = createTelegramClient('123:ABC', {
      apiBase: 'https://api.telegram.org',
      fetchImpl: async (url) => {
        lifecycleCalls.push(url);
        return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) };
      },
    });
    assert.equal(await lcClient.logOut(), true);
    assert.equal(await lcClient.close(), true);
    assert.deepEqual(lifecycleCalls, [
      'https://api.telegram.org/bot123:ABC/logOut',
      'https://api.telegram.org/bot123:ABC/close',
    ]);

    // 4. validateOutboundFile respects custom local API maxBytes ceiling
    const wsConfig = {
      telegram: { isCustomApiBase: true, maxUploadBytes: TELEGRAM_LOCAL_MAX_UPLOAD_BYTES },
      outbound: { enabled: true, maxBytes: 250 * 1024 * 1024 },
    };
    const check = validateOutboundFile(sampleFile, { workspaceCwd: tmpDir, config: wsConfig });
    assert.equal(check.ok, true);
    assert.equal(check.maxBytes, 250 * 1024 * 1024);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-015 (#30): acp-daemon streams >20 MiB local-API document via downloadFileToPath, cleans up & reports API mode in /status', async () => {
  const tmpDir = makeTmpDir();
  const stateDir = path.join(tmpDir, 'state');
  const workspaceDir = path.join(tmpDir, 'workspace');
  const botApiRoot = path.join(tmpDir, 'bot-api-files');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(botApiRoot, { recursive: true });

  const localTextFile = path.join(botApiRoot, 'large_dump.log');
  fs.writeFileSync(localTextFile, '2026-12-16 INFO local bot api streaming log\n'.repeat(200));
  const localVideoFile = path.join(botApiRoot, 'clip.mp4');
  fs.writeFileSync(localVideoFile, Buffer.alloc(64 * 1024, 0x11));

  try {
    const sentMessages = [];
    const realClient = createTelegramClientFromConfig(
      {
        botToken: '123:ABC',
        rootDir: tmpDir,
        telegram: {
          apiBase: 'http://127.0.0.1:8081',
          isCloud: false,
          isCustomApiBase: true,
          isLoopback: true,
          localMode: true,
          localFileRoots: [botApiRoot],
          maxDownloadBytes: TELEGRAM_LOCAL_MAX_DOWNLOAD_BYTES,
          maxUploadBytes: TELEGRAM_LOCAL_MAX_UPLOAD_BYTES,
        },
      },
      {
        fetchImpl: async (url, init) => {
          if (url.endsWith('/getFile')) {
            const reqBody = JSON.parse(init.body);
            const resolved = reqBody.file_id === 'big-vid-1' ? localVideoFile : localTextFile;
            return {
              ok: true,
              status: 200,
              json: async () => ({ ok: true, result: { file_id: reqBody.file_id, file_path: resolved } }),
            };
          }
          if (url.endsWith('/sendMessage')) {
            const parsed = JSON.parse(init.body);
            sentMessages.push(parsed.text);
            return {
              ok: true,
              status: 200,
              json: async () => ({ ok: true, result: { message_id: sentMessages.length } }),
            };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) };
        },
      }
    );

    const acpClient = makeFakeAcpClient({ cwd: workspaceDir });
    const config = {
      botToken: '123:ABC',
      chatId: '777',
      allowedUserIds: ['111'],
      stateDir,
      rootDir: tmpDir,
      telegram: {
        apiBase: 'http://127.0.0.1:8081',
        isCloud: false,
        isCustomApiBase: true,
        isLoopback: true,
        localMode: true,
        localFileRoots: [botApiRoot],
        maxDownloadBytes: TELEGRAM_LOCAL_MAX_DOWNLOAD_BYTES,
        maxUploadBytes: TELEGRAM_LOCAL_MAX_UPLOAD_BYTES,
      },
      acp: { defaultWorkspace: workspaceDir, projectsRoot: tmpDir, verbosity: 'quiet' },
      document: { enabled: true, maxBytes: TELEGRAM_LOCAL_DEFAULT_DOWNLOAD_BYTES },
      video: { enabled: true, maxBytes: TELEGRAM_LOCAL_DEFAULT_DOWNLOAD_BYTES },
      voice: { enabled: true, maxBytes: TELEGRAM_LOCAL_DEFAULT_VOICE_BYTES },
      outbound: { enabled: true, maxBytes: TELEGRAM_LOCAL_MAX_UPLOAD_BYTES },
    };

    const handler = createAcpTelegramController({
      config,
      tgClient: realClient,
      acpClient,
      limitsProvider: {
        getLimits: async () => ({ groups: [] }),
        getCachedLimits: () => null,
        clearCache: () => {},
      },
    });

    // 1. /status displays local Bot API summary
    await handler.handleMessage({
      message_id: 1,
      chat: { id: 777, type: 'private' },
      from: { id: 111 },
      text: '/status',
    });
    assert.ok(
      sentMessages.some((m) => m.includes('Telegram API:') && m.includes('127.0.0.1:8081') && m.includes('--local')),
      `Expected /status to show local Bot API info, got: ${sentMessages.join('\n')}`
    );

    // 2. Document claiming 45 MiB (above 20 MiB cloud limit!) is accepted & staged via downloadFileToPath
    const docRes = await handler.handleMessage({
      message_id: 2,
      chat: { id: 777, type: 'private' },
      from: { id: 111 },
      document: {
        file_id: 'big-doc-1',
        file_name: 'server.log',
        mime_type: 'application/octet-stream',
        file_size: 45 * 1024 * 1024,
      },
      caption: 'Inspect this 45 MB log',
    });
    assert.equal(docRes.started, true);
    assert.equal(acpClient.promptCalls.length, 1);
    const promptText = acpClient.promptCalls[0].prompt[0].text;
    assert.match(promptText, /type: text/);
    const stagedMatch = promptText.match(/Staged local document path: (.+)/);
    assert.ok(stagedMatch);
    // Wait briefly for fire-and-forget turn promise to finish and clean up
    await new Promise((r) => setTimeout(r, 30));
    // Staging directory is cleaned up after turn completion
    assert.equal(fs.existsSync(stagedMatch[1].trim()), false);

    // 3. Video claiming 120 MiB (above 20 MiB cloud limit!) is accepted & staged via downloadFileToPath
    const vidRes = await handler.handleMessage({
      message_id: 3,
      chat: { id: 777, type: 'private' },
      from: { id: 111 },
      video: {
        file_id: 'big-vid-1',
        file_name: 'demo.mp4',
        mime_type: 'video/mp4',
        duration: 45,
        file_size: 120 * 1024 * 1024,
      },
      caption: 'Summarize this 120 MB video',
    });
    assert.equal(vidRes.started, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(acpClient.promptCalls.length, 2);
    const vidPrompt = acpClient.promptCalls[1].prompt[0].text;
    const vidStagedMatch = vidPrompt.match(/Staged local video path: (.+)/);
    assert.ok(vidStagedMatch);
    assert.equal(fs.existsSync(vidStagedMatch[1].trim()), false);

    // Sample-only classification helper detects text file cleanly without full-file read
    const target = prepareDocumentStagingTarget({ mimeType: 'application/octet-stream', fileName: 'opaque.dat' });
    fs.writeFileSync(target.filePath, 'plain text payload\nline 2\n');
    const cls = classifyDocumentTypeFromFile({
      filePath: target.filePath,
      mimeType: 'application/octet-stream',
      fileName: 'opaque.dat',
    });
    target.cleanup();
    assert.equal(cls.category, 'text');
    assert.equal(cls.isText, true);

    await handler.shutdown();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-015 (#30): local-bot-api templates bind loopback only, contain zero secrets & CLI local-api works', async () => {
  const compose = generateLocalBotApiCompose({ port: 8081 });
  assert.match(compose, /127\.0\.0\.1:8081:8081/);
  assert.match(compose, /TELEGRAM_LOCAL: "1"/);
  assert.match(compose, /\$\{TELEGRAM_API_ID/);
  assert.match(compose, /\$\{TELEGRAM_API_HASH/);

  const unit = generateLocalBotApiSystemdUnit({ port: 8081 });
  assert.match(unit, /--local/);
  assert.match(unit, /--http-ip-address=127\.0\.0\.1/);
  assert.match(unit, /--http-port=8081/);

  const summaryCloud = formatTelegramApiSummary({ telegram: { apiBase: DEFAULT_TELEGRAM_API_BASE } });
  assert.match(summaryCloud, /cloud/);
  const summaryLocal = formatTelegramApiSummary({
    telegram: {
      apiBase: 'http://127.0.0.1:8081',
      isCustomApiBase: true,
      localMode: true,
      maxDownloadBytes: TELEGRAM_LOCAL_MAX_DOWNLOAD_BYTES,
      maxUploadBytes: TELEGRAM_LOCAL_MAX_UPLOAD_BYTES,
    },
  });
  assert.match(summaryLocal, /local \(http:\/\/127\.0\.0\.1:8081 · --local/);

  const statusReport = await inspectLocalBotApiStatus(
    {
      botToken: '123:ABC',
      telegram: { apiBase: 'http://127.0.0.1:8081', isCustomApiBase: true, localMode: true },
    },
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { username: 'test_local_bot' } }),
      }),
    }
  );
  assert.equal(statusReport.reachable, true);
  assert.equal(statusReport.botUsername, 'test_local_bot');

  const binPath = path.resolve('bin/tgsync.mjs');
  const { stdout } = await execFileAsync(process.execPath, [binPath, 'local-api', 'generate-compose']);
  assert.match(stdout, /127\.0\.0\.1:8081:8081/);

  const logoutDry = await execFileAsync(process.execPath, [binPath, 'local-api', 'logout'], {
    env: { ...process.env, TELEGRAM_BOT_TOKEN: '123:DUMMY' },
  });
  assert.match(logoutDry.stdout, /--confirm/);
});

test('REQ-ACP-017 (#34): pruneLocalBotApiCache & inspectLocalBotApiCacheStats prune only stale media files and preserve TDLib DB & symlinks', async () => {
  const tmpDir = makeTmpDir();
  const botApiRoot = path.join(tmpDir, 'telegram-bot-api');
  const outsideDir = path.join(tmpDir, 'outside');
  const botTokenDir = path.join(botApiRoot, '123456:FAKE_TOKEN');
  const docsDir = path.join(botTokenDir, 'documents');
  const videosDir = path.join(botTokenDir, 'videos');
  const tmpSubDir = path.join(botApiRoot, '.tmp');
  fs.mkdirSync(docsDir, { recursive: true });
  fs.mkdirSync(videosDir, { recursive: true });
  fs.mkdirSync(tmpSubDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const nowMs = Date.now();
  const oldTime = new Date(nowMs - 48 * 60 * 60 * 1000);
  const freshTime = new Date(nowMs - 10 * 60 * 1000);

  const tdBinlog = path.join(botTokenDir, 'td.binlog');
  const dbSqlite = path.join(botTokenDir, 'db.sqlite');
  const oldDoc = path.join(docsDir, 'file_old.pdf');
  const freshVideo = path.join(videosDir, 'file_fresh.mp4');
  const oldTmp = path.join(tmpSubDir, 'upload_stale.part');
  const outsideSecret = path.join(outsideDir, 'keep.txt');
  const symlinkInDocs = path.join(docsDir, 'sym_escape.txt');

  fs.writeFileSync(tdBinlog, 'tdlib-binlog-state');
  fs.writeFileSync(dbSqlite, 'sqlite-state');
  fs.writeFileSync(oldDoc, Buffer.alloc(10_000, 0x41));
  fs.writeFileSync(freshVideo, Buffer.alloc(25_000, 0x42));
  fs.writeFileSync(oldTmp, Buffer.alloc(5_000, 0x43));
  fs.writeFileSync(outsideSecret, 'never delete outside target');
  fs.symlinkSync(outsideSecret, symlinkInDocs);

  fs.utimesSync(tdBinlog, oldTime, oldTime);
  fs.utimesSync(dbSqlite, oldTime, oldTime);
  fs.utimesSync(oldDoc, oldTime, oldTime);
  fs.utimesSync(oldTmp, oldTime, oldTime);
  fs.utimesSync(freshVideo, freshTime, freshTime);

  try {
    // Empty roots -> safe fail-closed no-op
    const emptyRes = pruneLocalBotApiCache({ localFileRoots: [], maxAgeHours: 0 });
    assert.equal(emptyRes.scanned, 0);
    assert.equal(emptyRes.deleted, 0);

    // Inspect stats counts ONLY media/temp files (excludes td.binlog, db.sqlite & symlinks)
    const stats = inspectLocalBotApiCacheStats({ localFileRoots: [botApiRoot] });
    assert.equal(stats.fileCount, 3);
    assert.equal(stats.totalBytes, 40_000);

    // Dry run identifies stale media without deleting anything
    const dryRes = pruneLocalBotApiCache({
      localFileRoots: [botApiRoot],
      maxAgeHours: 24,
      dryRun: true,
      nowMs,
    });
    assert.equal(dryRes.scanned, 3);
    assert.equal(dryRes.deleted, 2);
    assert.equal(dryRes.skipped, 1);
    assert.equal(dryRes.freedBytes, 15_000);
    assert.equal(fs.existsSync(oldDoc), true);
    assert.equal(fs.existsSync(oldTmp), true);

    // Live prune deletes oldDoc + oldTmp, preserves freshVideo, td.binlog, db.sqlite & outside target
    const liveRes = pruneLocalBotApiCache({
      localFileRoots: [botApiRoot],
      maxAgeHours: 24,
      dryRun: false,
      nowMs,
    });
    assert.equal(liveRes.deleted, 2);
    assert.equal(liveRes.freedBytes, 15_000);
    assert.equal(liveRes.errors.length, 0);
    assert.equal(fs.existsSync(oldDoc), false);
    assert.equal(fs.existsSync(oldTmp), false);
    assert.equal(fs.existsSync(freshVideo), true);
    assert.equal(fs.existsSync(tdBinlog), true);
    assert.equal(fs.existsSync(dbSqlite), true);
    assert.equal(fs.existsSync(outsideSecret), true);
    assert.equal(fs.lstatSync(symlinkInDocs).isSymbolicLink(), true);

    // CLI `local-api prune --dry-run --json` works cleanly
    const binPath = path.resolve('bin/tgsync.mjs');
    const cliOut = await execFileAsync(process.execPath, [binPath, 'local-api', 'prune', '--dry-run', '--json', '--max-age-hours', '0'], {
      env: {
        ...process.env,
        TELEGRAM_API_BASE: 'http://127.0.0.1:8081',
        TELEGRAM_API_LOCAL_MODE: 'true',
        TELEGRAM_API_LOCAL_FILE_ROOTS: botApiRoot,
      },
    });
    const parsed = JSON.parse(cliOut.stdout);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.scanned, 1);
    assert.equal(parsed.deleted, 1);
    assert.equal(fs.existsSync(freshVideo), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-017 (#34): waitForLocalBotApiReady retries boot ECONNREFUSED, runLocalBotApiComposeAction orchestrates docker compose & loadConfig parses ops vars', async () => {
  const tmpDir = makeTmpDir();
  const emptyEnv = path.join(tmpDir, '.env');
  const emptyLocal = path.join(tmpDir, 'local.json');
  fs.writeFileSync(emptyEnv, 'TELEGRAM_API_ID=123\nTELEGRAM_API_HASH=abc\n');
  fs.writeFileSync(emptyLocal, '{}');

  try {
    // 1. waitForLocalBotApiReady skips cloud API immediately
    const cloudWait = await waitForLocalBotApiReady({ apiBase: DEFAULT_TELEGRAM_API_BASE });
    assert.equal(cloudWait.ready, true);
    assert.equal(cloudWait.skipped, true);

    // 2. Retries connection refused until server responds with HTTP 404 JSON
    let calls = 0;
    const readyRes = await waitForLocalBotApiReady({
      apiBase: 'http://127.0.0.1:8081',
      timeoutMs: 2000,
      intervalMs: 50,
      fetchImpl: async () => {
        calls += 1;
        if (calls < 3) throw new Error('fetch failed: ECONNREFUSED');
        return { ok: false, status: 404 };
      },
    });
    assert.equal(readyRes.ready, true);
    assert.equal(readyRes.attempts, 3);

    // 3. Times out cleanly when unreachable
    const timeoutRes = await waitForLocalBotApiReady({
      apiBase: 'http://127.0.0.1:8081',
      timeoutMs: 120,
      intervalMs: 50,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    assert.equal(timeoutRes.ready, false);
    assert.match(timeoutRes.error, /ECONNREFUSED/);

    // 4. runLocalBotApiComposeAction auto-generates compose file on `up` & passes exact argv without shell
    const execCalls = [];
    const upRes = runLocalBotApiComposeAction('up', {
      rootDir: tmpDir,
      envFile: emptyEnv,
      execImpl: (bin, args) => {
        execCalls.push({ bin, args });
        return 'Container tgsync-telegram-bot-api Started\n';
      },
    });
    assert.equal(upRes.generated, true);
    assert.equal(fs.existsSync(upRes.composeFile), true);
    assert.equal(execCalls.length, 1);
    assert.equal(execCalls[0].bin, 'docker');
    assert.deepEqual(execCalls[0].args, [
      'compose',
      '--env-file',
      emptyEnv,
      '-f',
      upRes.composeFile,
      'up',
      '-d',
    ]);

    // Falls back to `sudo -n docker` when docker socket denies permission
    const sudoCalls = [];
    const logsRes = runLocalBotApiComposeAction('logs', {
      rootDir: tmpDir,
      envFile: emptyEnv,
      tail: 25,
      execImpl: (bin, args) => {
        sudoCalls.push({ bin, args });
        if (bin === 'docker') {
          const e = new Error('permission denied while trying to connect to the Docker daemon socket');
          throw e;
        }
        return 'bot-api log line\n';
      },
    });
    assert.equal(logsRes.usedSudo, true);
    assert.equal(logsRes.output, 'bot-api log line');
    assert.equal(sudoCalls[1].bin, 'sudo');
    assert.deepEqual(sudoCalls[1].args.slice(-3), ['logs', '--tail', '25']);

    // 5. loadConfig parses new ops env variables deterministically
    const cfg = loadConfig({
      envFile: emptyEnv,
      localConfigFile: emptyLocal,
      env: {
        TELEGRAM_API_BASE: 'http://127.0.0.1:8081',
        TELEGRAM_API_LOCAL_MODE: 'true',
        TELEGRAM_API_LOCAL_FILE_ROOTS: '/var/lib/telegram-bot-api',
        TGSYNC_LOCAL_API_WAIT_MS: '25000',
        TELEGRAM_API_CACHE_PRUNE_ENABLED: 'true',
        TELEGRAM_API_CACHE_MAX_AGE_HOURS: '12',
      },
    });
    assert.equal(cfg.telegram.readyWaitMs, 25_000);
    assert.equal(cfg.telegram.cachePruneEnabled, true);
    assert.equal(cfg.telegram.cacheMaxAgeHours, 12);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
