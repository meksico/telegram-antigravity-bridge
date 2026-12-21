import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import {
  buildAcpAudioPromptBlocks,
  buildAcpTranscribeOnlyPromptBlocks,
  buildPreTranscribedVoicePrompt,
  cleanAcpTranscriptOutput,
  cleanTranscriptOutput,
  extensionForAudioMimeType,
  extractTelegramAudio,
  normalizeAudioMimeType,
  parseCommandArgs,
  resolveVoiceExecutionMode,
  selectFastTranscribeModel,
  selectLowestThoughtLevel,
  transcribeWithLocalStt,
  validateTelegramAudio,
} from '../src/voice.mjs';

test('REQ-ACP-011 (#18): extractTelegramAudio & MIME normalization handle voice and audio messages', () => {
  assert.equal(extractTelegramAudio({ text: 'hello' }), null);

  const voice = extractTelegramAudio({
    voice: {
      file_id: 'voice-123',
      mime_type: 'audio/ogg; codecs=opus',
      duration: 14,
      file_size: 42000,
    },
  });
  assert.deepEqual(voice, {
    kind: 'voice',
    fileId: 'voice-123',
    mimeType: 'audio/ogg',
    duration: 14,
    fileSize: 42000,
    fileName: '',
  });

  const audio = extractTelegramAudio({
    audio: {
      file_id: 'audio-456',
      file_name: 'meeting-note.m4a',
      mime_type: 'application/octet-stream',
      duration: 95,
      file_size: 1_500_000,
    },
  });
  assert.equal(audio.kind, 'audio');
  assert.equal(audio.mimeType, 'audio/mp4');
  assert.equal(extensionForAudioMimeType(audio.mimeType, audio.fileName), '.m4a');
  assert.equal(normalizeAudioMimeType('audio/x-wav'), 'audio/wav');
});

test('REQ-ACP-011 (#18): validateTelegramAudio enforces enablement, size, and duration guardrails', () => {
  const sample = { kind: 'voice', fileId: 'f1', mimeType: 'audio/ogg', duration: 30, fileSize: 500_000 };

  assert.equal(validateTelegramAudio(sample, { enabled: true }).ok, true);
  assert.equal(validateTelegramAudio(sample, { enabled: false }).reason, 'voice_disabled');
  assert.equal(validateTelegramAudio(sample, { enabled: true, maxBytes: 100_000 }).reason, 'voice_too_large');
  assert.equal(validateTelegramAudio(sample, { enabled: true, maxDurationSeconds: 15 }).reason, 'voice_too_long');
});

test('REQ-ACP-011 (#18): parseCommandArgs safely tokenizes quoted args without shell execution', () => {
  assert.deepEqual(
    parseCommandArgs(`whisper-cli -m "/path/with spaces/ggml-base.bin" -f '{input}' --no-timestamps`),
    ['whisper-cli', '-m', '/path/with spaces/ggml-base.bin', '-f', '{input}', '--no-timestamps']
  );
  assert.deepEqual(
    parseCommandArgs('python3 my\\ script.py {input}'),
    ['python3', 'my script.py', '{input}']
  );
  assert.throws(() => parseCommandArgs('whisper-cli -m "unterminated'), /unterminated quote/i);
});

test('REQ-ACP-011 (#18): resolveVoiceExecutionMode implements hybrid auto / acp / stt precedence & topic overrides', () => {
  // Default auto without sttCommand -> native ACP audio
  const autoAcp = resolveVoiceExecutionMode({
    voiceConfig: { provider: 'auto', echoTranscript: true, sttCommand: '' },
    agentCapabilities: { promptCapabilities: { audio: true } },
  });
  assert.equal(autoAcp.mode, 'acp');
  assert.equal(autoAcp.echoTranscript, true);

  // Auto with configured sttCommand -> local STT first
  const autoStt = resolveVoiceExecutionMode({
    voiceConfig: { provider: 'auto', echoTranscript: true, sttCommand: 'whisper-cli -f {input}' },
    agentCapabilities: { promptCapabilities: { audio: true } },
  });
  assert.equal(autoStt.mode, 'stt');
  assert.equal(autoStt.reason, 'auto_configured_stt');

  // Topic override switches back to acp and disables transcript echo
  const topicOverride = resolveVoiceExecutionMode({
    voiceConfig: { provider: 'auto', echoTranscript: true, sttCommand: 'whisper-cli -f {input}' },
    topicBinding: { voiceProvider: 'acp', voiceEchoTranscript: false },
    agentCapabilities: { promptCapabilities: { audio: true } },
  });
  assert.equal(topicOverride.mode, 'acp');
  assert.equal(topicOverride.echoTranscript, false);

  // Explicit stt without configured command or detected binary -> unavailable
  const missingStt = resolveVoiceExecutionMode({
    voiceConfig: { provider: 'stt', sttCommand: '' },
    hasDetectedStt: false,
  });
  assert.equal(missingStt.mode, 'unavailable');
  assert.equal(missingStt.reason, 'stt_not_configured');

  // Auto falls back to detected local Whisper if ACP audio is explicitly false
  const fallbackStt = resolveVoiceExecutionMode({
    voiceConfig: { provider: 'auto', sttCommand: '' },
    agentCapabilities: { promptCapabilities: { audio: false } },
    hasDetectedStt: true,
  });
  assert.equal(fallbackStt.mode, 'stt');
  assert.equal(fallbackStt.reason, 'auto_detected_stt');
});

