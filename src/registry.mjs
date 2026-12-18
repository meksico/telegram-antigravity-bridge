import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SRC_DIR, '..');
const STATE_DIR = path.join(ROOT_DIR, '.state');

export const DEFAULT_REGISTRY_DIR = path.join(os.homedir(), '.gemini', 'config', 'registry');
export const DEFAULT_MACHINE_LOCAL_FILE = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'machine.local.json'
);
export const VALID_REGISTRY_SYNC_MODES = new Set(['manual', 'auto_commit', 'auto_push']);

const REGISTRY_SCHEMA_VERSION = '1.0';
const REGISTRY_FILES = ['transports.json', 'projects.json', 'history.jsonl'];

export function expandHomePath(rawPath) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return '';
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data, mode = 0o644) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  fs.renameSync(tmp, filePath);
}

function appendJsonlLine(filePath, entry) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const line = `${JSON.stringify(entry)}\n`;
  fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o644 });
}

function unlinkSafe(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore ENOENT
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function acquireLockSync(lockFile, maxWaitMs = 2500) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + maxWaitMs;
  const sab = new SharedArrayBuffer(4);
  const ia = new Int32Array(sab);
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      const existing = readJsonSafe(lockFile, null);
      const stale =
        !existing ||
        !isProcessAlive(existing.pid) ||
        Date.now() - (existing.acquiredAt ?? 0) > 30_000;
      if (stale) {
        unlinkSafe(lockFile);
        continue;
      }
      Atomics.wait(ia, 0, 0, 25);
    }
  }
  return false;
}

function releaseLockSync(lockFile) {
  const existing = readJsonSafe(lockFile, null);
  if (existing?.pid === process.pid) {
    unlinkSafe(lockFile);
  }
}

function resolveCanonicalDir(dirPath) {
  if (!dirPath) return '';
  const expanded = expandHomePath(dirPath);
  try {
    if (!fs.statSync(expanded).isDirectory()) return '';
    return fs.realpathSync(expanded);
  } catch {
    return '';
  }
}

function resolveRealTargetPath(rawPath) {
  const expanded = expandHomePath(rawPath);
  if (!expanded) return '';
  try {
    return fs.realpathSync(expanded);
  } catch {
    return expanded;
  }
}

export function slugifyProjectId(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'project';
}

/**
 * Extracts `owner/repo` slug from `<workspacePath>/.git/config` without spawning git.
 * Handles HTTPS, SSH (`git@host:owner/repo.git`), and `ssh://` URLs.
 */
