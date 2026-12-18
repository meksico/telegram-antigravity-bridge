import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { loadConfig } from '../src/config.mjs';
import {
  TELEGRAM_MAX_CALLBACK_BYTES,
  buildDirectoryView,
  buildRootsHomeView,
  computeUniqueFileName,
  createFileNavigatorStore,
  extractTelegramUploadAttachment,
  readDirectoryPage,
  resolveConfiguredFileRoots,
  resolveNavigatorShortcut,
  sanitizeUploadFileName,
  validateNavFileForDownload,
  validateUploadTarget,
} from '../src/file-navigator.mjs';
import { BOT_COMMANDS, createAcpTelegramController } from '../src/acp-daemon.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeTgClient({ filePayloads = new Map() } = {}) {
  const sentMessages = [];
  const editedMessages = [];
  const sentDocuments = [];
  const callbackAnswers = [];
  const chatActions = [];
  let nextMsgId = 500;

  return {
    sentMessages,
    editedMessages,
    sentDocuments,
    callbackAnswers,
    chatActions,
    filePayloads,
    async sendMessage(payload) {
      const message_id = nextMsgId++;
      sentMessages.push({ ...payload, message_id });
      return { message_id };
    },
    async editMessageText(payload) {
      editedMessages.push({ ...payload });
      return { message_id: payload.messageId };
    },
    async deleteMessage() {
      return true;
    },
    async sendChatAction(payload) {
      chatActions.push(payload);
      return true;
    },
    async answerCallbackQuery(payload) {
      callbackAnswers.push(payload);
      return true;
    },
    async setMyCommands() {
      return true;
    },
    async sendDocument(payload) {
      sentDocuments.push({ ...payload });
      return { message_id: nextMsgId++ };
    },
    async getFile({ fileId }) {
      if (!filePayloads.has(fileId)) {
        throw new Error(`Unknown fake fileId: ${fileId}`);
      }
      return { file_path: `remote/${fileId}` };
    },
    async downloadFileToPath({ filePath, destPath, maxBytes }) {
      const fileId = String(filePath).replace(/^remote\//, '');
      const buf = filePayloads.get(fileId);
      if (!buf) throw new Error(`Missing payload for ${filePath}`);
      if (maxBytes && buf.length > maxBytes) {
        const err = new Error(`File exceeds download limit (${buf.length} > ${maxBytes})`);
        err.code = 'FILE_TOO_LARGE';
        throw err;
      }
      fs.writeFileSync(destPath, buf, { mode: 0o600 });
      return { filePath: destPath, bytes: buf.length, via: 'fake_stream' };
    },
  };
}

class ZeroLlmSpyAcpClient extends EventEmitter {
  constructor() {
    super();
    this.calls = [];
    this.serverInfo = { name: 'Spy ACP', version: '1.6.0' };
  }

  isAlive() {
    return false;
  }

  getDiagnostics() {
    return { alive: false, pid: null, initialized: false, serverInfo: null, recentStderr: [] };
  }

  onPermissionRequest() {}
  onServerRequest() {}

  async ensureReady() {
    this.calls.push('ensureReady');
    return { agentInfo: this.serverInfo };
  }

  async newSession(args) {
    this.calls.push(['newSession', args]);
    return { sessionId: 'sess-unexpected', configOptions: [] };
  }

  async resumeSession(args) {
    this.calls.push(['resumeSession', args]);
    return { sessionId: args.sessionId, configOptions: [] };
  }

  async prompt(args) {
    this.calls.push(['prompt', args]);
    return { stopReason: 'end_turn' };
  }
}

function allButtons(replyMarkup) {
  const rows = replyMarkup?.inline_keyboard ?? [];
  return rows.flat();
}

function findButton(replyMarkup, matcher) {
  return allButtons(replyMarkup).find((b) =>
    typeof matcher === 'function' ? matcher(b) : String(b.text).includes(matcher)
  );
}