test('REQ-ACP-011 (#18): buildAcpAudioPromptBlocks builds base64 audio block and optional transcript echo instructions', () => {
  const buf = Buffer.from('ogg-audio-bytes');
  const blocksWithEcho = buildAcpAudioPromptBlocks({
    audioBuffer: buf,
    mimeType: 'audio/ogg; codecs=opus',
    caption: 'Check src/voice.mjs',
    duration: 12,
    echoTranscript: true,
    language: 'uk',
  });
  assert.equal(blocksWithEcho.length, 2);
  assert.deepEqual(blocksWithEcho[0], {
    type: 'audio',
    mimeType: 'audio/ogg',
    data: buf.toString('base64'),
  });
  assert.equal(blocksWithEcho[1].type, 'text');
  assert.match(blocksWithEcho[1].text, /verbatim transcript/i);
  assert.match(blocksWithEcho[1].text, /Розшифровка/);
  assert.match(blocksWithEcho[1].text, /Spoken language hint: uk/);
  assert.match(blocksWithEcho[1].text, /Check src\/voice\.mjs/);

  const blocksNoEcho = buildAcpAudioPromptBlocks({
    audioBuffer: buf,
    mimeType: 'audio/ogg',
    echoTranscript: false,
  });
  assert.doesNotMatch(blocksNoEcho[1].text, /verbatim transcript/i);
});