export function parseGitRemoteSlug(workspacePath) {
  const realDir = resolveCanonicalDir(workspacePath);
  if (!realDir) return null;
  let gitConfigPath = path.join(realDir, '.git', 'config');
  try {
    const dotGit = path.join(realDir, '.git');
    if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
      const pointer = fs.readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/im.exec(pointer);
      if (match) {
        const gitDir = path.resolve(realDir, match[1].trim());
        gitConfigPath = path.join(gitDir, 'config');
        // Worktrees store remote config in commondir
        const commonDirFile = path.join(gitDir, 'commondir');
        if (!fs.existsSync(gitConfigPath) && fs.existsSync(commonDirFile)) {
          const commonDir = path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim());
          gitConfigPath = path.join(commonDir, 'config');
        }
      }
    }
    if (!fs.existsSync(gitConfigPath)) return null;
    const raw = fs.readFileSync(gitConfigPath, 'utf8');
    let inOrigin = false;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('[')) {
        inOrigin = /^\[remote\s+"origin"\]$/i.test(trimmed);
        continue;
      }
      if (!inOrigin) continue;
      const urlMatch = /^url\s*=\s*(.+)$/i.exec(trimmed);
      if (!urlMatch) continue;
      const url = urlMatch[1].trim();
      // Matches github.com/owner/repo(.git) or host:owner/repo(.git)
      const slugMatch = /(?:[:/])([^:/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(url);
      if (slugMatch) {
        return slugMatch[1];
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveRegistryOptions(config = {}) {
  const reg = config?.registry ?? {};
  const enabled = reg.enabled === true;
  const registryDir = expandHomePath(reg.dir || DEFAULT_REGISTRY_DIR);
  const machineLocalFile = expandHomePath(reg.machineLocalFile || DEFAULT_MACHINE_LOCAL_FILE);
  const syncModeRaw = String(reg.syncMode ?? '').trim().toLowerCase();
  const syncMode = VALID_REGISTRY_SYNC_MODES.has(syncModeRaw) ? syncModeRaw : '';
  return {
    enabled,
    registryDir,
    machineLocalFile,
    transportId: String(reg.transportId ?? '').trim(),
    syncMode,
    syncRemote: String(reg.syncRemote ?? '').trim(),
    syncBranch: String(reg.syncBranch ?? '').trim(),
    stateDir: config?.stateDir || STATE_DIR,
    projectsRoot: config?.acp?.projectsRoot || '',
    defaultWorkspace: config?.acp?.defaultWorkspace || '',
  };
}

export function loadMachineLocalConfig(machineLocalFile = DEFAULT_MACHINE_LOCAL_FILE) {
  const raw = readJsonSafe(expandHomePath(machineLocalFile), null);
  if (!raw || typeof raw !== 'object') {
    return {
      exists: false,
      workspace_roots: [],
      project_paths: {},
      registry_sync: null,
    };
  }
  return {
    exists: true,
    workspace_roots: Array.isArray(raw.workspace_roots)
      ? raw.workspace_roots.filter((r) => typeof r === 'string' && r.trim())
      : [],
    project_paths:
      raw.project_paths && typeof raw.project_paths === 'object' ? raw.project_paths : {},
    registry_sync:
      raw.registry_sync && typeof raw.registry_sync === 'object' ? raw.registry_sync : null,
  };
}

export function loadGlobalRegistry(configOrOptions = {}) {
  const opts =
    typeof configOrOptions?.registryDir === 'string'
      ? configOrOptions
      : resolveRegistryOptions(configOrOptions);

  const registryDir = opts.registryDir;
  const resolvedRegistryDir = resolveRealTargetPath(registryDir);
  const transportsFile = path.join(registryDir, 'transports.json');
  const projectsFile = path.join(registryDir, 'projects.json');
  const rolesFile = path.join(registryDir, 'roles.json');
  const historyFile = path.join(registryDir, 'history.jsonl');
  const profilesDir = path.join(path.dirname(registryDir), 'profiles');
  const machineLocal = loadMachineLocalConfig(opts.machineLocalFile);

  const transportsDoc = readJsonSafe(transportsFile, null);
  const projectsDoc = readJsonSafe(projectsFile, null);
  const rolesDoc = readJsonSafe(rolesFile, null);
  const available = Boolean(
    opts.enabled &&
      transportsDoc &&
      typeof transportsDoc === 'object' &&
      projectsDoc &&
      typeof projectsDoc === 'object'
  );

  const defaults = projectsDoc?.defaults && typeof projectsDoc.defaults === 'object'
    ? projectsDoc.defaults
    : {
        workspace_roots: ['~/projects'],
        registry_sync: { mode: 'manual', remote: 'origin', branch: 'main' },
      };

  const defaultSync = defaults.registry_sync && typeof defaults.registry_sync === 'object'
    ? defaults.registry_sync
    : { mode: 'manual', remote: 'origin', branch: 'main' };
  const localSync = machineLocal.registry_sync ?? {};

  const candidateMode = opts.syncMode || localSync.mode || defaultSync.mode || 'manual';
  const mode = VALID_REGISTRY_SYNC_MODES.has(String(candidateMode).toLowerCase())
    ? String(candidateMode).toLowerCase()
    : 'manual';
  const remote = opts.syncRemote || localSync.remote || defaultSync.remote || 'origin';
  const branch = opts.syncBranch || localSync.branch || defaultSync.branch || 'main';

  return {
    available,
    enabled: opts.enabled,
    registryDir,
    resolvedRegistryDir,
    transportsFile,
    projectsFile,
    rolesFile,
    historyFile,
    profilesDir,
    machineLocalFile: opts.machineLocalFile,
    transportsDoc: transportsDoc ?? { schema_version: REGISTRY_SCHEMA_VERSION, transports: {} },
    projectsDoc: projectsDoc ?? {
      schema_version: REGISTRY_SCHEMA_VERSION,
      defaults,
      projects: {},
    },
    rolesDoc: rolesDoc && typeof rolesDoc === 'object' ? rolesDoc : null,
    roles: rolesDoc?.roles && typeof rolesDoc.roles === 'object' ? rolesDoc.roles : {},
    roleSettings:
      rolesDoc?.settings && typeof rolesDoc.settings === 'object' ? rolesDoc.settings : {},
    transports:
      transportsDoc?.transports && typeof transportsDoc.transports === 'object'
        ? transportsDoc.transports
        : {},
    projects:
      projectsDoc?.projects && typeof projectsDoc.projects === 'object'
        ? projectsDoc.projects
        : {},
    defaults,
    machineLocal,
    effectiveSync: { mode, remote, branch },
    options: opts,
  };
}

function collectWorkspaceRoots(registry, config = {}) {
  const rawRoots = [
    ...(registry?.machineLocal?.workspace_roots ?? []),
    config?.acp?.projectsRoot || registry?.options?.projectsRoot || '',
    ...(registry?.defaults?.workspace_roots ?? []),
    path.dirname(ROOT_DIR),
  ];
  const unique = [];
  const seen = new Set();
  for (const r of rawRoots) {
    const resolved = resolveCanonicalDir(r);
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      unique.push(resolved);
    }
  }
  return unique;
}

function listImmediateChildDirs(rootDir) {
  const dirs = [];
  try {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const full = path.join(rootDir, entry.name);
      const real = resolveCanonicalDir(full);
      if (real) {
        dirs.push({ name: entry.name, path: real });
      }
    }
  } catch {
    // Ignore unreadable root
  }
  return dirs;
}

/**
 * Resolves a canonical `project_id` to a local filesystem path on this machine
 * without relying on OS paths inside `projects.json`.
 */
export function resolveProjectLocalPath(projectId, project, registry, config = {}) {
  if (!projectId) return null;

  // 1. Explicit machine.local.json override (exact, then case-insensitive)
  const localPaths = registry?.machineLocal?.project_paths ?? {};
  if (Object.prototype.hasOwnProperty.call(localPaths, projectId)) {
    const exact = resolveCanonicalDir(localPaths[projectId]);
    if (exact) return exact;
  }
  const pidLower = String(projectId).toLowerCase();
  for (const [k, v] of Object.entries(localPaths)) {
    if (k.toLowerCase() === pidLower) {
      const ci = resolveCanonicalDir(v);
      if (ci) return ci;
    }
  }

  const roots = collectWorkspaceRoots(registry, config);
  const childDirs = [];
  const seenPaths = new Set();
  for (const root of roots) {
    for (const child of listImmediateChildDirs(root)) {
      if (!seenPaths.has(child.path)) {
        seenPaths.add(child.path);
        childDirs.push(child);
      }
    }
  }

  // 2. Match by git remote `repo_slug` (owner/repo)
  const targetSlug = typeof project?.repo_slug === 'string' && project.repo_slug.trim()
    ? project.repo_slug.trim().toLowerCase()
    : '';
  if (targetSlug) {
    for (const child of childDirs) {
      const slug = parseGitRemoteSlug(child.path);
      if (slug && slug.toLowerCase() === targetSlug) {
        return child.path;
      }
    }
  }

  // 3. Match by folder_hints, project.name, or projectId (exact then case-insensitive)
  const hints = [
    ...(Array.isArray(project?.folder_hints) ? project.folder_hints : []),
    ...(project?.name ? [project.name] : []),
    projectId,
  ]
    .map((h) => String(h ?? '').trim())
    .filter(Boolean);

  for (const hint of hints) {
    const exact = childDirs.find((c) => c.name === hint);
    if (exact) return exact.path;
  }
  for (const hint of hints) {
    const lower = hint.toLowerCase();
    const ci = childDirs.find((c) => c.name.toLowerCase() === lower);
    if (ci) return ci.path;
  }

  return null;
}

/**
 * Maps a local workspace directory back to a canonical `project_id` in `projects.json`
 * (or derives a portable slug without storing any OS path).
 */
export function resolveProjectIdForWorkspace(workspacePath, registry) {
  const realDir = resolveCanonicalDir(workspacePath) || resolveRealTargetPath(workspacePath);
  const baseName = path.basename(realDir || String(workspacePath ?? '')) || 'project';
  const projects = registry?.projects ?? {};

  // 1. Reverse lookup in machine.local.json project_paths
  if (realDir) {
    for (const [pid, rawLocal] of Object.entries(registry?.machineLocal?.project_paths ?? {})) {
      const candidate = resolveCanonicalDir(rawLocal);
      if (candidate && candidate === realDir && projects[pid]) {
        return {
          projectId: pid,
          project: projects[pid],
          repoSlug: projects[pid].repo_slug ?? parseGitRemoteSlug(realDir),
          baseName,
          existed: true,
        };
      }
    }
  }

  // 2. Match by git remote repo_slug
  const repoSlug = realDir ? parseGitRemoteSlug(realDir) : null;
  if (repoSlug) {
    const slugLower = repoSlug.toLowerCase();
    for (const [pid, proj] of Object.entries(projects)) {
      if (typeof proj?.repo_slug === 'string' && proj.repo_slug.toLowerCase() === slugLower) {
        return { projectId: pid, project: proj, repoSlug, baseName, existed: true };
      }
    }
  }

  // 3. Match by folder_hints / name / projectId (exact then case-insensitive)
  const baseLower = baseName.toLowerCase();
  for (const [pid, proj] of Object.entries(projects)) {
    const hints = Array.isArray(proj?.folder_hints) ? proj.folder_hints : [];
    if (hints.includes(baseName) || proj?.name === baseName || pid === baseName) {
      return {
        projectId: pid,
        project: proj,
        repoSlug: proj?.repo_slug ?? repoSlug,
        baseName,
        existed: true,
      };
    }
  }
  for (const [pid, proj] of Object.entries(projects)) {
    const hints = Array.isArray(proj?.folder_hints) ? proj.folder_hints : [];
    if (
      hints.some((h) => String(h).toLowerCase() === baseLower) ||
      String(proj?.name ?? '').toLowerCase() === baseLower ||
      pid.toLowerCase() === baseLower
    ) {
      return {
        projectId: pid,
        project: proj,
        repoSlug: proj?.repo_slug ?? repoSlug,
        baseName,
        existed: true,
      };
    }
  }

  // 4. Derive new canonical slug (portable, never an OS path)
  return {
    projectId: slugifyProjectId(baseName),
    project: null,
    repoSlug,
    baseName,
    existed: false,
  };
}

function matchTelegramTransport(transports, chatId, preferredTransportId = '') {
  const chatKey = String(chatId ?? '').trim();
  if (preferredTransportId && transports[preferredTransportId]) {
    const t = transports[preferredTransportId];
    if (t?.provider === 'telegram' && String(t?.scope?.chat_id ?? '') === chatKey) {
      return preferredTransportId;
    }
  }
  for (const [tid, t] of Object.entries(transports)) {
    if (t?.provider === 'telegram' && String(t?.scope?.chat_id ?? '') === chatKey) {
      return tid;
    }
  }
  return null;
}

function getTelegramChannelThreadId(channel) {
  const raw = channel?.target?.thread_id;
  if (raw == null) return null;
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Finds the project bound to a Telegram `(chatId, messageThreadId)` in the global registry.
 * Returns active binding with resolved local `workspacePath`, or archived metadata if superseded.
 */
export function findTelegramTopicInRegistry({ chatId, messageThreadId }, config = {}) {
  if (chatId == null || messageThreadId == null) return null;
  const registry = loadGlobalRegistry(config);
  if (!registry.available) return null;

  const chatKey = String(chatId);
  const threadNum = Number(messageThreadId);
  let archivedMatch = null;

  for (const [projectId, project] of Object.entries(registry.projects)) {
    const channels = Array.isArray(project?.channels) ? project.channels : [];
    for (const ch of channels) {
      if (ch?.provider !== 'telegram') continue;
      const transport = registry.transports[ch.transport];
      if (!transport || transport.provider !== 'telegram') continue;
      if (String(transport?.scope?.chat_id ?? '') !== chatKey) continue;
      const chThreadId = getTelegramChannelThreadId(ch);
      if (chThreadId !== threadNum) continue;

      if (ch.status === 'active') {
        const workspacePath = resolveProjectLocalPath(projectId, project, registry, config);
        return {
          active: true,
          archived: false,
          projectId,
          projectName: project.name || projectId,
          repoSlug: project.repo_slug ?? null,
          defaultRole:
            typeof project.default_role === 'string' && project.default_role.trim()
              ? project.default_role.trim()
              : typeof registry.defaults?.default_role === 'string' &&
                  registry.defaults.default_role.trim()
                ? registry.defaults.default_role.trim()
                : '',
          workspacePath: workspacePath || '',
          bindingId: ch.binding_id || `${ch.transport}:${threadNum}`,
          transportId: ch.transport,
          chatId: chatKey,
          messageThreadId: threadNum,
          agent: project.agent ?? {},
          channel: ch,
        };
      }

      if (ch.status === 'archived' && !archivedMatch) {
        const activeReplacement = channels.find(
          (other) =>
            other?.status === 'active' &&
            other?.provider === 'telegram' &&
            other?.transport === ch.transport
        );
        archivedMatch = {
          active: false,
          archived: true,
          projectId,
          projectName: project.name || projectId,
          bindingId: ch.binding_id || `${ch.transport}:${threadNum}`,
          transportId: ch.transport,
          chatId: chatKey,
          messageThreadId: threadNum,
          supersededBy: ch.superseded_by || activeReplacement?.binding_id || '',
          activeThreadId: activeReplacement ? getTelegramChannelThreadId(activeReplacement) : null,
        };
      }
    }
  }

  return archivedMatch;
}

/**
 * Finds the active Telegram thread target for a local workspace inside `chatId`.
 */
export function findTelegramTargetForWorkspace({ chatId, workspacePath, projectName }, config = {}) {
  const registry = loadGlobalRegistry(config);
  if (!registry.available || !chatId) return null;

  const chatKey = String(chatId);
  const resolved = resolveProjectIdForWorkspace(workspacePath || projectName || '', registry);
  if (!resolved.existed || !resolved.project) return null;

  const channels = Array.isArray(resolved.project.channels) ? resolved.project.channels : [];
  for (const ch of channels) {
    if (ch?.provider !== 'telegram' || ch?.status !== 'active') continue;
    const transport = registry.transports[ch.transport];
    if (!transport || transport.provider !== 'telegram') continue;
    if (String(transport?.scope?.chat_id ?? '') !== chatKey) continue;
    const threadId = getTelegramChannelThreadId(ch);
    if (threadId == null) continue;
    return {
      chatId: chatKey,
      messageThreadId: threadId,
      projectId: resolved.projectId,
      projectName: resolved.project.name || resolved.projectId,
      bindingId: ch.binding_id || `${ch.transport}:${threadId}`,
      transportId: ch.transport,
      iconColor: ch.meta?.icon_color ?? null,
    };
  }
  return null;
}

export function listTelegramRegistryTopics(config = {}) {
  const registry = loadGlobalRegistry(config);
  if (!registry.available) return [];
  const results = [];
  for (const [projectId, project] of Object.entries(registry.projects)) {
    const channels = Array.isArray(project?.channels) ? project.channels : [];
    for (const ch of channels) {
      if (ch?.provider !== 'telegram' || ch?.status !== 'active') continue;
      const transport = registry.transports[ch.transport];
      if (!transport || transport.provider !== 'telegram') continue;
      const threadId = getTelegramChannelThreadId(ch);
      if (threadId == null) continue;
      results.push({
        projectId,
        projectName: project.name || projectId,
        repoSlug: project.repo_slug ?? null,
        workspacePath: resolveProjectLocalPath(projectId, project, registry, config) || '',
        transportId: ch.transport,
        bindingId: ch.binding_id || `${ch.transport}:${threadId}`,
        chatId: String(transport?.scope?.chat_id ?? ''),
        messageThreadId: threadId,
        roles: Array.isArray(ch.roles) ? ch.roles : ['interactive'],
        boundAt: ch.bound_at || '',
      });
    }
  }
  return results.sort((a, b) => a.projectId.localeCompare(b.projectId));
}

export function discoverRegistryWorkspaces(config = {}) {
  const registry = loadGlobalRegistry(config);
  if (!registry.available && !registry.machineLocal.exists) return [];

  const byPath = new Map();
  const add = (dirPath, meta = {}) => {
    const real = resolveCanonicalDir(dirPath);
    if (!real) return;
    const existing = byPath.get(real);
    if (existing) {
      if (meta.projectId && !existing.projectId) existing.projectId = meta.projectId;
      if (meta.aliases?.length) {
        existing.aliases = Array.from(new Set([...(existing.aliases ?? []), ...meta.aliases]));
      }
      return;
    }
    byPath.set(real, {
      name: meta.name || path.basename(real) || real,
      path: real,
      projectId: meta.projectId || '',
      aliases: meta.aliases ?? [],
    });
  };

  for (const [pid, rawPath] of Object.entries(registry.machineLocal.project_paths)) {
    const proj = registry.projects[pid];
    add(rawPath, {
      name: proj?.name || path.basename(expandHomePath(rawPath)),
      projectId: pid,
      aliases: Array.isArray(proj?.aliases) ? proj.aliases : [],
    });
  }

  for (const root of registry.machineLocal.workspace_roots) {
    const realRoot = resolveCanonicalDir(root);
    if (!realRoot) continue;
    for (const child of listImmediateChildDirs(realRoot)) {
      add(child.path, { name: child.name });
    }
  }

  for (const [pid, proj] of Object.entries(registry.projects)) {
    const localPath = resolveProjectLocalPath(pid, proj, registry, config);
    if (localPath) {
      add(localPath, {
        name: proj.name || path.basename(localPath),
        projectId: pid,
        aliases: Array.isArray(proj.aliases) ? proj.aliases : [],
      });
    }
  }

  return Array.from(byPath.values());
}

export function findRegistryWorkspaceByAlias(input, config = {}) {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) return null;
  const registry = loadGlobalRegistry(config);
  if (!registry.available) return null;

  const lower = trimmed.toLowerCase();
  for (const [pid, proj] of Object.entries(registry.projects)) {
    const aliases = Array.isArray(proj?.aliases) ? proj.aliases : [];
    const hints = Array.isArray(proj?.folder_hints) ? proj.folder_hints : [];
    const matches =
      pid.toLowerCase() === lower ||
      String(proj?.name ?? '').toLowerCase() === lower ||
      aliases.some((a) => String(a).toLowerCase() === lower) ||
      hints.some((h) => String(h).toLowerCase() === lower);
    if (!matches) continue;
    const localPath = resolveProjectLocalPath(pid, proj, registry, config);
    if (localPath) {
      return {
        name: proj?.name || path.basename(localPath),
        path: localPath,
        projectId: pid,
      };
    }
  }
  return null;
}

function findGitRepoRoot(dirPath) {
  const realDir = resolveCanonicalDir(dirPath);
  if (!realDir) return '';
  try {
    return execFileSync('git', ['-C', realDir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
  } catch {
    return '';
  }
}

/**
 * Opt-in fail-soft git sync for `config/registry/*`.
 * Never stages unrelated files; validates with `scripts/validate_registry.py` if present;
 * never throws or blocks live Telegram routing on git/network failures.
 */
export function syncRegistryToGit(
  registryDir,
  { mode = 'manual', remote = 'origin', branch = 'main', message = 'chore(registry): update binding' } = {}
) {
  const normalizedMode = VALID_REGISTRY_SYNC_MODES.has(mode) ? mode : 'manual';
  if (normalizedMode === 'manual') {
    return { mode: 'manual', committed: false, pushed: false, skipped: true };
  }

  const realRegistryDir = resolveCanonicalDir(registryDir);
  if (!realRegistryDir) {
    return { mode: normalizedMode, committed: false, pushed: false, error: 'Registry directory missing' };
  }

  const repoRoot = findGitRepoRoot(realRegistryDir);
  if (!repoRoot) {
    return { mode: normalizedMode, committed: false, pushed: false, error: 'Registry is not inside a git repository' };
  }

  // Run validator fail-closed before committing if available
  const validatorPath = path.join(repoRoot, 'scripts', 'validate_registry.py');
  if (fs.existsSync(validatorPath)) {
    try {
      execFileSync('python3', [validatorPath, realRegistryDir], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
      });
    } catch (err) {
      const stderr = String(err?.stderr ?? err?.message ?? 'Validation failed').trim();
      console.error(`[tgsync] Registry sync aborted — validator failed: ${stderr}`);
      return { mode: normalizedMode, committed: false, pushed: false, error: `Validation failed: ${stderr}` };
    }
  }

  const relRegistryDir = path.relative(repoRoot, realRegistryDir);
  if (!relRegistryDir || relRegistryDir.startsWith('..')) {
    return { mode: normalizedMode, committed: false, pushed: false, error: 'Registry outside repo root' };
  }

  const filesToStage = REGISTRY_FILES
    .map((f) => path.join(relRegistryDir, f))
    .filter((rel) => fs.existsSync(path.join(repoRoot, rel)));
  if (filesToStage.length === 0) {
    return { mode: normalizedMode, committed: false, pushed: false, skipped: true };
  }

  try {
    execFileSync('git', ['-C', repoRoot, 'add', '--', ...filesToStage], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });

    // Check whether staged registry files actually have a diff
    let hasStagedDiff = false;
    try {
      execFileSync('git', ['-C', repoRoot, 'diff', '--cached', '--quiet', '--', ...filesToStage], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
      });
    } catch {
      hasStagedDiff = true;
    }

    if (!hasStagedDiff) {
      return { mode: normalizedMode, committed: false, pushed: false, skipped: true };
    }

    execFileSync('git', ['-C', repoRoot, 'commit', '--only', '-m', message, '--', ...filesToStage], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });

    if (normalizedMode === 'auto_push') {
      try {
        execFileSync('git', ['-C', repoRoot, 'push', remote, `HEAD:${branch}`], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 15_000,
        });
        return { mode: normalizedMode, committed: true, pushed: true, remote, branch };
      } catch (pushErr) {
        const msg = String(pushErr?.stderr ?? pushErr?.message ?? pushErr).trim();
        console.error(`[tgsync] Registry committed locally, but auto_push to ${remote}/${branch} failed: ${msg}`);
        return { mode: normalizedMode, committed: true, pushed: false, remote, branch, error: msg };
      }
    }

    return { mode: normalizedMode, committed: true, pushed: false };
  } catch (err) {
    const msg = String(err?.stderr ?? err?.message ?? err).trim();
    console.error(`[tgsync] Registry git auto-sync failed: ${msg}`);
    return { mode: normalizedMode, committed: false, pushed: false, error: msg };
  }
}

