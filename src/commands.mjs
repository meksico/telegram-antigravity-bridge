import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACP_COMMANDS_FILE, STATE_DIR } from './config.mjs';

export const TELEGRAM_MAX_COMMANDS = 100;
export const TELEGRAM_MAX_COMMAND_LENGTH = 32;
export const TELEGRAM_MAX_DESCRIPTION_LENGTH = 120;
export const DEFAULT_SHARED_SKILLS_DIR = path.join(os.homedir(), '.gemini', 'config', 'skills');

const SAFE_ACP_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const TELEGRAM_COMMAND_RE = /^[a-z0-9_]{1,32}$/;
const INBOUND_SLASH_RE = /^\s*\/([a-zA-Z0-9._-]+)(?:@[a-zA-Z0-9_]+)?(?=$|\s)([\s\S]*)$/;

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/**
 * Validates and normalizes an ACP slash command name (without leading `/`).
 */
export function normalizeRawAcpCommandName(rawName) {
  const cleaned = String(rawName ?? '').trim().replace(/^\/+/, '');
  if (!cleaned || !SAFE_ACP_NAME_RE.test(cleaned)) return '';
  return cleaned;
}

/**
 * Converts an ACP command/skill name (which may contain hyphens, dots, or uppercase)
 * into a Telegram Bot API `setMyCommands`-compliant identifier (`^[a-z0-9_]{1,32}$`).
 */
export function sanitizeTelegramCommandName(rawName) {
  const cleaned = String(rawName ?? '').trim().replace(/^\/+/, '').toLowerCase();
  if (!cleaned) return '';
  const normalized = cleaned
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, TELEGRAM_MAX_COMMAND_LENGTH)
    .replace(/_+$/g, '');
  return TELEGRAM_COMMAND_RE.test(normalized) ? normalized : '';
}

/**
 * Normalizes a command description for Telegram's `/` autocomplete menu.
 */
export function sanitizeTelegramCommandDescription(rawDescription, fallbackName = '') {
  const collapsed = String(rawDescription ?? '').replace(/\s+/g, ' ').trim();
  const base = collapsed || (fallbackName ? `Antigravity /${fallbackName}` : 'Antigravity command');
  if (base.length <= TELEGRAM_MAX_DESCRIPTION_LENGTH) return base;
  return `${base.slice(0, TELEGRAM_MAX_DESCRIPTION_LENGTH - 1).trimEnd()}…`;
}

/**
 * Builds a separator-stripped lookup key (`grill-me` -> `grillme`) used solely for
 * unambiguous inbound alias matching without cluttering Telegram's `/` menu.
 */
export function normalizeCompactCommandKey(rawName) {
  const cleaned = String(rawName ?? '').trim().replace(/^\/+/, '').toLowerCase();
  if (!cleaned) return '';
  const stripped = cleaned.replace(/[-_]+/g, '');
  return /^[a-z0-9]+$/.test(stripped) ? stripped : '';
}

/**
 * Normalizes raw ACP `availableCommands` items into a clean, deduplicated array of
 * `{ name, description }` records suitable for persistence and menu generation.
 */
export function normalizeAcpCommandList(rawCommands = []) {
  if (!Array.isArray(rawCommands)) return [];
  const out = [];
  const seenLower = new Set();
  for (const item of rawCommands) {
    const name = normalizeRawAcpCommandName(item?.name ?? item?.command);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    out.push({
      name,
      description: sanitizeTelegramCommandDescription(item?.description, name),
    });
  }
  return out;
}

/**
 * Merges TgSync built-in `BOT_COMMANDS` with dynamic ACP slash commands & skills into a
 * Telegram-compliant command list (`<= 100` items), canonical rewrite maps, and a
 * deterministic SHA-256 fingerprint for change-only `setMyCommands` syncing.
 */