test('REQ-ACP-011 (#18): transcribeWithLocalStt supports stdout, .txt output_dir files, and cleans up temp files on success & error', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-stt-test-'));
  try {
    // 1. Stdout-returning STT command with Whisper timestamps
    let capturedBin = '';
    let capturedArgs = [];
    const res1 = await transcribeWithLocalStt({
      audioBuffer: Buffer.from('fake-ogg'),
      mimeType: 'audio/ogg',
      voiceConfig: {
        sttCommand: 'whisper-cli -m /models/base.bin -f {input} -l {lang}',
        language: 'uk',
        sttTimeoutSeconds: 30,
      },
      tempRoot,
      execFileImpl: async (bin, args) => {
        capturedBin = bin;
        capturedArgs = args;
        assert.ok(fs.existsSync(args[3]), 'temp audio file must exist during STT invocation');
        return { stdout: '[00:00.000 --> 00:03.200] Привіт, запусти тести\n' };
      },
    });
    assert.equal(capturedBin, 'whisper-cli');
    assert.equal(capturedArgs[5], 'uk');
    assert.equal(res1.text, 'Привіт, запусти тести');
    assert.equal(res1.engine, 'whisper-cli');
    assert.equal(fs.readdirSync(tempRoot).length, 0, 'temp audio directory must be cleaned up');

    // 2. Output-dir .txt file fallback (standard OpenAI whisper CLI behavior)
    const res2 = await transcribeWithLocalStt({
      audioBuffer: Buffer.from('fake-ogg'),
      mimeType: 'audio/ogg',
      voiceConfig: {
        sttCommand: 'whisper {input} --output_dir {output_dir}',
      },
      tempRoot,
      execFileImpl: async (_bin, args) => {
        const outDir = args[2];
        fs.writeFileSync(path.join(outDir, 'voice.txt'), 'Run npm test please\n', 'utf8');
        return { stdout: '' };
      },
    });
    assert.equal(res2.text, 'Run npm test please');
    assert.equal(fs.readdirSync(tempRoot).length, 0);

    // 3. Error propagation still cleans up temp directory
    await assert.rejects(
      () =>
        transcribeWithLocalStt({
          audioBuffer: Buffer.from('fake-ogg'),
          voiceConfig: { sttCommand: 'whisper-cli {input}' },
          tempRoot,
          execFileImpl: async () => {
            const err = new Error('exit code 1');
            err.stderr = 'model file not found';
            throw err;
          },
        }),
      /model file not found/
    );
    assert.equal(fs.readdirSync(tempRoot).length, 0, 'temp audio directory must be deleted on STT error');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('REQ-ACP-011 (#18): cleanTranscriptOutput & loadConfig voice env overrides work deterministically', () => {
  assert.equal(
    cleanTranscriptOutput('[00:00.000 --> 00:02.000] First line\n[00:02.000 --> 00:05.500] Second line'),
    'First line\nSecond line'
  );

  const cfg = loadConfig({
    envFile: '/nonexistent/.env',
    localConfigFile: '/nonexistent/config.local.json',
    env: {
      TGSYNC_VOICE_ENABLED: 'true',
      TGSYNC_VOICE_PROVIDER: 'whisper',
      TGSYNC_VOICE_ECHO_TRANSCRIPT: 'false',
      TGSYNC_VOICE_LANGUAGE: 'uk',
      TGSYNC_VOICE_MAX_BYTES: '1048576',
      TGSYNC_VOICE_MAX_DURATION_SECONDS: '180',
      TGSYNC_VOICE_STT_COMMAND: 'whisper-cli -f {input}',
      TGSYNC_VOICE_STT_TIMEOUT_SECONDS: '45',
    },
  });
  assert.equal(cfg.voice.enabled, true);
  assert.equal(cfg.voice.provider, 'stt');
  assert.equal(cfg.voice.echoTranscript, false);
  assert.equal(cfg.voice.language, 'uk');
  assert.equal(cfg.voice.maxBytes, 1048576);
  assert.equal(cfg.voice.maxDurationSeconds, 180);
  assert.equal(cfg.voice.sttCommand, 'whisper-cli -f {input}');
  assert.equal(cfg.voice.sttTimeoutSeconds, 45);
});

test('REQ-ACP-023: selectFastTranscribeModel & selectLowestThoughtLevel pick fastest Gemini + lowest effort', () => {
  const options = [
    {
      id: 'model',
      currentValue: 'claude-sonnet-5-5',
      options: [
        { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
        { value: 'orchestrator-neon', name: 'Orchestrator (Neon)' },
        { value: 'gemini-neon-high', name: 'Gemini Neon (High)' },
        { value: 'gemini-carbon-low', name: 'Gemini Carbon (Low)' },
        { value: 'gemini-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
        { value: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
        { value: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite' },
      ],
    },
    {
      id: 'thought_level',
      currentValue: 'high',
      options: [
        { value: 'xhigh', name: 'XHigh' },
        { value: 'high', name: 'High' },
        { value: 'low', name: 'Low' },
        { value: 'minimal', name: 'Minimal' },
      ],
    },
  ];

  // Auto-select picks flash-lite first
  assert.deepEqual(selectFastTranscribeModel(options), {
    value: 'gemini-2.5-flash-lite',
    name: 'Gemini 2.5 Flash Lite',
  });

  // Without flash/flash-lite, prefers Hydrogen (Low) over Carbon / Neon / Claude / Orchestrator
  const antigravityOnly = [
    {
      id: 'model',
      options: [
        { value: 'claude-sonnet', name: 'Claude Sonnet' },
        { value: 'orchestrator-carbon', name: 'Orchestrator (Carbon)' },
        { value: 'gemini-neon-high', name: 'Gemini Neon (High)' },
        { value: 'gemini-helium-medium', name: 'Gemini Helium (Medium)' },
        { value: 'gemini-hydrogen-high', name: 'Gemini Hydrogen (High)' },
        { value: 'gemini-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
      ],
    },
  ];
  assert.deepEqual(selectFastTranscribeModel(antigravityOnly), {
    value: 'gemini-hydrogen-low',
    name: 'Gemini Hydrogen (Low)',
  });

  // Explicit preferredModel override works by exact value or substring
  assert.deepEqual(selectFastTranscribeModel(options, 'carbon'), {
    value: 'gemini-carbon-low',
    name: 'Gemini Carbon (Low)',
  });

  // Lowest thought level picks minimal before low
  assert.equal(selectLowestThoughtLevel(options), 'minimal');
  assert.equal(
    selectLowestThoughtLevel([{ id: 'thought_level', options: [{ value: 'high' }, { value: 'low' }] }]),
    'low'
  );
});

test('REQ-ACP-023: pre-transcribe prompt builders, cleaner, resolution & config env overrides', () => {
  const buf = Buffer.from('voice-ogg');
  const stage1 = buildAcpTranscribeOnlyPromptBlocks({
    audioBuffer: buf,
    mimeType: 'audio/ogg; codecs=opus',
    duration: 48,
    language: 'ru',
  });
  assert.equal(stage1.length, 2);
  assert.equal(stage1[0].type, 'audio');
  assert.equal(stage1[0].mimeType, 'audio/ogg');
  assert.match(stage1[1].text, /Output ONLY the plain transcript text/);
  assert.match(stage1[1].text, /Spoken language hint: ru/);

  assert.equal(
    cleanAcpTranscriptOutput('```\n🎙️ **Расшифровка:** «Привет, как дела?»\n```'),
    'Привет, как дела?'
  );
  assert.equal(cleanAcpTranscriptOutput('Transcript: "Hello world"'), 'Hello world');
  assert.equal(cleanAcpTranscriptOutput('«Тест» и «второй»'), '«Тест» и «второй»');

  const stage2 = buildPreTranscribedVoicePrompt({
    transcript: 'Проверь git status',
    caption: 'срочно',
    duration: 12,
  });
  assert.match(stage2, /ALREADY been sent to the user/);
  assert.match(stage2, /do NOT repeat/i);
  assert.match(stage2, /Проверь git status/);
  assert.match(stage2, /срочно/);

  const resolvedDefault = resolveVoiceExecutionMode({
    voiceConfig: { provider: 'auto', echoTranscript: true, sttCommand: '' },
    agentCapabilities: { promptCapabilities: { audio: true } },
  });
  assert.equal(resolvedDefault.acpPreTranscribe, true);

  const resolvedOverride = resolveVoiceExecutionMode({
    voiceConfig: { provider: 'auto', echoTranscript: true, acpPreTranscribe: true, sttCommand: '' },
    topicBinding: { voiceAcpPreTranscribe: false },
    agentCapabilities: { promptCapabilities: { audio: true } },
  });
  assert.equal(resolvedOverride.acpPreTranscribe, false);

  const cfg = loadConfig({
    envFile: '/nonexistent/.env',
    localConfigFile: '/nonexistent/config.local.json',
    env: {
      TGSYNC_VOICE_ACP_PRE_TRANSCRIBE: 'false',
      TGSYNC_VOICE_PARALLEL_PRE_TRANSCRIBE: 'false',
      TGSYNC_VOICE_TRANSCRIBE_MODEL: 'gemini-flash-lite',
      TGSYNC_VOICE_TRANSCRIBE_TIMEOUT_SECONDS: '25',
      TGSYNC_ACP_STREAM_ENABLED: 'false',
      TGSYNC_ACP_STREAM_THROTTLE_MS: '850',
      TGSYNC_ACP_STREAM_MIN_CHARS: '40',
    },
  });
  assert.equal(cfg.voice.acpPreTranscribe, false);
  assert.equal(cfg.voice.parallelPreTranscribe, false);
  assert.equal(cfg.voice.transcribeModel, 'gemini-flash-lite');
  assert.equal(cfg.voice.transcribeTimeoutSeconds, 25);
  assert.equal(cfg.acp.streamEnabled, false);
  assert.equal(cfg.acp.streamThrottleMs, 850);
  assert.equal(cfg.acp.streamMinChars, 40);

  const parallelBlocks = buildAcpAudioPromptBlocks({
    audioBuffer: Buffer.from('ogg-bytes'),
    mimeType: 'audio/ogg',
    duration: 15,
    echoTranscript: false,
    separateTranscriptSent: true,
    language: 'uk',
  });
  assert.equal(parallelBlocks.length, 2);
  assert.equal(parallelBlocks[0].type, 'audio');
  assert.match(parallelBlocks[1].text, /do NOT repeat a "🎙️ Transcript:" header/);
  assert.match(parallelBlocks[1].text, /read-only confirm-first voice safety/);
});