/**
 * Atomically binds/rebinds a Telegram topic to a canonical project in `config/registry/`.
 * Archives superseded or conflicting active bindings and appends `history.jsonl`.
 */
export function bindTelegramTopicInRegistry(
  {
    chatId,
    messageThreadId,
    workspacePath = '',
    projectId: explicitProjectId = '',
    projectName: explicitProjectName = '',
    iconColor = null,
    source = 'tgsync',
    event = '',
    skipGitSync = false,
  },
  config = {}
) {
  const opts = resolveRegistryOptions(config);
  if (!opts.enabled) {
    return { ok: false, skipped: true, reason: 'disabled' };
  }

  const chatKey = String(chatId ?? '').trim();
  const threadNum = Number.parseInt(String(messageThreadId ?? ''), 10);
  if (!chatKey || !Number.isInteger(threadNum) || threadNum <= 0) {
    return { ok: false, skipped: true, reason: 'invalid_target' };
  }

  const lockFile = path.join(opts.stateDir, 'registry.lock');
  if (!acquireLockSync(lockFile)) {
    return { ok: false, skipped: false, reason: 'lock_timeout' };
  }

  try {
    const registry = loadGlobalRegistry(opts);
    if (!registry.available) {
      return { ok: false, skipped: true, reason: 'unavailable' };
    }

    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const transportsDoc = structuredClone(registry.transportsDoc);
    const projectsDoc = structuredClone(registry.projectsDoc);
    transportsDoc.transports = transportsDoc.transports ?? {};
    projectsDoc.projects = projectsDoc.projects ?? {};

    // Ensure Telegram transport exists for this chatId
    let transportId = matchTelegramTransport(transportsDoc.transports, chatKey, opts.transportId);
    let transportsChanged = false;
    if (!transportId) {
      const baseTid = opts.transportId || `tg-${chatKey.replace(/[^0-9]/g, '').slice(-6) || 'main'}`;
      transportId = transportsDoc.transports[baseTid] ? `${baseTid}-${Date.now()}` : baseTid;
      transportsDoc.transports[transportId] = {
        provider: 'telegram',
        mode: 'forum_topics',
        scope: { chat_id: chatKey },
        enabled: true,
      };
      transportsChanged = true;
    }

    // Resolve canonical projectId (portable, never OS path)
    let resolvedId = explicitProjectId ? slugifyProjectId(explicitProjectId) : '';
    let resolvedRepoSlug = null;
    let folderHint = '';

    if (workspacePath) {
      const mapped = resolveProjectIdForWorkspace(workspacePath, registry);
      if (!resolvedId) resolvedId = mapped.projectId;
      resolvedRepoSlug = mapped.repoSlug;
      folderHint = mapped.baseName;
    } else if (!resolvedId) {
      resolvedId = slugifyProjectId(explicitProjectName || 'project');
    }

    const existingProject = projectsDoc.projects[resolvedId];
    const projectName =
      explicitProjectName ||
      existingProject?.name ||
      folderHint ||
      resolvedId;

    if (!existingProject) {
      projectsDoc.projects[resolvedId] = {
        name: projectName,
        repo_slug: resolvedRepoSlug ?? null,
        folder_hints: folderHint ? [folderHint] : [projectName],
        aliases: [],
        status: 'active',
        agent: {
          language: 'uk',
          default_model: 'inherit',
          autonomy_profile: 'standard',
        },
        channels: [],
      };
    } else {
      if (!Array.isArray(existingProject.channels)) existingProject.channels = [];
      if (resolvedRepoSlug && !existingProject.repo_slug) {
        existingProject.repo_slug = resolvedRepoSlug;
      }
      if (folderHint) {
        const hints = Array.isArray(existingProject.folder_hints) ? existingProject.folder_hints : [];
        if (!hints.includes(folderHint)) {
          existingProject.folder_hints = [...hints, folderHint];
        }
      }
    }

    const targetProject = projectsDoc.projects[resolvedId];
    const bindingId = `${transportId}:${threadNum}`;
    const historyEvents = [];

    // Check if exact same active binding already exists on this project
    const alreadyActive = targetProject.channels.find(
      (ch) =>
        ch?.status === 'active' &&
        ch?.provider === 'telegram' &&
        ch?.transport === transportId &&
        getTelegramChannelThreadId(ch) === threadNum
    );

    // Ensure no OTHER project has an active binding pointing to the same (transport, thread_id)
    let changed = transportsChanged;
    for (const [otherPid, otherProj] of Object.entries(projectsDoc.projects)) {
      if (otherPid === resolvedId) continue;
      if (!Array.isArray(otherProj?.channels)) continue;
      for (const ch of otherProj.channels) {
        if (
          ch?.status === 'active' &&
          ch?.provider === 'telegram' &&
          ch?.transport === transportId &&
          getTelegramChannelThreadId(ch) === threadNum
        ) {
          ch.status = 'archived';
          ch.unbound_at = nowIso;
          ch.superseded_by = `${resolvedId}:${bindingId}`;
          changed = true;
          historyEvents.push({
            ts: nowIso,
            event: 'archived',
            project_id: otherPid,
            binding_id: ch.binding_id || bindingId,
            transport: transportId,
            provider: 'telegram',
            target: { thread_id: threadNum },
            reason: `reassigned_to:${resolvedId}`,
            source,
          });
        }
      }
    }

    if (!alreadyActive) {
      let replacedPrevious = false;
      for (const ch of targetProject.channels) {
        if (
          ch?.status === 'active' &&
          ch?.provider === 'telegram' &&
          ch?.transport === transportId
        ) {
          ch.status = 'archived';
          ch.unbound_at = nowIso;
          ch.superseded_by = bindingId;
          replacedPrevious = true;
          historyEvents.push({
            ts: nowIso,
            event: 'archived',
            project_id: resolvedId,
            binding_id: ch.binding_id || `${transportId}:${getTelegramChannelThreadId(ch)}`,
            transport: transportId,
            provider: 'telegram',
            target: ch.target,
            superseded_by: bindingId,
            source,
          });
        }
      }

      const newChannel = {
        binding_id: bindingId,
        transport: transportId,
        provider: 'telegram',
        target: { thread_id: threadNum },
        roles: ['interactive', 'notifications'],
        status: 'active',
        ...(iconColor != null ? { meta: { icon_color: iconColor } } : {}),
        bound_at: nowIso,
      };
      targetProject.channels.push(newChannel);
      changed = true;

      historyEvents.push({
        ts: nowIso,
        event: event || (replacedPrevious ? 'rebound' : 'bound'),
        project_id: resolvedId,
        binding_id: bindingId,
        transport: transportId,
        provider: 'telegram',
        target: { thread_id: threadNum },
        source,
      });
    }

    if (changed) {
      if (transportsChanged) {
        writeJsonAtomic(registry.transportsFile, transportsDoc);
      }
      writeJsonAtomic(registry.projectsFile, projectsDoc);
      for (const ev of historyEvents) {
        appendJsonlLine(registry.historyFile, ev);
      }
    }

    let sync = { mode: registry.effectiveSync.mode, committed: false, pushed: false, skipped: true };
    if (changed && !skipGitSync) {
      sync = syncRegistryToGit(registry.registryDir, {
        ...registry.effectiveSync,
        message: `chore(registry): bind ${resolvedId} -> ${bindingId}`,
      });
    }

    return {
      ok: true,
      changed,
      projectId: resolvedId,
      projectName: targetProject.name || resolvedId,
      bindingId,
      transportId,
      sync,
    };
  } finally {
    releaseLockSync(lockFile);
  }
}