test('REQ-ACP-022: loadConfig parses TGSYNC_FILES_* overrides and respects Cloud vs Local Bot API ceilings', () => {
  const tmpDir = makeTempDir('tgsync-files-cfg-');
  try {
    const cloudCfg = loadConfig({
      stateDir: tmpDir,
      envFile: path.join(tmpDir, 'missing.env'),
      localConfigFile: path.join(tmpDir, 'missing.json'),
      env: {
        TELEGRAM_API_BASE: 'https://api.telegram.org',
        TGSYNC_FILES_ENABLED: 'true',
        TGSYNC_FILES_ALLOWED_ROOTS: '~/projects, /tmp',
        TGSYNC_FILES_PAGE_SIZE: '12',
        TGSYNC_FILES_CONFIRM_BYTES: '10485760',
        TGSYNC_FILES_UPLOAD_TTL_SECONDS: '180',
        TGSYNC_FILES_MAX_DOWNLOAD_BYTES: '999999999', // should clamp to 50 MiB on Cloud
        TGSYNC_FILES_MAX_UPLOAD_BYTES: '999999999', // should clamp to 20 MiB on Cloud
      },
    });
    assert.equal(cloudCfg.files.enabled, true);
    assert.deepEqual(cloudCfg.files.allowedRoots, ['~/projects', '/tmp']);
    assert.equal(cloudCfg.files.pageSize, 12);
    assert.equal(cloudCfg.files.largeFileConfirmBytes, 10485760);
    assert.equal(cloudCfg.files.uploadArmedTtlSeconds, 180);
    assert.equal(cloudCfg.files.maxDownloadBytes, 50 * 1024 * 1024);
    assert.equal(cloudCfg.files.maxUploadBytes, 20 * 1024 * 1024);

    const localCfg = loadConfig({
      stateDir: tmpDir,
      envFile: path.join(tmpDir, 'missing.env'),
      localConfigFile: path.join(tmpDir, 'missing.json'),
      env: {
        TELEGRAM_API_BASE: 'http://127.0.0.1:8081',
        TGSYNC_FILES_ENABLED: 'false',
      },
    });
    assert.equal(localCfg.files.enabled, false);
    assert.equal(localCfg.files.maxDownloadBytes, 2000 * 1024 * 1024);
    assert.equal(localCfg.files.maxUploadBytes, 2000 * 1024 * 1024);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-022: resolveConfiguredFileRoots falls back to acp.projectsRoot, disambiguates duplicate names, and fails closed when unset', () => {
  const tmpDir = makeTempDir('tgsync-files-roots-');
  try {
    const aData = path.join(tmpDir, 'alpha', 'data');
    const bData = path.join(tmpDir, 'beta', 'data');
    fs.mkdirSync(aData, { recursive: true });
    fs.mkdirSync(bData, { recursive: true });

    const noneRes = resolveConfiguredFileRoots({ files: { allowedRoots: [] }, acp: { projectsRoot: '' } });
    assert.equal(noneRes.source, 'none');
    assert.equal(noneRes.roots.length, 0);

    const fallbackRes = resolveConfiguredFileRoots({
      files: { allowedRoots: [] },
      acp: { projectsRoot: aData },
    });
    assert.equal(fallbackRes.source, 'projectsRoot');
    assert.equal(fallbackRes.roots.length, 1);
    assert.equal(fallbackRes.roots[0].canonicalPath, fs.realpathSync(aData));

    const dupRes = resolveConfiguredFileRoots({
      files: { allowedRoots: [aData, bData, aData, path.join(tmpDir, 'nonexistent')] },
    });
    assert.equal(dupRes.source, 'allowedRoots');
    assert.equal(dupRes.roots.length, 2);
    assert.equal(dupRes.roots[0].label, 'alpha/data');
    assert.equal(dupRes.roots[1].label, 'beta/data');
    assert.equal(dupRes.invalidRoots.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-022: security jail locks sensitive files & escaped symlinks, blocks 0-byte/oversize downloads, and keeps callback_data <= 64 bytes', () => {
  const tmpDir = makeTempDir('tgsync-files-sec-');
  try {
    const allowedRoot = path.join(tmpDir, 'root');
    const outsideDir = path.join(tmpDir, 'outside');
    const subDir = path.join(allowedRoot, 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(allowedRoot, '.env'), 'SECRET=1\n');
    fs.writeFileSync(path.join(allowedRoot, '.env.example'), 'EXAMPLE=1\n');
    fs.writeFileSync(path.join(allowedRoot, 'private.key'), 'KEYDATA\n');
    fs.writeFileSync(path.join(allowedRoot, 'empty.txt'), '');
    fs.writeFileSync(path.join(allowedRoot, 'hello.txt'), 'hello world\n');
    const veryLongName = `${'a'.repeat(120)}_report_final_v2.pdf`;
    fs.writeFileSync(path.join(allowedRoot, veryLongName), 'PDFBYTES');

    const outsideSecret = path.join(outsideDir, 'passwd.txt');
    fs.writeFileSync(outsideSecret, 'outside content\n');
    fs.symlinkSync(outsideSecret, path.join(allowedRoot, 'escape-link.txt'));
    fs.symlinkSync(path.join(allowedRoot, 'does-not-exist'), path.join(allowedRoot, 'dangling-link.txt'));

    const config = {
      rootDir: tmpDir,
      files: {
        allowedRoots: [allowedRoot],
        pageSize: 10,
        largeFileConfirmBytes: 10,
        maxDownloadBytes: 1024,
      },
      sensitiveFilePatterns: [],
    };
    const { roots } = resolveConfiguredFileRoots(config);

    // Hidden files off by default -> .env & .env.example hidden
    const listingDefault = readDirectoryPage(allowedRoot, roots, config, { showHidden: false, sortBy: 'name', page: 0, pageSize: 10 });
    assert.equal(listingDefault.ok, true);
    assert.equal(listingDefault.pageEntries[0].name, 'sub');
    assert.equal(listingDefault.pageEntries[0].kind, 'dir');
    assert.equal(listingDefault.pageEntries.some((e) => e.name === '.env'), false);

    // Hidden files ON -> .env is shown LOCKED, .env.example is unlocked, private.key & symlinks are LOCKED
    const listingHidden = readDirectoryPage(allowedRoot, roots, config, { showHidden: true, sortBy: 'name', page: 0, pageSize: 20 });
    assert.equal(listingHidden.ok, true);
    const byName = new Map(listingHidden.pageEntries.map((e) => [e.name, e]));
    assert.equal(byName.get('.env')?.locked, true);
    assert.equal(byName.get('.env')?.lockReason, 'sensitive_file');
    assert.equal(byName.get('.env.example')?.locked, false);
    assert.equal(byName.get('private.key')?.locked, true);
    assert.equal(byName.get('escape-link.txt')?.locked, true);
    assert.equal(byName.get('escape-link.txt')?.lockReason, 'outside_roots');
    assert.equal(byName.get('dangling-link.txt')?.locked, true);
    assert.equal(byName.get('dangling-link.txt')?.lockReason, 'broken_symlink');

    // Every callback_data in rendered keyboard strictly <= 64 bytes
    const view = buildDirectoryView({ navId: 'a1b2c3d4', listing: listingHidden, roots, showHidden: true, sortBy: 'name' });
    for (const btn of allButtons(view.replyMarkup)) {
      assert.ok(
        Buffer.byteLength(btn.callback_data, 'utf8') <= TELEGRAM_MAX_CALLBACK_BYTES,
        `callback_data exceeds 64 bytes: ${btn.callback_data}`
      );
    }

    // Direct download validations
    assert.equal(validateNavFileForDownload(path.join(allowedRoot, '.env'), roots, config).reason, 'sensitive_file');
    assert.equal(validateNavFileForDownload(path.join(allowedRoot, 'escape-link.txt'), roots, config).reason, 'outside_roots');
    assert.equal(validateNavFileForDownload(path.join(allowedRoot, 'empty.txt'), roots, config).reason, 'empty_file');

    const helloCheck = validateNavFileForDownload(path.join(allowedRoot, 'hello.txt'), roots, config);
    assert.equal(helloCheck.ok, true);
    assert.equal(helloCheck.needsConfirm, true); // 12 bytes > 10-byte confirm threshold

    const pdfCheck = validateNavFileForDownload(path.join(allowedRoot, veryLongName), roots, config);
    assert.equal(pdfCheck.ok, true);
    assert.equal(pdfCheck.needsConfirm, false); // 8 bytes <= 10-byte threshold

    // Traversal shortcut blocked fail-closed
    const trav = resolveNavigatorShortcut('../outside/passwd.txt', roots, config);
    assert.equal(trav.ok, false);
    assert.equal(trav.reason, 'outside_roots');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-022: upload filename sanitization, sensitive target blocking, and collision rename calculation', () => {
  const tmpDir = makeTempDir('tgsync-files-up-unit-');
  try {
    const root = path.join(tmpDir, 'root');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'report.pdf'), 'v1');
    fs.writeFileSync(path.join(root, 'report (1).pdf'), 'v2');

    assert.equal(sanitizeUploadFileName('../../etc/passwd'), '.._.._etc_passwd');
    assert.equal(sanitizeUploadFileName('..'), '');
    assert.equal(sanitizeUploadFileName('normal file.txt'), 'normal file.txt');
    assert.equal(computeUniqueFileName(root, 'report.pdf'), 'report (2).pdf');

    const config = { rootDir: tmpDir, files: { allowedRoots: [root], maxUploadBytes: 1024 } };
    const { roots } = resolveConfiguredFileRoots(config);

    assert.equal(
      validateUploadTarget({ targetDir: root, rawFileName: '.env', fileSize: 10, roots, config }).reason,
      'sensitive_file'
    );
    assert.equal(
      validateUploadTarget({ targetDir: root, rawFileName: 'big.bin', fileSize: 2048, roots, config }).reason,
      'too_large'
    );
    const okTarget = validateUploadTarget({ targetDir: root, rawFileName: 'report.pdf', fileSize: 100, roots, config });
    assert.equal(okTarget.ok, true);
    assert.equal(okTarget.exists, true);

    const extractedPhoto = extractTelegramUploadAttachment({
      photo: [{ file_id: 'small' }, { file_id: 'large', file_size: 4096 }],
    });
    assert.equal(extractedPhoto.kind, 'photo');
    assert.equal(extractedPhoto.fileId, 'large');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-022: end-to-end /files navigation, large-file confirm, locked alerts, restart survival, and ZERO LLM calls', async () => {
  const tmpDir = makeTempDir('tgsync-files-e2e-');
  try {
    const stateDir = path.join(tmpDir, '.state');
    const rootA = path.join(tmpDir, 'projects');
    const rootB = path.join(tmpDir, 'downloads');
    const subA = path.join(rootA, 'docs');
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });

    fs.writeFileSync(path.join(subA, 'small.txt'), 'tiny');
    fs.writeFileSync(path.join(subA, 'large.bin'), Buffer.alloc(64, 0x41));
    fs.writeFileSync(path.join(subA, 'zero.txt'), '');
    fs.writeFileSync(path.join(subA, '.env'), 'TOP_SECRET=1\n');

    const config = {
      rootDir: tmpDir,
      stateDir,
      chatId: '-100777',
      allowedUserIds: ['42'],
      acp: { defaultWorkspace: rootA, projectsRoot: rootA },
      files: {
        enabled: true,
        allowedRoots: [rootA, rootB],
        pageSize: 10,
        largeFileConfirmBytes: 32, // > 32 bytes triggers 1-tap confirm
        uploadArmedTtlSeconds: 300,
        maxDownloadBytes: 1024 * 1024,
        maxUploadBytes: 1024 * 1024,
        maxStateEntries: 50,
      },
      sensitiveFilePatterns: [],
    };

    const tg = makeFakeTgClient();
    const acp = new ZeroLlmSpyAcpClient();
    const controller = createAcpTelegramController({ config, tgClient: tg, acpClient: acp });

    assert.ok(BOT_COMMANDS.some((c) => c.command === 'files'), '/files must be registered in BOT_COMMANDS');

    const baseChat = { id: -100777, type: 'supergroup' };
    const baseUser = { id: 42, is_bot: false };

    // 1. /files opens Roots Home (2 roots configured)
    const openRes = await controller.handleMessage({
      message_id: 1,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 10,
      text: '/files',
    });
    assert.equal(openRes.handled, true);
    assert.equal(openRes.view, 'home');
    assert.equal(acp.calls.length, 0, 'ZERO ACP/LLM calls allowed on /files');

    const homeMsg = tg.sentMessages[tg.sentMessages.length - 1];
    const projectsBtn = findButton(homeMsg.replyMarkup, 'projects');
    assert.ok(projectsBtn);

    // 2. Tap root "projects" -> shows folder "docs/"
    await controller.handleCallbackQuery({
      id: 'cq-1',
      data: projectsBtn.callback_data,
      from: baseUser,
      message: { message_id: homeMsg.message_id, chat: baseChat, message_thread_id: 10 },
    });
    const rootEdit = tg.editedMessages[tg.editedMessages.length - 1];
    const docsBtn = findButton(rootEdit.replyMarkup, 'docs/');
    assert.ok(docsBtn);

    // 3. Tap "docs/" -> enters subfolder
    await controller.handleCallbackQuery({
      id: 'cq-2',
      data: docsBtn.callback_data,
      from: baseUser,
      message: { message_id: homeMsg.message_id, chat: baseChat, message_thread_id: 10 },
    });
    const docsEdit = tg.editedMessages[tg.editedMessages.length - 1];

    // 4. Toggle Hidden ON -> reveals locked 🔒 .env
    const hiddenBtn = findButton(docsEdit.replyMarkup, 'Hidden: Off');
    assert.ok(hiddenBtn);
    await controller.handleCallbackQuery({
      id: 'cq-3',
      data: hiddenBtn.callback_data,
      from: baseUser,
      message: { message_id: homeMsg.message_id, chat: baseChat, message_thread_id: 10 },
    });
    const hiddenEdit = tg.editedMessages[tg.editedMessages.length - 1];
    const envBtn = findButton(hiddenEdit.replyMarkup, '🔒 .env');
    assert.ok(envBtn, '.env should be shown as locked');

    // 5. Tap locked 🔒 .env -> alert, zero sendDocument
    await controller.handleCallbackQuery({
      id: 'cq-4',
      data: envBtn.callback_data,
      from: baseUser,
      message: { message_id: homeMsg.message_id, chat: baseChat, message_thread_id: 10 },
    });
    assert.equal(tg.sentDocuments.length, 0);
    assert.equal(tg.callbackAnswers[tg.callbackAnswers.length - 1].showAlert, true);

    // 6. Tap 0-byte file -> alert, zero sendDocument
    const zeroBtn = findButton(hiddenEdit.replyMarkup, 'zero.txt');
    assert.ok(zeroBtn);
    await controller.handleCallbackQuery({
      id: 'cq-5',
      data: zeroBtn.callback_data,
      from: baseUser,
      message: { message_id: homeMsg.message_id, chat: baseChat, message_thread_id: 10 },
    });
    assert.equal(tg.sentDocuments.length, 0);
    assert.match(tg.callbackAnswers[tg.callbackAnswers.length - 1].text, /0 B|0-byte/i);

    // 7. Tap small.txt -> instant uncompressed sendDocument!
    const smallBtn = findButton(hiddenEdit.replyMarkup, 'small.txt');
    assert.ok(smallBtn);
    await controller.handleCallbackQuery({
      id: 'cq-6',
      data: smallBtn.callback_data,
      from: baseUser,
      message: { message_id: homeMsg.message_id, chat: baseChat, message_thread_id: 10 },
    });
    assert.equal(tg.sentDocuments.length, 1);
    assert.equal(tg.sentDocuments[0].fileName, 'small.txt');
    assert.equal(tg.sentDocuments[0].filePath, fs.realpathSync(path.join(subA, 'small.txt')));

    // 8. Simulate DAEMON RESTART (new controller instance reading persisted .state/file_nav.json)
    const tg2 = makeFakeTgClient();
    const acp2 = new ZeroLlmSpyAcpClient();
    const controller2 = createAcpTelegramController({ config, tgClient: tg2, acpClient: acp2 });

    // Tap large.bin button from BEFORE restart -> shows 1-tap confirmation card!
    const largeBtn = findButton(hiddenEdit.replyMarkup, 'large.bin');
    assert.ok(largeBtn);
    await controller2.handleCallbackQuery({
      id: 'cq-7',
      data: largeBtn.callback_data,
      from: baseUser,
      message: { message_id: homeMsg.message_id, chat: baseChat, message_thread_id: 10 },
    });
    assert.equal(tg2.sentDocuments.length, 0, 'Large file must wait for 1-tap confirmation');
    const confirmEdit = tg2.editedMessages[tg2.editedMessages.length - 1];
    const confirmBtn = findButton(confirmEdit.replyMarkup, '⬇️ Download');
    assert.ok(confirmBtn);

    // Tap Confirm Download -> sends uncompressed sendDocument & restores folder view
    await controller2.handleCallbackQuery({
      id: 'cq-8',
      data: confirmBtn.callback_data,
      from: baseUser,
      message: { message_id: homeMsg.message_id, chat: baseChat, message_thread_id: 10 },
    });
    assert.equal(tg2.sentDocuments.length, 1);
    assert.equal(tg2.sentDocuments[0].fileName, 'large.bin');

    // 9. Expired/unknown navId -> shows Reopen button, tapping ac:fs:reopen opens fresh /files
    await controller2.handleCallbackQuery({
      id: 'cq-exp',
      data: 'ac:fs:deadbeef:r',
      from: baseUser,
      message: { message_id: 999, chat: baseChat, message_thread_id: 10 },
    });
    const expEdit = tg2.editedMessages[tg2.editedMessages.length - 1];
    const reopenBtn = findButton(expEdit.replyMarkup, 'Reopen /files');
    assert.ok(reopenBtn);
    assert.equal(reopenBtn.callback_data, 'ac:fs:reopen');

    await controller2.handleCallbackQuery({
      id: 'cq-reopen',
      data: 'ac:fs:reopen',
      from: baseUser,
      message: { message_id: 999, chat: baseChat, message_thread_id: 10 },
    });
    const reopenedEdit = tg2.editedMessages[tg2.editedMessages.length - 1];
    assert.ok(findButton(reopenedEdit.replyMarkup, 'projects'));

    // 10. Direct /files <subpath> shortcut to a file downloads immediately with zero LLM calls
    await controller2.handleMessage({
      message_id: 2,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 10,
      text: '/files projects/docs/small.txt',
    });
    assert.equal(tg2.sentDocuments.length, 2);
    assert.equal(tg2.sentDocuments[1].fileName, 'small.txt');

    assert.equal(acp.calls.length, 0, 'Controller 1 made zero ACP/LLM calls');
    assert.equal(acp2.calls.length, 0, 'Controller 2 made zero ACP/LLM calls');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-022: zero-LLM upload dropzone (armed mode + reply-to-navigator) with Overwrite / Rename / Cancel collision buttons', async () => {
  const tmpDir = makeTempDir('tgsync-files-upload-e2e-');
  try {
    const stateDir = path.join(tmpDir, '.state');
    const rootA = path.join(tmpDir, 'workspace');
    const subDir = path.join(rootA, 'inbox');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'existing.txt'), 'ORIGINAL_V1');

    const payloads = new Map([
      ['file-new-1', Buffer.from('BRAND_NEW_CONTENT')],
      ['file-reply-1', Buffer.from('REPLY_UPLOAD_BYTES')],
      ['file-col-cancel', Buffer.from('DISCARD_ME')],
      ['file-col-rename', Buffer.from('RENAMED_V2')],
      ['file-col-overwrite', Buffer.from('OVERWRITTEN_V3')],
      ['file-secret-env', Buffer.from('SECRET=BAD')],
    ]);

    const config = {
      rootDir: tmpDir,
      stateDir,
      chatId: '-100888',
      allowedUserIds: ['42'],
      acp: { defaultWorkspace: rootA, projectsRoot: rootA },
      files: {
        enabled: true,
        allowedRoots: [rootA],
        pageSize: 10,
        largeFileConfirmBytes: 20 * 1024 * 1024,
        uploadArmedTtlSeconds: 300,
        maxDownloadBytes: 50 * 1024 * 1024,
        maxUploadBytes: 20 * 1024 * 1024,
      },
      sensitiveFilePatterns: [],
    };

    const tg = makeFakeTgClient({ filePayloads: payloads });
    const acp = new ZeroLlmSpyAcpClient();
    const controller = createAcpTelegramController({ config, tgClient: tg, acpClient: acp });

    const baseChat = { id: -100888, type: 'supergroup' };
    const baseUser = { id: 42, is_bot: false };

    // 1. Open /files directly inside single root -> navigate into inbox/
    await controller.handleMessage({
      message_id: 10,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 20,
      text: '/files inbox',
    });
    const navMsg = tg.sentMessages[tg.sentMessages.length - 1];
    const uploadBtn = findButton(navMsg.replyMarkup, '📤 Upload here');
    assert.ok(uploadBtn);

    // 2. Trigger A: Reply directly to navigator message (WITHOUT arming) -> saves directly with zero LLM calls!
    const replyUploadRes = await controller.handleMessage({
      message_id: 11,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 20,
      reply_to_message: { message_id: navMsg.message_id },
      document: {
        file_id: 'file-reply-1',
        file_name: 'from-reply.txt',
        mime_type: 'text/plain',
        file_size: 18,
      },
    });
    assert.equal(replyUploadRes.kind, 'file_nav_upload');
    assert.equal(replyUploadRes.status, 'saved');
    assert.equal(fs.readFileSync(path.join(subDir, 'from-reply.txt'), 'utf8'), 'REPLY_UPLOAD_BYTES');

    // 3. Trigger B: Arm Upload Mode via button
    await controller.handleCallbackQuery({
      id: 'cq-arm',
      data: uploadBtn.callback_data,
      from: baseUser,
      message: { message_id: navMsg.message_id, chat: baseChat, message_thread_id: 20 },
    });
    const armedEdit = tg.editedMessages[tg.editedMessages.length - 1];
    assert.match(armedEdit.html, /Upload Mode Active/);
    const doneBtn = findButton(armedEdit.replyMarkup, '✅ Done uploading');
    assert.ok(doneBtn);

    // 4. Send a brand new file while armed (no reply_to_message) -> saved immediately, zero LLM!
    const armedSaveRes = await controller.handleMessage({
      message_id: 12,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 20,
      document: {
        file_id: 'file-new-1',
        file_name: 'fresh.txt',
        mime_type: 'text/plain',
        file_size: 17,
      },
    });
    assert.equal(armedSaveRes.kind, 'file_nav_upload');
    assert.equal(armedSaveRes.status, 'saved');
    assert.equal(fs.readFileSync(path.join(subDir, 'fresh.txt'), 'utf8'), 'BRAND_NEW_CONTENT');

    // 5. Sensitive filename upload (.env) while armed -> rejected cleanly, NEVER leaks to LLM!
    const envUploadRes = await controller.handleMessage({
      message_id: 13,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 20,
      document: {
        file_id: 'file-secret-env',
        file_name: '.env',
        mime_type: 'text/plain',
        file_size: 10,
      },
    });
    assert.equal(envUploadRes.kind, 'file_nav_upload');
    assert.equal(envUploadRes.ok, false);
    assert.equal(envUploadRes.reason, 'sensitive_file');
    assert.equal(fs.existsSync(path.join(subDir, '.env')), false);

    // 6. Collision test — Cancel
    const col1 = await controller.handleMessage({
      message_id: 14,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 20,
      document: { file_id: 'file-col-cancel', file_name: 'existing.txt', file_size: 10 },
    });
    assert.equal(col1.status, 'collision');
    const col1Msg = tg.sentMessages[tg.sentMessages.length - 1];
    const cancelBtn = findButton(col1Msg.replyMarkup, '❌ Cancel');
    assert.ok(cancelBtn);
    await controller.handleCallbackQuery({
      id: 'cq-col-cancel',
      data: cancelBtn.callback_data,
      from: baseUser,
      message: { message_id: col1Msg.message_id, chat: baseChat, message_thread_id: 20 },
    });
    assert.equal(fs.readFileSync(path.join(subDir, 'existing.txt'), 'utf8'), 'ORIGINAL_V1');

    // 7. Collision test — Rename
    const col2 = await controller.handleMessage({
      message_id: 15,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 20,
      document: { file_id: 'file-col-rename', file_name: 'existing.txt', file_size: 10 },
    });
    assert.equal(col2.status, 'collision');
    const col2Msg = tg.sentMessages[tg.sentMessages.length - 1];
    const renameBtn = findButton(col2Msg.replyMarkup, 'existing (1).txt');
    assert.ok(renameBtn);
    await controller.handleCallbackQuery({
      id: 'cq-col-rename',
      data: renameBtn.callback_data,
      from: baseUser,
      message: { message_id: col2Msg.message_id, chat: baseChat, message_thread_id: 20 },
    });
    assert.equal(fs.readFileSync(path.join(subDir, 'existing.txt'), 'utf8'), 'ORIGINAL_V1');
    assert.equal(fs.readFileSync(path.join(subDir, 'existing (1).txt'), 'utf8'), 'RENAMED_V2');

    // 8. Collision test — Overwrite
    const col3 = await controller.handleMessage({
      message_id: 16,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 20,
      document: { file_id: 'file-col-overwrite', file_name: 'existing.txt', file_size: 14 },
    });
    assert.equal(col3.status, 'collision');
    const col3Msg = tg.sentMessages[tg.sentMessages.length - 1];
    const overwriteBtn = findButton(col3Msg.replyMarkup, '⚠️ Overwrite');
    assert.ok(overwriteBtn);
    await controller.handleCallbackQuery({
      id: 'cq-col-ow',
      data: overwriteBtn.callback_data,
      from: baseUser,
      message: { message_id: col3Msg.message_id, chat: baseChat, message_thread_id: 20 },
    });
    assert.equal(fs.readFileSync(path.join(subDir, 'existing.txt'), 'utf8'), 'OVERWRITTEN_V3');

    // 9. Disarm upload mode
    await controller.handleCallbackQuery({
      id: 'cq-disarm',
      data: doneBtn.callback_data,
      from: baseUser,
      message: { message_id: navMsg.message_id, chat: baseChat, message_thread_id: 20 },
    });
    const disarmedEdit = tg.editedMessages[tg.editedMessages.length - 1];
    assert.ok(findButton(disarmedEdit.replyMarkup, '📤 Upload here'));

    assert.equal(acp.calls.length, 0, 'ZERO ACP/LLM calls across entire upload & collision workflow');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-022: persistent LRU store enforces maxEntries cap and prunes expired armed uploads', () => {
  const tmpDir = makeTempDir('tgsync-files-store-');
  try {
    const store = createFileNavigatorStore({ stateDir: tmpDir, maxEntries: 10 });
    const ids = [];
    for (let i = 0; i < 14; i += 1) {
      const nav = store.createNav({ chatId: '100', currentDir: `/tmp/d${i}` });
      ids.push(nav.navId);
    }
    const raw = JSON.parse(fs.readFileSync(store.stateFile, 'utf8'));
    assert.equal(Object.keys(raw.navs).length, 10);

    // Armed upload expires cleanly
    store.armUpload('100:main', { navId: ids[ids.length - 1], targetDir: '/tmp', chatId: '100', ttlMs: 30_000 });
    const nowPlus = Date.now() + 60_000;
    assert.equal(store.getArmedUpload('100:main', nowPlus), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