export function buildMergedTelegramCommands({
  builtinCommands = [],
  acpCommands = [],
  maxCommands = TELEGRAM_MAX_COMMANDS,
} = {}) {
  const cap = Math.max(1, Math.min(TELEGRAM_MAX_COMMANDS, Number(maxCommands) || TELEGRAM_MAX_COMMANDS));
  const commands = [];
  const builtinSet = new Set();
  const seenTgCommands = new Set();

  for (const item of Array.isArray(builtinCommands) ? builtinCommands : []) {
    const tgCommand = sanitizeTelegramCommandName(item?.command ?? item?.name);
    if (!tgCommand || seenTgCommands.has(tgCommand)) continue;
    seenTgCommands.add(tgCommand);
    builtinSet.add(tgCommand);
    if (commands.length < cap) {
      commands.push({
        command: tgCommand,
        description: sanitizeTelegramCommandDescription(item?.description, tgCommand),
      });
    }
  }

  const acpEntries = [];
  const tgToAcp = new Map();
  const exactAcp = new Map();
  const compactCandidates = new Map();

  for (const item of normalizeAcpCommandList(acpCommands)) {
    const acpCommand = item.name;
    const tgCommand = sanitizeTelegramCommandName(acpCommand);
    if (!tgCommand || seenTgCommands.has(tgCommand)) continue;

    seenTgCommands.add(tgCommand);
    tgToAcp.set(tgCommand, acpCommand);
    exactAcp.set(acpCommand.toLowerCase(), acpCommand);

    const description = sanitizeTelegramCommandDescription(item.description, acpCommand);
    acpEntries.push({ tgCommand, acpCommand, description });

    if (commands.length < cap) {
      commands.push({ command: tgCommand, description });
    }

    const compactKey = normalizeCompactCommandKey(acpCommand);
    if (compactKey && !builtinSet.has(compactKey)) {
      if (!compactCandidates.has(compactKey)) {
        compactCandidates.set(compactKey, acpCommand);
      } else if (compactCandidates.get(compactKey) !== acpCommand) {
        // Mark ambiguous compact aliases so we never guess between two different commands.
        compactCandidates.set(compactKey, null);
      }
    }
  }

  const compactToAcp = new Map();
  for (const [compactKey, acpCommand] of compactCandidates.entries()) {
    if (!acpCommand) continue;
    if (seenTgCommands.has(compactKey) || exactAcp.has(compactKey)) continue;
    compactToAcp.set(compactKey, acpCommand);
  }

  const fingerprint = crypto
    .createHash('sha256')
    .update(JSON.stringify(commands))
    .digest('hex');

  return {
    commands,
    acpEntries,
    tgToAcp,
    exactAcp,
    compactToAcp,
    fingerprint,
  };
}

/**
 * Rewrites an inbound Telegram slash command (e.g. `/grill_me`, `/grillme`,
 * `/grill_me@MyBot`, `/plan@MyBot`) into its exact canonical ACP command
 * (`/grill-me`, `/plan`) while preserving all trailing arguments verbatim.
 */
export function rewriteInboundSlashCommand(text, registry) {
  const original = String(text ?? '');
  if (!original || !registry) return original;

  const match = original.match(INBOUND_SLASH_RE);
  if (!match) return original;

  const rawToken = match[1];
  const rest = match[2] ?? '';
  const lowerToken = rawToken.toLowerCase();

  const resolved =
    registry.exactAcp?.get(lowerToken) ||
    registry.tgToAcp?.get(lowerToken) ||
    registry.compactToAcp?.get(lowerToken) ||
    '';

  if (!resolved) return original;
  return `/${resolved}${rest}`;
}

export function getCommandsFilePath(stateDir = STATE_DIR) {
  return stateDir === STATE_DIR ? ACP_COMMANDS_FILE : path.join(stateDir, 'acp_commands.json');
}

export function loadCachedAcpCommands(stateDir = STATE_DIR) {
  const filePath = getCommandsFilePath(stateDir);
  const raw = readJsonSafe(filePath, null);
  if (!raw || !Array.isArray(raw.commands)) return [];
  return normalizeAcpCommandList(raw.commands);
}

export function saveCachedAcpCommands(acpCommands = [], stateDir = STATE_DIR) {
  const filePath = getCommandsFilePath(stateDir);
  const normalized = normalizeAcpCommandList(acpCommands);
  writeJsonAtomic(filePath, {
    commands: normalized,
    updatedAt: Date.now(),
  });
  return normalized;
}

function parseSkillFrontmatter(markdown) {
  const match = String(markdown ?? '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const block = match[1];
  const meta = {};
  for (const line of block.split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    let val = kv[2].trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    meta[key] = val;
  }
  return meta;
}

/**
 * Cold-start fallback seed reading ONLY shared global skills (`~/.gemini/config/skills/`).
 * Never inspects role-isolated directories (`roles/<role_id>/skills/`), preserving RULE-ROLE-GATE.
 * Replaced automatically as soon as ACP emits its authoritative `available_commands_update`.
 */
export function discoverSharedSkillCommands(skillsDir = DEFAULT_SHARED_SKILLS_DIR) {
  if (!skillsDir) return [];
  let entries;
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const discovered = [];
  const names = entries
    .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || e.isSymbolicLink()))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  for (const dirName of names) {
    const skillMd = path.join(skillsDir, dirName, 'SKILL.md');
    let content;
    try {
      content = fs.readFileSync(skillMd, 'utf8');
    } catch {
      continue;
    }
    const meta = parseSkillFrontmatter(content);
    const name = normalizeRawAcpCommandName(meta?.name || dirName);
    if (!name) continue;
    discovered.push({
      name,
      description: sanitizeTelegramCommandDescription(meta?.description, name),
    });
  }

  return normalizeAcpCommandList(discovered);
}