export function migrateLegacyTopicsToRegistry(legacyTopics = {}, config = {}) {
  const entries = Object.values(legacyTopics ?? {});
  const migrated = [];
  const skipped = [];
  for (const entry of entries) {
    if (!entry?.chatId || entry?.messageThreadId == null) {
      skipped.push(entry);
      continue;
    }
    const res = bindTelegramTopicInRegistry(
      {
        chatId: entry.chatId,
        messageThreadId: entry.messageThreadId,
        workspacePath: entry.projectKey || '',
        projectName: entry.projectName || '',
        iconColor: entry.iconColor ?? null,
        source: 'tgsync-migrate',
        event: 'migrated',
        skipGitSync: true,
      },
      config
    );
    if (res.ok) {
      migrated.push(res);
    } else {
      skipped.push({ entry, reason: res.reason });
    }
  }
  const anyChanged = migrated.some((m) => m.changed);
  let sync = { mode: 'manual', committed: false, pushed: false, skipped: true };
  if (anyChanged) {
    const reg = loadGlobalRegistry(config);
    sync = syncRegistryToGit(reg.registryDir, {
      ...reg.effectiveSync,
      message: `chore(registry): migrate ${migrated.filter((m) => m.changed).length} legacy topic binding(s)`,
    });
  }
  return { migrated, skipped, sync };
}

