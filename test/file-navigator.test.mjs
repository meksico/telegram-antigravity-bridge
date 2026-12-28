import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { loadConfig } from '../src/config.mjs';
import {
  TELEGRAM_MAX_CALLBACK_BYTES,
  TELEGRAM_MAX_COPY_TEXT_CHARS,
  buildCompressedPhotoRejectedView,
  buildCompressedPhotoWarningView,
  buildCopyTextOrFallbackButton,
  buildDeleteFolderConfirmView,
  buildDirectoryView,
  buildLargeFileConfirmView,
  buildRootsHomeView,
  canOfferDeleteCurrentDir,
  computeUniqueFileName,
  createFileNavigatorStore,
  createNavFolder,
  deleteNavFolder,
  extractTelegramUploadAttachment,
  formatDeleteSummaryCompact,
  hasGitPathSegment,
  inspectDirectoryForDelete,
  normalizeCompressedPhotoUploadPolicy,
  parseFilesCommandArgs,
  readDirectoryPage,
  resolveConfiguredFileRoots,
  resolveMkdirShortcut,
  resolveNavigatorShortcut,
  sanitizeFolderRelativePath,
  sanitizeUploadFileName,
  validateCreateFolderTarget,
  validateDeleteFolderTarget,
  validateNavFileForDownload,
  validateNavFileForPathCopy,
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

    // Every button in rendered keyboards strictly respects Telegram callback_data (<=64 B) & copy_text (<=256 chars) limits
    for (const tapMode of ['download', 'copy']) {
      const view = buildDirectoryView({
        navId: 'a1b2c3d4',
        listing: listingHidden,
        roots,
        showHidden: true,
        sortBy: 'name',
        tapMode,
      });
      for (const btn of allButtons(view.replyMarkup)) {
        const hasCb = btn.callback_data !== undefined;
        const hasCopy = btn.copy_text !== undefined;
        assert.notEqual(hasCb, hasCopy, `button must have exactly one of callback_data or copy_text: ${JSON.stringify(btn)}`);
        if (hasCb) {
          assert.ok(
            Buffer.byteLength(btn.callback_data, 'utf8') <= TELEGRAM_MAX_CALLBACK_BYTES,
            `callback_data exceeds 64 bytes: ${btn.callback_data}`
          );
        }
        if (hasCopy) {
          assert.ok(
            btn.copy_text.text.length >= 1 && btn.copy_text.text.length <= TELEGRAM_MAX_COPY_TEXT_CHARS,
            `copy_text exceeds 256 chars: ${btn.copy_text.text.length}`
          );
        }
      }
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

    // REQ-ACP-031: Album photos sharing the same timestamp get unique names when message_id differs
    const sameTs = Date.UTC(2026, 11, 23, 8, 0, 0);
    const albumPhoto1 = extractTelegramUploadAttachment(
      { message_id: 501, photo: [{ file_id: 'p1', file_size: 100 }] },
      sameTs
    );
    const albumPhoto2 = extractTelegramUploadAttachment(
      { message_id: 502, photo: [{ file_id: 'p2', file_size: 100 }] },
      sameTs
    );
    assert.equal(albumPhoto1.fileName, 'photo_20261223_080000_501.jpg');
    assert.equal(albumPhoto2.fileName, 'photo_20261223_080000_502.jpg');
    assert.notEqual(albumPhoto1.fileName, albumPhoto2.fileName);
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

test('REQ-ACP-022 (v2.16.0): Copy-Path mode unit checks, 256-char fallback, 0-byte/oversize allowance, and locked-file parity', () => {
  const tmpDir = makeTempDir('tgsync-files-copy-unit-');
  try {
    const allowedRoot = path.join(tmpDir, 'root');
    const outsideDir = path.join(tmpDir, 'outside');
    const deepDir = path.join(allowedRoot, 'a'.repeat(80), 'b'.repeat(80), 'c'.repeat(80));
    fs.mkdirSync(deepDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const zeroFile = path.join(allowedRoot, 'empty.log');
    const bigFile = path.join(allowedRoot, 'huge.bin');
    const envFile = path.join(allowedRoot, '.env');
    const deepFile = path.join(deepDir, 'very_deep_spec_document.md');
    const outsideFile = path.join(outsideDir, 'secret.txt');

    fs.writeFileSync(zeroFile, '');
    fs.writeFileSync(bigFile, Buffer.alloc(2048, 0x42));
    fs.writeFileSync(envFile, 'TOKEN=123\n');
    fs.writeFileSync(deepFile, '# deep\n');
    fs.writeFileSync(outsideFile, 'nope\n');
    fs.symlinkSync(outsideFile, path.join(allowedRoot, 'escape.txt'));

    const config = {
      rootDir: tmpDir,
      files: {
        allowedRoots: [allowedRoot],
        pageSize: 10,
        largeFileConfirmBytes: 512,
        maxDownloadBytes: 1024, // smaller than huge.bin (2048 B)
      },
      sensitiveFilePatterns: [],
    };
    const { roots } = resolveConfiguredFileRoots(config);

    // validateNavFileForPathCopy allows 0-byte & oversized files, but still hard-blocks secrets & escaped symlinks
    const zeroOk = validateNavFileForPathCopy(zeroFile, roots, config);
    assert.equal(zeroOk.ok, true);
    assert.equal(zeroOk.canonicalPath, fs.realpathSync(zeroFile));

    const bigOk = validateNavFileForPathCopy(bigFile, roots, config);
    assert.equal(bigOk.ok, true);
    assert.equal(bigOk.canonicalPath, fs.realpathSync(bigFile));

    assert.equal(validateNavFileForPathCopy(envFile, roots, config).reason, 'sensitive_file');
    assert.equal(validateNavFileForPathCopy(path.join(allowedRoot, 'escape.txt'), roots, config).reason, 'outside_roots');

    // buildCopyTextOrFallbackButton respects 256-char Telegram limit
    const shortBtn = buildCopyTextOrFallbackButton({
      text: '📋 Copy',
      copyText: '/tmp/a.txt',
      fallbackCallbackData: 'ac:fs:12345678:cp:0',
    });
    assert.deepEqual(shortBtn, { text: '📋 Copy', copy_text: { text: '/tmp/a.txt' } });

    const longPath = `/${'x'.repeat(260)}.txt`;
    const fallbackBtn = buildCopyTextOrFallbackButton({
      text: '📋 Copy',
      copyText: longPath,
      fallbackCallbackData: 'ac:fs:12345678:cp:0',
    });
    assert.deepEqual(fallbackBtn, { text: '📋 Copy', callback_data: 'ac:fs:12345678:cp:0' });

    // Copy-mode directory view: unlocked files get native copy_text; locked files stay locked; folders stay navigable
    const listing = readDirectoryPage(allowedRoot, roots, config, { showHidden: true, sortBy: 'name', page: 0, pageSize: 20 });
    const copyView = buildDirectoryView({
      navId: 'abcd1234',
      listing,
      roots,
      showHidden: true,
      sortBy: 'name',
      tapMode: 'copy',
    });
    assert.match(copyView.html, /Copy Path Mode Active/);

    const zeroBtn = findButton(copyView.replyMarkup, 'empty.log');
    assert.ok(zeroBtn?.copy_text);
    assert.equal(zeroBtn.copy_text.text, fs.realpathSync(zeroFile));
    assert.equal(zeroBtn.callback_data, undefined);

    const bigBtn = findButton(copyView.replyMarkup, 'huge.bin');
    assert.ok(bigBtn?.copy_text);
    assert.equal(bigBtn.copy_text.text, fs.realpathSync(bigFile));

    const envBtn = findButton(copyView.replyMarkup, '🔒 .env');
    assert.ok(envBtn?.callback_data?.includes(':lk:'));
    assert.equal(envBtn.copy_text, undefined, 'Sensitive files must NEVER expose copy_text');

    const escBtn = findButton(copyView.replyMarkup, '🔒 escape.txt');
    assert.ok(escBtn?.callback_data?.includes(':lk:'));
    assert.equal(escBtn.copy_text, undefined, 'Escaped symlinks must NEVER expose copy_text');

    const copyDirBtn = findButton(copyView.replyMarkup, '📋 Copy folder');
    assert.ok(copyDirBtn?.copy_text);
    assert.equal(copyDirBtn.copy_text.text, fs.realpathSync(allowedRoot));

    // Ultra-deep path (> 256 chars) falls back to callback_data (:cp: and :cpd)
    const deepListing = readDirectoryPage(deepDir, roots, config, { showHidden: false, sortBy: 'name', page: 0, pageSize: 10 });
    assert.ok(fs.realpathSync(deepFile).length > TELEGRAM_MAX_COPY_TEXT_CHARS);
    const deepCopyView = buildDirectoryView({
      navId: 'abcd1234',
      listing: deepListing,
      roots,
      tapMode: 'copy',
    });
    const deepFileBtn = findButton(deepCopyView.replyMarkup, 'very_deep_spec_document.md');
    assert.equal(deepFileBtn.copy_text, undefined);
    assert.equal(deepFileBtn.callback_data, 'ac:fs:abcd1234:cp:0');

    const deepDirBtn = findButton(deepCopyView.replyMarkup, '📋 Copy folder');
    assert.equal(deepDirBtn.copy_text, undefined);
    assert.equal(deepDirBtn.callback_data, 'ac:fs:abcd1234:cpd');

    // Large file confirm card includes 📋 Copy path with full canonical path
    const confirmCard = buildLargeFileConfirmView({
      navId: 'abcd1234',
      entryIdx: 0,
      fileName: 'huge.bin',
      canonicalPath: fs.realpathSync(bigFile),
      sizeBytes: 2048,
      roots,
    });
    const confirmCopyBtn = findButton(confirmCard.replyMarkup, '📋 Copy path');
    assert.ok(confirmCopyBtn?.copy_text);
    assert.equal(confirmCopyBtn.copy_text.text, fs.realpathSync(bigFile));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-022 (v2.16.0): end-to-end /files Copy-Path mode toggle, folder persistence across restart, >256-char fallback, and ZERO LLM calls', async () => {
  const tmpDir = makeTempDir('tgsync-files-copy-e2e-');
  try {
    const stateDir = path.join(tmpDir, '.state');
    const rootA = path.join(tmpDir, 'projects');
    const nestedDir = path.join(rootA, 'nested');
    const deepDir = path.join(rootA, 'p'.repeat(90), 'q'.repeat(90), 'r'.repeat(90));
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(deepDir, { recursive: true });

    const readmePath = path.join(rootA, 'README.md');
    const nestedSpecPath = path.join(nestedDir, 'spec.md');
    const deepFilePath = path.join(deepDir, 'target.txt');
    fs.writeFileSync(readmePath, '# hi\n');
    fs.writeFileSync(path.join(rootA, 'zero.txt'), '');
    fs.writeFileSync(path.join(rootA, '.env'), 'SECRET=1\n');
    fs.writeFileSync(nestedSpecPath, '# nested\n');
    fs.writeFileSync(deepFilePath, 'deep content\n');

    const config = {
      rootDir: tmpDir,
      stateDir,
      chatId: '-100999',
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

    const tg = makeFakeTgClient();
    const acp = new ZeroLlmSpyAcpClient();
    const controller = createAcpTelegramController({ config, tgClient: tg, acpClient: acp });
    const baseChat = { id: -100999, type: 'supergroup' };
    const baseUser = { id: 42, is_bot: false };

    // 1. Open /files -> starts in Download mode with Tap: Download & Copy folder buttons
    await controller.handleMessage({
      message_id: 1,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 30,
      text: '/files',
    });
    const navMsg = tg.sentMessages[tg.sentMessages.length - 1];
    const modeBtn = findButton(navMsg.replyMarkup, '⬇️ Tap: Download');
    assert.ok(modeBtn);
    const copyFolderBtn = findButton(navMsg.replyMarkup, '📋 Copy folder');
    assert.equal(copyFolderBtn?.copy_text?.text, fs.realpathSync(rootA));

    // 2. Toggle Copy-Path mode ON
    await controller.handleCallbackQuery({
      id: 'cq-m1',
      data: modeBtn.callback_data,
      from: baseUser,
      message: { message_id: navMsg.message_id, chat: baseChat, message_thread_id: 30 },
    });
    const copyEdit = tg.editedMessages[tg.editedMessages.length - 1];
    assert.match(copyEdit.html, /Copy Path Mode Active/);
    assert.ok(findButton(copyEdit.replyMarkup, '📋 Tap: Copy'));
    const readmeBtn = findButton(copyEdit.replyMarkup, 'README.md');
    assert.equal(readmeBtn?.copy_text?.text, fs.realpathSync(readmePath));
    const zeroBtn = findButton(copyEdit.replyMarkup, 'zero.txt');
    assert.equal(zeroBtn?.copy_text?.text, fs.realpathSync(path.join(rootA, 'zero.txt')));

    // 3. Navigate into nested/ while in Copy mode -> mode persists!
    const nestedBtn = findButton(copyEdit.replyMarkup, 'nested/');
    assert.ok(nestedBtn?.callback_data);
    await controller.handleCallbackQuery({
      id: 'cq-d1',
      data: nestedBtn.callback_data,
      from: baseUser,
      message: { message_id: navMsg.message_id, chat: baseChat, message_thread_id: 30 },
    });
    const nestedEdit = tg.editedMessages[tg.editedMessages.length - 1];
    assert.ok(findButton(nestedEdit.replyMarkup, '📋 Tap: Copy'));
    const specBtn = findButton(nestedEdit.replyMarkup, 'spec.md');
    assert.equal(specBtn?.copy_text?.text, fs.realpathSync(nestedSpecPath));

    // 4. Simulate daemon restart -> Copy mode still persisted in .state/file_nav.json, and toggles cleanly back to Download
    const tg2 = makeFakeTgClient();
    const acp2 = new ZeroLlmSpyAcpClient();
    const controller2 = createAcpTelegramController({ config, tgClient: tg2, acpClient: acp2 });
    const copyModeToggleBtn = findButton(nestedEdit.replyMarkup, '📋 Tap: Copy');
    await controller2.handleCallbackQuery({
      id: 'cq-m2',
      data: copyModeToggleBtn.callback_data,
      from: baseUser,
      message: { message_id: navMsg.message_id, chat: baseChat, message_thread_id: 30 },
    });
    const downloadEdit = tg2.editedMessages[tg2.editedMessages.length - 1];
    assert.ok(findButton(downloadEdit.replyMarkup, '⬇️ Tap: Download'));
    const specDlBtn = findButton(downloadEdit.replyMarkup, 'spec.md');
    assert.ok(specDlBtn?.callback_data?.includes(':f:'));
    assert.equal(specDlBtn.copy_text, undefined);

    // 5. Open ultra-deep folder (>256-char path), switch to Copy mode, trigger fallback :cp: & :cpd callbacks
    await controller2.handleMessage({
      message_id: 2,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 30,
      text: `/files ${deepDir}`,
    });
    const deepNavMsg = tg2.sentMessages[tg2.sentMessages.length - 1];
    const deepModeBtn = findButton(deepNavMsg.replyMarkup, '⬇️ Tap: Download');
    await controller2.handleCallbackQuery({
      id: 'cq-deep-m',
      data: deepModeBtn.callback_data,
      from: baseUser,
      message: { message_id: deepNavMsg.message_id, chat: baseChat, message_thread_id: 30 },
    });
    const deepCopyEdit = tg2.editedMessages[tg2.editedMessages.length - 1];
    const deepTargetBtn = findButton(deepCopyEdit.replyMarkup, 'target.txt');
    assert.ok(deepTargetBtn?.callback_data?.includes(':cp:'));
    const deepFolderBtn = findButton(deepCopyEdit.replyMarkup, '📋 Copy folder');
    assert.ok(deepFolderBtn?.callback_data?.endsWith(':cpd'));

    await controller2.handleCallbackQuery({
      id: 'cq-deep-cp',
      data: deepTargetBtn.callback_data,
      from: baseUser,
      message: { message_id: deepNavMsg.message_id, chat: baseChat, message_thread_id: 30 },
    });
    const cpMsg = tg2.sentMessages[tg2.sentMessages.length - 1];
    assert.ok(cpMsg.html.includes(fs.realpathSync(deepFilePath)));

    await controller2.handleCallbackQuery({
      id: 'cq-deep-cpd',
      data: deepFolderBtn.callback_data,
      from: baseUser,
      message: { message_id: deepNavMsg.message_id, chat: baseChat, message_thread_id: 30 },
    });
    const cpdMsg = tg2.sentMessages[tg2.sentMessages.length - 1];
    assert.ok(cpdMsg.html.includes(fs.realpathSync(deepDir)));

    assert.equal(acp.calls.length, 0, 'Controller 1 made zero ACP/LLM calls');
    assert.equal(acp2.calls.length, 0, 'Controller 2 made zero ACP/LLM calls');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-022 (v2.29.0): loadConfig parses TGSYNC_FILES_ALLOW_FOLDER_OPS kill-switch (default true)', () => {
  const tmpDir = makeTempDir('tgsync-files-folder-cfg-');
  try {
    const defaultCfg = loadConfig({
      stateDir: tmpDir,
      envFile: path.join(tmpDir, 'missing.env'),
      localConfigFile: path.join(tmpDir, 'missing.json'),
      env: {},
    });
    assert.equal(defaultCfg.files.allowFolderOps, true);

    const disabledCfg = loadConfig({
      stateDir: tmpDir,
      envFile: path.join(tmpDir, 'missing.env'),
      localConfigFile: path.join(tmpDir, 'missing.json'),
      env: { TGSYNC_FILES_ALLOW_FOLDER_OPS: 'false' },
    });
    assert.equal(disabledCfg.files.allowFolderOps, false);

    const zeroDisabledCfg = loadConfig({
      stateDir: tmpDir,
      envFile: path.join(tmpDir, 'missing.env'),
      localConfigFile: path.join(tmpDir, 'missing.json'),
      env: { TGSYNC_FILES_ALLOW_FOLDER_OPS: '0' },
    });
    assert.equal(zeroDisabledCfg.files.allowFolderOps, false);

    const reenabledCfg = loadConfig({
      stateDir: tmpDir,
      envFile: path.join(tmpDir, 'missing.env'),
      localConfigFile: path.join(tmpDir, 'missing.json'),
      files: { allowFolderOps: false },
      env: { TGSYNC_FILES_ALLOW_FOLDER_OPS: 'true' },
    });
    assert.equal(reenabledCfg.files.allowFolderOps, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-022 (v2.29.0): folder name sanitization, nested creation & resolveMkdirShortcut guards', () => {
  const tmpDir = makeTempDir('tgsync-files-mkdir-');
  try {
    const rootA = path.join(tmpDir, 'projects');
    const rootB = path.join(tmpDir, 'downloads');
    const outsideDir = path.join(tmpDir, 'outside');
    const existingDir = path.join(rootA, 'existing');
    fs.mkdirSync(existingDir, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(rootA, 'plain.txt'), 'file\n');
    fs.symlinkSync(outsideDir, path.join(rootA, 'ext-link'));
    fs.symlinkSync(existingDir, path.join(rootA, 'in-root-link'));

    const config = {
      rootDir: path.join(tmpDir, 'tgsync-app'),
      files: { allowedRoots: [rootA, rootB], allowFolderOps: true },
      sensitiveFilePatterns: [],
    };
    const { roots } = resolveConfiguredFileRoots(config);
    const singleRoot = [roots[0]];

    // hasGitPathSegment & parseFilesCommandArgs
    assert.equal(hasGitPathSegment('/a/.git/hooks'), true);
    assert.equal(hasGitPathSegment('/a/.GIT'), true);
    assert.equal(hasGitPathSegment('/a/my.github/repo'), false);
    assert.deepEqual(parseFilesCommandArgs('mkdir docs/2026'), {
      action: 'mkdir',
      targetArg: 'docs/2026',
      rawArg: 'mkdir docs/2026',
    });
    assert.deepEqual(parseFilesCommandArgs('rmdir old-folder'), {
      action: 'rmdir',
      targetArg: 'old-folder',
      rawArg: 'rmdir old-folder',
    });
    assert.deepEqual(parseFilesCommandArgs('projects/sub'), {
      action: 'browse',
      targetArg: 'projects/sub',
      rawArg: 'projects/sub',
    });

    // sanitizeFolderRelativePath accepts valid single, spaced, Unicode, nested paths
    assert.deepEqual(sanitizeFolderRelativePath('docs/2026/Чернетки My Notes/'), {
      ok: true,
      segments: ['docs', '2026', 'Чернетки My Notes'],
      normalizedRel: 'docs/2026/Чернетки My Notes',
    });

    // Rejects invalid / dangerous inputs
    for (const bad of ['', '   ', '.', '..', 'a/../b', 'a//b', '/abs', 'win\\path', 'bad\0name', 'bad\nname', '.git', 'sub/.git']) {
      const r = sanitizeFolderRelativePath(bad);
      assert.equal(r.ok, false, `Expected reject for ${JSON.stringify(bad)}`);
    }
    assert.equal(sanitizeFolderRelativePath('sub/.git').reason, 'protected_git_dir');
    assert.equal(sanitizeFolderRelativePath(Array(17).fill('d').join('/')).ok, false);
    assert.equal(sanitizeFolderRelativePath('x'.repeat(201)).ok, false);

    // validateCreateFolderTarget & createNavFolder
    const created = createNavFolder({ parentDir: rootA, rawName: 'reports/2026/Q1 Notes', roots: singleRoot, config });
    assert.equal(created.ok, true);
    assert.equal(fs.existsSync(created.createdPath), true);
    assert.equal(created.folderName, 'Q1 Notes');

    assert.equal(
      validateCreateFolderTarget({ parentDir: rootA, rawName: 'existing', roots: singleRoot, config }).reason,
      'already_exists'
    );
    assert.equal(
      validateCreateFolderTarget({ parentDir: rootA, rawName: 'plain.txt', roots: singleRoot, config }).reason,
      'target_exists_as_file'
    );
    assert.equal(
      validateCreateFolderTarget({ parentDir: rootA, rawName: 'plain.txt/sub', roots: singleRoot, config }).reason,
      'target_exists_as_file'
    );
    assert.equal(
      validateCreateFolderTarget({ parentDir: rootA, rawName: 'ext-link/escape', roots: singleRoot, config }).reason,
      'outside_roots'
    );
    assert.equal(
      validateCreateFolderTarget({ parentDir: rootA, rawName: 'in-root-link/sub', roots: singleRoot, config }).reason,
      'target_is_symlink'
    );
    assert.equal(
      validateCreateFolderTarget({ parentDir: rootA, rawName: '.env', roots: singleRoot, config }).reason,
      'sensitive_file'
    );
    assert.equal(
      validateCreateFolderTarget({ parentDir: rootA, rawName: 'a/.git/b', roots: singleRoot, config }).reason,
      'protected_git_dir'
    );
    assert.equal(
      validateCreateFolderTarget({
        parentDir: rootA,
        rawName: 'blocked',
        roots: singleRoot,
        config: { ...config, files: { ...config.files, allowFolderOps: false } },
      }).reason,
      'folder_ops_disabled'
    );

    // resolveMkdirShortcut: single root, multi-root prefix, multi-root ambiguous, absolute outside
    assert.equal(resolveMkdirShortcut('quick-dir', singleRoot, config).ok, true);
    assert.equal(resolveMkdirShortcut('unprefixed', roots, config).reason, 'ambiguous_root');
    const prefixed = resolveMkdirShortcut('downloads/incoming/batch', roots, config);
    assert.equal(prefixed.ok, true);
    assert.equal(prefixed.parentDir, fs.realpathSync(rootB));
    assert.equal(prefixed.normalizedRel, 'incoming/batch');
    assert.equal(resolveMkdirShortcut('downloads', roots, config).reason, 'already_exists');
    assert.equal(resolveMkdirShortcut(path.join(outsideDir, 'nope'), roots, config).reason, 'outside_roots');
    assert.equal(resolveMkdirShortcut(`${rootA}/../escape`, roots, config).reason, 'invalid_folder_name');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-022 (v2.29.0): delete inspection & fail-closed guards block roots, ancestors, symlinks, .git, secrets & TgSync dir', () => {
  const tmpDir = makeTempDir('tgsync-files-rmdir-');
  try {
    const allowedRoot = path.join(tmpDir, 'workspace');
    const nestedRoot = path.join(allowedRoot, 'pinned-root');
    const tgAppDir = path.join(allowedRoot, 'tgsync-self');
    const outsideDir = path.join(tmpDir, 'outside');

    const emptyDir = path.join(allowedRoot, 'empty-dir');
    const nonEmptyDir = path.join(allowedRoot, 'non-empty');
    const exampleDir = path.join(allowedRoot, 'with-env-example');
    const gitRepoDir = path.join(allowedRoot, 'my-repo');
    const secretDir = path.join(allowedRoot, 'has-env');
    const keyDir = path.join(allowedRoot, 'has-key');
    const stateDir = path.join(tgAppDir, '.state');

    fs.mkdirSync(nestedRoot, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(emptyDir, { recursive: true });
    fs.mkdirSync(path.join(nonEmptyDir, 'sub'), { recursive: true });
    fs.mkdirSync(exampleDir, { recursive: true });
    fs.mkdirSync(path.join(gitRepoDir, 'nested', '.git'), { recursive: true });
    fs.mkdirSync(secretDir, { recursive: true });
    fs.mkdirSync(keyDir, { recursive: true });

    const extTarget = path.join(outsideDir, 'keep-me.txt');
    fs.writeFileSync(extTarget, 'SAFE');
    fs.writeFileSync(path.join(nonEmptyDir, 'a.txt'), '12345');
    fs.writeFileSync(path.join(nonEmptyDir, 'sub', 'b.txt'), '6789012345');
    fs.symlinkSync(extTarget, path.join(nonEmptyDir, 'ext-file-link'));
    fs.symlinkSync(outsideDir, path.join(allowedRoot, 'dir-symlink'));
    fs.writeFileSync(path.join(allowedRoot, 'regular.txt'), 'hi');
    fs.writeFileSync(path.join(exampleDir, '.env.example'), 'EXAMPLE=1\n');
    fs.writeFileSync(path.join(secretDir, '.env'), 'SECRET=1\n');
    fs.writeFileSync(path.join(keyDir, 'id_rsa'), 'PRIVATE');

    const config = {
      rootDir: tgAppDir,
      files: { allowedRoots: [allowedRoot, nestedRoot], allowFolderOps: true },
      sensitiveFilePatterns: [],
    };
    const { roots } = resolveConfiguredFileRoots(config);

    // Hard-blocked targets
    assert.equal(validateDeleteFolderTarget(allowedRoot, roots, config).reason, 'protected_root');
    assert.equal(validateDeleteFolderTarget(nestedRoot, roots, config).reason, 'protected_root');
    // Parent containing nestedRoot (via single-root test where allowedRoot is an ancestor of nestedRoot)
    const ancestorParent = path.join(tmpDir, 'parent-of-root');
    const childRoot = path.join(ancestorParent, 'child-root');
    fs.mkdirSync(childRoot, { recursive: true });
    const ancRoots = resolveConfiguredFileRoots({ files: { allowedRoots: [ancestorParent, childRoot] } }).roots;
    assert.equal(validateDeleteFolderTarget(ancestorParent, ancRoots, config).reason, 'protected_root');

    assert.equal(validateDeleteFolderTarget(tgAppDir, roots, config).reason, 'protected_tgsync_dir');
    assert.equal(validateDeleteFolderTarget(stateDir, roots, config).reason, 'tgsync_secret');
    assert.equal(validateDeleteFolderTarget(path.join(allowedRoot, 'dir-symlink'), roots, config).reason, 'target_is_symlink');
    assert.equal(fs.existsSync(extTarget), true, 'Symlink target must remain untouched');
    assert.equal(validateDeleteFolderTarget(path.join(allowedRoot, 'regular.txt'), roots, config).reason, 'not_directory');
    assert.equal(validateDeleteFolderTarget(outsideDir, roots, config).reason, 'outside_roots');
    assert.equal(validateDeleteFolderTarget(path.join(gitRepoDir, 'nested', '.git'), roots, config).reason, 'protected_git_dir');
    assert.equal(validateDeleteFolderTarget(gitRepoDir, roots, config).reason, 'contains_git_repo');
    assert.equal(validateDeleteFolderTarget(secretDir, roots, config).reason, 'contains_sensitive_file');
    assert.equal(validateDeleteFolderTarget(keyDir, roots, config).reason, 'contains_sensitive_file');
    assert.equal(validateDeleteFolderTarget(path.join(tmpDir, 'nope'), roots, config).reason, 'not_found');

    // canOfferDeleteCurrentDir
    assert.equal(canOfferDeleteCurrentDir(allowedRoot, roots, config), false);
    assert.equal(canOfferDeleteCurrentDir(tgAppDir, roots, config), false);
    assert.equal(canOfferDeleteCurrentDir(emptyDir, roots, config), true);
    assert.equal(canOfferDeleteCurrentDir(emptyDir, roots, { ...config, files: { allowFolderOps: false } }), false);

    // .env.example is allowed
    const exCheck = validateDeleteFolderTarget(exampleDir, roots, config);
    assert.equal(exCheck.ok, true);
    const exDel = deleteNavFolder({ targetDir: exampleDir, roots, config, expectedCanonicalPath: exCheck.canonicalPath });
    assert.equal(exDel.ok, true);
    assert.equal(fs.existsSync(exampleDir), false);

    // Empty folder
    const emptyCheck = validateDeleteFolderTarget(emptyDir, roots, config);
    assert.equal(emptyCheck.ok, true);
    assert.equal(emptyCheck.summary.isEmpty, true);
    assert.equal(formatDeleteSummaryCompact(emptyCheck.summary), 'empty folder');
    assert.equal(deleteNavFolder({ targetDir: emptyDir, roots, config }).ok, true);
    assert.equal(fs.existsSync(emptyDir), false);

    // Non-empty folder counts files, dirs, symlinks & bytes without following symlinks
    const neCheck = validateDeleteFolderTarget(nonEmptyDir, roots, config);
    assert.equal(neCheck.ok, true);
    assert.equal(neCheck.summary.fileCount, 2);
    assert.equal(neCheck.summary.dirCount, 1);
    assert.equal(neCheck.summary.symlinkCount, 1);
    assert.equal(neCheck.summary.totalBytes, 15);
    assert.match(formatDeleteSummaryCompact(neCheck.summary), /2 files · 1 folder · 1 symlink/);

    // Scan cap truncation works cleanly
    const capped = inspectDirectoryForDelete(neCheck.canonicalPath, { roots, config, maxEntries: 2 });
    assert.equal(capped.ok, true);
    assert.equal(capped.truncated, true);
    assert.match(formatDeleteSummaryCompact(capped), /scan capped/);

    // Delete non-empty folder safely removes symlink only, keeping external target intact
    const confirmCard = buildDeleteFolderConfirmView({
      navId: 'abcd1234',
      folderName: 'non-empty',
      displayPath: 'workspace/non-empty',
      canonicalPath: neCheck.canonicalPath,
      summary: neCheck.summary,
    });
    assert.match(confirmCard.html, /Confirm Delete Non-Empty Folder/);
    assert.match(confirmCard.html, /2 files · 1 folder · 1 symlink/);
    assert.equal(confirmCard.replyMarkup.inline_keyboard[0][0].callback_data, 'ac:fs:abcd1234:rdk');
    assert.equal(confirmCard.replyMarkup.inline_keyboard[0][1].callback_data, 'ac:fs:abcd1234:rdx');

    const neDel = deleteNavFolder({ targetDir: nonEmptyDir, roots, config, expectedCanonicalPath: neCheck.canonicalPath });
    assert.equal(neDel.ok, true);
    assert.equal(fs.existsSync(nonEmptyDir), false);
    assert.equal(fs.existsSync(extTarget), true, 'External symlink target must NEVER be deleted');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-022 (v2.29.0): end-to-end /files folder add/delete UI, /cancel, restart persistence, TOCTOU & shortcuts (ZERO LLM)', async () => {
  const tmpDir = makeTempDir('tgsync-files-folder-e2e-');
  try {
    const stateDir = path.join(tmpDir, '.state');
    const rootA = path.join(tmpDir, 'projects');
    const subDel = path.join(rootA, 'trash-me');
    const literalMkdir = path.join(rootA, 'mkdir');
    fs.mkdirSync(path.join(subDel, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(subDel, 'nested', 'note.txt'), 'bye!\n');
    fs.mkdirSync(literalMkdir, { recursive: true });

    const baseConfig = {
      rootDir: path.join(tmpDir, 'tgsync-app'),
      stateDir,
      chatId: '-100999',
      allowedUserIds: ['42'],
      acp: { defaultWorkspace: rootA, projectsRoot: rootA },
      files: {
        enabled: true,
        allowFolderOps: true,
        allowedRoots: [rootA],
        pageSize: 10,
        largeFileConfirmBytes: 20 * 1024 * 1024,
        uploadArmedTtlSeconds: 300,
        maxDownloadBytes: 50 * 1024 * 1024,
        maxUploadBytes: 20 * 1024 * 1024,
      },
      sensitiveFilePatterns: [],
    };

    const tg = makeFakeTgClient();
    const acp = new ZeroLlmSpyAcpClient();
    const controller = createAcpTelegramController({ config: baseConfig, tgClient: tg, acpClient: acp });
    const baseChat = { id: -100999, type: 'supergroup' };
    const baseUser = { id: 42, is_bot: false };

    const assertCallbackBytes = (markup) => {
      for (const btn of allButtons(markup)) {
        if (btn.callback_data) {
          assert.ok(
            Buffer.byteLength(btn.callback_data, 'utf8') <= TELEGRAM_MAX_CALLBACK_BYTES,
            `callback_data exceeds 64 bytes: ${btn.callback_data}`
          );
        }
      }
    };

    // 1. Open /files -> shows New folder & Delete folder buttons
    await controller.handleMessage({ message_id: 1, chat: baseChat, from: baseUser, message_thread_id: 50, text: '/files' });
    const navMsg = tg.sentMessages[tg.sentMessages.length - 1];
    assertCallbackBytes(navMsg.replyMarkup);
    const newFolderBtn = findButton(navMsg.replyMarkup, '➕ New folder');
    const delModeBtn = findButton(navMsg.replyMarkup, '🗑 Delete folder');
    assert.ok(newFolderBtn && delModeBtn);

    // 2. Arm New folder -> invalid name rejected (stays armed) -> restart -> valid nested name creates & auto-disarms
    await controller.handleCallbackQuery({
      id: 'cq-mk-arm',
      data: newFolderBtn.callback_data,
      from: baseUser,
      message: { message_id: navMsg.message_id, chat: baseChat, message_thread_id: 50 },
    });
    const armedEdit = tg.editedMessages[tg.editedMessages.length - 1];
    assert.match(armedEdit.html, /New Folder Mode Active/);
    assertCallbackBytes(armedEdit.replyMarkup);

    const badRes = await controller.handleMessage({
      message_id: 2,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 50,
      text: '../escape',
    });
    assert.equal(badRes.kind, 'file_nav_mkdir');
    assert.equal(badRes.ok, false);

    // Simulate daemon restart while mkdir is still armed
    const tg2 = makeFakeTgClient();
    const acp2 = new ZeroLlmSpyAcpClient();
    const controller2 = createAcpTelegramController({ config: baseConfig, tgClient: tg2, acpClient: acp2 });
    const okRes = await controller2.handleMessage({
      message_id: 3,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 50,
      text: 'reports/2026',
    });
    assert.equal(okRes.kind, 'file_nav_mkdir');
    assert.equal(okRes.ok, true);
    assert.equal(fs.existsSync(path.join(rootA, 'reports', '2026')), true);

    // Next plain text message is NOT intercepted as mkdir (auto-disarmed after one-shot)
    const afterRes = await controller2.handleMessage({
      message_id: 4,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 50,
      text: 'hello agent',
    });
    assert.notEqual(afterRes?.kind, 'file_nav_mkdir');
    // Wait a tick? acp2.calls may now have ensureReady/prompt from normal message -> inspect only mkdir step below

    // 3. /cancel while mkdir armed disarms cleanly (fresh zero-LLM controller)
    const tg3 = makeFakeTgClient();
    const acp3 = new ZeroLlmSpyAcpClient();
    const controller3 = createAcpTelegramController({ config: baseConfig, tgClient: tg3, acpClient: acp3 });
    await controller3.handleMessage({ message_id: 10, chat: baseChat, from: baseUser, message_thread_id: 60, text: '/files' });
    const nav3 = tg3.sentMessages[tg3.sentMessages.length - 1];
    await controller3.handleCallbackQuery({
      id: 'cq-mk-cancel-arm',
      data: findButton(nav3.replyMarkup, '➕ New folder').callback_data,
      from: baseUser,
      message: { message_id: nav3.message_id, chat: baseChat, message_thread_id: 60 },
    });
    await controller3.handleMessage({ message_id: 11, chat: baseChat, from: baseUser, message_thread_id: 60, text: '/cancel' });
    assert.match(tg3.sentMessages[tg3.sentMessages.length - 1].html, /Cancelled new folder mode/);
    const navStoreCheck = createFileNavigatorStore({ stateDir });
    assert.equal(navStoreCheck.getArmedMkdir(`${baseChat.id}::60`), null);

    // 4. Delete subfolder via Delete mode -> Cancel keeps folder -> Confirm deletes & posts audit note
    const dmBtn = findButton(nav3.replyMarkup, '🗑 Delete folder');
    await controller3.handleCallbackQuery({
      id: 'cq-dm-on',
      data: dmBtn.callback_data,
      from: baseUser,
      message: { message_id: nav3.message_id, chat: baseChat, message_thread_id: 60 },
    });
    const dmEdit = tg3.editedMessages[tg3.editedMessages.length - 1];
    assert.match(dmEdit.html, /Delete Folder Mode Active/);
    assert.equal(findButton(dmEdit.replyMarkup, '🗑 Delete this folder'), undefined, 'Root cannot show Delete this folder');
    assertCallbackBytes(dmEdit.replyMarkup);

    const trashBtn = findButton(dmEdit.replyMarkup, '🗑 trash-me/');
    assert.ok(trashBtn);
    await controller3.handleCallbackQuery({
      id: 'cq-rd-1',
      data: trashBtn.callback_data,
      from: baseUser,
      message: { message_id: nav3.message_id, chat: baseChat, message_thread_id: 60 },
    });
    const confirmEdit = tg3.editedMessages[tg3.editedMessages.length - 1];
    assert.match(confirmEdit.html, /Confirm Delete Non-Empty Folder/);
    assert.match(confirmEdit.html, /1 file · 1 folder/);
    assertCallbackBytes(confirmEdit.replyMarkup);

    // Cancel preserves folder
    await controller3.handleCallbackQuery({
      id: 'cq-rdx',
      data: findButton(confirmEdit.replyMarkup, '⬅️ Cancel').callback_data,
      from: baseUser,
      message: { message_id: nav3.message_id, chat: baseChat, message_thread_id: 60 },
    });
    assert.equal(fs.existsSync(subDel), true);

    // Prompt again, restart controller, confirm deletion -> works across restart!
    await controller3.handleCallbackQuery({
      id: 'cq-rd-2',
      data: trashBtn.callback_data,
      from: baseUser,
      message: { message_id: nav3.message_id, chat: baseChat, message_thread_id: 60 },
    });
    const confirmEdit2 = tg3.editedMessages[tg3.editedMessages.length - 1];
    const tg4 = makeFakeTgClient();
    const acp4 = new ZeroLlmSpyAcpClient();
    const controller4 = createAcpTelegramController({ config: baseConfig, tgClient: tg4, acpClient: acp4 });
    await controller4.handleCallbackQuery({
      id: 'cq-rdk',
      data: findButton(confirmEdit2.replyMarkup, '🗑 Confirm Delete').callback_data,
      from: baseUser,
      message: { message_id: nav3.message_id, chat: baseChat, message_thread_id: 60 },
    });
    assert.equal(fs.existsSync(subDel), false);
    assert.match(tg4.sentMessages[tg4.sentMessages.length - 1].html, /Deleted folder/);

    // 5. Delete current folder via Delete this folder + disarms armed upload inside it + navigates to parent
    const curDir = path.join(rootA, 'cur-to-del');
    fs.mkdirSync(curDir, { recursive: true });
    await controller4.handleMessage({ message_id: 20, chat: baseChat, from: baseUser, message_thread_id: 70, text: `/files ${curDir}` });
    const curNav = tg4.sentMessages[tg4.sentMessages.length - 1];
    await controller4.handleCallbackQuery({
      id: 'cq-up-arm',
      data: findButton(curNav.replyMarkup, '📤 Upload here').callback_data,
      from: baseUser,
      message: { message_id: curNav.message_id, chat: baseChat, message_thread_id: 70 },
    });
    assert.ok(navStoreCheck.getArmedUpload(`${baseChat.id}::70`));
    await controller4.handleCallbackQuery({
      id: 'cq-cur-dm',
      data: findButton(curNav.replyMarkup, '🗑 Delete folder').callback_data,
      from: baseUser,
      message: { message_id: curNav.message_id, chat: baseChat, message_thread_id: 70 },
    });
    const curDmEdit = tg4.editedMessages[tg4.editedMessages.length - 1];
    const delThisBtn = findButton(curDmEdit.replyMarkup, '🗑 Delete this folder');
    assert.ok(delThisBtn);
    await controller4.handleCallbackQuery({
      id: 'cq-cur-rdc',
      data: delThisBtn.callback_data,
      from: baseUser,
      message: { message_id: curNav.message_id, chat: baseChat, message_thread_id: 70 },
    });
    const curConfirm = tg4.editedMessages[tg4.editedMessages.length - 1];
    await controller4.handleCallbackQuery({
      id: 'cq-cur-rdk',
      data: findButton(curConfirm.replyMarkup, '🗑 Confirm Delete').callback_data,
      from: baseUser,
      message: { message_id: curNav.message_id, chat: baseChat, message_thread_id: 70 },
    });
    assert.equal(fs.existsSync(curDir), false);
    assert.equal(navStoreCheck.getArmedUpload(`${baseChat.id}::70`), null, 'Armed upload inside deleted folder must disarm');
    assert.match(tg4.editedMessages[tg4.editedMessages.length - 1].html, /projects/);

    // 6. TOCTOU guard: inject .git after confirmation prompt -> hard-blocked on Confirm Delete
    const toctouDir = path.join(rootA, 'toctou-dir');
    fs.mkdirSync(toctouDir, { recursive: true });
    const rmdirToctou = await controller4.handleMessage({
      message_id: 21,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 70,
      text: `/files rmdir toctou-dir`,
    });
    assert.equal(rmdirToctou.status, 'confirm_prompt');
    const toctouCard = tg4.sentMessages[tg4.sentMessages.length - 1];
    fs.mkdirSync(path.join(toctouDir, '.git'), { recursive: true });
    const toctouConfirmRes = await controller4.handleCallbackQuery({
      id: 'cq-toctou-rdk',
      data: findButton(toctouCard.replyMarkup, '🗑 Confirm Delete').callback_data,
      from: baseUser,
      message: { message_id: toctouCard.message_id, chat: baseChat, message_thread_id: 70 },
    });
    assert.equal(toctouConfirmRes.ok, false);
    assert.equal(toctouConfirmRes.reason, 'contains_git_repo');
    assert.equal(fs.existsSync(toctouDir), true);

    // 7. /files mkdir shortcut + Open folder button + literal 'mkdir' folder browse fallback + /files rmdir file rejection
    const mkShort = await controller4.handleMessage({
      message_id: 22,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 70,
      text: '/files mkdir quick/sub',
    });
    assert.equal(mkShort.ok, true);
    assert.equal(fs.existsSync(path.join(rootA, 'quick', 'sub')), true);
    assert.ok(findButton(tg4.sentMessages[tg4.sentMessages.length - 1].replyMarkup, '📁 Open folder'));

    const browseLiteral = await controller4.handleMessage({
      message_id: 23,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 70,
      text: '/files mkdir',
    });
    assert.equal(browseLiteral.view, 'dir');
    assert.equal(browseLiteral.currentDir, fs.realpathSync(literalMkdir));

    fs.writeFileSync(path.join(rootA, 'not-a-dir.txt'), 'hi');
    const rmdirFile = await controller4.handleMessage({
      message_id: 24,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 70,
      text: '/files rmdir not-a-dir.txt',
    });
    assert.equal(rmdirFile.ok, false);
    assert.equal(rmdirFile.reason, 'not_directory');

    // /files rmdir valid folder -> Confirm -> deleted
    await controller4.handleMessage({
      message_id: 25,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 70,
      text: '/files rmdir quick',
    });
    const rmQuickCard = tg4.sentMessages[tg4.sentMessages.length - 1];
    await controller4.handleCallbackQuery({
      id: 'cq-rm-quick-ok',
      data: findButton(rmQuickCard.replyMarkup, '🗑 Confirm Delete').callback_data,
      from: baseUser,
      message: { message_id: rmQuickCard.message_id, chat: baseChat, message_thread_id: 70 },
    });
    assert.equal(fs.existsSync(path.join(rootA, 'quick')), false);
    assert.match(tg4.editedMessages[tg4.editedMessages.length - 1].html, /Deleted folder/);

    // 8. Kill-switch hides buttons and rejects /files mkdir & rmdir
    const disabledCtrl = createAcpTelegramController({
      config: { ...baseConfig, files: { ...baseConfig.files, allowFolderOps: false } },
      tgClient: tg4,
      acpClient: acp4,
    });
    await disabledCtrl.handleMessage({ message_id: 30, chat: baseChat, from: baseUser, message_thread_id: 80, text: '/files' });
    const disNav = tg4.sentMessages[tg4.sentMessages.length - 1];
    assert.equal(findButton(disNav.replyMarkup, '➕ New folder'), undefined);
    assert.equal(findButton(disNav.replyMarkup, '🗑 Delete folder'), undefined);
    const disMk = await disabledCtrl.handleMessage({
      message_id: 31,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 80,
      text: '/files mkdir nope',
    });
    assert.equal(disMk.reason, 'folder_ops_disabled');
    const disRm = await disabledCtrl.handleMessage({
      message_id: 32,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 80,
      text: '/files rmdir mkdir',
    });
    assert.equal(disRm.reason, 'folder_ops_disabled');

    // Pure /files controllers made ZERO ACP/LLM calls
    assert.equal(acp.calls.length, 0, 'Controller 1 made zero ACP/LLM calls');
    assert.equal(acp3.calls.length, 0, 'Controller 3 made zero ACP/LLM calls');
    assert.equal(acp4.calls.length, 0, 'Controller 4 made zero ACP/LLM calls');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REQ-ACP-022 (v2.30.0): raw-only lossless /files downloads and compressed photo upload guard (confirm/reject/allow, ZERO LLM)', async () => {
  const tmpDir = makeTempDir('tgsync-files-raw-');
  try {
    const missingEnv = path.join(tmpDir, 'missing.env');
    const missingLocal = path.join(tmpDir, 'missing.json');

    // 1. Config parsing: confirm default, reject, allow, invalid fallback
    assert.equal(
      loadConfig({ envFile: missingEnv, localConfigFile: missingLocal, env: {} }).files.compressedPhotoUpload,
      'confirm'
    );
    assert.equal(
      loadConfig({
        envFile: missingEnv,
        localConfigFile: missingLocal,
        env: { TGSYNC_FILES_COMPRESSED_PHOTO_UPLOAD: 'reject' },
      }).files.compressedPhotoUpload,
      'reject'
    );
    assert.equal(
      loadConfig({
        envFile: missingEnv,
        localConfigFile: missingLocal,
        env: { TGSYNC_FILES_COMPRESSED_PHOTO_UPLOAD: 'ALLOW' },
      }).files.compressedPhotoUpload,
      'allow'
    );
    assert.equal(
      loadConfig({
        envFile: missingEnv,
        localConfigFile: missingLocal,
        env: { TGSYNC_FILES_COMPRESSED_PHOTO_UPLOAD: 'bogus' },
      }).files.compressedPhotoUpload,
      'confirm'
    );
    assert.equal(normalizeCompressedPhotoUploadPolicy('reject'), 'reject');
    assert.equal(normalizeCompressedPhotoUploadPolicy('invalid'), 'confirm');

    const rootA = path.join(tmpDir, 'assets');
    const stateConfirm = path.join(tmpDir, 'state-confirm');
    const stateReject = path.join(tmpDir, 'state-reject');
    const stateAllow = path.join(tmpDir, 'state-allow');
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(stateConfirm, { recursive: true });
    fs.mkdirSync(stateReject, { recursive: true });
    fs.mkdirSync(stateAllow, { recursive: true });

    const spriteBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
    fs.writeFileSync(path.join(rootA, 'sprite.png'), spriteBytes);

    const payloads = new Map([
      ['raw-png-doc', spriteBytes],
      ['comp-photo-1', Buffer.from('JPEG_COMPRESSED_1')],
      ['comp-photo-2', Buffer.from('JPEG_COMPRESSED_2')],
      ['comp-photo-allow', Buffer.from('JPEG_ALLOWED')],
    ]);

    const baseChat = { id: -100991, type: 'supergroup' };
    const baseUser = { id: 42, is_bot: false };

    // 2. Default 'confirm' mode: raw download uses octet-stream + disableContentTypeDetection,
    //    raw document PNG saves immediately, compressed msg.photo prompts Discard / Save anyway
    const tgConfirm = makeFakeTgClient({ filePayloads: payloads });
    const acpConfirm = new ZeroLlmSpyAcpClient();
    const ctrlConfirm = createAcpTelegramController({
      config: {
        rootDir: tmpDir,
        stateDir: stateConfirm,
        chatId: String(baseChat.id),
        allowedUserIds: [String(baseUser.id)],
        files: {
          enabled: true,
          allowedRoots: [rootA],
          compressedPhotoUpload: 'confirm',
        },
        sensitiveFilePatterns: [],
      },
      tgClient: tgConfirm,
      acpClient: acpConfirm,
    });

    await ctrlConfirm.handleMessage({
      message_id: 1,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 10,
      text: '/files',
    });
    const navMsg = tgConfirm.sentMessages[tgConfirm.sentMessages.length - 1];

    // Download sprite.png -> raw octet-stream + disableContentTypeDetection: true, filename preserved
    const spriteBtn = findButton(navMsg.replyMarkup, 'sprite.png');
    assert.ok(spriteBtn);
    await ctrlConfirm.handleCallbackQuery({
      id: 'cq-dl-png',
      data: spriteBtn.callback_data,
      from: baseUser,
      message: { message_id: navMsg.message_id, chat: baseChat, message_thread_id: 10 },
    });
    assert.equal(tgConfirm.sentDocuments.length, 1);
    assert.equal(tgConfirm.sentDocuments[0].fileName, 'sprite.png');
    assert.equal(tgConfirm.sentDocuments[0].mimeType, 'application/octet-stream');
    assert.equal(tgConfirm.sentDocuments[0].disableContentTypeDetection, true);

    // Arm upload mode -> banner warns to use 📎 → File
    const uploadBtn = findButton(navMsg.replyMarkup, '📤 Upload here');
    await ctrlConfirm.handleCallbackQuery({
      id: 'cq-arm-raw',
      data: uploadBtn.callback_data,
      from: baseUser,
      message: { message_id: navMsg.message_id, chat: baseChat, message_thread_id: 10 },
    });
    const armedEdit = tgConfirm.editedMessages[tgConfirm.editedMessages.length - 1];
    assert.match(armedEdit.html, /Upload Mode Active/);
    assert.match(armedEdit.html, /📎 → File/);

    // Raw PNG document upload saves bit-for-bit immediately with zero warning
    const rawUploadRes = await ctrlConfirm.handleMessage({
      message_id: 2,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 10,
      document: {
        file_id: 'raw-png-doc',
        file_name: 'uploaded_raw.png',
        mime_type: 'image/png',
        file_size: spriteBytes.length,
      },
    });
    assert.equal(rawUploadRes.status, 'saved');
    assert.deepEqual(fs.readFileSync(path.join(rootA, 'uploaded_raw.png')), spriteBytes);

    // Compressed msg.photo -> triggers confirm card with ac:fs:sv: and ac:fs:ca:
    const comp1 = await ctrlConfirm.handleMessage({
      message_id: 3,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 10,
      photo: [{ file_id: 'comp-photo-1', file_size: 17 }],
    });
    assert.equal(comp1.status, 'compressed_photo_confirm');
    const warnCard1 = tgConfirm.sentMessages[tgConfirm.sentMessages.length - 1];
    const saveBtn1 = findButton(warnCard1.replyMarkup, '💾 Save compressed JPG anyway');
    const discardBtn1 = findButton(warnCard1.replyMarkup, '❌ Discard (resend as File)');
    assert.ok(saveBtn1?.callback_data.startsWith('ac:fs:sv:'));
    assert.ok(discardBtn1?.callback_data.startsWith('ac:fs:ca:'));
    assert.ok(Buffer.byteLength(saveBtn1.callback_data, 'utf8') <= TELEGRAM_MAX_CALLBACK_BYTES);
    assert.ok(Buffer.byteLength(discardBtn1.callback_data, 'utf8') <= TELEGRAM_MAX_CALLBACK_BYTES);

    // Discard removes staged .part file and leaves target dir untouched
    const stagingDir = path.join(stateConfirm, 'file_nav_staging');
    assert.equal(fs.readdirSync(stagingDir).length, 1);
    const discardRes = await ctrlConfirm.handleCallbackQuery({
      id: 'cq-discard-photo',
      data: discardBtn1.callback_data,
      from: baseUser,
      message: { message_id: warnCard1.message_id, chat: baseChat, message_thread_id: 10 },
    });
    assert.equal(discardRes.kind, 'file_nav_upload_compressed');
    assert.equal(discardRes.action, 'discard');
    assert.equal(fs.readdirSync(stagingDir).length, 0);
    assert.equal(fs.readdirSync(rootA).filter((n) => n.endsWith('.jpg')).length, 0);
    assert.match(tgConfirm.editedMessages[tgConfirm.editedMessages.length - 1].html, /Discarded compressed JPG/);

    // Save anyway moves staged file safely and never clobbers an existing file
    const comp2 = await ctrlConfirm.handleMessage({
      message_id: 4,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 10,
      photo: [{ file_id: 'comp-photo-2', file_size: 17 }],
    });
    assert.equal(comp2.status, 'compressed_photo_confirm');
    fs.writeFileSync(path.join(rootA, comp2.fileName), 'EXISTING_FILE_KEEP');
    const warnCard2 = tgConfirm.sentMessages[tgConfirm.sentMessages.length - 1];
    const saveBtn2 = findButton(warnCard2.replyMarkup, '💾 Save compressed JPG anyway');
    const saveRes = await ctrlConfirm.handleCallbackQuery({
      id: 'cq-save-photo',
      data: saveBtn2.callback_data,
      from: baseUser,
      message: { message_id: warnCard2.message_id, chat: baseChat, message_thread_id: 10 },
    });
    assert.equal(saveRes.kind, 'file_nav_upload_compressed');
    assert.equal(saveRes.action, 'save_anyway');
    assert.notEqual(saveRes.fileName, comp2.fileName, 'Must auto-rename instead of clobbering existing file');
    assert.equal(fs.readFileSync(path.join(rootA, comp2.fileName), 'utf8'), 'EXISTING_FILE_KEEP');
    assert.equal(fs.readFileSync(saveRes.destPath, 'utf8'), 'JPEG_COMPRESSED_2');

    // View builders smoke check
    const viewCheck = buildCompressedPhotoWarningView({
      stageId: 'deadbeef',
      fileName: 'photo_1.jpg',
      bytes: 1234,
      displayDir: 'assets',
    });
    assert.match(viewCheck.html, /Compressed Photo Detected/);
    const rejView = buildCompressedPhotoRejectedView({ displayDir: 'assets' });
    assert.match(rejView.html, /📎 → File/);

    // 3. 'reject' mode: rejects msg.photo with zero getFile/downloadFile calls & empty staging dir
    let downloadCalls = 0;
    const tgReject = makeFakeTgClient({ filePayloads: payloads });
    tgReject.getFile = async () => {
      downloadCalls += 1;
      throw new Error('Should not call getFile in reject mode');
    };
    const acpReject = new ZeroLlmSpyAcpClient();
    const ctrlReject = createAcpTelegramController({
      config: {
        rootDir: tmpDir,
        stateDir: stateReject,
        chatId: String(baseChat.id),
        allowedUserIds: [String(baseUser.id)],
        files: {
          enabled: true,
          allowedRoots: [rootA],
          compressedPhotoUpload: 'reject',
        },
        sensitiveFilePatterns: [],
      },
      tgClient: tgReject,
      acpClient: acpReject,
    });
    await ctrlReject.handleMessage({
      message_id: 20,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 11,
      text: '/files',
    });
    const rejNav = tgReject.sentMessages[tgReject.sentMessages.length - 1];
    const rejRes = await ctrlReject.handleMessage({
      message_id: 21,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 11,
      reply_to_message: { message_id: rejNav.message_id },
      photo: [{ file_id: 'comp-photo-1', file_size: 17 }],
    });
    assert.equal(rejRes.ok, false);
    assert.equal(rejRes.reason, 'compressed_photo_rejected');
    assert.equal(downloadCalls, 0);
    assert.equal(fs.existsSync(path.join(stateReject, 'file_nav_staging')), false);

    // 4. 'allow' mode: saves compressed photo directly as photo_*.jpg
    const tgAllow = makeFakeTgClient({ filePayloads: payloads });
    const acpAllow = new ZeroLlmSpyAcpClient();
    const ctrlAllow = createAcpTelegramController({
      config: {
        rootDir: tmpDir,
        stateDir: stateAllow,
        chatId: String(baseChat.id),
        allowedUserIds: [String(baseUser.id)],
        files: {
          enabled: true,
          allowedRoots: [rootA],
          compressedPhotoUpload: 'allow',
        },
        sensitiveFilePatterns: [],
      },
      tgClient: tgAllow,
      acpClient: acpAllow,
    });
    await ctrlAllow.handleMessage({
      message_id: 30,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 12,
      text: '/files',
    });
    const allowNav = tgAllow.sentMessages[tgAllow.sentMessages.length - 1];
    const allowRes = await ctrlAllow.handleMessage({
      message_id: 31,
      chat: baseChat,
      from: baseUser,
      message_thread_id: 12,
      reply_to_message: { message_id: allowNav.message_id },
      photo: [{ file_id: 'comp-photo-allow', file_size: 12 }],
    });
    assert.equal(allowRes.status, 'saved');
    assert.match(allowRes.fileName, /^photo_.*_31\.jpg$/);
    assert.equal(fs.readFileSync(allowRes.destPath, 'utf8'), 'JPEG_ALLOWED');

    assert.equal(acpConfirm.calls.length, 0);
    assert.equal(acpReject.calls.length, 0);
    assert.equal(acpAllow.calls.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
