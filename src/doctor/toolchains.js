import { runtimeFindings } from './knowledge.js';
// Doctor submodule: toolchains.js

import os from 'node:os';
import path from 'node:path';
import { IS_WSL } from '../platform.js';
import { nativePathEntry } from '../inventory-cache.js';
import { getWinPathExts, lstatSafe, realpathSafe, statSafe } from '../fs-safe.js';
import { getSandboxProbeGuard } from '../sandbox-probes.js';
import { isExecutableFilePure, isRemoteOrWslUncPathLocal, isWslUncPath } from './helpers.js';
import { splitPathQuoteAware } from './path-split.js';
import { isLinuxUserPrivateGroup } from './posix-path-profiles.js';
import { CORE_TOOLCHAINS } from './constants.js';
import { hasAvailableToolchainInstaller } from '../doctor-fix-toolchain.js';

const ESSENTIAL_TOOLCHAINS = new Set(['node', 'npm', 'git']);
const MAC_CRYPTEX_PATH_RE =
  /^(?:\/private)?\/var\/run\/com\.apple\.security\.cryptexd(?:\/|$)|^\/System\/Cryptexes(?:\/|$)/;
const DEFAULT_OPTIONAL_TOOL_SUBDIRS = Object.freeze([
  Object.freeze(['.dotnet', 'tools']),
]);
const SAFE_TOOL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const REMOTE_TRANSPORTS = new Set(['http', 'sse', 'ws', 'websocket']);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** @type {Readonly<Record<string, readonly string[]>>} */
const TOOLCHAIN_COMMAND_MAP = Object.freeze({
  go: ['go'],
  cargo: ['cargo'],
  rustup: ['cargo'],
  rustc: ['cargo'],
  uv: ['uv'],
  uvx: ['uvx', 'uv'],
  npx: ['npx'],
  node: ['node'],
  npm: ['npm'],
  git: ['git'],
});

/** @type {Readonly<Record<string, string>>} */
const TOOLCHAIN_UTIL_IDS = Object.freeze({
  go: 'util-go',
  cargo: 'util-rustup',
  rustup: 'util-rustup',
  uv: 'util-uv',
  uvx: 'util-uv',
  node: 'util-node',
  npm: 'util-node',
  npx: 'util-node',
  git: 'util-git',
});

function collectCandidateHomes(opts, isWin) {
  const out = [];
  const add = (val) => {
    if (typeof val !== 'string') return;
    const t = val.trim();
    if (!t || t === '/' || /^[A-Za-z]:[\\/]?$/.test(t)) return;
    if (!out.includes(t)) out.push(t);
  };
  const hasExplicitHome = opts.homeDir !== undefined;
  const hasExplicitEnv = opts.env !== undefined;
  if (typeof opts.homeDir === 'string') add(opts.homeDir);
  if (hasExplicitEnv && opts.env && typeof opts.env === 'object') {
    if (isWin) add(opts.env.USERPROFILE);
    add(opts.env.HOME);
  }
  if (!hasExplicitHome && !hasExplicitEnv) {
    if (isWin) add(process.env.USERPROFILE);
    add(process.env.HOME);
    add(os.homedir());
  }
  return out;
}

function normalizeCommandToken(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return '';
  const parts = s.split(/[\\/]/).filter(Boolean);
  const base = parts.length > 0 ? parts[parts.length - 1] : s;
  return base.replace(/\.(?:exe|cmd|bat|ps1|com)$/i, '').toLowerCase();
}

function firstShellToken(str) {
  if (typeof str !== 'string') return '';
  let s = str.trim();
  if (s.startsWith('&')) s = s.slice(1).trim();
  if (!s) return '';
  if (s.startsWith('"') || s.startsWith("'")) {
    const q = s[0];
    const end = s.indexOf(q, 1);
    return end > 1 ? s.slice(1, end) : s.slice(1);
  }
  const spaceIdx = s.search(/\s/);
  return spaceIdx === -1 ? s : s.slice(0, spaceIdx);
}