export function formatRegistrySummary(config = {}) {
  const reg = loadGlobalRegistry(config);
  if (!reg.enabled) return 'disabled';
  if (!reg.available) return `not found (${reg.registryDir})`;
  const projectCount = Object.keys(reg.projects).length;
  const tgBindings = listTelegramRegistryTopics(config).length;
  return `active · ${projectCount} projects / ${tgBindings} tg bindings · sync=${reg.effectiveSync.mode}`;
}

const VALID_ROLE_PROFILE_RE = /^[a-z0-9][a-z0-9_-]*$/i;

function expandProfileHomePath(value) {
  if (typeof value !== 'string') return String(value ?? '');
  if (value === '~' || value.startsWith('~/')) {
    return expandHomePath(value);
  }
  return value;
}

/**
 * Resolves the active session's default role & isolated MCP profile from the global registry
 * (Telegram topic binding -> workspace project match -> roles.json workspace_markers -> default).
 */
export function resolveSessionRole({ chatId = null, messageThreadId = null, cwd = '' } = {}, config = {}) {
  const reg = loadGlobalRegistry(config);
  if (!reg.enabled) {
    return { roleId: '', profileName: '', source: 'disabled' };
  }

  const pickProfile = (roleId, source) => {
    const clean = typeof roleId === 'string' ? roleId.trim() : '';
    if (!clean || !VALID_ROLE_PROFILE_RE.test(clean)) {
      return { roleId: '', profileName: '', source: 'none' };
    }
    const spec = reg.roles?.[clean];
    const profileCandidate =
      typeof spec?.mcp_profile === 'string' && VALID_ROLE_PROFILE_RE.test(spec.mcp_profile.trim())
        ? spec.mcp_profile.trim()
        : clean;
    return { roleId: clean, profileName: profileCandidate, source };
  };

  if (chatId != null && messageThreadId != null && reg.available) {
    const topicHit = findTelegramTopicInRegistry({ chatId, messageThreadId }, config);
    if (topicHit?.active && topicHit.defaultRole) {
      return pickProfile(topicHit.defaultRole, `topic:${topicHit.projectId}`);
    }
  }

  if (cwd && reg.available) {
    const pid = resolveProjectIdForWorkspace(cwd, reg);
    const project = pid ? reg.projects?.[pid] : null;
    if (project && typeof project.default_role === 'string' && project.default_role.trim()) {
      return pickProfile(project.default_role, `project:${pid}`);
    }
  }

  if (cwd && fs.existsSync(cwd) && reg.roles && Object.keys(reg.roles).length > 0) {
    const markerHits = [];
    for (const [roleId, spec] of Object.entries(reg.roles)) {
      const markers = Array.isArray(spec?.triggers?.workspace_markers)
        ? spec.triggers.workspace_markers
        : [];
      const matched = markers.some(
        (m) => typeof m === 'string' && m.trim() && !m.includes('*') && fs.existsSync(path.join(cwd, m))
      );
      if (matched) markerHits.push(roleId);
    }
    if (markerHits.length === 1) {
      return pickProfile(markerHits[0], `workspace_marker:${markerHits[0]}`);
    }
  }

  const fallback =
    (typeof reg.defaults?.default_role === 'string' && reg.defaults.default_role.trim()) ||
    (typeof reg.roleSettings?.default_fallback_role === 'string' &&
      reg.roleSettings.default_fallback_role.trim()) ||
    '';
  if (fallback) {
    return pickProfile(fallback, 'fallback');
  }
  return { roleId: '', profileName: '', source: 'none' };
}

/**
 * Lists all registered roles from `~/.gemini/config/registry/roles.json` (N >= 2, zero hardcoding).
 */
export function listRegisteredRoles(config = {}) {
  const reg = loadGlobalRegistry(config);
  const rolesObj = reg.roles && typeof reg.roles === 'object' ? reg.roles : {};
  const list = [];
  for (const [roleId, spec] of Object.entries(rolesObj)) {
    if (!VALID_ROLE_PROFILE_RE.test(roleId) || !spec || typeof spec !== 'object') continue;
    const mcpProfile =
      typeof spec.mcp_profile === 'string' && VALID_ROLE_PROFILE_RE.test(spec.mcp_profile.trim())
        ? spec.mcp_profile.trim()
        : roleId;
    list.push({
      roleId,
      label: typeof spec.label === 'string' && spec.label.trim() ? spec.label.trim() : roleId,
      summary: typeof spec.summary === 'string' ? spec.summary.trim() : '',
      mcpProfile,
    });
  }
  return list;
}

/**
 * Persists `default_role` for the active topic/workspace project in global `projects.json`
 * (and runs optional fail-soft `registry_sync`). Rejects unknown or unsafe role IDs.
 */
export function setProjectDefaultRole(
  { chatId = null, messageThreadId = null, cwd = '', roleId = '', skipGitSync = false } = {},
  config = {}
) {
  const cleanRole = typeof roleId === 'string' ? roleId.trim() : '';
  if (!cleanRole || !VALID_ROLE_PROFILE_RE.test(cleanRole)) {
    return { ok: false, reason: 'invalid_role_id', roleId: cleanRole };
  }

  const reg = loadGlobalRegistry(config);
  if (!reg.roles || !Object.prototype.hasOwnProperty.call(reg.roles, cleanRole)) {
    return { ok: false, reason: 'unknown_role', roleId: cleanRole };
  }

  if (!reg.available) {
    return {
      ok: true,
      roleId: cleanRole,
      projectId: '',
      persistedToRegistry: false,
      sync: { mode: 'manual', committed: false, pushed: false, skipped: true },
    };
  }

  let projectId = '';
  if (chatId != null && messageThreadId != null) {
    const topicHit = findTelegramTopicInRegistry({ chatId, messageThreadId }, config);
    if (topicHit?.active && topicHit.projectId) {
      projectId = topicHit.projectId;
    }
  }
  if (!projectId && cwd) {
    const mapped = resolveProjectIdForWorkspace(cwd, reg);
    if (mapped && reg.projects?.[mapped]) {
      projectId = mapped;
    }
  }

  if (!projectId || !reg.projectsDoc?.projects?.[projectId]) {
    return {
      ok: true,
      roleId: cleanRole,
      projectId: '',
      persistedToRegistry: false,
      sync: { mode: 'manual', committed: false, pushed: false, skipped: true },
    };
  }

  const projectsDoc = reg.projectsDoc;
  const project = projectsDoc.projects[projectId];
  const prevRole = project.default_role ?? '';
  const changed = prevRole !== cleanRole;
  if (changed) {
    project.default_role = cleanRole;
    writeJsonAtomic(reg.projectsFile, projectsDoc);
  }

  let sync = { mode: reg.effectiveSync.mode, committed: false, pushed: false, skipped: true };
  if (changed && !skipGitSync) {
    sync = syncRegistryToGit(reg.registryDir, {
      ...reg.effectiveSync,
      message: `chore(registry): set default_role=${cleanRole} for ${projectId}`,
    });
  }

  return {
    ok: true,
    changed,
    roleId: cleanRole,
    projectId,
    persistedToRegistry: true,
    sync,
  };
}