function extractRunnerToolchains(rawCommand, rawArgs) {
  /** @type {string[]} */
  let tokens = [];
  if (Array.isArray(rawCommand)) {
    tokens = rawCommand.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
    if (Array.isArray(rawArgs)) {
      tokens.push(...rawArgs.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()));
    }
  } else if (typeof rawCommand === 'string' && rawCommand.trim()) {
    const trimmed = rawCommand.trim();
    const argsList = Array.isArray(rawArgs)
      ? rawArgs.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
      : [];
    if (argsList.length > 0) {
      tokens = [trimmed, ...argsList];
    } else if (trimmed.includes(' ') && !/^[A-Za-z]:[\\/]/.test(trimmed) && !trimmed.startsWith('/')) {
      tokens = [firstShellToken(trimmed)];
    } else {
      tokens = [trimmed];
    }
  }
  if (tokens.length === 0) return [];

  let cmd = normalizeCommandToken(tokens[0]);
  const rest = tokens.slice(1);
  if (cmd === 'env') {
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i];
      if (tok === '-u' || tok === '--unset') {
        i++;
        continue;
      }
      if (tok.startsWith('-') || ENV_ASSIGN_RE.test(tok)) continue;
      cmd = normalizeCommandToken(tok);
      break;
    }
  } else if (cmd === 'cmd') {
    const idx = rest.findIndex((t) => /^\/[ck]$/i.test(t));
    if (idx !== -1 && rest[idx + 1]) {
      cmd = normalizeCommandToken(firstShellToken(rest[idx + 1]));
    }
  } else if (cmd === 'pwsh' || cmd === 'powershell') {
    const idx = rest.findIndex((t) => /^-(?:c|command)$/i.test(t));
    if (idx !== -1 && rest[idx + 1]) {
      cmd = normalizeCommandToken(firstShellToken(rest[idx + 1]));
    }
  } else if (cmd === 'sh' || cmd === 'bash' || cmd === 'zsh' || cmd === 'dash') {
    const idx = rest.findIndex((t) => /^-[a-z]*c$/i.test(t));
    if (idx !== -1 && rest[idx + 1]) {
      cmd = normalizeCommandToken(firstShellToken(rest[idx + 1]));
    }
  }

  return Object.hasOwn(TOOLCHAIN_COMMAND_MAP, cmd) ? [...TOOLCHAIN_COMMAND_MAP[cmd]] : [];
}