/**
 * Loads isolated per-role MCP server definitions from
 * `~/.gemini/config/profiles/<profileName>/mcp_config.json` and converts them
 * to ACP `session/new` / `session/resume` `mcpServers[]` format.
 * Fail-soft: returns `[]` if absent, empty, or invalid; rejects traversal names.
 */
export function loadRoleMcpServers(profileName, config = {}) {
  const clean = typeof profileName === 'string' ? profileName.trim() : '';
  if (!clean || !VALID_ROLE_PROFILE_RE.test(clean)) return [];

  const reg = loadGlobalRegistry(config);
  const profilesDir =
    typeof config?.registry?.profilesDir === 'string' && config.registry.profilesDir.trim()
      ? expandHomePath(config.registry.profilesDir.trim())
      : reg.profilesDir;

  const mcpFile = path.join(profilesDir, clean, 'mcp_config.json');
  const raw = readJsonSafe(mcpFile, null);
  const serversMap = raw?.mcpServers;
  if (!serversMap || typeof serversMap !== 'object' || Array.isArray(serversMap)) {
    return [];
  }

  const result = [];
  for (const [name, spec] of Object.entries(serversMap)) {
    if (!name || !spec || typeof spec !== 'object' || spec.disabled === true) continue;

    if (typeof spec.command === 'string' && spec.command.trim()) {
      const args = Array.isArray(spec.args)
        ? spec.args.map((a) => expandProfileHomePath(String(a)))
        : [];
      const envEntries = [];
      if (spec.env && typeof spec.env === 'object' && !Array.isArray(spec.env)) {
        for (const [k, v] of Object.entries(spec.env)) {
          if (typeof k === 'string' && k.trim()) {
            envEntries.push({ name: k, value: expandProfileHomePath(v) });
          }
        }
      }
      result.push({
        name,
        command: expandProfileHomePath(spec.command.trim()),
        args,
        env: envEntries,
      });
      continue;
    }

    const url =
      (typeof spec.url === 'string' && spec.url.trim()) ||
      (typeof spec.serverUrl === 'string' && spec.serverUrl.trim()) ||
      '';
    if (url) {
      const headers = [];
      if (spec.headers && typeof spec.headers === 'object' && !Array.isArray(spec.headers)) {
        for (const [k, v] of Object.entries(spec.headers)) {
          if (typeof k === 'string' && k.trim()) {
            headers.push({ name: k, value: String(v ?? '') });
          }
        }
      }
      result.push({
        type: 'http',
        name,
        url,
        headers,
      });
    }
  }
  return result;
}

const SESSION_ROLE_OVERRIDES_FILENAME = '.session_role_overrides.json';
const MAX_SESSION_OVERRIDES = 100;
const MAX_CWD_OVERRIDES = 50;

/**
 * Synchronizes topic-level role overrides to `~/.gemini/config/.session_role_overrides.json`
 * (fail-soft, mode 0o600) so Antigravity's `role_gate_router.py` (`SessionStart`) and
 * `role_tool_guard.py` (`PreToolUse`) stay aligned with TgSync's mounted MCP profile even on
 * unbound topics where `default_role` cannot be persisted to `projects.json`.
 */
export function syncSessionRoleOverride(
  { cwd = '', sessionId = '', roleId = '', clearCwd = false, ttlSeconds = 60 } = {},
  config = {}
) {
  try {
    const reg = loadGlobalRegistry(config);
    if (!reg.enabled) return false;

    const configRoot = path.dirname(reg.registryDir);
    const overrideFile = path.join(configRoot, SESSION_ROLE_OVERRIDES_FILENAME);
    const existing = readJsonSafe(overrideFile, {});
    const nowSec = Math.floor(Date.now() / 1000);

    const bySession =
      existing?.by_session && typeof existing.by_session === 'object' && !Array.isArray(existing.by_session)
        ? { ...existing.by_session }
        : {};
    const byCwd =
      existing?.by_cwd && typeof existing.by_cwd === 'object' && !Array.isArray(existing.by_cwd)
        ? { ...existing.by_cwd }
        : {};

    // Prune expired by_cwd hints.
    for (const [k, entry] of Object.entries(byCwd)) {
      const updated = Number(entry?.updated_at ?? 0);
      const ttl = Number(entry?.ttl_seconds ?? 60);
      if (!Number.isFinite(updated) || !Number.isFinite(ttl) || nowSec - updated > ttl) {
        delete byCwd[k];
      }
    }

    const cleanRole =
      typeof roleId === 'string' && VALID_ROLE_PROFILE_RE.test(roleId.trim()) ? roleId.trim() : '';
    const cleanSession = typeof sessionId === 'string' ? sessionId.trim() : '';
    const cwdKey = cwd ? resolveCanonicalDir(cwd) || expandHomePath(cwd) : '';

    if (cwdKey) {
      if (clearCwd || !cleanRole) {
        delete byCwd[cwdKey];
      } else {
        byCwd[cwdKey] = {
          role: cleanRole,
          updated_at: nowSec,
          ttl_seconds: Math.max(5, Number(ttlSeconds) || 60),
        };
      }
    }

    if (cleanSession && cleanRole) {
      bySession[cleanSession] = {
        role: cleanRole,
        updated_at: nowSec,
      };
    }

    const trimMap = (obj, max) => {
      const entries = Object.entries(obj);
      if (entries.length <= max) return obj;
      entries.sort((a, b) => Number(a[1]?.updated_at ?? 0) - Number(b[1]?.updated_at ?? 0));
      return Object.fromEntries(entries.slice(-max));
    };

    writeJsonAtomic(
      overrideFile,
      {
        by_session: trimMap(bySession, MAX_SESSION_OVERRIDES),
        by_cwd: trimMap(byCwd, MAX_CWD_OVERRIDES),
      },
      0o600
    );
    return true;
  } catch {
    return false;
  }
}