function sanitizeConsumerLabel(label) {
  return String(label || '')
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/**
 * Inspect installed harnesses, enabled MCP servers, enabled LSPs, and enabled hooks to determine
 * which toolchains are genuinely required on this system.
 *
 * @param {{ harnesses?: any[], ecosystem?: any }} [opts]
 * @returns {Map<string, string[]>}
 */
export function collectRequiredToolchains({ harnesses = [], ecosystem = null } = {}) {
  /** @type {Map<string, Set<string>>} */
  const sets = new Map();
  const addReq = (tool, label) => {
    if (!tool || !label) return;
    const clean = sanitizeConsumerLabel(label);
    if (!clean) return;
    let bucket = sets.get(tool);
    if (!bucket) {
      bucket = new Set();
      sets.set(tool, bucket);
    }
    bucket.add(clean);
  };

  for (const h of harnesses || []) {
    if (!h || typeof h !== 'object' || h.installed !== true) continue;
    const label = `harness: ${h.name || h.id || 'unknown'}`;
    const pm = normalizeCommandToken(h.packageManager);
    if (Object.hasOwn(TOOLCHAIN_COMMAND_MAP, pm)) {
      for (const t of TOOLCHAIN_COMMAND_MAP[pm]) addReq(t, label);
    }
    const src = typeof h.source === 'string' ? h.source.trim().toLowerCase() : '';
    if (/^uv(?:\b|\s|$)/.test(src)) addReq('uv', label);
    else if (/^cargo(?:\b|\s|$)/.test(src) || /^rustup(?:\b|\s|$)/.test(src)) addReq('cargo', label);
    else if (/^go(?:\b|\s|$)/.test(src)) addReq('go', label);
    for (const act of [h.updateAction, h.repairAction]) {
      if (act?.cmd) {
        for (const t of extractRunnerToolchains(act.cmd, act.args)) addReq(t, label);
      }
    }
  }

  const eco = ecosystem && typeof ecosystem === 'object' ? ecosystem : null;
  for (const s of eco?.mcpServers || []) {
    if (!s || typeof s !== 'object') continue;
    if (s.enabled === false || s.disabled === true || s.status === 'disabled') continue;
    const transport = String(s.transport || '').trim().toLowerCase();
    if (REMOTE_TRANSPORTS.has(transport)) continue;
    const label = `MCP: ${s.name || 'unknown'}`;
    for (const t of extractRunnerToolchains(s.command, s.args)) addReq(t, label);
  }

  for (const l of eco?.lsps || []) {
    if (!l || typeof l !== 'object') continue;
    if (l.enabled === false || l.disabled === true || l.status === 'disabled') continue;
    const label = `LSP: ${l.name || l.id || l.command || 'unknown'}`;
    for (const t of extractRunnerToolchains(l.command, l.args)) addReq(t, label);
    const id = String(l.id || '').trim().toLowerCase();
    const cmdBase = normalizeCommandToken(Array.isArray(l.command) ? l.command[0] : l.command);
    if (id === 'lsp-gopls' || cmdBase === 'gopls') addReq('go', label);
    if (id === 'lsp-rust-analyzer' || cmdBase === 'rust-analyzer') addReq('cargo', label);
    const src = String(l.source || '').trim().toLowerCase();
    if (src === 'go') addReq('go', label);
    else if (src === 'cargo' || src === 'rustup') addReq('cargo', label);
    else if (src === 'uv' || src === 'uv tool') addReq('uv', label);
    const isBroken = Boolean(l.broken || l.status === 'broken');
    if (isBroken) {
      for (const act of [l.install, l.installAction]) {
        if (act?.cmd) {
          for (const t of extractRunnerToolchains(act.cmd, act.args)) addReq(t, label);
        }
      }
      if (id === 'lsp-basedpyright' || id === 'lsp-ruff' || cmdBase === 'basedpyright-langserver' || cmdBase === 'ruff') {
        addReq('uv', label);
      } else if (id === 'lsp-taplo' || cmdBase === 'taplo') {
        addReq('cargo', label);
      }
    }
  }

  for (const hk of eco?.hooks || []) {
    if (!hk || typeof hk !== 'object') continue;
    if (hk.enabled === false || hk.disabled === true) continue;
    const label = `hook: ${hk.name || hk.event || 'hook'}`;
    for (const t of extractRunnerToolchains(hk.command, hk.args)) addReq(t, label);
  }

  /** @type {Map<string, string[]>} */
  const out = new Map();
  for (const [tool, consumers] of sets) {
    out.set(tool, [...consumers]);
  }
  return out;
}

/**
 * Returns true if `dirPath` is a well-known installer-seeded user tool directory (such as
 * `~/.dotnet/tools`, added to PATH by the .NET SDK installer before any global tool is installed)
 * that is expected to be absent on disk until a global tool is installed.
 * Normalizes paths before matching so traversal segments cannot spoof an allowlisted directory.
 *
 * @param {unknown} dirPath
 * @param {{ isWin?: boolean, platform?: string, homeDir?: string | null, env?: Record<string, string | undefined> }} [opts]
 * @returns {boolean}
 */
export function isDefaultOptionalToolPath(dirPath, opts = {}) {
  if (typeof dirPath !== 'string') return false;
  const trimmed = dirPath.trim().replace(/^"|"$/g, '').trim();
  if (!trimmed) return false;
  const isWin =
    typeof opts.isWin === 'boolean'
      ? opts.isWin
      : (opts.platform || process.platform) === 'win32';

  if (isWin) {
    const normWin = path.win32.normalize(trimmed.replace(/\//g, '\\')).replace(/\\+$/, '').toLowerCase();
    for (const segments of DEFAULT_OPTIONAL_TOOL_SUBDIRS) {
      const relWin = segments.join('\\').toLowerCase();
      if (
        normWin === `%userprofile%\\${relWin}` ||
        normWin === `%home%\\${relWin}` ||
        normWin === `~\\${relWin}`
      ) {
        return true;
      }
    }
    for (const home of collectCandidateHomes(opts, true)) {
      const cleanHome = home.replace(/\//g, '\\');
      for (const segments of DEFAULT_OPTIONAL_TOOL_SUBDIRS) {
        const expected = path.win32.normalize(path.win32.join(cleanHome, ...segments)).replace(/\\+$/, '').toLowerCase();
        if (normWin === expected) return true;
      }
    }
    return false;
  }

  const normPosix = path.posix.normalize(trimmed).replace(/\/+$/, '');
  for (const segments of DEFAULT_OPTIONAL_TOOL_SUBDIRS) {
    const relPosix = segments.join('/');
    if (
      normPosix === `~/${relPosix}` ||
      normPosix === `$HOME/${relPosix}` ||
      normPosix === `\${HOME}/${relPosix}`
    ) {
      return true;
    }
  }
  if (!trimmed.startsWith('/')) return false;
  for (const home of collectCandidateHomes(opts, false)) {
    if (!home.startsWith('/')) continue;
    for (const segments of DEFAULT_OPTIONAL_TOOL_SUBDIRS) {
      const expected = path.posix.normalize(path.posix.join(home, ...segments)).replace(/\/+$/, '');
      if (normPosix === expected) return true;
    }
  }
  return false;
}

/**
 * Returns true when a `toolchain` Doctor item is an optional language toolchain that is NOT
 * required by any installed harness, enabled MCP server, enabled LSP, or enabled hook.
 *
 * @param {any} item
 * @returns {boolean}
 */
export function isOptionalUnrequiredToolchainItem(item) {
  if (!item || typeof item !== 'object' || item.kind !== 'toolchain') return false;
  const tc = item.toolchain;
  if (!tc || typeof tc !== 'object') return false;
  if (tc.essential === true) return false;
  if (tc.required === true) return false;
  if (Array.isArray(tc.requiredBy) && tc.requiredBy.length > 0) return false;
  return tc.essential === false || tc.required === false;
}

/**
 * Build concise manual-guided next steps for an optional unrequired toolchain finding.
 *
 * @param {any} item
 * @returns {string[]}
 */
export function buildOptionalToolchainGuidance(item) {
  const rawName = String(item?.toolchain?.name || '').trim();
  const safeName = SAFE_TOOL_NAME_RE.test(rawName) ? rawName : 'this toolchain';
  const lower = safeName.toLowerCase();
  const utilId = Object.hasOwn(TOOLCHAIN_UTIL_IDS, lower) ? TOOLCHAIN_UTIL_IDS[lower] : null;
  return [
    `Optional runtime — ${safeName} is not required by any installed harness, MCP server, or LSP.`,
    utilId
      ? `Only install ${safeName} if you plan to use ${safeName}-based tools: run \`hm install ${utilId}\` or open Discover ([i]).`
      : `Only install ${safeName} if you plan to use tools that depend on it (open Discover [i] or install via your package manager).`,
    'Re-run `hm doctor` after installing to verify PATH readiness.',
  ];
}

/**
 * Build a skipped Tier 3 (manual-guided) plan record for an optional unrequired toolchain item.
 *
 * @param {any} item
 */
export function buildOptionalToolchainSkipPlan(item) {
  const toolName = String(item?.toolchain?.name || 'toolchain');
  return {
    kind: 'toolchain',
    key: item?.key || `toolchain:${toolName}`,
    title: item?.title || `Toolchain missing: ${toolName}`,
    fixTier: /** @type {'manual-guided'} */ ('manual-guided'),
    targetPath: null,
    discoverFilter: 'utility',
    discoverQuery: item?.discoverQuery || (toolName === 'uvx' ? 'uv' : toolName),
    installAction: null,
    item,
    ok: true,
    status: 'skipped',
    reason: `Optional toolchain (${toolName}) is not required by any installed harness, MCP server, or LSP`,
    remediationSteps: buildOptionalToolchainGuidance(item),
  };
}

/**
 * Returns true if `dirPath` is a default macOS Cryptex bootstrap PATH entry injected by `path_helper`.
 * Uses `path.posix.normalize` so traversal segments cannot spoof a Cryptex prefix.
 */
export function isMacCryptexPath(dirPath) {
  if (typeof dirPath !== 'string') return false;
  const trimmed = dirPath.trim();
  if (!trimmed || !trimmed.startsWith('/')) return false;
  const normalized = path.posix.normalize(trimmed);
  return MAC_CRYPTEX_PATH_RE.test(normalized);
}

function joinToolDir(base, isWin, ...segs) {
  if (isWin && /^[A-Za-z]:[\\/]/.test(base)) {
    return path.win32.join(base, ...segs);
  }
  if (base.startsWith('/')) {
    return path.posix.join(base, ...segs);
  }
  return path.join(base, ...segs);
}

function isSafeAbsoluteDir(dirPath, isWin) {
  if (typeof dirPath !== 'string') return false;
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed.includes('\0')) return false;
  if (isWslUncPath(trimmed) || isRemoteOrWslUncPathLocal(trimmed)) return false;
  return isWin ? path.win32.isAbsolute(trimmed) || path.posix.isAbsolute(trimmed) : path.posix.isAbsolute(trimmed);
}

function getEnvToolchainOverrideDirs(env, isWin, delimiter) {
  if (!env || typeof env !== 'object') return [];
  const raw = [];
  const add = (val, ...sub) => {
    if (typeof val !== 'string' || !val.trim()) return;
    const base = val.trim();
    if (!isSafeAbsoluteDir(base, isWin)) return;
    raw.push(sub.length > 0 ? joinToolDir(base, isWin, ...sub) : base);
  };
  add(env.CARGO_HOME, 'bin');
  add(env.CARGO_INSTALL_ROOT, 'bin');
  add(env.GOBIN);
  if (typeof env.GOPATH === 'string' && env.GOPATH.trim()) {
    for (const seg of env.GOPATH.split(delimiter).slice(0, 8)) {
      add(seg, 'bin');
    }
  }
  add(env.GOROOT, 'bin');
  add(env.UV_TOOL_BIN_DIR);
  add(env.XDG_BIN_HOME);
  add(env.VOLTA_HOME, 'bin');
  add(env.BUN_INSTALL, 'bin');
  return raw;
}

/**
 * Return standard per-user (and optionally system-wide) toolchain binary directories
 * used to detect toolchains installed on disk off the current shell `PATH`.
 * Respects `HM_SANDBOX_ROOT` confinement and env overrides (`CARGO_HOME`, `GOBIN`, `GOPATH`, etc.).
 *
 * @param {{
 *   isWin?: boolean,
 *   isMac?: boolean,
 *   platform?: string,
 *   homeDir?: string | null,
 *   env?: Record<string, string | undefined>,
 *   includeSystemDirs?: boolean,
 *   delimiter?: string,
 * }} [opts]
 * @returns {string[]}
 */
export function getStandardToolchainBinDirs(opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : platform === 'win32';
  const isMac = typeof opts.isMac === 'boolean' ? opts.isMac : platform === 'darwin';
  const env = opts.env || {};
  const delimiter = opts.delimiter || (isWin ? ';' : ':');
  const home = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const includeSystemDirs = Boolean(opts.includeSystemDirs);

  if (env.HM_SANDBOX_ROOT) {
    const sandbox = getSandboxProbeGuard(env);
    if (!sandbox) return [];
    return getStandardToolchainBinDirs({ ...opts, env: { ...env, HM_SANDBOX_ROOT: '' } }).filter((d) =>
      sandbox.contains(d)
    );
  }

  const dirs = [...getEnvToolchainOverrideDirs(env, isWin, delimiter)];
  if (isWin) {
    if (home) {
      const localAppData = isSafeAbsoluteDir(env.LOCALAPPDATA, true)
        ? String(env.LOCALAPPDATA).trim()
        : joinToolDir(home, true, 'AppData', 'Local');
      const appData = isSafeAbsoluteDir(env.APPDATA, true)
        ? String(env.APPDATA).trim()
        : joinToolDir(home, true, 'AppData', 'Roaming');
      dirs.push(
        joinToolDir(home, true, '.cargo', 'bin'),
        joinToolDir(home, true, '.local', 'bin'),
        joinToolDir(localAppData, true, 'Microsoft', 'WinGet', 'Links'),
        joinToolDir(home, true, 'go', 'bin'),
        joinToolDir(appData, true, 'npm'),
        joinToolDir(localAppData, true, 'Volta', 'bin'),
        joinToolDir(localAppData, true, 'Programs', 'Git', 'cmd'),
        joinToolDir(home, true, 'scoop', 'shims'),
        joinToolDir(home, true, '.bun', 'bin')
      );
    }
    if (includeSystemDirs) {
      const pf = isSafeAbsoluteDir(env.ProgramFiles, true)
        ? String(env.ProgramFiles).trim()
        : 'C:\\Program Files';
      dirs.push(
        joinToolDir(pf, true, 'Go', 'bin'),
        joinToolDir(pf, true, 'nodejs'),
        joinToolDir(pf, true, 'Git', 'cmd'),
        joinToolDir(pf, true, 'Git', 'bin')
      );
      const pf86 = isSafeAbsoluteDir(env['ProgramFiles(x86)'], true)
        ? String(env['ProgramFiles(x86)']).trim()
        : 'C:\\Program Files (x86)';
      dirs.push(joinToolDir(pf86, true, 'Git', 'cmd'));
    }
    return dirs;
  }

  if (home) {
    dirs.push(
      joinToolDir(home, false, '.cargo', 'bin'),
      joinToolDir(home, false, '.local', 'bin'),
      joinToolDir(home, false, 'go', 'bin'),
      joinToolDir(home, false, '.volta', 'bin'),
      joinToolDir(home, false, '.local', 'share', 'mise', 'shims'),
      joinToolDir(home, false, '.asdf', 'shims'),
      joinToolDir(home, false, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
      joinToolDir(home, false, '.nvm', 'current', 'bin'),
      joinToolDir(home, false, '.npm-global', 'bin'),
      joinToolDir(home, false, '.bun', 'bin')
    );
    if (!isMac) dirs.push(joinToolDir(home, false, '.linuxbrew', 'bin'));
  }
  if (includeSystemDirs) {
    dirs.push('/usr/local/go/bin');
    if (isMac) dirs.push('/opt/homebrew/bin');
    else dirs.push('/home/linuxbrew/.linuxbrew/bin');
    dirs.push('/usr/local/bin');
  }
  return dirs;
}

function normalizeDirSeenKey(dir, isWin) {
  let norm;
  try {
    norm = path.resolve(dir);
  } catch {
    norm = dir;
  }
  norm = norm.length > 1 ? norm.replace(/[\\/]+$/, '') : norm;
  return isWin ? norm.toLowerCase() : norm;
}

function collectValidOffPathDirs(rawDirs, { seen, isWin, isWsl, cwd }) {
  const valid = [];
  for (const entry of rawDirs) {
    if (typeof entry !== 'string' || !entry.trim()) continue;
    if (isWslUncPath(entry) || isRemoteOrWslUncPathLocal(entry)) continue;
    const dir = nativePathEntry(entry.trim(), isWsl, cwd);
    if (!dir) continue;
    if (isWslUncPath(dir) || isRemoteOrWslUncPathLocal(dir)) continue;
    const norm = normalizeDirSeenKey(dir, isWin);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const st = statSafe(dir);
    if (st && st.isDirectory()) valid.push(dir);
  }
  return valid;
}

function findToolMatchInDirsPure(cmdName, dirs, isWin, winExts) {
  if (!cmdName || !Array.isArray(dirs) || dirs.length === 0) return null;
  const exts = isWin ? [...winExts, ''] : [''];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, cmdName + ext);
      if (isExecutableFilePure(candidate, isWin)) {
        return { path: candidate, dir };
      }
    }
  }
  return null;
}

function resolveOffPathSearchDirs(opts, { seen, isWin, isMac, isWsl, env, delimiter }) {
  const savedRaw =
    typeof opts.getSavedPathDirs === 'function'
      ? opts.getSavedPathDirs()
      : Array.isArray(opts.savedPathDirs)
        ? opts.savedPathDirs
        : [];
  const savedList = Array.isArray(savedRaw) ? savedRaw : [];

  let standardList = [];
  if (Array.isArray(opts.standardDirs)) {
    standardList = opts.standardDirs;
  } else if (opts.checkStandardDirs !== false) {
    const hasExplicitHome = opts.homeDir !== undefined;
    const isProductionDefault =
      !hasExplicitHome && opts.pathEnv === undefined && opts.env === undefined && !opts.platform;
    const effectiveHome = hasExplicitHome
      ? typeof opts.homeDir === 'string' && opts.homeDir.trim()
        ? opts.homeDir.trim()
        : null
      : isProductionDefault
        ? os.homedir()
        : null;
    const includeSystemDirs =
      typeof opts.includeSystemDirs === 'boolean' ? opts.includeSystemDirs : isProductionDefault;
    // Isolated calls (explicit homeDir/pathEnv/platform without env) must not inherit host
    // process.env toolchain overrides (e.g. ProgramFiles, LOCALAPPDATA, APPDATA, GOROOT, CARGO_HOME).
    const standardEnv =
      opts.env !== undefined || includeSystemDirs
        ? env
        : {
            ...(env.HM_SANDBOX_ROOT ? { HM_SANDBOX_ROOT: env.HM_SANDBOX_ROOT } : {}),
            ...(env.HM_SANDBOX_PROBES ? { HM_SANDBOX_PROBES: env.HM_SANDBOX_PROBES } : {}),
          };
    if (effectiveHome || includeSystemDirs || opts.env !== undefined) {
      standardList = getStandardToolchainBinDirs({
        isWin,
        isMac,
        homeDir: effectiveHome,
        env: standardEnv,
        includeSystemDirs,
        delimiter,
      });
    }
  }
  // Saved User/Machine PATH dirs come first so already-persisted locations win over unpersisted ones.
  return collectValidOffPathDirs([...savedList, ...standardList], { seen, isWin, isWsl, cwd: opts.cwd });
}

const POSIX_SHARED_TMP_ROOT_RE = /^\/(?:private\/)?(?:tmp|var\/tmp|dev\/shm)(?:\/|$)/;

function isDirSafeForAutoAddPath(dirPath, isWin, platform = process.platform) {
  if (!isSafeAbsoluteDir(dirPath, isWin)) return false;
  const trimmed = isWin ? dirPath.trim() : dirPath;
  const useWin32 = isWin && /^[A-Za-z]:[\\/]/.test(trimmed);
  const pathMod = useWin32 ? path.win32 : path;
  const resolved = pathMod.resolve(trimmed);
  if (resolved === pathMod.parse(resolved).root) return false;
  const lst = lstatSafe(resolved);
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return false;
  const realDir = realpathSafe(resolved);
  if (!realDir) return false;
  if (isWin) return true;
  if (POSIX_SHARED_TMP_ROOT_RE.test(resolved) || POSIX_SHARED_TMP_ROOT_RE.test(realDir)) return false;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;
  const checkChain = (targetPath) => {
    const parts = targetPath.split('/').filter(Boolean);
    let cur = '/';
    for (let i = 0; i < parts.length; i++) {
      cur = i === 0 ? `/${parts[0]}` : `${cur}/${parts[i]}`;
      const st = lstatSafe(cur);
      if (!st) return false;
      if (uid !== null && st.uid !== uid && st.uid !== 0) return false;
      if (!st.isSymbolicLink()) {
        const worldWritable = (st.mode & 0o002) !== 0;
        const groupWritable = (st.mode & 0o020) !== 0;
        const allowedSticky = i < parts.length - 1 && st.uid === 0 && (st.mode & 0o1000) !== 0;
        const allowedUpg =
          !worldWritable &&
          groupWritable &&
          isLinuxUserPrivateGroup(platform, uid, gid, st.uid, st.gid, { allowHostEtcGroup: true });
        if ((worldWritable || groupWritable) && !allowedSticky && !allowedUpg) return false;
      }
    }
    return true;
  };
  return checkChain(resolved) && (realDir === resolved || checkChain(realDir));
}

function buildToolchainFindingItems(toolchains, isWin, platform, probeOpts) {
  const items = [];
  const uvEntry = toolchains.find((t) => t.name === 'uv');
  const uvxEntry = toolchains.find((t) => t.name === 'uvx');
  const isMissingToolchain = (t) => Boolean(t && !t.available && !(t.offPath && t.path && t.dir));
  const dedupeUvxIntoUv = isMissingToolchain(uvEntry) && isMissingToolchain(uvxEntry);

  for (const t of toolchains) {
    if (t.available) continue;
    if (t.offPath && t.path && t.dir) {
      const canAutoAdd = isDirSafeForAutoAddPath(t.dir, isWin, platform);
      items.push({
        key: `toolchain:${t.name}`,
        kind: 'path',
        severity: t.required ? 'warn' : 'info',
        title: `Toolchain ${t.name} missing from PATH`,
        subtitle: 'off PATH',
        detail: `Installed at ${t.path}, but ${t.dir} is not in PATH.`,
        harness: null,
        path: t.path,
        addPathDir: t.dir,
        sizeBytes: 0,
        toolchain: t,
        ...(canAutoAdd ? {} : { autoAddPath: false }),
        actions: canAutoAdd ? ['add-path'] : [],
      });
    } else {
      // `uvx` ships inside the `uv` package: when both are missing, emit one deduplicated finding (#924).
      if (t.name === 'uvx' && dedupeUvxIntoUv) continue;
      const combinedUv = t.name === 'uv' && dedupeUvxIntoUv;
      const isRequired = Boolean(t.required || (combinedUv && uvxEntry?.required));
      const reqList = combinedUv
        ? [...new Set([...(Array.isArray(t.requiredBy) ? t.requiredBy : []), ...(Array.isArray(uvxEntry?.requiredBy) ? uvxEntry.requiredBy : [])])]
        : Array.isArray(t.requiredBy)
          ? t.requiredBy
          : [];
      const reqSummary =
        reqList.length > 3
          ? `${reqList.slice(0, 3).join(', ')} (+${reqList.length - 3} more)`
          : reqList.join(', ');
      const installerAvailable = hasAvailableToolchainInstaller(t.name, probeOpts);
      const detail = combinedUv
        ? isRequired
          ? `uv and uvx executables were not found on PATH (both are provided by uv; required by ${reqSummary}).`
          : 'uv and uvx executables were not found on PATH (both are provided by uv). Optional — not required by any installed harness, MCP server, or LSP.'
        : t.essential
          ? `${t.name} executable was not found on PATH.`
          : isRequired
            ? `${t.name} executable was not found on PATH (required by ${reqSummary}).`
            : `${t.name} executable was not found on PATH. Optional — not required by any installed harness, MCP server, or LSP.`;
      const toolMeta = combinedUv ? { ...t, required: isRequired, requiredBy: reqList, alsoMissing: ['uvx'] } : t;
      items.push({
        key: `toolchain:${t.name}`,
        kind: 'toolchain',
        severity: isRequired ? 'warn' : 'info',
        title: combinedUv ? 'Toolchain missing: uv (uvx)' : `Toolchain missing: ${t.name}`,
        subtitle: t.essential ? 'core' : isRequired ? 'required' : 'optional',
        detail,
        harness: null,
        path: null,
        sizeBytes: 0,
        toolchain: toolMeta,
        platform,
        installerAvailable,
        discoverQuery: t.name === 'uvx' ? 'uv' : t.name,
        actions: isRequired && installerAvailable ? ['install-toolchain', 'discover'] : ['discover'],
      });
    }
  }
  return items;
}

/**
 * Inspect PATH entries for dead directories & duplicate entries, and verify core toolchain availability
 * using pure filesystem lookup (zero subprocess spawns).
 * On Windows, skips WSL UNC paths (e.g. \\wsl.localhost\... or \\wsl$\...) before any fs.statSync call
 * so stopped WSL2 distributions are never woken.
 * On WSL (`isWsl`), excludes Windows drive-mount interop entries (`/mnt/<drive>/...`, including
 * normalized/relative aliases) before duplicate checks and `statSafe` calls so slow DrvFs mounts
 * are never stat-ed and inherited Windows PATH entries do not trigger Linux `path-hygiene` warnings.
 * Toolchains missing from the active shell PATH are also checked in saved User/Machine PATH and
 * standard toolchain install locations (e.g. `~/.cargo/bin`) so already-installed toolchains are
 * reported as off-PATH rather than missing.
 */
export function checkPathAndToolchains(opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  const isWsl = platform === 'linux' && (opts.isWsl ?? IS_WSL);
  const delimiter = opts.delimiter || (isWin ? ';' : ':');
  const env = opts.env || process.env;
  const rawPath =
    opts.pathEnv !== undefined
      ? String(opts.pathEnv || '')
      : String(env.PATH || env.Path || '');

  const rawEntries = splitPathQuoteAware(rawPath, delimiter).map(({ unquoted }) => unquoted);

  const seen = new Set();
  const validDirs = [];
  const deadDirs = [];
  const duplicates = [];
  const unprobedDirs = [];

  for (const entry of rawEntries) {
    const dir = nativePathEntry(entry, isWsl, opts.cwd);
    if (!dir) continue;
    if (isWin && isWslUncPath(dir)) {
      const normWsl = dir.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      if (seen.has(normWsl)) {
        duplicates.push(entry);
        continue;
      }
      seen.add(normWsl);
      unprobedDirs.push(dir);
      continue;
    }

    const norm = normalizeDirSeenKey(dir, isWin);
    if (seen.has(norm)) {
      duplicates.push(entry);
      continue;
    }
    seen.add(norm);

    const st = statSafe(dir);
    if (st && st.isDirectory()) {
      validDirs.push(dir);
    } else if (isMac && isMacCryptexPath(dir)) {
      // Default macOS Cryptex bootstrap PATH entries injected by path_helper are expected to be absent
      // on many macOS 13+ installs; ignore them rather than flagging as dead user PATH entries.
      continue;
    } else if (!st && isDefaultOptionalToolPath(dir, { isWin, homeDir: opts.homeDir, env: opts.env })) {
      // Installer-seeded user tool directories (e.g. ~/.dotnet/tools from the .NET SDK) are added
      // to PATH before any global tool is installed; ignore when absent rather than flagging as dead.
      continue;
    } else {
      deadDirs.push(entry);
    }
  }

  const winExts = isWin ? getWinPathExts(opts.pathExt ?? env.PATHEXT) : [''];
  const toolNames = Array.isArray(opts.toolchains) ? opts.toolchains : CORE_TOOLCHAINS;
  const requiredMap = collectRequiredToolchains({
    harnesses: opts.harnesses,
    ecosystem: opts.ecosystem,
  });
  let offPathDirs = null;
  const toolchains = toolNames.map((name) => {
    const essential = ESSENTIAL_TOOLCHAINS.has(name);
    const requiredBy = requiredMap.get(name) || [];
    const required = essential || requiredBy.length > 0;
    const inPathMatch = findToolMatchInDirsPure(name, validDirs, isWin, winExts);
    if (inPathMatch) {
      return {
        name,
        available: true,
        path: inPathMatch.path,
        essential,
        required,
        requiredBy,
      };
    }
    if (offPathDirs === null) {
      offPathDirs = resolveOffPathSearchDirs(opts, {
        seen: new Set(seen),
        isWin,
        isMac,
        isWsl,
        env,
        delimiter,
      });
    }
    const offPathMatch = findToolMatchInDirsPure(name, offPathDirs, isWin, winExts);
    if (offPathMatch) {
      return {
        name,
        available: false,
        installed: true,
        inPath: false,
        offPath: true,
        path: offPathMatch.path,
        dir: offPathMatch.dir,
        essential,
        required,
        requiredBy,
      };
    }
    return {
      name,
      available: false,
      path: null,
      essential,
      required,
      requiredBy,
    };
  });

  const items = [];
  if (deadDirs.length > 0) {
    items.push({
      key: 'path-hygiene:dead',
      kind: 'path-hygiene',
      severity: 'warn',
      title: `PATH has ${deadDirs.length} dead director${deadDirs.length === 1 ? 'y' : 'ies'}`,
      subtitle: `${deadDirs.length} dead`,
      detail: `${deadDirs.length} PATH entr${deadDirs.length === 1 ? 'y does' : 'ies do'} not exist on disk (e.g. ${deadDirs[0]}).`,
      harness: null,
      path: deadDirs[0],
      sizeBytes: 0,
      dirs: deadDirs,
      hygieneKind: 'dead',
      platform,
      actions: isWin ? ['fix-path-hygiene'] : [],
    });
  }

  if (duplicates.length > 0) {
    items.push({
      key: 'path-hygiene:duplicates',
      kind: 'path-hygiene',
      severity: 'info',
      title: `PATH has ${duplicates.length} duplicate entr${duplicates.length === 1 ? 'y' : 'ies'}`,
      subtitle: `${duplicates.length} dupes`,
      detail: `${duplicates.length} duplicate director${duplicates.length === 1 ? 'y appears' : 'ies appear'} multiple times in PATH (e.g. ${duplicates[0]}).`,
      harness: null,
      path: duplicates[0],
      sizeBytes: 0,
      dirs: duplicates,
      hygieneKind: 'duplicates',
      platform,
      actions: isWin ? ['fix-path-hygiene'] : [],
    });
  }

  if (unprobedDirs.length > 0) {
    items.push({
      key: 'path-hygiene:wsl-skipped',
      kind: 'path-hygiene',
      severity: 'info',
      title: `PATH has ${unprobedDirs.length} unprobed WSL UNC entr${unprobedDirs.length === 1 ? 'y' : 'ies'}`,
      subtitle: `${unprobedDirs.length} skipped`,
      detail: `Skipped ${unprobedDirs.length} WSL UNC PATH entr${unprobedDirs.length === 1 ? 'y' : 'ies'} to avoid waking stopped WSL2 distributions.`,
      harness: null,
      path: unprobedDirs[0],
      sizeBytes: 0,
      dirs: unprobedDirs,
      hygieneKind: 'skipped-wsl',
      platform,
      actions: [],
    });
  }

  const probeOpts = {
    platform,
    isWsl,
    env,
    pathEnv: rawPath,
    pathExt: opts.pathExt ?? env.PATHEXT,
    homeDir: opts.homeDir,
    cwd: opts.cwd,
    ...(opts.appDataDir !== undefined ? { appDataDir: opts.appDataDir } : {}),
    ...(opts.localAppDataDir !== undefined ? { localAppDataDir: opts.localAppDataDir } : {}),
    ...(opts.hasBrew !== undefined ? { hasBrew: opts.hasBrew } : {}),
    ...(opts.brewCmd !== undefined ? { brewCmd: opts.brewCmd } : {}),
    ...(typeof opts.resolveInstallerCommand === 'function' ? { resolveInstallerCommand: opts.resolveInstallerCommand } : {}),
    ...(opts.registry !== undefined ? { registry: opts.registry } : {}),
  };
  items.push(...buildToolchainFindingItems(toolchains, isWin, platform, probeOpts), ...runtimeFindings(opts));

  return {
    pathHygiene: {
      totalEntries: rawEntries.length,
      validDirs,
      deadDirs,
      duplicates,
      unprobedDirs,
    },
    toolchains,
    items,
  };
}
