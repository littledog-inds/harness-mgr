import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { IS_WIN, normalizeFsPath } from './platform.js';
import { getActiveRegistry, loadBundledRegistry, validateVersionArgs } from './registry.js';
import { readFileBoundedSingleFd, redactSecretsText } from './diff.js';
import { redactSensitiveOutput } from './tui/troubleshoot.js';
import {
  buildSafeCmdBatchArgs,
  formatRedactedCommandForLog,
  killProcessTree,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  resolveWindowsNpmNodeShim,
  resolveWindowsPowerShellExe,
} from './updater.js';
import {
  getBinaryVersionSignature,
  getCachedBinaryVersion,
  readVersionCache,
  recordBinaryVersionCache,
} from './versions.js';

function redactHookDisplayText(text) {
  if (typeof text !== 'string' || !text) return text;
  return redactSensitiveOutput(redactSecretsText(text));
}

function isExtendedLocalDrivePath(p) {
  return IS_WIN && typeof p === 'string' && /^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/.test(p);
}

function isRemoteUncPath(p) {
  if (typeof p !== 'string') return false;
  const trimmedStart = p.trimStart();
  if (!trimmedStart) return false;
  if (isExtendedLocalDrivePath(trimmedStart)) return false;
  return /^[\\/]{2}/.test(trimmedStart);
}

function isRemoteOrWslUncPath(p) {
  if (typeof p !== 'string') return false;
  const trimmedStart = p.trimStart();
  if (!trimmedStart) return false;
  if (isExtendedLocalDrivePath(trimmedStart)) return false;
  return /^[\\/]{2}/.test(trimmedStart) || isWslUncPath(trimmedStart);
}

function isStructuredConfigPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  return /\.(?:json|jsonc|toml|ya?ml)$/i.test(path.basename(filePath));
}

function hasTrailingDirSyntax(p) {
  if (typeof p !== 'string' || !p) return false;
  if (IS_WIN) {
    return /[\\/]$/.test(p) || /(?:^|[\\/])\.\.?$/.test(p);
  }
  return p.endsWith('/') || /(?:^|\/)\.\.?$/.test(p);
}

function splitPathForWalk(p) {
  const isExtended = isExtendedLocalDrivePath(p);
  const clean = isExtended ? p.slice(4) : p;
  const keepSeg = (s) => s.length > 0 && s !== '.';
  const mustBeDir = hasTrailingDirSyntax(clean);
  if (IS_WIN) {
    // Win32 lexically collapses `..` against logical cwd on ordinary (non-`\\?\`) paths before traversing junctions.
    const winPath = isExtended ? clean : path.win32.resolve(clean);
    if (isRemoteOrWslUncPath(winPath)) return null;
    if (/^[A-Za-z]:[\\/]/.test(winPath)) {
      return {
        root: `${winPath.slice(0, 2)}\\`,
        segments: winPath.slice(3).split(/[\\/]+/).filter(keepSeg),
        mustBeDir,
      };
    }
    return null;
  }
  if (clean.startsWith('/')) {
    return { root: '/', segments: clean.slice(1).split('/').filter(keepSeg), mustBeDir };
  }
  const cwd = process.cwd();
  if (isRemoteOrWslUncPath(cwd)) return null;
  return {
    root: '/',
    segments: [
      ...cwd.slice(1).split('/').filter(keepSeg),
      ...clean.split('/').filter(keepSeg),
    ],
    mustBeDir,
  };
}

/**
 * Resolve a local path component-by-component via lstatSync + readlinkSync so that:
 * - Ancestor directory symlinks pointing to remote SMB/UNC or WSL shares are rejected BEFORE probing descendants.
 * - Relative symlink targets (including `..`) resolve against the physical containing directory.
 * - Trailing directory requirements (`target/`, `target/.`) are enforced as ENOTDIR for regular files.
 * - Protected auth filenames and structured config filenames are tracked/rejected at EVERY leaf symlink hop.
 * - Exact filenames (including trailing whitespace on POSIX) are preserved unmodified.
 */
function resolveLocalPathSafe(
  inputPath,
  { maxHops = 40, rejectProtectedAuth = true, rejectStructuredConfig = false } = {}
) {
  const fail = (reason, extra = {}) => ({
    ok: false,
    path: null,
    reason,
    sawProtectedAuth: Boolean(extra.sawProtectedAuth),
    sawStructuredConfig: Boolean(extra.sawStructuredConfig),
    isDirectory: false,
    isFile: false,
    identity: null,
  });

  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    return fail('invalid');
  }
  if (isRemoteOrWslUncPath(inputPath)) {
    return fail('remote-unc');
  }
  let sawProtectedAuth = isProtectedAuthFile(inputPath);
  let sawStructuredConfig = isStructuredConfigPath(inputPath);
  if (sawProtectedAuth && rejectProtectedAuth) {
    return fail('protected-auth', { sawProtectedAuth, sawStructuredConfig });
  }
  if (sawStructuredConfig && rejectStructuredConfig) {
    return fail('structured-config', { sawProtectedAuth, sawStructuredConfig });
  }

  const parsed = splitPathForWalk(inputPath);
  if (!parsed) {
    return fail('remote-unc', { sawProtectedAuth, sawStructuredConfig });
  }

  let cur = parsed.root;
  const queue = [...parsed.segments];
  let mustBeDir = parsed.mustBeDir;
  let hops = 0;
  let lastLstat = null;

  if (queue.length === 0) {
    try {
      lastLstat = fs.lstatSync(cur, { bigint: true });
    } catch {
      return fail('not-found', { sawProtectedAuth, sawStructuredConfig });
    }
    return {
      ok: true,
      path: cur,
      reason: null,
      sawProtectedAuth,
      sawStructuredConfig,
      isDirectory: Boolean(lastLstat?.isDirectory()),
      isFile: Boolean(lastLstat?.isFile()),
      identity:
        lastLstat && typeof lastLstat.dev === 'bigint' && typeof lastLstat.ino === 'bigint'
          ? { dev: lastLstat.dev, ino: lastLstat.ino }
          : null,
    };
  }

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!IS_WIN) {
        try {
          fs.accessSync(cur, fs.constants.X_OK);
        } catch {
          return fail('error', { sawProtectedAuth, sawStructuredConfig });
        }
      }
      cur = path.dirname(cur);
      lastLstat = null;
      continue;
    }
    const next = path.join(cur, seg);
    const isLeaf = queue.length === 0;
    if (isLeaf) {
      if (isProtectedAuthFile(next)) {
        sawProtectedAuth = true;
        if (rejectProtectedAuth) {
          return fail('protected-auth', { sawProtectedAuth, sawStructuredConfig });
        }
      }
      if (isStructuredConfigPath(next)) {
        sawStructuredConfig = true;
        if (rejectStructuredConfig) {
          return fail('structured-config', { sawProtectedAuth, sawStructuredConfig });
        }
      }
    }

    let lst;
    try {
      lst = fs.lstatSync(next, { bigint: true });
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return fail(hops > 0 ? 'broken-symlink' : 'not-found', { sawProtectedAuth, sawStructuredConfig });
      }
      return fail('error', { sawProtectedAuth, sawStructuredConfig });
    }

    if (!lst.isSymbolicLink()) {
      if (!isLeaf && !lst.isDirectory()) {
        return fail(hops > 0 ? 'broken-symlink' : 'not-found', { sawProtectedAuth, sawStructuredConfig });
      }
      let resolvedNext = next;
      if (IS_WIN && isLeaf) {
        // Expand Windows 8.3 short aliases (e.g. CREDEN~1.JSO) to canonical long names on verified local non-symlinks.
        try {
          const nativePath = fs.realpathSync.native(next);
          if (nativePath) {
            if (isRemoteOrWslUncPath(nativePath)) {
              return fail('remote-unc', { sawProtectedAuth, sawStructuredConfig });
            }
            resolvedNext = nativePath;
          }
        } catch {
          if (/~[0-9]/.test(seg) && (rejectProtectedAuth || rejectStructuredConfig)) {
            return fail('error', { sawProtectedAuth, sawStructuredConfig });
          }
        }
        if (isProtectedAuthFile(resolvedNext)) {
          sawProtectedAuth = true;
          if (rejectProtectedAuth) {
            return fail('protected-auth', { sawProtectedAuth, sawStructuredConfig });
          }
        }
        if (isStructuredConfigPath(resolvedNext)) {
          sawStructuredConfig = true;
          if (rejectStructuredConfig) {
            return fail('structured-config', { sawProtectedAuth, sawStructuredConfig });
          }
        }
      }
      cur = resolvedNext;
      lastLstat = lst;
      continue;
    }

    if (IS_WIN && isLeaf && /~[0-9]/.test(seg)) {
      // Refuse or protect Windows 8.3 short-name aliases on leaf symlinks since lstatSync does not expose their long name.
      sawProtectedAuth = true;
      if (rejectProtectedAuth) {
        return fail('protected-auth', { sawProtectedAuth: true, sawStructuredConfig });
      }
      if (rejectStructuredConfig) {
        return fail('structured-config', { sawProtectedAuth, sawStructuredConfig: true });
      }
    }

    hops++;
    if (hops > maxHops) {
      return fail('loop', { sawProtectedAuth, sawStructuredConfig });
    }

    let rawTarget;
    try {
      rawTarget = fs.readlinkSync(next);
    } catch {
      return fail('error', { sawProtectedAuth, sawStructuredConfig });
    }
    if (!rawTarget || isRemoteOrWslUncPath(rawTarget)) {
      return fail('remote-unc', { sawProtectedAuth, sawStructuredConfig });
    }

    const cleanTarget = isExtendedLocalDrivePath(rawTarget) ? rawTarget.slice(4) : rawTarget;
    if (isLeaf && hasTrailingDirSyntax(cleanTarget)) {
      mustBeDir = true;
    }
    const keepSeg = (s) => s.length > 0 && s !== '.';
    if (IS_WIN && /^[A-Za-z]:[\\/]/.test(cleanTarget)) {
      cur = `${cleanTarget.slice(0, 2)}\\`;
      lastLstat = null;
      const targetSegs = cleanTarget.slice(3).split(/[\\/]+/).filter(keepSeg);
      queue.unshift(...targetSegs);
    } else if (IS_WIN && /^[A-Za-z]:/.test(cleanTarget)) {
      const driveBase = path.resolve(cleanTarget.slice(0, 2));
      if (isRemoteOrWslUncPath(driveBase)) {
        return fail('remote-unc', { sawProtectedAuth, sawStructuredConfig });
      }
      const driveRoot = path.parse(driveBase).root;
      cur = driveRoot;
      lastLstat = null;
      const baseSegs = driveBase.slice(driveRoot.length).split(/[\\/]+/).filter(keepSeg);
      const relSegs = cleanTarget.slice(2).split(/[\\/]+/).filter(keepSeg);
      queue.unshift(...baseSegs, ...relSegs);
    } else if (IS_WIN && /^[\\/]/.test(cleanTarget)) {
      cur = path.parse(cur).root;
      lastLstat = null;
      const targetSegs = cleanTarget.slice(1).split(/[\\/]+/).filter(keepSeg);
      queue.unshift(...targetSegs);
    } else if (!IS_WIN && cleanTarget.startsWith('/')) {
      cur = '/';
      lastLstat = null;
      const targetSegs = cleanTarget.slice(1).split('/').filter(keepSeg);
      queue.unshift(...targetSegs);
    } else {
      const targetSegs = IS_WIN
        ? cleanTarget.split(/[\\/]+/).filter(keepSeg)
        : cleanTarget.split('/').filter(keepSeg);
      queue.unshift(...targetSegs);
    }
  }

  if (isRemoteOrWslUncPath(cur)) {
    return fail('remote-unc', { sawProtectedAuth, sawStructuredConfig });
  }
  if (isProtectedAuthFile(cur)) {
    sawProtectedAuth = true;
    if (rejectProtectedAuth) {
      return fail('protected-auth', { sawProtectedAuth, sawStructuredConfig });
    }
  }
  if (isStructuredConfigPath(cur)) {
    sawStructuredConfig = true;
    if (rejectStructuredConfig) {
      return fail('structured-config', { sawProtectedAuth, sawStructuredConfig });
    }
  }
  if (!lastLstat) {
    try {
      lastLstat = fs.lstatSync(cur, { bigint: true });
    } catch {
      return fail(hops > 0 ? 'broken-symlink' : 'not-found', { sawProtectedAuth, sawStructuredConfig });
    }
  }
  if (mustBeDir && !lastLstat.isDirectory()) {
    return fail(hops > 0 ? 'broken-symlink' : 'not-found', { sawProtectedAuth, sawStructuredConfig });
  }
  return {
    ok: true,
    path: cur,
    reason: null,
    sawProtectedAuth,
    sawStructuredConfig,
    isDirectory: Boolean(lastLstat.isDirectory()),
    isFile: Boolean(lastLstat.isFile()),
    identity:
      typeof lastLstat.dev === 'bigint' && typeof lastLstat.ino === 'bigint'
        ? { dev: lastLstat.dev, ino: lastLstat.ino }
        : null,
  };
}

function resolveSymlinkTargetSafe(filePath, opts = undefined) {
  const res = resolveLocalPathSafe(filePath, opts);
  return res.ok ? res.path : null;
}

const HOME = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

export const MCP_CAPABLE_HARNESS_IDS = [
  'claude',
  'codex',
  'opencode',
  'gemini',
  'agy',
  'hermes',
  'cursor',
  'claude-desktop',
];

const MCP_CAPABLE_HARNESS_SET = new Set(MCP_CAPABLE_HARNESS_IDS);

const SOURCE_TO_HARNESS_ID = {
  'claude code': 'claude',
  claude: 'claude',
  'claude desktop': 'claude-desktop',
  'claude-desktop': 'claude-desktop',
  'codex cli': 'codex',
  'openai codex': 'codex',
  'openai codex cli': 'codex',
  codex: 'codex',
  opencode: 'opencode',
  'gemini cli': 'gemini',
  gemini: 'gemini',
  antigravity: 'agy',
  'antigravity cli': 'agy',
  agy: 'agy',
  'hermes agent': 'hermes',
  hermes: 'hermes',
  cursor: 'cursor',
  'cursor ide': 'cursor',
  'cursor-ide': 'cursor',
};

/**
 * Strip BOM, line comments, block comments, and trailing commas from JSONC
 * while respecting quoted strings and preserving line numbers/offsets.
 */
export function stripJsoncComments(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  let out = '';
  let i = 0;
  let inString = false;
  let escaped = false;
  let line = 1;

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (inString) {
      out += ch;
      if (ch === '\n') line++;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    // Line comment //
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') {
        out += ' ';
        i++;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      const startLine = line;
      out += '  ';
      i += 2;
      let closed = false;
      while (i < src.length) {
        if (src[i] === '*' && src[i + 1] === '/') {
          out += '  ';
          i += 2;
          closed = true;
          break;
        }
        if (src[i] === '\n') {
          line++;
          out += '\n';
        } else if (src[i] === '\r') {
          out += '\r';
        } else {
          out += ' ';
        }
        i++;
      }
      if (!closed) {
        return { ok: false, text: out, errorLine: startLine, errorMessage: 'Unterminated block comment' };
      }
      continue;
    }

    if (ch === '\n') line++;
    out += ch;
    i++;
  }

  // Strip trailing commas before } or ] outside strings, replacing with spaces so offsets/lines stay identical.
  // Only strip when the preceding significant character is not [, {, ,, or : so [,] and {,} stay invalid JSON.
  const chars = out.split('');
  inString = false;
  escaped = false;
  let lastSignificant = '';
  for (let j = 0; j < chars.length; j++) {
    const ch = chars[j];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        lastSignificant = '"';
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < chars.length && /\s/.test(chars[k])) k++;
      if (
        (chars[k] === '}' || chars[k] === ']') &&
        lastSignificant &&
        lastSignificant !== '[' &&
        lastSignificant !== '{' &&
        lastSignificant !== ',' &&
        lastSignificant !== ':'
      ) {
        chars[j] = ' ';
        continue;
      }
    }
    if (!/\s/.test(ch)) {
      lastSignificant = ch;
    }
  }

  return { ok: true, text: chars.join(''), errorLine: null, errorMessage: null };
}

function parseJsoncSafe(text) {
  const stripped = stripJsoncComments(text);
  if (!stripped.ok) return null;
  try {
    return JSON.parse(stripped.text);
  } catch {
    return null;
  }
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return parseJsoncSafe(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function realpathSafe(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return null;
  }
}

function lstatSafe(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch {
    return null;
  }
}

function statSafe(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function isExecutableFile(candidate) {
  try {
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return false;
    if (!IS_WIN) fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getWinPathExts(pathExtEnv) {
  const raw = pathExtEnv ?? process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD;.PS1';
  const exts = [];
  const seen = new Set();
  for (const part of String(raw).split(';')) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    const ext = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    if (!seen.has(ext)) {
      seen.add(ext);
      exts.push(ext);
    }
  }
  for (const fallback of ['.exe', '.cmd', '.bat', '.ps1']) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      exts.push(fallback);
    }
  }
  return exts;
}

function parsePathEnvDirs(pathEnv) {
  const sep = IS_WIN ? ';' : ':';
  const raw = pathEnv ?? (process.env.PATH || process.env.Path || '');
  const dirs = [];
  const seen = new Set();
  for (const part of String(raw).split(sep)) {
    const cleaned = part.trim().replace(/^"|"$/g, '');
    if (!cleaned) continue;
    const norm = normalizeFsPath(cleaned);
    if (!seen.has(norm)) {
      seen.add(norm);
      dirs.push(cleaned);
    }
  }
  return dirs;
}

function findExecutableInDirs(cmdName, dirs, winExts = null) {
  if (typeof cmdName !== 'string' || !cmdName.trim()) return null;
  const extsList = IS_WIN ? winExts || getWinPathExts() : [''];
  const lowerCmd = cmdName.toLowerCase();
  const hasWinExt = IS_WIN && extsList.some((ext) => lowerCmd.endsWith(ext));
  const exts = IS_WIN ? (hasWinExt ? [''] : [...extsList, '']) : [''];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const cand = path.join(dir, cmdName + ext);
      if (isExecutableFile(cand)) {
        return { path: cand, dir };
      }
    }
  }
  return null;
}

function createPathCommandResolver(opts = {}) {
  const pathDirs = parsePathEnvDirs(opts.pathEnv);
  const winExts = IS_WIN ? getWinPathExts(opts.pathExt) : null;
  const cache = new Map();
  return (cmdName) => {
    if (typeof cmdName !== 'string') return null;
    const trimmed = cmdName.trim();
    if (!trimmed) return null;
    const key = IS_WIN ? trimmed.toLowerCase() : trimmed;
    if (cache.has(key)) return cache.get(key);
    const hit = findExecutableInDirs(trimmed, pathDirs, winExts);
    const resolved = hit ? hit.path : null;
    cache.set(key, resolved);
    return resolved;
  };
}

/**
 * Pure-fs PATH lookup (never spawns commands), supporting Windows PATHEXT.
 */
export function resolveCommandOnPath(cmdName, opts = {}) {
  if (typeof cmdName !== 'string' || !cmdName.trim()) return null;
  const resolver = createPathCommandResolver(opts);
  return resolver(cmdName);
}

function isAbsolutePathAnyPlatform(p) {
  if (typeof p !== 'string' || !p) return false;
  return path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p) || p.startsWith('/');
}

function isWorkspaceRelativePath(cmdBin) {
  if (typeof cmdBin !== 'string' || !cmdBin) return false;
  if (isAbsolutePathAnyPlatform(cmdBin)) return false;
  if (/^~[\\/]/.test(cmdBin)) return false;
  return cmdBin.includes('/') || cmdBin.includes('\\');
}

function expandHomePath(p, homeDir = HOME) {
  if (typeof p !== 'string') return p;
  if (/^~[\\/]/.test(p)) {
    return path.join(homeDir, p.slice(2));
  }
  return p;
}

const EXPLICIT_PATH_START_RE = /^(?:\/|\.\.?[\\/]|~[\\/]|[A-Za-z]:[\\/]|\\\\)/;

function hasUnparsedCommandSyntax(cmdBin) {
  if (
    /\s--?[A-Za-z0-9_?]/.test(cmdBin) ||
    /\s--(?:\s|$)/.test(cmdBin) ||
    /\s--?[^\s=]+=/.test(cmdBin) ||
    /^[A-Za-z_][A-Za-z0-9_]*=\S+\s+/.test(cmdBin) ||
    /\s[A-Za-z_][A-Za-z0-9_.-]*=\S/.test(cmdBin) ||
    /\s(?:\/|\\|\.\.?[\\/]|~[\\/]|[A-Za-z]:[\\/])/.test(cmdBin) ||
    /\s(?:https?|wss?):\/\//i.test(cmdBin) ||
    /[;|&<>`"']|\$\(/.test(cmdBin)
  ) {
    return true;
  }
  if (redactSecretsText(cmdBin) !== cmdBin) {
    return true;
  }
  return false;
}

export function isUnparsedCommandString(cmdBin, isArrayCmd = false) {
  if (typeof cmdBin !== 'string' || !cmdBin) return false;
  if (!/\s/.test(cmdBin)) return false;
  if (hasUnparsedCommandSyntax(cmdBin)) return true;
  if (!cmdBin.includes('/') && !cmdBin.includes('\\')) {
    return true;
  }
  if (isArrayCmd) {
    return false;
  }
  // Permit explicit path-like strings with spaces (e.g. macOS .app bundle paths or Windows Program Files paths)
  // only when spaces appear strictly inside parent directory components (never in an unresolved basename),
  // so positional secrets like `/opt/bin/runner private-value script.js` are always redacted.
  if (!EXPLICIT_PATH_START_RE.test(cmdBin)) {
    return true;
  }
  const lastSep = Math.max(cmdBin.lastIndexOf('/'), cmdBin.lastIndexOf('\\'));
  const baseName = lastSep >= 0 ? cmdBin.slice(lastSep + 1) : cmdBin;
  if (!baseName || /\s/.test(baseName)) {
    return true;
  }
  return false;
}

function resolveExplicitFileExecutable(rawPath, homeDir = HOME, winExts = null) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const expanded = expandHomePath(rawPath.trim(), homeDir);
  const extsList = IS_WIN ? winExts || getWinPathExts() : [''];
  const lower = expanded.toLowerCase();
  const hasWinExt = IS_WIN && extsList.some((ext) => lower.endsWith(ext));
  const exts = IS_WIN && !hasWinExt ? [...extsList, ''] : [''];
  for (const ext of exts) {
    const cand = expanded + ext;
    if (isExecutableFile(cand)) {
      return cand;
    }
  }
  return null;
}

function extractCommandString(raw) {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractUrlString(cfg) {
  if (!cfg || typeof cfg !== 'object') return null;
  for (const candidate of [cfg.url, cfg.httpUrl, cfg.serverUrl, cfg.endpoint, cfg.baseUrl]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

function extractServerPathEnv(cfg) {
  const envObj =
    cfg?.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)
      ? cfg.env
      : cfg?.environment && typeof cfg.environment === 'object' && !Array.isArray(cfg.environment)
        ? cfg.environment
        : null;
  if (!envObj) return null;
  const rawPath =
    typeof envObj.PATH === 'string'
      ? envObj.PATH
      : typeof envObj.Path === 'string'
        ? envObj.Path
        : null;
  if (!rawPath || !rawPath.trim()) return null;
  return rawPath;
}

function inferHarnessId(source, explicitHarnessId = null) {
  if (typeof explicitHarnessId === 'string' && explicitHarnessId.trim()) {
    const norm = explicitHarnessId.trim().toLowerCase();
    return SOURCE_TO_HARNESS_ID[norm] || norm;
  }
  if (typeof source === 'string' && source.trim()) {
    const norm = source.trim().toLowerCase();
    return SOURCE_TO_HARNESS_ID[norm] || norm.replace(/\s+/g, '-');
  }
  return 'unknown';
}

function normalizeTransport(transport) {
  if (typeof transport !== 'string' || !transport.trim()) return 'stdio';
  const t = transport.trim().toLowerCase();
  if (t === 'local' || t === 'stdio') return 'stdio';
  if (t === 'remote' || t === 'http' || t === 'streamable-http' || t === 'streamablehttp') return 'http';
  return t;
}

function isRemoteTransport(transport) {
  const t = normalizeTransport(transport);
  return t === 'http' || t === 'sse' || t === 'ws' || t === 'websocket';
}

function isWslUncPath(p) {
  return typeof p === 'string' && /^[\\/]{2}(?:\?[\\/]UNC[\\/])?wsl(?:\.localhost|\$)(?:[\\/]|$)/i.test(p.trimStart());
}

function buildMcpEntry({
  name,
  source,
  harnessId = null,
  configPath,
  rawCommand,
  rawUrl = null,
  rawTransport = null,
  enabled = true,
  disabled = false,
  scope = null,
  projectPath = null,
  projectIsRemote = false,
  pathResolver,
  homeDir = HOME,
  winExts = null,
}) {
  const isDisabled = disabled === true || enabled === false;
  const isEnabled = !isDisabled;
  const command = extractCommandString(rawCommand);
  const url = typeof rawUrl === 'string' && rawUrl.trim().length > 0 ? rawUrl.trim() : null;
  const transport =
    typeof rawTransport === 'string' && rawTransport.trim().length > 0
      ? rawTransport.trim()
      : url
        ? 'http'
        : 'stdio';
  const remote = isRemoteTransport(transport);
  const hasMalformedCommand = !remote && rawCommand !== undefined && rawCommand !== null && command === null;

  let resolvedPath = null;
  let commandMissing = false;
  let urlMissing = false;

  if (isDisabled) {
    // Intentionally disabled servers are not probed or flagged as broken runtime errors.
    commandMissing = false;
    urlMissing = false;
  } else if (remote) {
    urlMissing = !url;
  } else if (hasMalformedCommand || !command) {
    commandMissing = true;
  } else {
    const isPathLike =
      isAbsolutePathAnyPlatform(command) ||
      /^~[\\/]/.test(command) ||
      command.includes('\\') ||
      command.includes('/');
    if (isPathLike) {
      let unprobedRemote = false;
      if (IS_WIN && isWslUncPath(command)) {
        resolvedPath = null;
      } else if (isRemoteOrWslUncPath(command)) {
        resolvedPath = null;
      } else if (projectPath && isWorkspaceRelativePath(command)) {
        if (projectIsRemote || isRemoteOrWslUncPath(projectPath)) {
          resolvedPath = null;
          unprobedRemote = true;
        } else {
          resolvedPath = resolveExplicitFileExecutable(path.resolve(projectPath, command), homeDir, winExts);
        }
      } else {
        resolvedPath = resolveExplicitFileExecutable(command, homeDir, winExts);
      }
      commandMissing = !unprobedRemote && !resolvedPath;
    } else {
      resolvedPath = pathResolver ? pathResolver(command) : resolveCommandOnPath(command);
      commandMissing = !resolvedPath;
    }
  }

  const broken = !isDisabled && Boolean(commandMissing || urlMissing);
  const status = isDisabled ? 'disabled' : broken ? 'broken' : 'ok';
  const sanitizedUrl = url ? sanitizeDisplayUrl(url) : null;
  const unparsedCommand = !remote && Boolean(command) && !resolvedPath && isUnparsedCommandString(command, Array.isArray(rawCommand));
  const safeCommand = unparsedCommand ? '(redacted command)' : command;
  const target = remote
    ? sanitizedUrl || '(missing url)'
    : safeCommand || (hasMalformedCommand ? '(invalid command)' : '(missing command)');

  return {
    name,
    source,
    harnessId: inferHarnessId(source, harnessId),
    configPath,
    transport,
    command: safeCommand,
    url: sanitizedUrl,
    target,
    resolvedPath,
    enabled: isEnabled,
    disabled: isDisabled,
    commandMissing,
    urlMissing,
    broken,
    status,
    ...(scope ? { scope } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(hasMalformedCommand ? { malformedCommand: true } : {}),
    ...(unparsedCommand ? { unparsedCommand: true } : {}),
  };
}

function parseTomlStringToken(str, startIdx = 0) {
  if (typeof str !== 'string' || startIdx < 0 || startIdx >= str.length) {
    return { ok: false, value: '', nextIdx: startIdx };
  }
  const quote = str[startIdx];
  if (quote !== '"' && quote !== "'") {
    return { ok: false, value: '', nextIdx: startIdx };
  }
  if (quote === "'") {
    const closeIdx = str.indexOf("'", startIdx + 1);
    if (closeIdx === -1) return { ok: false, value: '', nextIdx: str.length };
    return { ok: true, value: str.slice(startIdx + 1, closeIdx), nextIdx: closeIdx + 1 };
  }
  let out = '';
  let i = startIdx + 1;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length) {
      const next = str[i + 1];
      if (next === '"' || next === '\\' || next === '/') {
        out += next;
        i += 2;
      } else if (next === 'n') {
        out += '\n';
        i += 2;
      } else if (next === 'r') {
        out += '\r';
        i += 2;
      } else if (next === 't') {
        out += '\t';
        i += 2;
      } else if (next === 'b') {
        out += '\b';
        i += 2;
      } else if (next === 'f') {
        out += '\f';
        i += 2;
      } else if (next === 'u' && i + 5 < str.length && /^[0-9a-fA-F]{4}$/.test(str.slice(i + 2, i + 6))) {
        out += String.fromCharCode(parseInt(str.slice(i + 2, i + 6), 16));
        i += 6;
      } else if (next === 'U' && i + 9 < str.length && /^[0-9a-fA-F]{8}$/.test(str.slice(i + 2, i + 10))) {
        const cp = parseInt(str.slice(i + 2, i + 10), 16);
        if (cp <= 0x10ffff) out += String.fromCodePoint(cp);
        i += 10;
      } else {
        out += `\\${next}`;
        i += 2;
      }
      continue;
    }
    if (ch === '"') {
      return { ok: true, value: out, nextIdx: i + 1 };
    }
    out += ch;
    i++;
  }
  return { ok: false, value: '', nextIdx: str.length };
}

function parseTomlStringValue(rhs) {
  if (typeof rhs !== 'string') return null;
  const trimmed = rhs.trim();
  if (!trimmed || (trimmed[0] !== '"' && trimmed[0] !== "'")) return null;
  const tok = parseTomlStringToken(trimmed, 0);
  if (!tok.ok) return null;
  const rest = trimmed.slice(tok.nextIdx).trim();
  if (rest && !rest.startsWith('#')) return null;
  return tok.value;
}

function parseTomlStringArray(lines, startLineIdx, startCol) {
  const items = [];
  let lineIdx = startLineIdx;
  let col = startCol;
  while (lineIdx < lines.length) {
    const line = lines[lineIdx];
    while (col < line.length) {
      const ch = line[col];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === ',') {
        col++;
        continue;
      }
      if (ch === '#') {
        break;
      }
      if (ch === ']') {
        return { ok: true, items, endLineIdx: lineIdx };
      }
      if (ch === '"' || ch === "'") {
        const tok = parseTomlStringToken(line, col);
        if (!tok.ok) return { ok: false, items, endLineIdx: lineIdx };
        items.push(tok.value);
        col = tok.nextIdx;
        continue;
      }
      // Unexpected bare token inside string array; advance to avoid infinite loop
      col++;
    }
    lineIdx++;
    col = 0;
  }
  return { ok: false, items, endLineIdx: lines.length - 1 };
}

/**
 * Lightweight parser for TOML `[mcp_servers.<name>]` sections (e.g. ~/.codex/config.toml).
 */
export function parseTomlMcpServers(text) {
  const servers = [];
  if (typeof text !== 'string' || !text) return servers;
  let current = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = line.match(/^\[mcp_servers\.([^\].\s"]+)\]$/i) || line.match(/^\[mcp_servers\."([^"]+)"\]$/i);
    if (sec) {
      if (current) servers.push(current);
      current = { name: sec[1], command: null, url: null, transport: null, enabled: true, disabled: false };
      continue;
    }
    if (line.startsWith('[')) {
      if (current) {
        servers.push(current);
        current = null;
      }
      continue;
    }
    if (!current) continue;
    const cmdM = line.match(/^command\s*=\s*(.+)$/);
    if (cmdM) {
      const val = parseTomlStringValue(cmdM[1]);
      if (val !== null) current.command = val.trim() || null;
      continue;
    }
    const urlM = line.match(/^url\s*=\s*(.+)$/);
    if (urlM) {
      const val = parseTomlStringValue(urlM[1]);
      if (val !== null) {
        current.url = val.trim() || null;
        if (current.url && !current.transport) current.transport = 'http';
      }
      continue;
    }
    const typeM = line.match(/^(?:type|transport)\s*=\s*(.+)$/);
    if (typeM) {
      const val = parseTomlStringValue(typeM[1]);
      if (val !== null && val.trim()) current.transport = val.trim();
      continue;
    }
    const enabledM = line.match(/^enabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
    if (enabledM) {
      current.enabled = enabledM[1].toLowerCase() === 'true';
      current.disabled = !current.enabled;
      continue;
    }
    const disabledM = line.match(/^disabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
    if (disabledM) {
      current.disabled = disabledM[1].toLowerCase() === 'true';
      current.enabled = !current.disabled;
    }
  }
  if (current) servers.push(current);
  for (const s of servers) {
    if (!s.transport) s.transport = s.url ? 'http' : 'stdio';
  }
  return servers;
}

function stripYamlScalar(rawVal) {
  if (typeof rawVal !== 'string') return null;
  const trimmed = rawVal.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  if (trimmed.startsWith('"')) {
    let out = '';
    let i = 1;
    let closed = false;
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (ch === '\\' && i + 1 < trimmed.length) {
        const next = trimmed[i + 1];
        if (next === '"' || next === '\\' || next === '/') {
          out += next;
        } else if (next === 'n') {
          out += '\n';
        } else if (next === 'r') {
          out += '\r';
        } else if (next === 't') {
          out += '\t';
        } else {
          out += `\\${next}`;
        }
        i += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        i++;
        break;
      }
      out += ch;
      i++;
    }
    if (closed) {
      const rest = trimmed.slice(i).trim();
      if (!rest || rest.startsWith('#')) {
        const inner = out.trim();
        return inner.length > 0 ? inner : null;
      }
    }
  }

  if (trimmed.startsWith("'")) {
    let out = '';
    let i = 1;
    let closed = false;
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (ch === "'") {
        if (trimmed[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        closed = true;
        i++;
        break;
      }
      out += ch;
      i++;
    }
    if (closed) {
      const rest = trimmed.slice(i).trim();
      if (!rest || rest.startsWith('#')) {
        const inner = out.trim();
        return inner.length > 0 ? inner : null;
      }
    }
  }

  const noComment = trimmed.replace(/\s+#.*$/, '').trim();
  if (!noComment || noComment === 'null' || noComment === '~') return null;
  return noComment;
}

/**
 * Lightweight parser for YAML `mcp_servers:` blocks (e.g. hermes config.yaml).
 */
export function parseYamlMcpServers(text) {
  const servers = [];
  if (typeof text !== 'string' || !text) return servers;
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  let blockIndent = 0;
  let serverIndent = null;
  let propIndent = null;
  let nestedSkipIndent = null;
  let current = null;

  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.match(/^(\s*)/)[1].length;
    const trimmed = raw.trim();

    if (!inBlock) {
      if (/^mcp_servers\s*:\s*$/.test(trimmed)) {
        inBlock = true;
        blockIndent = indent;
        serverIndent = null;
        propIndent = null;
        nestedSkipIndent = null;
      }
      continue;
    }

    if (indent <= blockIndent) {
      if (current) servers.push(current);
      current = null;
      inBlock = false;
      serverIndent = null;
      propIndent = null;
      nestedSkipIndent = null;
      continue;
    }

    if (serverIndent === null) {
      serverIndent = indent;
    }

    if (indent === serverIndent) {
      const nameMatch = trimmed.match(/^["']?([A-Za-z0-9_.-]+)["']?\s*:\s*$/);
      if (nameMatch) {
        if (current) servers.push(current);
        current = { name: nameMatch[1], command: null, url: null, transport: null, enabled: true, disabled: false };
        propIndent = null;
        nestedSkipIndent = null;
      }
      continue;
    }

    if (!current || indent < serverIndent) continue;

    if (nestedSkipIndent !== null) {
      if (indent > nestedSkipIndent) continue;
      nestedSkipIndent = null;
    }

    if (propIndent === null) {
      propIndent = indent;
    }
    if (indent !== propIndent) continue;

    // Skip nested mapping blocks such as `env:` or `headers:`
    if (/^[A-Za-z0-9_.-]+\s*:\s*$/.test(trimmed)) {
      nestedSkipIndent = indent;
      continue;
    }

    const cmdM = trimmed.match(/^command\s*:\s*(.*)$/);
    if (cmdM) {
      const val = stripYamlScalar(cmdM[1]);
      if (val !== null) current.command = val;
      continue;
    }
    const urlM = trimmed.match(/^url\s*:\s*(.*)$/);
    if (urlM) {
      const val = stripYamlScalar(urlM[1]);
      if (val !== null) {
        current.url = val;
        if (!current.transport) current.transport = 'http';
      }
      continue;
    }
    const typeM = trimmed.match(/^(?:type|transport)\s*:\s*(.*)$/);
    if (typeM) {
      const val = stripYamlScalar(typeM[1]);
      if (val !== null) current.transport = val;
      continue;
    }
    const enabledM = trimmed.match(/^enabled\s*:\s*(.*)$/);
    if (enabledM) {
      const val = stripYamlScalar(enabledM[1]);
      if (val !== null && /^(?:true|false)$/i.test(val)) {
        current.enabled = val.toLowerCase() === 'true';
        current.disabled = !current.enabled;
      }
      continue;
    }
    const disabledM = trimmed.match(/^disabled\s*:\s*(.*)$/);
    if (disabledM) {
      const val = stripYamlScalar(disabledM[1]);
      if (val !== null && /^(?:true|false)$/i.test(val)) {
        current.disabled = val.toLowerCase() === 'true';
        current.enabled = !current.disabled;
      }
    }
  }
  if (current) servers.push(current);
  for (const s of servers) {
    if (!s.transport) s.transport = s.url ? 'http' : 'stdio';
  }
  return servers;
}

const MAX_ECO_READ_BYTES = 256 * 1024;

function readEcosystemFileBoundedSafe(filePath, maxBytes = MAX_ECO_READ_BYTES) {
  const res = resolveLocalPathSafe(filePath, { rejectProtectedAuth: true });
  if (!res.ok) {
    const errMap = {
      invalid: 'invalid path',
      'remote-unc': 'remote/WSL path rejected',
      'protected-auth': 'protected auth file',
    };
    return { ok: false, error: errMap[res.reason] || 'unresolvable path', text: '', truncated: false, sizeBytes: 0 };
  }
  return readFileBoundedSingleFd(res.path, maxBytes, res.identity ? { expectedIdentity: res.identity } : null);
}

/**
 * Resolve a safe, non-auth, non-remote/WSL read path for file diffing while preserving
 * symlink rejection in readFileBoundedSingleFd. Always re-resolves `filePath` so repointed
 * symlinks are never served stale targets, returns the verified `(dev, ino)` identity so
 * `compareFilesRedacted` binds its open handle to the validated file, and rejects protected
 * auth and structured config files on every hop.
 */
export function resolveSafeDiffReadPath(filePath, _preResolvedPath = null) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, readPath: null, identity: null, error: 'invalid path' };
  }
  if (isRemoteOrWslUncPath(filePath)) {
    return { ok: false, readPath: null, identity: null, error: 'remote/WSL path rejected' };
  }
  if (isProtectedAuthFile(filePath)) {
    return { ok: false, readPath: null, identity: null, error: 'protected auth file' };
  }
  if (isStructuredConfigPath(filePath)) {
    return { ok: false, readPath: null, identity: null, error: 'structured config file' };
  }

  const resolved = resolveLocalPathSafe(filePath, {
    rejectProtectedAuth: true,
    rejectStructuredConfig: true,
  });
  if (resolved.ok) {
    return { ok: true, readPath: resolved.path, identity: resolved.identity, error: null };
  }
  if (resolved.reason === 'protected-auth') {
    return { ok: false, readPath: null, identity: null, error: 'protected auth file' };
  }
  if (resolved.reason === 'structured-config') {
    return { ok: false, readPath: null, identity: null, error: 'structured config file' };
  }
  if (resolved.reason === 'remote-unc') {
    return { ok: false, readPath: null, identity: null, error: 'remote/WSL path rejected' };
  }
  if (resolved.reason === 'not-found') {
    return { ok: false, readPath: null, identity: null, error: 'ENOENT' };
  }
  return { ok: false, readPath: null, identity: null, error: 'unresolvable symlink' };
}

function readJsonBoundedSafe(filePath, maxBytes = MAX_ECO_READ_BYTES) {
  const res = readEcosystemFileBoundedSafe(filePath, maxBytes);
  if (!res.ok) return null;
  return parseJsoncSafe(res.text);
}

function hashTextNormalized(text) {
  if (typeof text !== 'string') return null;
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function normalizeBoundedPrefix(rawText, truncated) {
  if (typeof rawText !== 'string') return null;
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  // Drop a trailing CR that may be the first byte of a split CRLF pair at the cap boundary
  return truncated && rawText.endsWith('\r') ? normalized.slice(0, -1) : normalized;
}

function readFileHashInfoSingleFd(filePath, maxBytes = MAX_ECO_READ_BYTES) {
  const res = readFileBoundedSingleFd(filePath, maxBytes);
  if (!res.ok) {
    return { ok: false, hash: null, truncated: false };
  }
  const truncated = Boolean(res.truncated);
  return {
    ok: true,
    hash: truncated ? null : hashTextNormalized(res.text),
    truncated,
  };
}

function readBoundedPrefixSample(copyRecord, maxBytes = MAX_ECO_READ_BYTES) {
  const target = copyRecord?.realPath || copyRecord?.path;
  if (typeof target !== 'string' || !target) return null;
  if (isProtectedAuthFile(copyRecord?.path || '') || isProtectedAuthFile(target)) return null;
  const resolved = resolveLocalPathSafe(target, { rejectProtectedAuth: true });
  if (!resolved.ok) return null;
  const res = readFileBoundedSingleFd(resolved.path, maxBytes);
  if (!res.ok) return null;
  const truncated = Boolean(res.truncated);
  return {
    normPrefix: normalizeBoundedPrefix(res.text, truncated),
    truncated,
  };
}

function deduplicatePhysicalCopies(copyHashes) {
  if (!Array.isArray(copyHashes)) return [];
  const seenReal = new Set();
  const physical = [];
  for (const c of copyHashes) {
    if (!c || typeof c !== 'object') continue;
    const key =
      typeof c.realPath === 'string' && c.realPath
        ? normalizeFsPath(c.realPath)
        : typeof c.path === 'string' && c.path
          ? normalizeFsPath(c.path)
          : null;
    if (key) {
      if (seenReal.has(key)) continue;
      seenReal.add(key);
    }
    physical.push(c);
  }
  return physical;
}

function hasConfirmedPrefixDifference(physicalCopies, prefixLookup = null) {
  if (physicalCopies.length < 2) return false;
  const samples = [];
  for (const c of physicalCopies) {
    const meta =
      (prefixLookup && (prefixLookup.get(c) || (c.path ? prefixLookup.get(normalizeFsPath(c.path)) : null))) ||
      readBoundedPrefixSample(c);
    if (meta && typeof meta.normPrefix === 'string') {
      samples.push(meta);
    }
  }
  for (let i = 0; i < samples.length; i++) {
    for (let j = i + 1; j < samples.length; j++) {
      const a = samples[i];
      const b = samples[j];
      const overlap = Math.min(a.normPrefix.length, b.normPrefix.length);
      if (a.normPrefix.slice(0, overlap) !== b.normPrefix.slice(0, overlap)) {
        return true;
      }
      if (!a.truncated && b.truncated && a.normPrefix.length < b.normPrefix.length) {
        return true;
      }
      if (a.truncated && !b.truncated && b.normPrefix.length < a.normPrefix.length) {
        return true;
      }
    }
  }
  return false;
}

function classifyDuplicateStatus(copyHashes, prefixLookup = null) {
  if (!Array.isArray(copyHashes) || copyHashes.length <= 1) return 'unique';
  const physical = deduplicatePhysicalCopies(copyHashes);
  if (physical.length <= 1) return 'unique';
  const hashes = physical.map((c) => c.hash);
  if (hashes.every((h) => typeof h === 'string' && h.length > 0)) {
    return new Set(hashes).size === 1 ? 'identical' : 'override';
  }
  const known = new Set(hashes.filter((h) => typeof h === 'string' && h.length > 0));
  if (known.size > 1) return 'override';
  if (hasConfirmedPrefixDifference(physical, prefixLookup)) return 'override';
  return 'unverified';
}

/**
 * Parse YAML frontmatter (`name`, `description`, `version`, `author`, `source`, and nested `metadata.*`) from a SKILL.md file.
 */
export function parseSkillFrontmatter(text, fallbackName = 'unknown') {
  const result = {
    name: fallbackName,
    description: '',
    version: null,
    author: null,
    source: null,
  };
  if (typeof text !== 'string' || !text) return result;
  const lines = text.split(/\r?\n/);
  if (lines.length < 3 || lines[0].trim() !== '---') return result;

  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) return result;

  let inMetadata = false;
  let metadataIndent = 0;
  let inDescBlock = false;
  let descBlockIndent = 0;
  const descLines = [];

  for (let i = 1; i < endIdx; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const indent = raw.length - raw.trimStart().length;

    if (inDescBlock) {
      if (!trimmed) {
        descLines.push('');
        continue;
      }
      if (indent > descBlockIndent) {
        descLines.push(trimmed);
        continue;
      }
      inDescBlock = false;
      if (descLines.length > 0) {
        result.description = descLines.join(' ').replace(/\s+/g, ' ').trim();
      }
    }

    if (!trimmed || trimmed.startsWith('#')) continue;

    if (inMetadata && indent <= metadataIndent) {
      inMetadata = false;
    }

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const rawVal = trimmed.slice(colonIdx + 1).trim();

    if (indent === 0) {
      if (key === 'metadata' && !rawVal) {
        inMetadata = true;
        metadataIndent = indent;
        continue;
      }
      if (key === 'name') {
        const val = stripYamlScalar(rawVal);
        if (val) result.name = val;
      } else if (key === 'description') {
        if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
          inDescBlock = true;
          descBlockIndent = indent;
          descLines.length = 0;
        } else {
          const val = stripYamlScalar(rawVal);
          if (val) result.description = val.replace(/\s+/g, ' ').trim();
        }
      } else if (key === 'version') {
        const val = stripYamlScalar(rawVal);
        if (val) result.version = val;
      } else if (key === 'author') {
        const val = stripYamlScalar(rawVal);
        if (val) result.author = val;
      } else if (key === 'source') {
        const val = stripYamlScalar(rawVal);
        if (val) result.source = sanitizeDisplayUrl(val);
      }
    } else if (inMetadata) {
      if (key === 'version' && !result.version) {
        const val = stripYamlScalar(rawVal);
        if (val) result.version = val;
      } else if (key === 'author' && !result.author) {
        const val = stripYamlScalar(rawVal);
        if (val) result.author = val;
      } else if (key === 'source' && !result.source) {
        const val = stripYamlScalar(rawVal);
        if (val) result.source = sanitizeDisplayUrl(val);
      }
    }
  }

  if (inDescBlock && descLines.length > 0) {
    result.description = descLines.join(' ').replace(/\s+/g, ' ').trim();
  }

  return result;
}

const ALLOWED_DISPLAY_URL_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);

/**
 * Redact embedded credentials (userinfo, query parameter values, and fragments) from MCP endpoint URLs before display/export.
 * Any malformed or unsupported URL-like string is replaced with `(redacted URL)` rather than returned verbatim.
 */
export function sanitizeDisplayUrl(raw) {
  if (!raw || typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  const looksLikeUrlOrSensitive =
    /:\/\//.test(trimmed) || trimmed.includes('?') || trimmed.includes('@') || trimmed.includes('#');
  if (!looksLikeUrlOrSensitive) return trimmed;
  if (/\s/.test(trimmed)) return '(redacted URL)';
  try {
    const u = new URL(trimmed);
    if (!ALLOWED_DISPLAY_URL_PROTOCOLS.has(u.protocol.toLowerCase())) {
      return '(redacted URL)';
    }
    if (u.username || u.password) {
      u.username = 'REDACTED';
      u.password = '';
    }
    if (u.search) {
      const rawParts = u.search.slice(1).split('&').filter(Boolean);
      const redactedParts = rawParts.map((part) => {
        const eqIdx = part.indexOf('=');
        return eqIdx > 0 ? `${part.slice(0, eqIdx)}=REDACTED` : 'REDACTED';
      });
      u.search = redactedParts.length > 0 ? `?${redactedParts.join('&')}` : '';
    } else {
      u.search = '';
    }
    if (u.hash) {
      u.hash = '';
    }
    return u.toString();
  } catch {
    return '(redacted URL)';
  }
}

function canonicalizeForFingerprint(val) {
  if (val === null || val === undefined) return null;
  if (typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(canonicalizeForFingerprint);
  const out = {};
  for (const k of Object.keys(val).sort()) {
    out[k] = canonicalizeForFingerprint(val[k]);
  }
  return out;
}

function computeMcpConfigFingerprint(name, cfg, entry, projectPath = null) {
  const rawCmd = Array.isArray(cfg?.command)
    ? cfg.command
    : typeof cfg?.command === 'string'
      ? cfg.command.trim()
      : null;
  let effectiveCmd = rawCmd;
  if (typeof rawCmd === 'string' && projectPath && isWorkspaceRelativePath(rawCmd)) {
    effectiveCmd = path.resolve(projectPath, rawCmd);
  } else if (
    Array.isArray(rawCmd) &&
    typeof rawCmd[0] === 'string' &&
    projectPath &&
    isWorkspaceRelativePath(rawCmd[0].trim())
  ) {
    effectiveCmd = [path.resolve(projectPath, rawCmd[0].trim()), ...rawCmd.slice(1)];
  }
  const rawUrl = extractUrlString(cfg);
  const envObj =
    cfg?.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)
      ? cfg.env
      : cfg?.environment && typeof cfg.environment === 'object' && !Array.isArray(cfg.environment)
        ? cfg.environment
        : null;
  const headersObj =
    cfg?.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers) ? cfg.headers : null;
  const payload = {
    name: String(name || '').trim().toLowerCase(),
    transport: normalizeTransport(entry.transport),
    command: effectiveCmd,
    args: Array.isArray(cfg?.args) ? cfg.args : null,
    cwd: typeof cfg?.cwd === 'string' ? cfg.cwd.trim() : null,
    url: rawUrl,
    env: canonicalizeForFingerprint(envObj),
    headers: canonicalizeForFingerprint(headersObj),
    enabled: entry.enabled !== false,
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

/**
 * Extract MCP server entries from a parsed JSON config object safely (resilient to malformed `command`/`command[0]`).
 * Also discovers Claude Code project-scoped MCP servers under `projects[<dir>].mcpServers` without duplicating
 * identical global entries (deduplicated via private pre-redaction config fingerprints).
 */
export function extractJsonMcpServers(obj, sourceLabel, filePath, opts = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  const pathResolver = opts.pathResolver || createPathCommandResolver(opts);
  const homeDir = opts.homeDir || HOME;
  const winExts = IS_WIN ? getWinPathExts(opts.pathExt) : null;
  const resolvedHarnessId = inferHarnessId(sourceLabel, opts.harnessId || null);
  const out = [];

  const buildServerList = (rootObj, entrySource, extra = {}) => {
    if (!rootObj || typeof rootObj !== 'object' || Array.isArray(rootObj)) return [];
    const list = [];
    const disabledNames = extra.disabledNames || null;
    for (const [name, cfg] of Object.entries(rootObj)) {
      if (typeof name !== 'string' || !name.trim()) continue;
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      const trimmedName = name.trim();
      const url = extractUrlString(cfg);
      const serverPathEnv = extractServerPathEnv(cfg);
      const serverPathResolver = serverPathEnv
        ? (cmdName) => {
            if (typeof cmdName !== 'string' || !cmdName.trim()) return null;
            const extraDirs = parsePathEnvDirs(serverPathEnv)
              .map((d) => expandHomePath(d, homeDir))
              .filter((d) => !(IS_WIN && isWslUncPath(d)));
            const hit = findExecutableInDirs(cmdName.trim(), extraDirs, winExts);
            return hit ? hit.path : null;
          }
        : pathResolver;
      const isDisabled =
        cfg.disabled === true ||
        cfg.enabled === false ||
        Boolean(disabledNames && disabledNames.has(trimmedName.toLowerCase()));
      const entry = buildMcpEntry({
        name: trimmedName,
        source: entrySource,
        harnessId: resolvedHarnessId,
        configPath: filePath,
        rawCommand: cfg.command,
        rawUrl: url,
        rawTransport: cfg.type ?? cfg.transport,
        enabled: !isDisabled,
        disabled: isDisabled,
        scope: extra.scope || null,
        projectPath: extra.projectPath || null,
        projectIsRemote: Boolean(extra.projectIsRemote),
        pathResolver: serverPathResolver,
        homeDir,
        winExts,
      });
      const fingerprint = computeMcpConfigFingerprint(trimmedName, cfg, entry, extra.projectPath || null);
      list.push({ entry, fingerprint });
    }
    return list;
  };

  const globalRoot = obj.mcpServers || obj.mcp_servers || obj.mcp || null;
  const globalRecords = buildServerList(globalRoot, sourceLabel);
  const globalFingerprints = new Set(globalRecords.map((r) => r.fingerprint));
  for (const r of globalRecords) out.push(r.entry);

  if (opts.includeProjects !== false && obj.projects && typeof obj.projects === 'object' && !Array.isArray(obj.projects)) {
    const seenProjects = new Set();
    for (const [rawProjDir, projCfg] of Object.entries(obj.projects)) {
      if (typeof rawProjDir !== 'string' || !rawProjDir.trim()) continue;
      if (!projCfg || typeof projCfg !== 'object' || Array.isArray(projCfg)) continue;

      const projRoot = projCfg.mcpServers || projCfg.mcp_servers || null;
      if (!projRoot || typeof projRoot !== 'object' || Array.isArray(projRoot)) continue;

      // Use the exact project key for filesystem existence checks (preserving trailing spaces/backslashes on POSIX)
      // and walk symlink components safely so ancestor links to SMB/WSL shares are never probed.
      const exactProjPath = expandHomePath(rawProjDir, homeDir);
      let projectIsRemote = isRemoteOrWslUncPath(rawProjDir) || isRemoteOrWslUncPath(exactProjPath);
      if (!projectIsRemote) {
        const projRes = resolveLocalPathSafe(exactProjPath, { rejectProtectedAuth: false });
        if (projRes.ok) {
          if (!projRes.isDirectory) continue;
        } else if (projRes.reason === 'not-found' || projRes.reason === 'broken-symlink') {
          continue;
        } else if (projRes.reason === 'remote-unc') {
          projectIsRemote = true;
        }
        // Retain projects with remote-unc or indeterminate access errors (e.g. EACCES/EPERM) rather than dropping them.
      }

      const isWinDriveRoot = IS_WIN && /^[A-Za-z]:[\\/]+$/.test(exactProjPath);
      const effectiveProjPath = isWinDriveRoot
        ? `${exactProjPath.slice(0, 2)}\\`
        : IS_WIN
          ? exactProjPath.replace(/[\\/]+$/, '') || exactProjPath
          : exactProjPath.replace(/\/+$/, '') || exactProjPath;
      const projDedupKey = IS_WIN ? effectiveProjPath.toLowerCase() : effectiveProjPath;
      if (seenProjects.has(projDedupKey)) continue;
      seenProjects.add(projDedupKey);

      const projBase = path.basename(effectiveProjPath) || effectiveProjPath;
      const projSource = `${sourceLabel} (project: ${projBase})`;
      const disabledNames = new Set(
        Array.isArray(projCfg.disabledMcpjsonServers)
          ? projCfg.disabledMcpjsonServers
              .filter((n) => typeof n === 'string' && n.trim())
              .map((n) => n.trim().toLowerCase())
          : []
      );
      const projRecords = buildServerList(projRoot, projSource, {
        scope: 'project',
        projectPath: effectiveProjPath,
        projectIsRemote,
        disabledNames,
      });
      for (const rec of projRecords) {
        if (globalFingerprints.has(rec.fingerprint)) continue;
        out.push(rec.entry);
      }
    }
  }

  return out;
}

/**
 * Normalize an MCP server name to a canonical identifier for cross-harness grouping.
 */
export function canonicalizeMcpName(name) {
  if (typeof name !== 'string' || !name.trim()) return 'unknown';
  let s = name.trim().toLowerCase();
  if (s.startsWith('@') && s.includes('/')) {
    const slash = s.indexOf('/');
    const scope = s.slice(1, slash);
    const pkg = s.slice(slash + 1);
    s = /^(?:mcp|mcp-server|server)$/.test(pkg) && scope ? scope : pkg;
  }
  s = s.replace(/[\s_]+/g, '-');
  const stripped = s
    .replace(/^mcp-server-/, '')
    .replace(/^server-/, '')
    .replace(/^mcp-/, '')
    .replace(/-mcp-server$/, '')
    .replace(/-mcp$/, '')
    .replace(/-server$/, '');
  return stripped || s;
}

function normalizeInstalledMcpHarnesses(installedHarnesses) {
  if (!Array.isArray(installedHarnesses)) return [];
  const out = [];
  const seen = new Set();
  for (const item of installedHarnesses) {
    let rawId = null;
    if (typeof item === 'string') {
      rawId = item;
    } else if (item && typeof item === 'object') {
      if (item.installed === false) continue;
      rawId = item.id || item.harnessId || item.name || null;
    }
    if (!rawId) continue;
    const id = inferHarnessId(null, rawId);
    if (!MCP_CAPABLE_HARNESS_SET.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Group MCP servers by canonical normalized name and compute cross-harness sync matrix & issue status.
 */
export function groupMcpServers(mcps = [], installedHarnesses = []) {
  const installedIds = normalizeInstalledMcpHarnesses(installedHarnesses);
  const byCanonical = new Map();

  for (const entry of Array.isArray(mcps) ? mcps : []) {
    if (!entry || typeof entry !== 'object') continue;
    const canonicalName = canonicalizeMcpName(entry.name);
    if (!byCanonical.has(canonicalName)) {
      byCanonical.set(canonicalName, []);
    }
    byCanonical.get(canonicalName).push(entry);
  }

  const groups = [];
  for (const [canonicalName, entries] of byCanonical.entries()) {
    const harnesses = [];
    const harnessSet = new Set();
    const transports = [];
    const transportSet = new Set();
    const activeTransports = [];
    const activeTransportSet = new Set();
    const statuses = new Set();
    let brokenCount = 0;
    let activeCount = 0;

    for (const e of entries) {
      const hId = inferHarnessId(e.source, e.harnessId);
      if (hId && hId !== 'unknown' && !harnessSet.has(hId)) {
        harnessSet.add(hId);
        harnesses.push(hId);
      }
      const normT = normalizeTransport(e.transport);
      if (!transportSet.has(normT)) {
        transportSet.add(normT);
        transports.push(normT);
      }
      const isDisabled = e.enabled === false || e.disabled === true || e.status === 'disabled';
      if (isDisabled) continue;
      activeCount++;
      if (!activeTransportSet.has(normT)) {
        activeTransportSet.add(normT);
        activeTransports.push(normT);
      }
      const isBroken = Boolean(e.broken || e.commandMissing || e.urlMissing || e.status === 'broken');
      if (isBroken) brokenCount++;
      statuses.add(isBroken ? 'broken' : e.status || 'ok');
    }

    const allDisabled = entries.length > 0 && activeCount === 0;
    const transportMismatch = !allDisabled && activeTransports.length > 1;
    const statusMismatch = !allDisabled && statuses.size > 1;
    const hasIssues = !allDisabled && (brokenCount > 0 || transportMismatch || statusMismatch);
    const status = allDisabled
      ? 'disabled'
      : brokenCount > 0
        ? 'broken'
        : transportMismatch || statusMismatch
          ? 'mismatch'
          : 'ok';
    const transport = allDisabled
      ? transports.length > 1
        ? 'mixed'
        : transports[0] || 'stdio'
      : transportMismatch
        ? 'mixed'
        : activeTransports[0] || transports[0] || 'stdio';
    const missingHarnesses = installedIds.filter((id) => !harnessSet.has(id));

    // Prefer a clean display name matching the canonical name if present, else shortest entry name.
    const exactMatch = entries.find((e) => typeof e.name === 'string' && e.name.toLowerCase() === canonicalName);
    const displayName =
      exactMatch?.name ||
      entries
        .map((e) => e.name)
        .filter((n) => typeof n === 'string' && n.trim())
        .sort((a, b) => a.length - b.length)[0] ||
      canonicalName;

    groups.push({
      canonicalName,
      displayName,
      transport,
      transports,
      harnesses,
      missingHarnesses,
      entries,
      brokenCount,
      transportMismatch,
      hasIssues,
      status,
    });
  }

  return groups.sort((a, b) => a.canonicalName.localeCompare(b.canonicalName));
}

/**
 * Scan global and workspace-level agent rules/instructions files (read-only metadata; never reads secret/auth files).
 */
export function scanRulesFiles({ homeDir, cwd } = {}) {
  const home = homeDir || HOME;
  const workDir = cwd !== undefined ? cwd : process.cwd();
  const hermesLocalAppData = !homeDir && IS_WIN ? path.join(LOCAL_APPDATA, 'hermes') : null;

  const candidates = [
    {
      id: 'rule-global-claude',
      fileName: 'CLAUDE.md',
      path: path.join(home, '.claude', 'CLAUDE.md'),
      harness: 'Claude Code',
      harnessId: 'claude',
      scope: 'global',
    },
    {
      id: 'rule-global-codex',
      fileName: 'AGENTS.md',
      path: path.join(home, '.codex', 'AGENTS.md'),
      harness: 'Codex',
      harnessId: 'codex',
      scope: 'global',
    },
    {
      id: 'rule-global-agents',
      fileName: 'AGENTS.md',
      path: path.join(home, '.agents', 'AGENTS.md'),
      harness: 'Shared Agents',
      harnessId: 'agents',
      scope: 'global',
    },
    {
      id: 'rule-global-gemini',
      fileName: 'GEMINI.md',
      path: path.join(home, '.gemini', 'GEMINI.md'),
      harness: 'Gemini / Antigravity',
      harnessId: 'gemini',
      scope: 'global',
    },
    {
      id: 'rule-global-opencode',
      fileName: 'AGENTS.md',
      path: path.join(home, '.config', 'opencode', 'AGENTS.md'),
      harness: 'OpenCode',
      harnessId: 'opencode',
      scope: 'global',
    },
  ];

  const hermesRoots = [path.join(home, '.hermes')];
  if (hermesLocalAppData && normalizeFsPath(hermesLocalAppData) !== normalizeFsPath(hermesRoots[0])) {
    hermesRoots.push(hermesLocalAppData);
  }
  for (let idx = 0; idx < hermesRoots.length; idx++) {
    const hRoot = hermesRoots[idx];
    const suffix = idx === 0 ? '' : '-local';
    for (const file of ['SOUL.md', 'MEMORY.md', 'USER.md']) {
      candidates.push({
        id: `rule-global-hermes-${file.replace(/\.md$/i, '').toLowerCase()}${suffix}`,
        fileName: file,
        path: path.join(hRoot, file),
        harness: 'Hermes Agent',
        harnessId: 'hermes',
        scope: 'global',
      });
    }
    const memDir = path.join(hRoot, 'memories');
    for (const file of ['SOUL.md', 'MEMORY.md', 'USER.md']) {
      candidates.push({
        id: `rule-global-hermes-memories-${file.replace(/\.md$/i, '').toLowerCase()}${suffix}`,
        fileName: file,
        path: path.join(memDir, file),
        harness: 'Hermes Agent',
        harnessId: 'hermes',
        scope: 'global',
      });
    }
  }

  if (typeof workDir === 'string' && workDir.trim()) {
    candidates.push(
      {
        id: 'rule-workspace-agents',
        fileName: 'AGENTS.md',
        path: path.join(workDir, 'AGENTS.md'),
        harness: 'Shared Agents',
        harnessId: 'agents',
        scope: 'workspace',
      },
      {
        id: 'rule-workspace-claude',
        fileName: 'CLAUDE.md',
        path: path.join(workDir, 'CLAUDE.md'),
        harness: 'Claude Code',
        harnessId: 'claude',
        scope: 'workspace',
      },
      {
        id: 'rule-workspace-gemini',
        fileName: 'GEMINI.md',
        path: path.join(workDir, 'GEMINI.md'),
        harness: 'Gemini / Antigravity',
        harnessId: 'gemini',
        scope: 'workspace',
      }
    );
  }

  const seenPaths = new Set();
  const rules = [];
  const truncatedRulePaths = new Set();
  for (const cand of candidates) {
    const norm = normalizeFsPath(cand.path);
    if (seenPaths.has(norm)) continue;
    const resolvedTarget = resolveSymlinkTargetSafe(cand.path);
    if (!resolvedTarget || isProtectedAuthFile(cand.path) || isProtectedAuthFile(resolvedTarget)) {
      continue;
    }
    const st = statSafe(resolvedTarget);
    if (!st || !st.isFile()) continue;
    seenPaths.add(norm);
    const readTarget = resolvedTarget;
    const hashInfo = readFileHashInfoSingleFd(readTarget);
    if (hashInfo.truncated) truncatedRulePaths.add(norm);
    rules.push({
      id: cand.id,
      fileName: cand.fileName,
      path: cand.path,
      realPath: readTarget,
      harness: cand.harness,
      harnessId: cand.harnessId,
      scope: cand.scope,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      modifiedAt: new Date(st.mtimeMs).toISOString(),
      contentHash: hashInfo.hash,
    });
  }

  // Group rules by filename to attach content-hash diff-aware duplicate/override status (#81)
  const rulesByFileName = new Map();
  for (const r of rules) {
    const key = String(r.fileName || '').toLowerCase();
    if (!rulesByFileName.has(key)) rulesByFileName.set(key, []);
    rulesByFileName.get(key).push(r);
  }
  for (const r of rules) {
    const peers = rulesByFileName.get(String(r.fileName || '').toLowerCase()) || [r];
    const orderedPeers = [r, ...peers.filter((p) => p !== r)];
    const copyHashes = orderedPeers.map((p) => ({
      path: p.path,
      realPath: p.realPath,
      scope: p.scope,
      hash: p.contentHash,
      ...(truncatedRulePaths.has(normalizeFsPath(p.path)) ? { truncated: true } : {}),
    }));
    const duplicateStatus = classifyDuplicateStatus(copyHashes);
    const anyTruncated = copyHashes.some((c) => Boolean(c.truncated));
    r.copyHashes = copyHashes;
    r.duplicateStatus = duplicateStatus;
    r.isIdenticalDuplicate = duplicateStatus === 'identical';
    r.isOverride = duplicateStatus === 'override';
    if (anyTruncated) r.truncated = true;
  }

  return rules;
}

const HOOK_SCRIPT_RUNNERS = new Set([
  'node',
  'node.exe',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'bash',
  'bash.exe',
  'sh',
  'zsh',
  'pwsh',
  'pwsh.exe',
  'powershell',
  'powershell.exe',
  'bun',
  'bun.exe',
  'deno',
  'deno.exe',
  'tsx',
  'ruby',
  'perl',
]);

const RUNNER_INLINE_CODE_FLAGS = new Set([
  '-e',
  '--eval',
  '-c',
  '-m',
  '-p',
  '--print',
  '-command',
  '--command',
  '-encodedcommand',
  '-enc',
  '-ec',
]);

const RUNNER_VALUE_FLAGS = {
  node: new Set([
    '-r',
    '-C',
    '--require',
    '--import',
    '--loader',
    '--experimental-loader',
    '--env-file',
    '--env-file-if-exists',
    '--conditions',
    '--title',
    '--redirect-warnings',
    '--input-type',
    '--test-name-pattern',
    '--test-reporter',
    '--test-reporter-destination',
    '--watch-path',
    '--cpu-prof-dir',
    '--cpu-prof-name',
    '--heap-prof-dir',
    '--heap-prof-name',
    '--diagnostic-dir',
    '--openssl-config',
    '--icu-data-dir',
  ]),
  python: new Set(['-W', '-X', '--check-hash-based-pycs']),
  shell: new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']),
  pwsh: new Set([
    '-executionpolicy',
    '-ep',
    '-windowstyle',
    '-w',
    '-inputformat',
    '-if',
    '-outputformat',
    '-of',
    '-configurationname',
    '-workingdirectory',
    '-wd',
    '-custompipename',
    '-settingsfile',
  ]),
  bun: new Set([
    '-r',
    '-c',
    '--preload',
    '--env-file',
    '--cwd',
    '--config',
    '--conditions',
    '--define',
    '--loader',
    '--tsconfig-override',
  ]),
  deno: new Set([
    '-c',
    '--config',
    '--import-map',
    '--lock',
    '--env-file',
    '--cert',
    '--seed',
    '--location',
  ]),
  ruby: new Set(['-I', '-r', '-C', '-E', '-K', '-F']),
  perl: new Set(['-I', '-M', '-m', '-x']),
};

function getRunnerFamily(baseName) {
  if (baseName === 'node' || baseName === 'node.exe' || baseName === 'tsx') return 'node';
  if (baseName.startsWith('python')) return 'python';
  if (baseName === 'bash' || baseName === 'bash.exe' || baseName === 'sh' || baseName === 'zsh') return 'shell';
  if (baseName.startsWith('pwsh') || baseName.startsWith('powershell')) return 'pwsh';
  if (baseName === 'bun' || baseName === 'bun.exe') return 'bun';
  if (baseName === 'deno' || baseName === 'deno.exe') return 'deno';
  if (baseName === 'ruby') return 'ruby';
  if (baseName === 'perl') return 'perl';
  return null;
}

const RUNNER_INLINE_SHORT_FLAGS = {
  node: new Set(['e', 'p']),
  python: new Set(['c', 'm']),
  shell: new Set(['c']),
  bun: new Set(['e', 'p']),
  deno: new Set(['e', 'p']),
  ruby: new Set(['e']),
  perl: new Set(['e', 'E']),
};

// Short flags that accept an optional attached value in the same token (e.g. `perl -isave`, `ruby -ibak`)
// without consuming the following argv token.
const RUNNER_ATTACHED_VALUE_SHORT_FLAGS = {
  ruby: new Set(['i']),
  perl: new Set(['i', 'F', 'C']),
};

// Runners that accept single-dash multi-letter options (e.g. `node -expose-gc`, `node -prof`):
// only treat a multi-char single-dash token as a short-flag cluster if every char is a known short flag.
const RUNNER_VALID_SHORT_CLUSTER_CHARS = {
  node: new Set(['c', 'C', 'e', 'h', 'i', 'p', 'r', 'v']),
  bun: new Set(['b', 'c', 'e', 'h', 'i', 'p', 'r', 'v']),
  deno: new Set(['c', 'e', 'h', 'p', 'v']),
};

// Bash accepts single-dash long options (e.g. `bash -restricted`, `bash -login`, `bash -norc`)
// which must not be misread as short-flag clusters containing `c`.
const SHELL_SINGLE_DASH_LONG_OPTS = new Set([
  '-debugger',
  '-dump-po-strings',
  '-dump-strings',
  '-help',
  '-init-file',
  '-login',
  '-noediting',
  '-noprofile',
  '-norc',
  '-posix',
  '-pretty-print',
  '-rcfile',
  '-restricted',
  '-rpm-requires',
  '-verbose',
  '-version',
  '-wordexp',
]);

function isRunnerInlineCodeFlag(family, arg) {
  if (typeof arg !== 'string' || !arg.startsWith('-')) return false;
  const lowerArg = arg.toLowerCase();
  const lowerFlagName = lowerArg.includes('=') ? lowerArg.slice(0, lowerArg.indexOf('=')) : lowerArg;
  const exactFlagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;

  if (family === 'pwsh') {
    return (
      lowerFlagName === '-c' ||
      lowerFlagName === '-command' ||
      lowerFlagName === '--command' ||
      lowerFlagName === '-encodedcommand' ||
      lowerFlagName === '-enc' ||
      lowerFlagName === '-ec'
    );
  }
  if (arg.startsWith('--')) {
    if (family === 'node' || family === 'bun' || family === 'deno') {
      return lowerFlagName === '--eval' || lowerFlagName === '--print';
    }
    return false;
  }
  if (family === 'shell' && SHELL_SINGLE_DASH_LONG_OPTS.has(lowerFlagName)) {
    return false;
  }

  const inlineShorts = family ? RUNNER_INLINE_SHORT_FLAGS[family] : null;
  if (!inlineShorts) {
    return RUNNER_INLINE_CODE_FLAGS.has(lowerFlagName);
  }

  if (exactFlagName.length === 2) {
    return inlineShorts.has(exactFlagName[1]);
  }

  if (arg.length > 2) {
    const allowedClusterChars = RUNNER_VALID_SHORT_CLUSTER_CHARS[family];
    if (allowedClusterChars) {
      for (let k = 1; k < arg.length; k++) {
        if (!allowedClusterChars.has(arg[k])) return false;
      }
    }
    const valueFlags = RUNNER_VALUE_FLAGS[family];
    const attachedValueFlags = RUNNER_ATTACHED_VALUE_SHORT_FLAGS[family];
    for (let k = 1; k < arg.length; k++) {
      const ch = arg[k];
      if (!/[A-Za-z]/.test(ch)) break;
      if (inlineShorts.has(ch)) return true;
      if ((valueFlags && valueFlags.has(`-${ch}`)) || (attachedValueFlags && attachedValueFlags.has(ch))) {
        return false;
      }
    }
  }
  return false;
}

const SCRIPT_FILE_EXT_RE = /\.(?:js|mjs|cjs|ts|mts|cts|sh|bash|zsh|py|ps1|bat|cmd|rb|pl)$/i;
const CLAUDE_PROJECT_DIR_VAR_RE = /\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b/;

function tokenizeSimpleCommand(cmd) {
  const tokens = [];
  if (typeof cmd !== 'string') return tokens;
  let i = 0;
  const len = cmd.length;
  while (i < len) {
    while (i < len && /\s/.test(cmd[i])) i++;
    if (i >= len) break;
    let tok = '';
    while (i < len && !/\s/.test(cmd[i])) {
      const ch = cmd[i];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i++;
        while (i < len && cmd[i] !== quote) {
          if (cmd[i] === '\\' && quote === '"' && i + 1 < len && (cmd[i + 1] === '"' || cmd[i + 1] === '\\')) {
            tok += cmd[i + 1];
            i += 2;
            continue;
          }
          tok += cmd[i++];
        }
        if (i < len && cmd[i] === quote) i++;
      } else {
        tok += cmd[i++];
      }
    }
    if (tok) tokens.push(tok);
  }
  return tokens;
}

function expandKnownHookVars(rawPath, homeDir, workDir) {
  let out = String(rawPath || '').trim();
  if (/^~[\\/]/.test(out)) {
    out = path.join(homeDir, out.slice(2));
  }
  if (workDir) {
    out = out.replace(/\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b/g, workDir);
  }
  if (homeDir) {
    out = out.replace(/\$\{HOME\}|\$HOME\b/g, homeDir);
  }
  return out;
}

function hasUnexpandedShellVar(p) {
  return /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|%[A-Za-z_][A-Za-z0-9_]*%|\$\(/.test(p);
}

function detectBrokenHookScript(rawCommand, { homeDir, baseDir, workDir, scope = 'Workspace' }) {
  const tokens = Array.isArray(rawCommand)
    ? rawCommand.map((t) => String(t ?? '').trim()).filter(Boolean)
    : typeof rawCommand === 'string' && rawCommand.trim()
      ? tokenizeSimpleCommand(rawCommand.trim())
      : [];
  if (tokens.length === 0) {
    return { broken: false, issue: null };
  }
  let idx = 0;
  // Skip leading ENV=VAL assignments
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    idx++;
  }
  if (idx >= tokens.length) return { broken: false, issue: null };

  const first = tokens[idx];
  const firstBase = path.basename(first).toLowerCase();
  let candidateScript = null;
  let invokedDirectly = false;

  if (HOOK_SCRIPT_RUNNERS.has(firstBase)) {
    const runnerFamily = getRunnerFamily(firstBase);
    const valueFlags = runnerFamily ? RUNNER_VALUE_FLAGS[runnerFamily] : null;
    for (let j = idx + 1; j < tokens.length; j++) {
      const arg = tokens[j];
      if (!arg) continue;
      const lowerArg = arg.toLowerCase();
      if (isRunnerInlineCodeFlag(runnerFamily, arg)) {
        // Inline snippet execution (e.g. `node -e "..."`, `bash -lc "..."`), not a script file path
        return { broken: false, issue: null };
      }
      if (arg === '--') {
        if (j + 1 < tokens.length) candidateScript = tokens[j + 1];
        break;
      }
      if (runnerFamily === 'pwsh' && (lowerArg === '-file' || lowerArg === '-f')) {
        if (j + 1 < tokens.length) candidateScript = tokens[j + 1];
        break;
      }
      if ((runnerFamily === 'bun' || runnerFamily === 'deno') && lowerArg === 'run') {
        continue;
      }
      if (arg.startsWith('-') || (runnerFamily === 'shell' && (arg === '+o' || arg === '+O'))) {
        const flagLookup = runnerFamily === 'pwsh' || arg.startsWith('--') ? lowerArg : arg;
        if (!arg.includes('=') && valueFlags && valueFlags.has(flagLookup)) {
          // Skip the value argument belonging to this option (e.g. `node --require ./preload.js ./entry.js`)
          j++;
        } else if (
          runnerFamily !== 'pwsh' &&
          arg.startsWith('-') &&
          !arg.startsWith('--') &&
          !arg.includes('=') &&
          arg.length > 2 &&
          valueFlags
        ) {
          const attachedValueFlags = RUNNER_ATTACHED_VALUE_SHORT_FLAGS[runnerFamily];
          for (let k = 1; k < arg.length; k++) {
            const ch = arg[k];
            if (!/[A-Za-z]/.test(ch)) break;
            if (attachedValueFlags && attachedValueFlags.has(ch)) break;
            if (valueFlags.has(`-${ch}`)) {
              if (k === arg.length - 1) j++;
              break;
            }
          }
        }
        continue;
      }
      if (
        isAbsolutePathAnyPlatform(arg) ||
        /^~[\\/]/.test(arg) ||
        arg.includes('/') ||
        arg.includes('\\') ||
        SCRIPT_FILE_EXT_RE.test(arg)
      ) {
        candidateScript = arg;
      }
      break;
    }
  } else if (
    isAbsolutePathAnyPlatform(first) ||
    /^~[\\/]/.test(first) ||
    /^\.\.?[\\/]/.test(first) ||
    first.includes('/') ||
    first.includes('\\')
  ) {
    candidateScript = first;
    invokedDirectly = true;
  }

  if (!candidateScript) return { broken: false, issue: null };
  const referencesProjectDir = CLAUDE_PROJECT_DIR_VAR_RE.test(candidateScript);
  const expanded = expandKnownHookVars(candidateScript, homeDir, workDir);
  if (hasUnexpandedShellVar(expanded)) return { broken: false, issue: null };
  // Never probe remote SMB/UNC or WSL UNC network shares automatically during scans
  if (isRemoteOrWslUncPath(expanded)) {
    return { broken: false, issue: null };
  }

  const isAbs = isAbsolutePathAnyPlatform(expanded);
  let resolved;
  if (isAbs) {
    resolved = expanded;
  } else if (scope === 'Global') {
    // Global hooks may resolve relative scripts against the active project workDir at runtime.
    // Probe workDir first (and baseDir if distinct); if still absent, treat relative global target as unverified.
    const candidates = [];
    if (workDir) candidates.push(path.resolve(workDir, expanded));
    if (baseDir && (!workDir || normalizeFsPath(baseDir) !== normalizeFsPath(workDir))) {
      candidates.push(path.resolve(baseDir, expanded));
    }
    const found = candidates.find((cand) => {
      const s = statSafe(cand);
      return Boolean(s && s.isFile());
    });
    if (!found) {
      return { broken: false, issue: null };
    }
    resolved = found;
  } else {
    resolved = baseDir ? path.resolve(baseDir, expanded) : expanded;
  }

  const st = statSafe(resolved);
  if (st && st.isFile()) {
    if (invokedDirectly && !IS_WIN) {
      try {
        fs.accessSync(resolved, fs.constants.X_OK);
      } catch {
        return {
          broken: true,
          issue: `Hook script is not executable: ${redactHookDisplayText(candidateScript)}`,
        };
      }
    }
    return { broken: false, issue: null };
  }
  if (scope === 'Global' && referencesProjectDir) {
    return { broken: false, issue: null };
  }
  return {
    broken: true,
    issue: `Missing hook script: ${redactHookDisplayText(candidateScript)}`,
  };
}

function listMarkdownOrPluginFiles(dirPath, allowedExts = null, maxDepth = 2) {
  const results = [];
  function walk(cur, depth, prefix) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith('.')) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          walk(full, depth + 1, prefix ? `${prefix}/${entry.name}` : entry.name);
        }
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (allowedExts) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!allowedExts.has(ext)) continue;
      }
      results.push({
        fullPath: full,
        relName: prefix ? `${prefix}/${entry.name}` : entry.name,
        fileName: entry.name,
      });
    }
  }
  walk(dirPath, 1, '');
  return results;
}

function parseCodexTomlHooksAndProfiles(text, filePath, homeDir, workDir) {
  const entries = [];
  if (typeof text !== 'string' || !text) return entries;
  const lines = text.split(/\r?\n/);
  let currentSection = null;
  let pendingHookSection = null;
  let hookIdx = 0;

  const flushPendingHook = () => {
    if (!pendingHookSection || !pendingHookSection.command) {
      pendingHookSection = null;
      return;
    }
    const { event, command, enabled } = pendingHookSection;
    const isEnabled = enabled !== false;
    const check = isEnabled
      ? detectBrokenHookScript(command, { homeDir, baseDir: workDir || homeDir, workDir, scope: 'Global' })
      : { broken: false, issue: null };
    entries.push({
      id: `hook:codex:${event}:${++hookIdx}`,
      kind: 'hook',
      harness: 'codex',
      name: event,
      event,
      scope: 'Global',
      path: filePath,
      command: redactHookDisplayText(command),
      enabled: isEnabled,
      broken: check.broken,
      issue: check.issue,
      _rawSig: hashTextNormalized(`hook:${event}:${isEnabled}:${command}`),
    });
    pendingHookSection = null;
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx];
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const secMatch = line.match(/^\[\[?\s*([^\]\r\n]+?)\s*\]\]?$/);
    if (secMatch) {
      flushPendingHook();
      const secName = secMatch[1].trim();
      currentSection = secName;
      const profMatch = secName.match(/^profiles\.["']?([^"'\]]+)["']?$/i);
      if (profMatch) {
        entries.push({
          id: `hook:codex:profile:${profMatch[1]}`,
          kind: 'plugin',
          harness: 'codex',
          name: `profile:${profMatch[1]}`,
          event: 'profile',
          scope: 'Global',
          path: filePath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
        });
      } else if (/^hooks(?:\.|$)/i.test(secName)) {
        const ev = secName.includes('.') ? secName.split('.').slice(1).join('.') : 'hook';
        pendingHookSection = { event: ev, command: null, enabled: true };
      }
      continue;
    }

    // Top-level `notify = [...]` (single-line or multiline, escape-aware) or `notify = "..."` hook command
    if (!currentSection) {
      const notifyMatch = line.match(/^notify\s*=\s*(.*)$/);
      if (notifyMatch) {
        const rhs = notifyMatch[1].trimStart();
        if (rhs.startsWith('[')) {
          const openCol = rawLine.indexOf('[');
          const arrRes = parseTomlStringArray(lines, lineIdx, openCol + 1);
          lineIdx = arrRes.endLineIdx;
          const parts = arrRes.ok ? arrRes.items.filter((s) => typeof s === 'string' && s.length > 0) : [];
          if (parts.length > 0) {
            const check = detectBrokenHookScript(parts, {
              homeDir,
              baseDir: workDir || homeDir,
              workDir,
              scope: 'Global',
            });
            const safeCmd = redactHookDisplayText(formatRedactedCommandForLog(parts[0], parts.slice(1)));
            entries.push({
              id: `hook:codex:notify:${++hookIdx}`,
              kind: 'hook',
              harness: 'codex',
              name: 'notify',
              event: 'notify',
              scope: 'Global',
              path: filePath,
              command: safeCmd,
              enabled: true,
              broken: check.broken,
              issue: check.issue,
              _rawSig: hashTextNormalized(`notify:${JSON.stringify(parts)}`),
            });
          }
          continue;
        }
        const parsedStr = parseTomlStringValue(rhs);
        if (parsedStr && parsedStr.trim()) {
          const rawCmd = parsedStr.trim();
          const check = detectBrokenHookScript(rawCmd, {
            homeDir,
            baseDir: workDir || homeDir,
            workDir,
            scope: 'Global',
          });
          entries.push({
            id: `hook:codex:notify:${++hookIdx}`,
            kind: 'hook',
            harness: 'codex',
            name: 'notify',
            event: 'notify',
            scope: 'Global',
            path: filePath,
            command: redactHookDisplayText(rawCmd),
            enabled: true,
            broken: check.broken,
            issue: check.issue,
            _rawSig: hashTextNormalized(`notify:${rawCmd}`),
          });
        }
      }
      continue;
    }

    // Structural hook sections `[hooks.<event>]` or `[[hooks]]` (only read `command`, `event`, `enabled`/`disabled`, NEVER tokens/keys!)
    if (pendingHookSection) {
      const cmdMatch = line.match(/^command\s*=\s*(.+)$/);
      if (cmdMatch) {
        const val = parseTomlStringValue(cmdMatch[1]);
        if (val && val.trim()) pendingHookSection.command = val.trim();
        continue;
      }
      const evMatch = line.match(/^event\s*=\s*(.+)$/);
      if (evMatch) {
        const val = parseTomlStringValue(evMatch[1]);
        if (val && val.trim()) pendingHookSection.event = val.trim();
        continue;
      }
      const enabledM = line.match(/^enabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
      if (enabledM) {
        pendingHookSection.enabled = enabledM[1].toLowerCase() === 'true';
        continue;
      }
      const disabledM = line.match(/^disabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
      if (disabledM) {
        pendingHookSection.enabled = disabledM[1].toLowerCase() !== 'true';
      }
    }
  }

  flushPendingHook();
  return entries;
}

/**
 * Read-only, secret-redacted inventory of harness hooks, plugins, custom commands,
 * custom agents, and statuslines across Claude Code, Antigravity, OpenCode, Codex, and Cursor (#83).
 */
export function scanHooksAndPlugins(opts = {}) {
  const home = opts.homeDir || HOME;
  const workDir = opts.cwd !== undefined ? opts.cwd : process.cwd();
  const hasDistinctWorkspace =
    typeof workDir === 'string' &&
    workDir.trim().length > 0 &&
    normalizeFsPath(workDir) !== normalizeFsPath(home);

  const items = [];
  const seenIds = new Set();
  const rawSigByItem = new WeakMap();
  const fileBackedItems = new WeakSet();
  const pushItem = (entry, rawSig = null) => {
    let id = entry.id;
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${entry.id}#${suffix++}`;
    }
    seenIds.add(id);
    const { _rawSig, _fileBacked, ...cleanEntry } = entry;
    const finalItem = { ...cleanEntry, id };
    const sig = rawSig || _rawSig || null;
    if (sig) rawSigByItem.set(finalItem, sig);
    if (_fileBacked) fileBackedItems.add(finalItem);
    items.push(finalItem);
  };

  const inspectClaudeSettings = (settingsPath, scope, preloadedObj, effectiveDisableAll) => {
    const obj = preloadedObj;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return;
    }
    const baseDir = scope === 'Workspace' && workDir ? workDir : home;
    const disableAllHooks = Boolean(effectiveDisableAll);

    // hooks by event trigger (PreToolUse, PostToolUse, Stop, Notification, UserPromptSubmit, SessionStart, etc.)
    if (obj.hooks && typeof obj.hooks === 'object' && !Array.isArray(obj.hooks)) {
      for (const [event, rawEntries] of Object.entries(obj.hooks)) {
        const list = Array.isArray(rawEntries) ? rawEntries : [rawEntries];
        let idx = 0;
        for (const entry of list) {
          if (!entry) continue;
          if (typeof entry === 'string') {
            const enabled = !disableAllHooks;
            const check = enabled
              ? detectBrokenHookScript(entry, { homeDir: home, baseDir, workDir, scope })
              : { broken: false, issue: null };
            pushItem({
              id: `hook:claude:${scope}:${event}:${++idx}`,
              kind: 'hook',
              type: 'command',
              harness: 'claude',
              name: event,
              event,
              matcher: null,
              scope,
              path: settingsPath,
              command: redactHookDisplayText(entry),
              enabled,
              broken: check.broken,
              issue: check.issue,
            }, hashTextNormalized(`claude:hook:${event}:${enabled}:${entry}`));
            continue;
          }
          if (typeof entry !== 'object') continue;
          const matcher = typeof entry.matcher === 'string' && entry.matcher.trim() ? entry.matcher.trim() : null;
          const nestedHooks = Array.isArray(entry.hooks) ? entry.hooks : [entry];
          for (const h of nestedHooks) {
            if (!h) continue;
            const enabled =
              !disableAllHooks &&
              entry.enabled !== false &&
              entry.disabled !== true &&
              (typeof h !== 'object' || (h.enabled !== false && h.disabled !== true));
            const explicitType =
              typeof h === 'object' && typeof h.type === 'string' && h.type.trim()
                ? h.type.trim().toLowerCase()
                : null;
            const hookType =
              explicitType ||
              (typeof h === 'object' && typeof h.prompt === 'string' && !h.command && !h.url
                ? 'prompt'
                : typeof h === 'object' && typeof h.url === 'string' && !h.command
                  ? 'http'
                  : 'command');

            if (hookType === 'prompt' || hookType === 'agent') {
              const hookFingerprint = JSON.stringify(canonicalizeForFingerprint(h));
              pushItem({
                id: `hook:claude:${scope}:${event}:${matcher || 'any'}:${++idx}`,
                kind: 'hook',
                type: hookType,
                harness: 'claude',
                name: matcher ? `${event} (${matcher})` : event,
                event,
                matcher,
                scope,
                path: settingsPath,
                command: null,
                enabled,
                broken: false,
                issue: null,
              }, hashTextNormalized(`claude:hook:${event}:${matcher || ''}:${hookType}:${enabled}:${hookFingerprint}`));
              continue;
            }

            const rawCmd =
              typeof h === 'string'
                ? h
                : typeof h.command === 'string'
                  ? h.command
                  : typeof h.url === 'string'
                    ? sanitizeDisplayUrl(h.url)
                    : null;
            const rawOriginal =
              typeof h === 'string'
                ? h
                : typeof h.command === 'string'
                  ? h.command
                  : typeof h.url === 'string'
                    ? h.url
                    : null;
            if (!rawCmd) continue;
            const isUrl = typeof h === 'object' && typeof h.url === 'string' && !h.command;
            const check =
              !enabled || isUrl
                ? { broken: false, issue: null }
                : detectBrokenHookScript(rawCmd, { homeDir: home, baseDir, workDir, scope });
            pushItem({
              id: `hook:claude:${scope}:${event}:${matcher || 'any'}:${++idx}`,
              kind: 'hook',
              type: hookType,
              harness: 'claude',
              name: matcher ? `${event} (${matcher})` : event,
              event,
              matcher,
              scope,
              path: settingsPath,
              command: redactHookDisplayText(rawCmd),
              enabled,
              broken: check.broken,
              issue: check.issue,
            }, hashTextNormalized(`claude:hook:${event}:${matcher || ''}:${hookType}:${enabled}:${rawOriginal || rawCmd}`));
          }
        }
      }
    }

    // enabledPlugins
    if (obj.enabledPlugins && typeof obj.enabledPlugins === 'object') {
      if (Array.isArray(obj.enabledPlugins)) {
        for (const plugName of obj.enabledPlugins) {
          if (typeof plugName !== 'string' || !plugName.trim()) continue;
          pushItem({
            id: `plugin:claude:${scope}:${plugName.trim()}`,
            kind: 'plugin',
            harness: 'claude',
            name: plugName.trim(),
            event: null,
            scope,
            path: settingsPath,
            command: null,
            enabled: true,
            broken: false,
            issue: null,
          });
        }
      } else {
        for (const [plugName, val] of Object.entries(obj.enabledPlugins)) {
          if (typeof plugName !== 'string' || !plugName.trim()) continue;
          pushItem({
            id: `plugin:claude:${scope}:${plugName.trim()}`,
            kind: 'plugin',
            harness: 'claude',
            name: plugName.trim(),
            event: null,
            scope,
            path: settingsPath,
            command: null,
            enabled: Boolean(val),
            broken: false,
            issue: null,
          });
        }
      }
    }

    // statusLine & subagentStatusLine
    for (const slKey of ['statusLine', 'subagentStatusLine']) {
      const cfg = obj[slKey];
      if (!cfg) continue;
      const rawCmd = typeof cfg === 'string' ? cfg : typeof cfg?.command === 'string' ? cfg.command : null;
      if (!rawCmd) continue;
      const enabled =
        !disableAllHooks && (typeof cfg === 'object' ? cfg.enabled !== false && cfg.disabled !== true : true);
      const check = enabled
        ? detectBrokenHookScript(rawCmd, { homeDir: home, baseDir, workDir, scope })
        : { broken: false, issue: null };
      pushItem({
        id: `statusline:claude:${scope}:${slKey}`,
        kind: 'statusline',
        harness: 'claude',
        name: slKey,
        event: slKey,
        scope,
        path: settingsPath,
        command: redactHookDisplayText(rawCmd),
        enabled,
        broken: check.broken,
        issue: check.issue,
      }, hashTextNormalized(`claude:statusline:${slKey}:${enabled}:${rawCmd}`));
    }
  };

  // 1. Claude Code settings, commands, and agents
  // Pre-read all applicable settings layers in precedence order so a higher-precedence
  // `disableAllHooks` (e.g. workspace settings.local.json) applies to inherited layers too.
  const claudeSettingsLayers = [
    { path: path.join(home, '.claude', 'settings.json'), scope: 'Global' },
    { path: path.join(home, '.claude', 'settings.local.json'), scope: 'Global' },
    ...(hasDistinctWorkspace
      ? [
          { path: path.join(workDir, '.claude', 'settings.json'), scope: 'Workspace' },
          { path: path.join(workDir, '.claude', 'settings.local.json'), scope: 'Workspace' },
        ]
      : []),
  ].map((layer) => ({ ...layer, obj: readJsonBoundedSafe(layer.path) }));

  let effectiveClaudeDisableAll = false;
  for (const layer of claudeSettingsLayers) {
    if (layer.obj && typeof layer.obj === 'object' && !Array.isArray(layer.obj)) {
      if (typeof layer.obj.disableAllHooks === 'boolean') {
        effectiveClaudeDisableAll = layer.obj.disableAllHooks;
      }
    }
  }
  for (const layer of claudeSettingsLayers) {
    inspectClaudeSettings(layer.path, layer.scope, layer.obj, effectiveClaudeDisableAll);
  }

  const claudeCmdAgentRoots = [
    { scope: 'Global', base: path.join(home, '.claude') },
    ...(hasDistinctWorkspace ? [{ scope: 'Workspace', base: path.join(workDir, '.claude') }] : []),
  ];
  const mdExts = new Set(['.md']);
  for (const root of claudeCmdAgentRoots) {
    for (const file of listMarkdownOrPluginFiles(path.join(root.base, 'commands'), mdExts)) {
      const cmdName = `/${file.relName.replace(/\.md$/i, '')}`;
      pushItem({
        id: `cmd:claude:${root.scope}:${cmdName}`,
        kind: 'command',
        harness: 'claude',
        name: cmdName,
        event: 'slash-command',
        scope: root.scope,
        path: file.fullPath,
        command: null,
        enabled: true,
        broken: false,
        issue: null,
        _fileBacked: true,
      });
    }
    for (const file of listMarkdownOrPluginFiles(path.join(root.base, 'agents'), mdExts)) {
      const fallback = file.relName.replace(/\.md$/i, '');
      const readRes = readEcosystemFileBoundedSafe(file.fullPath, 32 * 1024);
      const fm = readRes.ok ? parseSkillFrontmatter(readRes.text, fallback) : { name: fallback };
      pushItem({
        id: `agent:claude:${root.scope}:${fallback}`,
        kind: 'agent',
        harness: 'claude',
        name: fm.name || fallback,
        event: 'subagent',
        scope: root.scope,
        path: file.fullPath,
        command: null,
        enabled: true,
        broken: false,
        issue: null,
        _fileBacked: true,
      });
    }
  }

  // 2. Antigravity (`agy`): ~/.gemini/antigravity-cli/ hooks, plugins, rules
  const agyRoot = path.join(home, '.gemini', 'antigravity-cli');
  const agyLayers = ['settings.json', 'hooks.json'].map((cfgName) => {
    const agyCfgPath = path.join(agyRoot, cfgName);
    return { agyCfgPath, agyObj: readJsonBoundedSafe(agyCfgPath) };
  });
  let agyDisableAll = false;
  for (const layer of agyLayers) {
    if (layer.agyObj && typeof layer.agyObj === 'object' && !Array.isArray(layer.agyObj)) {
      if (typeof layer.agyObj.disableAllHooks === 'boolean') {
        agyDisableAll = layer.agyObj.disableAllHooks;
      }
    }
  }
  for (const { agyCfgPath, agyObj } of agyLayers) {
    if (!agyObj || typeof agyObj !== 'object' || Array.isArray(agyObj)) continue;
    if (agyObj.hooks && typeof agyObj.hooks === 'object') {
      for (const [ev, rawList] of Object.entries(agyObj.hooks)) {
        const list = Array.isArray(rawList) ? rawList : [rawList];
        let idx = 0;
        for (const h of list) {
          const rawCmd = typeof h === 'string' ? h : typeof h?.command === 'string' ? h.command : null;
          if (!rawCmd) continue;
          const enabled =
            !agyDisableAll && (typeof h === 'object' ? h.enabled !== false && h.disabled !== true : true);
          const check = enabled
            ? detectBrokenHookScript(rawCmd, { homeDir: home, baseDir: home, workDir, scope: 'Global' })
            : { broken: false, issue: null };
          pushItem({
            id: `hook:agy:${ev}:${++idx}`,
            kind: 'hook',
            harness: 'agy',
            name: ev,
            event: ev,
            scope: 'Global',
            path: agyCfgPath,
            command: redactHookDisplayText(rawCmd),
            enabled,
            broken: check.broken,
            issue: check.issue,
          }, hashTextNormalized(`agy:hook:${ev}:${enabled}:${rawCmd}`));
        }
      }
    }
    const agyPlugs = agyObj.plugins || agyObj.enabledPlugins;
    if (Array.isArray(agyPlugs)) {
      for (const p of agyPlugs) {
        const name = typeof p === 'string' ? p.trim() : typeof p?.name === 'string' ? p.name.trim() : '';
        if (!name) continue;
        pushItem({
          id: `plugin:agy:cfg:${name}`,
          kind: 'plugin',
          harness: 'agy',
          name,
          event: null,
          scope: 'Global',
          path: agyCfgPath,
          command: null,
          enabled: typeof p === 'object' ? p.enabled !== false : true,
          broken: false,
          issue: null,
        });
      }
    } else if (agyPlugs && typeof agyPlugs === 'object') {
      for (const [pName, val] of Object.entries(agyPlugs)) {
        pushItem({
          id: `plugin:agy:cfg:${pName}`,
          kind: 'plugin',
          harness: 'agy',
          name: pName,
          event: null,
          scope: 'Global',
          path: agyCfgPath,
          command: null,
          enabled: Boolean(val),
          broken: false,
          issue: null,
        });
      }
    }
  }
  for (const file of listMarkdownOrPluginFiles(path.join(agyRoot, 'hooks'))) {
    pushItem({
      id: `hook:agy:file:${file.relName}`,
      kind: 'hook',
      harness: 'agy',
      name: file.relName,
      event: 'hook',
      scope: 'Global',
      path: file.fullPath,
      command: null,
      enabled: true,
      broken: false,
      issue: null,
      _fileBacked: true,
    });
  }
  for (const file of listMarkdownOrPluginFiles(path.join(agyRoot, 'plugins'))) {
    pushItem({
      id: `plugin:agy:file:${file.relName}`,
      kind: 'plugin',
      harness: 'agy',
      name: file.relName.replace(/\.(?:json|js|mjs|ts)$/i, ''),
      event: null,
      scope: 'Global',
      path: file.fullPath,
      command: null,
      enabled: true,
      broken: false,
      issue: null,
      _fileBacked: true,
    });
  }
  for (const file of listMarkdownOrPluginFiles(path.join(agyRoot, 'rules'), new Set(['.md', '.txt', '.mdc']))) {
    pushItem({
      id: `rule:agy:file:${file.relName}`,
      kind: 'hook',
      harness: 'agy',
      name: file.relName,
      event: 'rule',
      scope: 'Global',
      path: file.fullPath,
      command: null,
      enabled: true,
      broken: false,
      issue: null,
      _fileBacked: true,
    });
  }

  // 3. OpenCode: ~/.config/opencode/ + workspace project-root opencode.json(c) & .opencode/
  const opencodeRoots = [
    {
      scope: 'Global',
      base: path.join(home, '.config', 'opencode'),
      configCandidates: [
        path.join(home, '.config', 'opencode', 'opencode.json'),
        path.join(home, '.config', 'opencode', 'opencode.jsonc'),
      ],
    },
    ...(hasDistinctWorkspace
      ? [
          {
            scope: 'Workspace',
            base: path.join(workDir, '.opencode'),
            configCandidates: [
              path.join(workDir, 'opencode.json'),
              path.join(workDir, 'opencode.jsonc'),
              path.join(workDir, '.opencode', 'opencode.json'),
              path.join(workDir, '.opencode', 'opencode.jsonc'),
            ],
          },
        ]
      : []),
  ];
  for (const ocRoot of opencodeRoots) {
    let ocPlugIdx = 0;
    for (const ocCfgPath of ocRoot.configCandidates) {
      const ocObj = readJsonBoundedSafe(ocCfgPath);
      if (ocObj && typeof ocObj === 'object' && !Array.isArray(ocObj)) {
        const plugs = ocObj.plugin ?? ocObj.plugins;
        if (Array.isArray(plugs)) {
          for (const p of plugs) {
            const rawSpec = typeof p === 'string' ? p.trim() : typeof p?.name === 'string' ? p.name.trim() : '';
            if (!rawSpec) continue;
            const displaySpec = redactHookDisplayText(
              /^[a-z][a-z0-9+.-]*:\/\//i.test(rawSpec) ? sanitizeDisplayUrl(rawSpec) : rawSpec
            );
            pushItem({
              id: `plugin:opencode:${ocRoot.scope}:${++ocPlugIdx}`,
              kind: 'plugin',
              harness: 'opencode',
              name: displaySpec,
              event: null,
              scope: ocRoot.scope,
              path: ocCfgPath,
              command: null,
              enabled: true,
              broken: false,
              issue: null,
            }, hashTextNormalized(`opencode:plugin:${rawSpec}`));
          }
        }
      }
    }
    const ocPluginExts = new Set(['.js', '.mjs', '.cjs', '.ts']);
    for (const pDir of ['plugins', 'plugin']) {
      for (const file of listMarkdownOrPluginFiles(path.join(ocRoot.base, pDir), ocPluginExts)) {
        pushItem({
          id: `plugin:opencode:${ocRoot.scope}:dir:${file.relName}`,
          kind: 'plugin',
          harness: 'opencode',
          name: file.relName.replace(/\.(?:js|mjs|ts|json)$/i, ''),
          event: null,
          scope: ocRoot.scope,
          path: file.fullPath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
          _fileBacked: true,
        });
      }
    }
    for (const aDir of ['agents', 'agent']) {
      for (const file of listMarkdownOrPluginFiles(path.join(ocRoot.base, aDir), new Set(['.md', '.json']))) {
        pushItem({
          id: `agent:opencode:${ocRoot.scope}:${file.relName}`,
          kind: 'agent',
          harness: 'opencode',
          name: file.relName.replace(/\.(?:md|json)$/i, ''),
          event: 'subagent',
          scope: ocRoot.scope,
          path: file.fullPath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
          _fileBacked: true,
        });
      }
    }
    for (const cDir of ['commands', 'command']) {
      for (const file of listMarkdownOrPluginFiles(path.join(ocRoot.base, cDir), mdExts)) {
        pushItem({
          id: `cmd:opencode:${ocRoot.scope}:${file.relName}`,
          kind: 'command',
          harness: 'opencode',
          name: `/${file.relName.replace(/\.md$/i, '')}`,
          event: 'slash-command',
          scope: ocRoot.scope,
          path: file.fullPath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
          _fileBacked: true,
        });
      }
    }
  }

  // 4. Codex: ~/.codex/config.toml profiles & hooks (read-only structural parse; NEVER exposes tokens/keys)
  const codexTomlPath = path.join(home, '.codex', 'config.toml');
  const codexRead = readEcosystemFileBoundedSafe(codexTomlPath, MAX_ECO_READ_BYTES);
  if (codexRead.ok) {
    for (const entry of parseCodexTomlHooksAndProfiles(codexRead.text, codexTomlPath, home, workDir)) {
      pushItem(entry);
    }
  }

  // 5. Cursor: <cwd>/.cursor/hooks.json (when distinct from home) + ~/.cursor/hooks.json + <cwd>/.cursor/rules/*
  const cursorHookSources = [
    ...(hasDistinctWorkspace
      ? [{ scope: 'Workspace', base: path.join(workDir, '.cursor'), baseDir: workDir }]
      : []),
    { scope: 'Global', base: path.join(home, '.cursor'), baseDir: home },
  ];
  const seenCursorDirs = new Set();
  for (const cs of cursorHookSources) {
    const normBase = normalizeFsPath(cs.base);
    if (seenCursorDirs.has(normBase)) continue;
    seenCursorDirs.add(normBase);

    const hooksJsonPath = path.join(cs.base, 'hooks.json');
    const cObj = readJsonBoundedSafe(hooksJsonPath);
    if (cObj && typeof cObj === 'object' && !Array.isArray(cObj)) {
      const cursorDisableAll = cObj.disableAllHooks === true;
      const hookMap = cObj.hooks && typeof cObj.hooks === 'object' && !Array.isArray(cObj.hooks) ? cObj.hooks : cObj;
      for (const [ev, rawList] of Object.entries(hookMap)) {
        if (ev === 'version' || ev === 'disableAllHooks' || !rawList) continue;
        const list = Array.isArray(rawList) ? rawList : [rawList];
        let idx = 0;
        for (const h of list) {
          const rawCmd = typeof h === 'string' ? h : typeof h?.command === 'string' ? h.command : null;
          if (!rawCmd) continue;
          const enabled =
            !cursorDisableAll && (typeof h === 'object' ? h.enabled !== false && h.disabled !== true : true);
          const check = enabled
            ? detectBrokenHookScript(rawCmd, { homeDir: home, baseDir: cs.baseDir, workDir, scope: cs.scope })
            : { broken: false, issue: null };
          pushItem({
            id: `hook:cursor:${cs.scope}:${ev}:${++idx}`,
            kind: 'hook',
            harness: 'cursor',
            name: ev,
            event: ev,
            scope: cs.scope,
            path: hooksJsonPath,
            command: redactHookDisplayText(rawCmd),
            enabled,
            broken: check.broken,
            issue: check.issue,
          }, hashTextNormalized(`cursor:hook:${ev}:${enabled}:${rawCmd}`));
        }
      }
    }

    if (cs.scope === 'Workspace') {
      for (const file of listMarkdownOrPluginFiles(path.join(cs.base, 'rules'), new Set(['.mdc', '.md', '.txt']))) {
        pushItem({
          id: `rule:cursor:Workspace:${file.relName}`,
          kind: 'hook',
          harness: 'cursor',
          name: file.relName,
          event: 'rule',
          scope: 'Workspace',
          path: file.fullPath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
          _fileBacked: true,
        });
      }
    }
  }

  // Compute duplicate-hook peer metadata across Global vs Workspace scopes for identical/override hooks
  const hookGroups = new Map();
  for (const item of items) {
    const groupKey = `${item.harness}|${item.kind}|${item.event || ''}|${String(item.name || '').toLowerCase()}`;
    if (!hookGroups.has(groupKey)) hookGroups.set(groupKey, []);
    hookGroups.get(groupKey).push(item);
  }
  const dedupeCopyRecords = (list) => {
    const recs = [];
    const seen = new Set();
    for (const eh of list) {
      if (!eh.path || seen.has(eh.norm)) continue;
      seen.add(eh.norm);
      recs.push({
        path: eh.path,
        scope: eh.entry.scope || 'Global',
        hash: eh.hash,
        ...(eh.truncated ? { truncated: true } : {}),
      });
    }
    return recs;
  };
  for (const group of hookGroups.values()) {
    const entriesWithHash = group.map((entry) => {
      const p = entry.path || '';
      const norm = normalizeFsPath(p);
      const isStructuredCfg = /\.(?:json|jsonc|toml|ya?ml)$/i.test(p);
      let hash = rawSigByItem.get(entry) || null;
      let truncated = false;
      if (!hash) {
        if (fileBackedItems.has(entry)) {
          if (p) {
            const realTarget = resolveSymlinkTargetSafe(p);
            if (realTarget && !isProtectedAuthFile(p) && !isProtectedAuthFile(realTarget)) {
              const info = readFileHashInfoSingleFd(realTarget);
              hash = info.hash;
              truncated = info.truncated;
            }
          }
        } else if (entry.command) {
          hash = hashTextNormalized(`${entry.enabled !== false}:${entry.command}`);
        } else if (isStructuredCfg) {
          hash = hashTextNormalized(`${entry.kind}:${entry.name}:${entry.enabled !== false}`);
        } else if (p) {
          const realTarget = resolveSymlinkTargetSafe(p);
          if (realTarget && !isProtectedAuthFile(p) && !isProtectedAuthFile(realTarget)) {
            const info = readFileHashInfoSingleFd(realTarget);
            hash = info.hash;
            truncated = info.truncated;
          }
        }
      }
      return { entry, path: p, norm, hash, truncated };
    });
    const allCopyHashes = dedupeCopyRecords(entriesWithHash);
    if (allCopyHashes.length <= 1) continue;
    const allPaths = allCopyHashes.map((c) => c.path);

    const byHash = new Map();
    for (const eh of entriesWithHash) {
      if (!eh.hash) continue;
      if (!byHash.has(eh.hash)) byHash.set(eh.hash, []);
      byHash.get(eh.hash).push(eh);
    }
    const markedIdentical = new Set();
    for (const hashGroup of byHash.values()) {
      const copyHashes = dedupeCopyRecords(hashGroup);
      if (copyHashes.length > 1) {
        const hashPaths = copyHashes.map((c) => c.path);
        for (const eh of hashGroup) {
          eh.entry.paths = hashPaths;
          eh.entry.copyHashes = copyHashes;
          eh.entry.duplicateStatus = 'identical';
          markedIdentical.add(eh.entry);
        }
      }
    }
    const remaining = entriesWithHash.filter((eh) => !markedIdentical.has(eh.entry));
    if (remaining.length > 0 && (markedIdentical.size > 0 || remaining.length > 1)) {
      const groupStatus = classifyDuplicateStatus(allCopyHashes);
      for (const eh of remaining) {
        const entryStatus =
          markedIdentical.size > 0
            ? eh.hash
              ? 'override'
              : hasConfirmedPrefixDifference(deduplicatePhysicalCopies(allCopyHashes))
                ? 'override'
                : 'unverified'
            : groupStatus;
        eh.entry.paths = allPaths;
        eh.entry.copyHashes = allCopyHashes;
        eh.entry.duplicateStatus = entryStatus;
        if (eh.truncated || allCopyHashes.some((c) => c.truncated)) {
          eh.entry.truncated = true;
        }
      }
    }
  }

  return items;
}

function readSkillsLockMap(candidateDirs) {
  const lockMap = new Map();
  const seenFiles = new Set();
  for (const dir of candidateDirs) {
    if (!dir) continue;
    for (const fileName of ['.skills-lock.json', 'skills-lock.json']) {
      const lockPath = path.join(dir, fileName);
      const norm = normalizeFsPath(lockPath);
      if (seenFiles.has(norm)) continue;
      seenFiles.add(norm);

      const parsed = readJsonBoundedSafe(lockPath);
      if (!parsed || typeof parsed !== 'object') continue;

      const ingestEntry = (name, val) => {
        if (typeof name !== 'string' || !name.trim() || !val || typeof val !== 'object') return;
        const key = name.trim().toLowerCase();
        const installedVersion =
          typeof val.version === 'string' && val.version.trim()
            ? val.version.trim()
            : typeof val.installedVersion === 'string' && val.installedVersion.trim()
              ? val.installedVersion.trim()
              : null;
        const rawSource =
          typeof val.source === 'string' && val.source.trim()
            ? val.source.trim()
            : typeof val.repo === 'string' && val.repo.trim()
              ? val.repo.trim()
              : typeof val.sourceUrl === 'string' && val.sourceUrl.trim()
                ? val.sourceUrl.trim()
                : null;
        const lockSource = rawSource ? sanitizeDisplayUrl(rawSource) : null;
        if (!lockMap.has(key)) {
          lockMap.set(key, { installedVersion, lockSource });
        } else {
          const prev = lockMap.get(key);
          if (!prev.installedVersion && installedVersion) prev.installedVersion = installedVersion;
          if (!prev.lockSource && lockSource) prev.lockSource = lockSource;
        }
      };

      const container = parsed.skills || parsed.packages || null;
      if (Array.isArray(container)) {
        for (const item of container) {
          if (item && typeof item === 'object' && typeof item.name === 'string') {
            ingestEntry(item.name, item);
          }
        }
      } else if (container && typeof container === 'object') {
        for (const [k, v] of Object.entries(container)) {
          ingestEntry(k, v);
        }
      } else if (!Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            ingestEntry(k, v);
          }
        }
      }
    }
  }
  return lockMap;
}

const SKILL_FALLBACK_MANIFEST_FILES = [
  'package.json',
  'plugin.json',
  'manifest.json',
  path.join('.claude-plugin', 'plugin.json'),
];
const SKILL_FALLBACK_VERSION_MAX_LEN = 64;
const SKILL_FALLBACK_CTRL_RE = /[\x00-\x1f\x7f]/;
const GIT_COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const SAFE_GIT_REF_RE = /^refs\/[A-Za-z0-9._/-]+$/;
const MAX_SKILL_GIT_PARENT_WALK = 3;

function sanitizeSkillFallbackVersion(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > SKILL_FALLBACK_VERSION_MAX_LEN || SKILL_FALLBACK_CTRL_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function readSkillManifestVersion(skillDir, realSkillDir = null) {
  const dirs = [];
  if (typeof skillDir === 'string' && skillDir && !isRemoteUncPath(skillDir)) {
    dirs.push(skillDir);
  }
  if (
    typeof realSkillDir === 'string' &&
    realSkillDir &&
    !isRemoteUncPath(realSkillDir) &&
    normalizeFsPath(realSkillDir) !== normalizeFsPath(skillDir)
  ) {
    dirs.push(realSkillDir);
  }
  for (const dir of dirs) {
    for (const relManifest of SKILL_FALLBACK_MANIFEST_FILES) {
      const candPath = path.join(dir, relManifest);
      const parsed = readJsonBoundedSafe(candPath, 64 * 1024);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const ver = sanitizeSkillFallbackVersion(parsed.version);
      if (ver) return ver;
    }
  }
  return null;
}

function isSafeGitRefName(refName) {
  if (typeof refName !== 'string' || !refName || refName.length > 256) return false;
  if (!SAFE_GIT_REF_RE.test(refName)) return false;
  if (refName.includes('..') || refName.includes('//') || refName.endsWith('/') || refName.includes('\\') || refName.includes('\0')) {
    return false;
  }
  return true;
}

function resolveGitHeadVersionFromDir(gitDir, commonGitDir, headText) {
  if (typeof headText !== 'string' || !headText) return null;
  const firstLine = headText.split(/\r?\n/)[0]?.trim() || '';
  if (!firstLine) return null;
  if (GIT_COMMIT_SHA_RE.test(firstLine)) {
    return `git:${firstLine.slice(0, 7).toLowerCase()}`;
  }
  const refMatch = firstLine.match(/^ref:\s*(.+)$/);
  if (!refMatch) return null;
  const refName = refMatch[1].trim();
  if (!isSafeGitRefName(refName)) return null;

  const searchDirs = [gitDir];
  if (commonGitDir && normalizeFsPath(commonGitDir) !== normalizeFsPath(gitDir)) {
    searchDirs.push(commonGitDir);
  }

  const refParts = refName.split('/');
  for (const baseDir of searchDirs) {
    const refPath = path.join(baseDir, ...refParts);
    if (!isLspInsideOrEqualDir(refPath, baseDir)) continue;
    const refRes = readFileBoundedSingleFd(refPath, 1024);
    if (!refRes.ok) continue;
    const sha = refRes.text.split(/\r?\n/)[0]?.trim() || '';
    if (GIT_COMMIT_SHA_RE.test(sha)) {
      return `git:${sha.slice(0, 7).toLowerCase()}`;
    }
  }

  for (const baseDir of searchDirs) {
    const packedPath = path.join(baseDir, 'packed-refs');
    const packedRes = readFileBoundedSingleFd(packedPath, MAX_ECO_READ_BYTES);
    if (!packedRes.ok) continue;
    for (const rawLine of packedRes.text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const spaceIdx = line.search(/\s/);
      if (spaceIdx <= 0) continue;
      const sha = line.slice(0, spaceIdx);
      const name = line.slice(spaceIdx).trim();
      if (name === refName && GIT_COMMIT_SHA_RE.test(sha)) {
        return `git:${sha.slice(0, 7).toLowerCase()}`;
      }
    }
  }

  return null;
}

function readGitMetadataAtRoot(rootDir) {
  const dotGitDir = path.join(rootDir, '.git');
  const directHead = readFileBoundedSingleFd(path.join(dotGitDir, 'HEAD'), 4096);
  if (directHead.ok) {
    return { found: true, gitDir: dotGitDir, commonGitDir: null, headText: directHead.text };
  }

  // Support git worktrees / submodules where `.git` is a regular file containing `gitdir: <path>`.
  const dotGitFile = readFileBoundedSingleFd(dotGitDir, 4096);
  if (!dotGitFile.ok) {
    return { found: false, gitDir: null, commonGitDir: null, headText: null };
  }
  const gitDirMatch = dotGitFile.text.match(/^gitdir:\s*(.+)$/m);
  if (!gitDirMatch) {
    return { found: true, gitDir: null, commonGitDir: null, headText: null };
  }
  const rawGitDir = gitDirMatch[1].trim();
  if (!rawGitDir || SKILL_FALLBACK_CTRL_RE.test(rawGitDir) || isRemoteUncPath(rawGitDir)) {
    return { found: true, gitDir: null, commonGitDir: null, headText: null };
  }
  const resolvedGitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(rootDir, rawGitDir);
  const headRes = readFileBoundedSingleFd(path.join(resolvedGitDir, 'HEAD'), 4096);
  if (!headRes.ok) {
    return { found: true, gitDir: resolvedGitDir, commonGitDir: null, headText: null };
  }
  let commonGitDir = null;
  const commonRes = readFileBoundedSingleFd(path.join(resolvedGitDir, 'commondir'), 4096);
  if (commonRes.ok) {
    const rawCommon = commonRes.text.split(/\r?\n/)[0]?.trim() || '';
    if (rawCommon && !SKILL_FALLBACK_CTRL_RE.test(rawCommon) && !isRemoteUncPath(rawCommon)) {
      commonGitDir = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(resolvedGitDir, rawCommon);
    }
  }
  return { found: true, gitDir: resolvedGitDir, commonGitDir, headText: headRes.text };
}

function buildDisallowedSkillGitContainers(homeDir, globalSkillRoots = []) {
  const containers = [];
  const seen = new Set();
  const addDir = (dir) => {
    if (typeof dir !== 'string' || !dir.trim()) return;
    const abs = path.resolve(dir);
    const normAbs = normalizeFsPath(abs);
    if (!seen.has(normAbs)) {
      seen.add(normAbs);
      containers.push(abs);
    }
    const real = resolveSymlinkTargetSafe(abs, { rejectProtectedAuth: false });
    if (real) {
      const normReal = normalizeFsPath(real);
      if (!seen.has(normReal)) {
        seen.add(normReal);
        containers.push(real);
      }
    }
  };
  addDir(homeDir);
  for (const root of globalSkillRoots) {
    if (root && !root.isWorkspace && root.dir) {
      addDir(root.dir);
    }
  }
  return containers;
}

function isDisallowedSkillGitRoot(dirPath, disallowedContainers) {
  if (!Array.isArray(disallowedContainers) || disallowedContainers.length === 0) return false;
  return disallowedContainers.some((container) => isLspInsideOrEqualDir(container, dirPath));
}

function readSkillGitHeadVersion(startDir, gitCache = null, disallowedContainers = null) {
  if (typeof startDir !== 'string' || !startDir.trim() || isRemoteOrWslUncPath(startDir)) return null;
  let cur = path.resolve(startDir);
  for (let depth = 0; depth <= MAX_SKILL_GIT_PARENT_WALK; depth++) {
    if (isDisallowedSkillGitRoot(cur, disallowedContainers)) break;
    const normCur = normalizeFsPath(cur);
    if (gitCache && gitCache.has(normCur)) {
      const cached = gitCache.get(normCur);
      if (cached !== undefined) return cached;
    } else {
      const meta = readGitMetadataAtRoot(cur);
      if (meta.found) {
        const ver = meta.gitDir && meta.headText
          ? resolveGitHeadVersionFromDir(meta.gitDir, meta.commonGitDir, meta.headText)
          : null;
        if (gitCache) gitCache.set(normCur, ver);
        return ver;
      }
      if (gitCache) gitCache.set(normCur, undefined);
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolveSkillFallbackVersion(skillDir, resolvedRealPath = null, gitCache = null, disallowedContainers = null) {
  const realSkillDir = resolvedRealPath
    ? path.dirname(resolvedRealPath)
    : resolveSymlinkTargetSafe(skillDir, { rejectProtectedAuth: false }) || skillDir;
  const manifestVer = readSkillManifestVersion(skillDir, realSkillDir);
  if (manifestVer) return manifestVer;
  const realGitVer = readSkillGitHeadVersion(realSkillDir, gitCache, disallowedContainers);
  if (realGitVer) return realGitVer;
  if (realSkillDir && normalizeFsPath(realSkillDir) !== normalizeFsPath(skillDir)) {
    return readSkillGitHeadVersion(skillDir, gitCache, disallowedContainers);
  }
  return null;
}

/**
 * Scan harness configs/auth status (no secrets printed), MCP servers across tools, rules files, LSPs, and installed skills.
 */
export function scanEcosystem(opts = {}) {
  const home = opts.homeDir || HOME;
  const appData = opts.appDataDir || (opts.homeDir ? path.join(home, 'AppData', 'Roaming') : APPDATA);
  const localAppData = opts.localAppDataDir || (opts.homeDir ? path.join(home, 'AppData', 'Local') : LOCAL_APPDATA);
  const hermesHome = IS_WIN ? path.join(localAppData, 'hermes') : path.join(home, '.hermes');
  const pathResolver = createPathCommandResolver(opts);
  const winExts = IS_WIN ? getWinPathExts(opts.pathExt) : null;

  // 1. Harness Config & Auth readiness (presence-only stat checks; never reads auth/credential files)
  const configSpecs = [
    {
      id: 'claude',
      name: 'Claude Code',
      entries: [
        { path: path.join(home, '.claude.json'), label: 'Claude Config (.claude.json)', isAuth: false },
        { path: path.join(home, '.claude', 'settings.json'), label: 'Settings (settings.json)', isAuth: false },
        { path: path.join(home, '.claude', '.credentials.json'), label: 'Credentials (.credentials.json)', isAuth: true },
      ],
    },
    {
      id: 'codex',
      name: 'OpenAI Codex',
      entries: [
        { path: path.join(home, '.codex', 'config.toml'), label: 'Config (config.toml)', isAuth: false },
        { path: path.join(home, '.codex', 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      entries: [
        { path: path.join(home, '.config', 'opencode', 'opencode.json'), label: 'Config (opencode.json)', isAuth: false },
        { path: path.join(home, '.local', 'share', 'opencode', 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'agy',
      name: 'Antigravity',
      entries: [
        { path: path.join(home, '.gemini', 'antigravity-cli'), label: 'Antigravity CLI Dir', isAuth: false },
        { path: path.join(home, '.gemini', 'antigravity'), label: 'Antigravity Dir', isAuth: false },
        { path: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'), label: 'MCP Config (mcp_config.json)', isAuth: false },
        { path: path.join(home, '.gemini', 'oauth_creds.json'), label: 'OAuth Creds (oauth_creds.json)', isAuth: true, sharedAuth: true },
        { path: path.join(home, '.gemini', 'antigravity-cli', 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      entries: [
        { path: path.join(home, '.gemini', 'settings.json'), label: 'Settings (settings.json)', isAuth: false },
        { path: path.join(home, '.gemini', 'oauth_creds.json'), label: 'OAuth Creds (oauth_creds.json)', isAuth: true },
      ],
    },
    {
      id: 'hermes',
      name: 'Hermes Agent',
      entries: [
        { path: path.join(hermesHome, 'config.yaml'), label: 'Config (config.yaml)', isAuth: false },
        { path: path.join(hermesHome, 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'pi',
      name: 'Pi Coding Agent',
      entries: [
        { path: path.join(home, '.pi', 'agent', 'settings.json'), label: 'Settings (settings.json)', isAuth: false },
        { path: path.join(home, '.pi', 'agent', 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'cursor',
      name: 'Cursor',
      entries: [
        { path: path.join(home, '.cursor', 'mcp.json'), label: 'MCP Config (mcp.json)', isAuth: false },
        { path: path.join(home, '.cursor', 'cli-config.json'), label: 'CLI Config (cli-config.json)', isAuth: false },
        { path: path.join(home, '.cursor', 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'grok',
      name: 'Grok Build',
      entries: [
        { path: path.join(home, '.grok', 'config.json'), label: 'Config (config.json)', isAuth: false },
        { path: path.join(home, '.grok', 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'herdr',
      name: 'Herdr',
      entries: [{ path: path.join(home, '.herdr'), label: 'Herdr Dir (.herdr)', isAuth: false }],
    },
  ];

  const configs = configSpecs.map((spec) => {
    const rawFiles = spec.entries.map((entry) => {
      const st = statSafe(entry.path);
      const exists = Boolean(st);
      return {
        path: entry.path,
        label: entry.label,
        isAuth: Boolean(entry.isAuth),
        sharedAuth: Boolean(entry.sharedAuth),
        exists,
        sizeBytes: exists && st.isFile() ? st.size : 0,
      };
    });
    // Shared auth files (e.g. ~/.gemini/oauth_creds.json for Antigravity) must NOT mark
    // a harness configured/authenticated unless a harness-specific dir/config/auth exists.
    const hasOwnPresence = rawFiles.some((f) => !f.sharedAuth && f.exists);
    const configFiles = rawFiles.map(({ sharedAuth, ...f }) => ({
      ...f,
      exists: sharedAuth ? hasOwnPresence && f.exists : f.exists,
      sizeBytes: sharedAuth && !hasOwnPresence ? 0 : f.sizeBytes,
    }));
    const hasAuth = configFiles.some((f) => f.isAuth && f.exists);
    const hasConfig = configFiles.some((f) => !f.isAuth && f.exists);
    const found = configFiles.filter((f) => f.exists).map((f) => f.path);
    const primaryNonAuthExisting = configFiles.find((f) => !f.isAuth && f.exists) || null;
    const primaryAuthExisting = configFiles.find((f) => f.isAuth && f.exists) || null;
    const primaryNonAuthDefault = configFiles.find((f) => !f.isAuth) || null;
    const primaryEntry = primaryNonAuthExisting || primaryAuthExisting || primaryNonAuthDefault || configFiles[0] || null;
    return {
      id: spec.id,
      name: spec.name,
      configured: hasAuth || hasConfig,
      hasAuth,
      hasConfig,
      files: found,
      primaryPath: primaryEntry?.path || null,
      primaryIsAuth: Boolean(primaryEntry?.isAuth),
      configFiles,
    };
  });

  // 2. MCP Server Inventory across harnesses & desktop apps
  const mcpServers = [];
  const claudeDesktopFiles = IS_WIN
    ? [path.join(appData, 'Claude', 'claude_desktop_config.json')]
    : process.platform === 'darwin'
      ? [
          path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
          path.join(home, '.config', 'Claude', 'claude_desktop_config.json'),
        ]
      : [path.join(home, '.config', 'Claude', 'claude_desktop_config.json')];

  const jsonMcpSources = [
    { label: 'Claude Code', harnessId: 'claude', file: path.join(home, '.claude.json') },
    { label: 'Claude Code', harnessId: 'claude', file: path.join(home, '.claude', 'settings.json') },
    ...claudeDesktopFiles.map((file) => ({
      label: 'Claude Desktop',
      harnessId: 'claude-desktop',
      file,
    })),
    { label: 'OpenCode', harnessId: 'opencode', file: path.join(home, '.config', 'opencode', 'opencode.json') },
    { label: 'Gemini CLI', harnessId: 'gemini', file: path.join(home, '.gemini', 'settings.json') },
    { label: 'Antigravity', harnessId: 'agy', file: path.join(home, '.gemini', 'antigravity', 'mcp_config.json') },
    { label: 'Cursor', harnessId: 'cursor', file: path.join(home, '.cursor', 'mcp.json') },
  ];

  for (const src of jsonMcpSources) {
    const obj = readJsonSafe(src.file);
    if (obj) {
      mcpServers.push(
        ...extractJsonMcpServers(obj, src.label, src.file, {
          harnessId: src.harnessId,
          pathResolver,
          homeDir: home,
          pathExt: opts.pathExt,
        })
      );
    }
  }

  // Codex TOML MCP servers
  const codexToml = path.join(home, '.codex', 'config.toml');
  try {
    if (fs.existsSync(codexToml)) {
      const parsed = parseTomlMcpServers(fs.readFileSync(codexToml, 'utf8'));
      for (const s of parsed) {
        mcpServers.push(
          buildMcpEntry({
            name: s.name,
            source: 'Codex CLI',
            harnessId: 'codex',
            configPath: codexToml,
            rawCommand: s.command,
            rawUrl: s.url,
            rawTransport: s.transport,
            enabled: s.enabled,
            disabled: s.disabled,
            pathResolver,
            homeDir: home,
            winExts,
          })
        );
      }
    }
  } catch {}

  // Hermes YAML MCP servers
  const hermesYaml = path.join(hermesHome, 'config.yaml');
  try {
    if (fs.existsSync(hermesYaml)) {
      const parsed = parseYamlMcpServers(fs.readFileSync(hermesYaml, 'utf8'));
      for (const s of parsed) {
        mcpServers.push(
          buildMcpEntry({
            name: s.name,
            source: 'Hermes Agent',
            harnessId: 'hermes',
            configPath: hermesYaml,
            rawCommand: s.command,
            rawUrl: s.url,
            rawTransport: s.transport,
            enabled: s.enabled,
            disabled: s.disabled,
            pathResolver,
            homeDir: home,
            winExts,
          })
        );
      }
    }
  } catch {}

  // Flag MCP server names configured across multiple harnesses
  const mcpCountByName = new Map();
  for (const s of mcpServers) {
    const k = s.name.toLowerCase();
    mcpCountByName.set(k, (mcpCountByName.get(k) || 0) + 1);
  }
  for (const s of mcpServers) {
    s.sharedCount = mcpCountByName.get(s.name.toLowerCase()) || 1;
  }

  const detectedMcpHarnessIds = new Set();
  for (const cfg of configs) {
    if (cfg.configured && MCP_CAPABLE_HARNESS_SET.has(cfg.id)) {
      detectedMcpHarnessIds.add(cfg.id);
    }
  }
  for (const src of jsonMcpSources) {
    if (MCP_CAPABLE_HARNESS_SET.has(src.harnessId) && statSafe(src.file)?.isFile()) {
      detectedMcpHarnessIds.add(src.harnessId);
    }
  }
  for (const s of mcpServers) {
    const hId = inferHarnessId(s.source, s.harnessId);
    if (MCP_CAPABLE_HARNESS_SET.has(hId)) {
      detectedMcpHarnessIds.add(hId);
    }
  }

  const installedForMatrix =
    opts.installedHarnesses !== undefined
      ? opts.installedHarnesses
      : [...detectedMcpHarnessIds];
  const mcpGroups = groupMcpServers(mcpServers, installedForMatrix);

  // 3. Skills Inventory across global (~/.agents, ~/.claude, ~/.gemini/antigravity, hermes)
  // and workspace (.agents/skills, .claude/skills) roots.
  // Merge by skill name and compute normalized SHA-256 hashes per copy (#81) + version/lock provenance (#82).
  const workDir = opts.cwd !== undefined ? opts.cwd : process.cwd();
  const rawSkillRoots = [
    { scope: 'Universal (~/.agents)', dir: path.join(home, '.agents', 'skills'), isWorkspace: false },
    { scope: 'Claude (~/.claude)', dir: path.join(home, '.claude', 'skills'), isWorkspace: false },
    { scope: 'Antigravity', dir: path.join(home, '.gemini', 'antigravity', 'skills'), isWorkspace: false },
    { scope: 'Hermes', dir: path.join(hermesHome, 'skills'), isWorkspace: false },
  ];
  if (typeof workDir === 'string' && workDir.trim() && normalizeFsPath(workDir) !== normalizeFsPath(home)) {
    rawSkillRoots.push(
      { scope: 'Workspace (.agents)', dir: path.join(workDir, '.agents', 'skills'), isWorkspace: true },
      { scope: 'Workspace (.claude)', dir: path.join(workDir, '.claude', 'skills'), isWorkspace: true }
    );
  }
  const seenSkillRootDirs = new Set();
  const skillRoots = [];
  for (const r of rawSkillRoots) {
    const norm = normalizeFsPath(r.dir);
    if (seenSkillRootDirs.has(norm)) continue;
    seenSkillRootDirs.add(norm);
    skillRoots.push(r);
  }

  const skillByKey = new Map();
  const skillGitCache = new Map();
  const globalDisallowedSkillGitContainers = buildDisallowedSkillGitContainers(home, skillRoots);
  const workspaceDisallowedSkillGitContainers = buildDisallowedSkillGitContainers(home, []);
  for (const root of skillRoots) {
    let dirEntries;
    try {
      dirEntries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const rootDisallowedGitContainers = root.isWorkspace
      ? workspaceDisallowedSkillGitContainers
      : globalDisallowedSkillGitContainers;
    const rootLockDirs = root.isWorkspace
      ? [root.dir, path.dirname(root.dir), workDir]
      : [root.dir, path.dirname(root.dir)];
    const rootLockMap = readSkillsLockMap(rootLockDirs);

    for (const entry of dirEntries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillDir = path.join(root.dir, entry.name);
      // Validate skillDir before probing SKILL.md so a directory symlink to a remote SMB/WSL share is never traversed.
      const skillDirRes = resolveLocalPathSafe(skillDir, { rejectProtectedAuth: false });
      if (!skillDirRes.ok || !skillDirRes.isDirectory) continue;

      const skillFile = path.join(skillDir, 'SKILL.md');
      const physicalSkillFile = path.join(skillDirRes.path, 'SKILL.md');
      const resolvedRes = resolveLocalPathSafe(physicalSkillFile, { rejectProtectedAuth: true });
      if (!resolvedRes.ok && resolvedRes.reason !== 'broken-symlink' && resolvedRes.reason !== 'loop') {
        continue;
      }
      const resolvedRealPath = resolvedRes.ok ? resolvedRes.path : null;
      const readRes = resolvedRealPath
        ? readFileBoundedSingleFd(
            resolvedRealPath,
            MAX_ECO_READ_BYTES,
            resolvedRes.identity ? { expectedIdentity: resolvedRes.identity } : null
          )
        : { ok: false, text: '', truncated: false };
      const meta = readRes.ok
        ? parseSkillFrontmatter(readRes.text, entry.name)
        : { name: entry.name, description: '', version: null, author: null, source: null };
      const copyHash = readRes.ok && !readRes.truncated ? hashTextNormalized(readRes.text) : null;
      const normSkillFile = normalizeFsPath(skillFile);
      const key = (meta.name || entry.name).toLowerCase();
      const lockInfo = rootLockMap.get(key) || rootLockMap.get(entry.name.toLowerCase()) || null;
      const primaryCopyVersion = meta.version || lockInfo?.installedVersion || null;
      const fallbackVersion = primaryCopyVersion
        ? null
        : resolveSkillFallbackVersion(
            skillDir,
            resolvedRealPath,
            skillGitCache,
            rootDisallowedGitContainers
          );
      const copyVersion = primaryCopyVersion || fallbackVersion || null;
      const copyRecord = {
        path: skillFile,
        realPath: resolvedRealPath || skillFile,
        scope: root.scope,
        hash: copyHash,
        version: copyVersion,
        ...(readRes.truncated ? { truncated: true } : {}),
        ...(lockInfo?.installedVersion ? { installedVersion: lockInfo.installedVersion } : {}),
        ...(lockInfo?.lockSource ? { lockSource: lockInfo.lockSource } : {}),
      };

      if (skillByKey.has(key)) {
        const existing = skillByKey.get(key);
        const alreadyHasPath = existing.paths.some((p) => normalizeFsPath(p) === normSkillFile);
        if (!existing.scopes.includes(root.scope)) existing.scopes.push(root.scope);
        if (!alreadyHasPath) {
          existing.paths.push(skillFile);
          existing.copyHashes.push(copyRecord);
        }
        if (!existing.description && meta.description) existing.description = meta.description;
        if (!existing.version && meta.version) {
          existing.version = meta.version;
        } else if (!existing.version && !existing.installedVersion && fallbackVersion) {
          existing.version = fallbackVersion;
        }
        if (!existing.author && meta.author) existing.author = meta.author;
        if (!existing.source && (meta.source || lockInfo?.lockSource)) existing.source = meta.source || lockInfo.lockSource;
        if (!existing.lockSource && lockInfo?.lockSource) existing.lockSource = lockInfo.lockSource;
        if (!existing.installedVersion && copyVersion) {
          existing.installedVersion = copyVersion;
        }
        continue;
      }

      skillByKey.set(key, {
        id: entry.name,
        name: meta.name,
        description: meta.description,
        version: meta.version || fallbackVersion || null,
        installedVersion: lockInfo?.installedVersion || meta.version || fallbackVersion || null,
        lockSource: lockInfo?.lockSource || null,
        author: meta.author || null,
        source: meta.source || lockInfo?.lockSource || null,
        path: skillFile,
        paths: [skillFile],
        dir: skillDir,
        scopes: [root.scope],
        contentHash: copyHash,
        copyHashes: [copyRecord],
      });
    }
  }

  const skills = [...skillByKey.values()]
    .map((sk) => {
      const physicalCopies = deduplicatePhysicalCopies(sk.copyHashes);
      const symlinkShared = sk.copyHashes.length > physicalCopies.length;
      const duplicateStatus = classifyDuplicateStatus(sk.copyHashes);
      const anyTruncated = sk.copyHashes.some((c) => Boolean(c.truncated));
      const distinctVersions = [];
      const seenVersionKeys = new Set();
      for (const c of physicalCopies) {
        const rawV = typeof c?.version === 'string' && c.version.trim() ? c.version.trim() : null;
        if (!rawV) continue;
        const normV = rawV.replace(/^v(?=\d)/i, '').toLowerCase();
        if (!seenVersionKeys.has(normV)) {
          seenVersionKeys.add(normV);
          distinctVersions.push(rawV);
        }
      }
      const versionMismatch = physicalCopies.length > 1 && distinctVersions.length > 1;
      const copyVersions = versionMismatch ? distinctVersions : [];
      return {
        ...sk,
        duplicateStatus,
        isIdenticalDuplicate: duplicateStatus === 'identical',
        isOverride: duplicateStatus === 'override',
        symlinkShared,
        physicalCopyCount: physicalCopies.length,
        versionMismatch,
        copyVersions,
        ...(anyTruncated ? { truncated: true } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  // 4. Language Servers (LSPs) across PATH, common tool bins (~/.cargo/bin, ~/go/bin, npm, etc.), and harness LSP configs
  const lsps = scanLsps({
    registry: opts.registry,
    pathEnv: opts.pathEnv,
    pathExt: opts.pathExt,
    opencodeConfigPath: opts.opencodeConfigPath || path.join(home, '.config', 'opencode', 'opencode.json'),
    homeDir: home,
    cwd: opts.cwd,
    allowCwdPath: opts.allowCwdPath,
    cacheDir: opts.cacheDir,
    probeVersions: Boolean(opts.probeLspVersions ?? opts.probeVersions),
    useVersionCache: opts.useVersionCache,
    skipCacheWrite: opts.skipCacheWrite,
    allowUntrustedProbes: opts.allowUntrustedProbes,
    versionTimeoutMs: opts.versionTimeoutMs,
    probeDeadlineMs: opts.probeDeadlineMs,
    _probeDeadlineMs: opts._probeDeadlineMs,
    spawnSync: opts.spawnSync,
  });

  // 5. Global & workspace agent rules/instructions files
  const rules = scanRulesFiles({ homeDir: opts.homeDir, cwd: opts.cwd });

  // 6. Read-only, secret-redacted harness hooks, plugins, custom commands, agents & statuslines (#83)
  const hooks = scanHooksAndPlugins({ homeDir: home, cwd: opts.cwd });

  return { configs, mcpServers, mcpGroups, skills, lsps, rules, hooks };
}

const ECOSYSTEM_WORKER_URL = new URL('./ecosystem-worker.js', import.meta.url);
const ECOSYSTEM_ASYNC_CONTROL_KEYS = new Set(['signal', 'timeoutMs', 'workerFactory']);

function createEmptyEcosystemResult() {
  return {
    configs: [],
    mcpServers: [],
    mcpGroups: [],
    skills: [],
    lsps: [],
    rules: [],
    hooks: [],
  };
}

function isCloneableWorkerValue(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return true;
  const t = typeof value;
  if (t === 'boolean' || t === 'number' || t === 'string' || t === 'bigint') return true;
  if (t === 'function' || t === 'symbol') return false;
  if (t !== 'object') return false;

  if (seen.has(value)) return true;
  seen.add(value);

  if (value instanceof Date || value instanceof RegExp) return true;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!isCloneableWorkerValue(value[i], seen)) return false;
    }
    return true;
  }
  if (value instanceof Set) {
    for (const item of value) {
      if (!isCloneableWorkerValue(item, seen)) return false;
    }
    return true;
  }
  if (value instanceof Map) {
    for (const [k, v] of value) {
      if (!isCloneableWorkerValue(k, seen) || !isCloneableWorkerValue(v, seen)) return false;
    }
    return true;
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    return false;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !desc.enumerable || typeof desc.get === 'function' || typeof desc.set === 'function') {
      return false;
    }
    if (!isCloneableWorkerValue(desc.value, seen)) {
      return false;
    }
  }
  return true;
}

function extractCloneableEcosystemWorkerOpts(rawOpts) {
  if (!rawOpts || typeof rawOpts !== 'object') {
    return { cloneable: true, workerOpts: {} };
  }
  const proto = Object.getPrototypeOf(rawOpts);
  if (proto !== Object.prototype && proto !== null) {
    return { cloneable: false, workerOpts: null };
  }
  if (Object.getOwnPropertySymbols(rawOpts).length > 0) {
    return { cloneable: false, workerOpts: null };
  }
  const workerOpts = {};
  const seen = new WeakSet();
  for (const key of Object.getOwnPropertyNames(rawOpts)) {
    if (ECOSYSTEM_ASYNC_CONTROL_KEYS.has(key)) continue;
    const desc = Object.getOwnPropertyDescriptor(rawOpts, key);
    if (!desc || !desc.enumerable || typeof desc.get === 'function' || typeof desc.set === 'function') {
      return { cloneable: false, workerOpts: null };
    }
    if (!isCloneableWorkerValue(desc.value, seen)) {
      return { cloneable: false, workerOpts: null };
    }
    workerOpts[key] = desc.value;
  }
  return { cloneable: true, workerOpts };
}

function buildEcosystemWorkerEnv() {
  const env = { ...process.env };
  if (IS_WIN) {
    // Main-thread process.env on Windows is case-insensitive, while Worker process.env is case-sensitive.
    // Populate canonical uppercase keys so worker lookups match main-thread semantics.
    const pathVal = process.env.PATH || process.env.Path || '';
    if (pathVal) env.PATH = pathVal;
    if (process.env.PATHEXT !== undefined) env.PATHEXT = process.env.PATHEXT;
    if (APPDATA) env.APPDATA = APPDATA;
    if (LOCAL_APPDATA) env.LOCALAPPDATA = LOCAL_APPDATA;
    if (process.env.USERPROFILE) env.USERPROFILE = process.env.USERPROFILE;
    if (process.env.HM_CONFIG_DIR) env.HM_CONFIG_DIR = process.env.HM_CONFIG_DIR;
  }
  return env;
}

function reconstructWorkerError(errData) {
  const message =
    errData && typeof errData.message === 'string' && errData.message
      ? errData.message
      : 'Ecosystem worker scan failed';
  const err = new Error(message);
  if (errData && typeof errData.name === 'string' && errData.name) {
    err.name = errData.name;
  }
  if (errData && typeof errData.code === 'string' && errData.code) {
    err.code = errData.code;
  }
  return err;
}

function runEcosystemScanFallback(opts, signal, deadlineMs = 0) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted || (deadlineMs > 0 && Date.now() >= deadlineMs)) {
      resolve(createEmptyEcosystemResult());
      return;
    }

    let settled = false;
    let immediateHandle = null;
    let timeoutHandle = null;

    const cleanup = () => {
      if (immediateHandle !== null) {
        clearImmediate(immediateHandle);
        immediateHandle = null;
      }
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch {}
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(createEmptyEcosystemResult());
    };

    if (signal) {
      signal.addEventListener?.('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
    }

    if (deadlineMs > 0) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        onAbort();
        return;
      }
      timeoutHandle = setTimeout(() => {
        onAbort();
      }, remainingMs);
    }

    immediateHandle = setImmediate(() => {
      if (settled) return;
      settled = true;
      immediateHandle = null;
      cleanup();
      if (signal?.aborted || (deadlineMs > 0 && Date.now() >= deadlineMs)) {
        resolve(createEmptyEcosystemResult());
        return;
      }
      try {
        let effectiveOpts = opts;
        if (deadlineMs > 0 && opts && typeof opts === 'object') {
          effectiveOpts = Object.create(opts);
          effectiveOpts._probeDeadlineMs = deadlineMs;
        }
        const res = scanEcosystem(effectiveOpts);
        if (signal?.aborted || (deadlineMs > 0 && Date.now() >= deadlineMs)) {
          resolve(createEmptyEcosystemResult());
          return;
        }
        resolve(res);
      } catch (err) {
        reject(err);
      }
    });
  });
}

/**
 * Offload `scanEcosystem()` to a short-lived worker thread so large workspaces and slow
 * filesystems do not block the main TUI event loop. Supports AbortSignal cancellation and
 * falls back to `setImmediate` + `scanEcosystem()` when non-cloneable options are passed or
 * Worker construction fails in a restricted environment.
 */
export async function scanEcosystemAsync(opts = {}) {
  const rawOpts = opts && typeof opts === 'object' ? opts : {};
  const signal = rawOpts.signal || null;
  if (signal?.aborted) {
    return createEmptyEcosystemResult();
  }

  const timeoutMs =
    Number.isFinite(rawOpts.timeoutMs) && rawOpts.timeoutMs > 0
      ? Math.trunc(rawOpts.timeoutMs)
      : 0;
  const deadlineMs = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
  const workerFactory = typeof rawOpts.workerFactory === 'function' ? rawOpts.workerFactory : null;

  const { cloneable, workerOpts } = extractCloneableEcosystemWorkerOpts(rawOpts);
  if (!cloneable) {
    return runEcosystemScanFallback(rawOpts, signal, deadlineMs);
  }

  let worker = null;
  let timer = null;
  let onAbort = null;
  let onWorkerError = null;
  let onWorkerExitOnce = null;
  let workerExited = false;
  let shouldFallback = false;

  const detachWorkerLifecycleListeners = (target) => {
    if (!target) return;
    if (onWorkerError) {
      target.off?.('error', onWorkerError);
      onWorkerError = null;
    }
    if (onWorkerExitOnce) {
      target.off?.('exit', onWorkerExitOnce);
      onWorkerExitOnce = null;
    }
  };

  const terminateWorkerSafely = async () => {
    if (!worker) return;
    const target = worker;
    worker = null;
    try {
      if (!workerExited) {
        await target.terminate?.();
      }
    } catch {
      // Ignore termination errors
    } finally {
      detachWorkerLifecycleListeners(target);
    }
  };

  try {
    try {
      const workerLaunchOpts = { workerData: workerOpts, env: buildEcosystemWorkerEnv() };
      worker = workerFactory
        ? workerFactory(ECOSYSTEM_WORKER_URL, workerLaunchOpts)
        : new Worker(ECOSYSTEM_WORKER_URL, workerLaunchOpts);
    } catch {
      shouldFallback = true;
    }

    if (shouldFallback || !worker || typeof worker.on !== 'function') {
      await terminateWorkerSafely();
      return await runEcosystemScanFallback(rawOpts, signal, deadlineMs);
    }

    const outcome = await new Promise((resolve) => {
      let settled = false;

      const finish = (status, payload) => {
        if (settled) return;
        settled = true;
        worker?.off?.('message', onMessage);
        worker?.off?.('messageerror', onMessageError);
        worker?.off?.('exit', onExit);
        resolve({ status, payload });
      };

      const onMessage = (msg) => {
        if (signal?.aborted) {
          finish('aborted', null);
          return;
        }
        if (msg && typeof msg === 'object' && msg.ok === true) {
          finish('ok', msg.result);
        } else if (msg && typeof msg === 'object' && msg.ok === false) {
          finish('scan-error', reconstructWorkerError(msg.error));
        } else {
          finish('worker-error', new Error('Unexpected message from ecosystem worker'));
        }
      };

      const onMessageError = (err) => {
        finish('worker-error', err);
      };

      onWorkerError = (err) => {
        finish('worker-error', err);
      };

      const onExit = (code) => {
        workerExited = true;
        if (signal?.aborted) {
          finish('aborted', null);
          return;
        }
        if (code !== 0) {
          finish('worker-error', new Error(`Ecosystem worker exited with code ${code}`));
        } else {
          finish('worker-error', new Error('Ecosystem worker exited without sending a result'));
        }
      };

      onAbort = () => {
        finish('aborted', null);
      };

      onWorkerExitOnce = () => {
        workerExited = true;
      };

      worker.once?.('exit', onWorkerExitOnce);
      worker.on('message', onMessage);
      worker.on('messageerror', onMessageError);
      worker.on('error', onWorkerError);
      worker.on('exit', onExit);

      if (signal) {
        signal.addEventListener?.('abort', onAbort, { once: true });
        if (signal.aborted) {
          finish('aborted', null);
          return;
        }
      }

      if (deadlineMs > 0) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          finish('timeout', null);
          return;
        }
        timer = setTimeout(() => {
          finish('timeout', null);
        }, remainingMs);
      }
    });

    if (outcome.status === 'aborted' || outcome.status === 'timeout') {
      await terminateWorkerSafely();
      return createEmptyEcosystemResult();
    }

    if (outcome.status === 'ok') {
      await terminateWorkerSafely();
      return outcome.payload;
    }

    if (outcome.status === 'scan-error') {
      await terminateWorkerSafely();
      throw outcome.payload;
    }

    // Worker startup/runtime failure in a restricted environment -> terminate and fall back cleanly.
    await terminateWorkerSafely();
    if (signal?.aborted || (deadlineMs > 0 && Date.now() >= deadlineMs)) {
      return createEmptyEcosystemResult();
    }
    return await runEcosystemScanFallback(rawOpts, signal, deadlineMs);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (signal && onAbort) {
      try {
        signal.removeEventListener?.('abort', onAbort);
      } catch {}
      onAbort = null;
    }
    await terminateWorkerSafely();
  }
}

/**
 * Resolve a skill query deterministically:
 * - Exact case-insensitive `name` match always takes precedence over `id` matches.
 * - Falls back to exact case-insensitive `id` match when no exact `name` match exists.
 * - Multiple exact matches at the winning precedence level are rejected as ambiguous (`ambiguous: true`).
 * - Falls back to unambiguous case-insensitive substring match across `name` and `id`.
 */
export function resolveSkillByQuery(skills, query) {
  const q = String(query ?? '').trim();
  const list = Array.isArray(skills) ? skills : [];
  if (!q) {
    return { ok: false, ambiguous: false, skill: null, matches: [] };
  }
  const lowerQ = q.toLowerCase();

  const exactName = list.filter((sk) => String(sk?.name || '').trim().toLowerCase() === lowerQ);
  if (exactName.length === 1) {
    return { ok: true, ambiguous: false, skill: exactName[0], matches: exactName };
  }
  if (exactName.length > 1) {
    return { ok: false, ambiguous: true, skill: null, matches: exactName };
  }

  const exactId = list.filter((sk) => String(sk?.id || '').trim().toLowerCase() === lowerQ);
  if (exactId.length === 1) {
    return { ok: true, ambiguous: false, skill: exactId[0], matches: exactId };
  }
  if (exactId.length > 1) {
    return { ok: false, ambiguous: true, skill: null, matches: exactId };
  }

  const partial = list.filter((sk) => {
    const n = String(sk?.name || '').toLowerCase();
    const id = String(sk?.id || '').toLowerCase();
    return n.includes(lowerQ) || id.includes(lowerQ);
  });
  if (partial.length === 1) {
    return { ok: true, ambiguous: false, skill: partial[0], matches: partial };
  }
  if (partial.length > 1) {
    return { ok: false, ambiguous: true, skill: null, matches: partial };
  }
  return { ok: false, ambiguous: false, skill: null, matches: [] };
}

function resolveConfiguredLspExecutable(cmdBin, dirs, homeDir = HOME, winExts = null) {
  const expanded = expandHomePath(cmdBin, homeDir);
  if (isAbsolutePathAnyPlatform(expanded) || expanded.includes('/') || expanded.includes('\\')) {
    const extsList = IS_WIN ? winExts || getWinPathExts() : [''];
    const lower = expanded.toLowerCase();
    const hasWinExt = IS_WIN && extsList.some((ext) => lower.endsWith(ext));
    // Match findExecutableInDirs() priority so Windows launchers (.exe/.cmd) beat extensionless POSIX npm shims.
    const exts = IS_WIN && !hasWinExt ? [...extsList, ''] : [''];
    for (const ext of exts) {
      const cand = expanded + ext;
      if (isExecutableFile(cand)) {
        return { path: cand, dir: path.dirname(cand) };
      }
    }
    return null;
  }
  return findExecutableInDirs(expanded, dirs, winExts);
}

function canonicalFilePath(filePath) {
  try {
    const real = fs.realpathSync(filePath);
    return IS_WIN ? real.toLowerCase() : real;
  } catch {
    return normalizeFsPath(filePath);
  }
}

const DEFAULT_LSP_VERSION_TIMEOUT_MS = 1500;
const DEFAULT_LSP_PROBE_CONCURRENCY = 4;
const MAX_LSP_PROBE_BUFFER_BYTES = 256 * 1024;
const LSP_ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const LSP_CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const LSP_SEMVER_RE = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;
const LSP_TWO_PART_VER_RE = /(?:^|[\s:/-])v?(\d+\.\d+)(?=$|[\s,;)(\r\n])/;

let cachedTrustedBundledLspCmds = null;
let cachedBundledLspMeta = null;

function getBundledLspMetaMap() {
  if (cachedBundledLspMeta) return cachedBundledLspMeta;
  const map = new Map();
  try {
    const bundled = loadBundledRegistry();
    for (const spec of bundled?.lsps || []) {
      if (typeof spec?.checkCmd === 'string' && spec.checkCmd.trim()) {
        const clean = spec.checkCmd.trim();
        const key = IS_WIN ? clean.toLowerCase() : clean;
        const versionArgs = validateVersionArgs(spec.versionArgs);
        map.set(key, {
          npmPkg: typeof spec.npmPkg === 'string' && spec.npmPkg.trim() ? spec.npmPkg.trim() : null,
          versionArgs: versionArgs || null,
        });
      }
    }
  } catch {}
  cachedBundledLspMeta = map;
  return map;
}

function getTrustedBundledLspCmds() {
  if (cachedTrustedBundledLspCmds) return cachedTrustedBundledLspCmds;
  cachedTrustedBundledLspCmds = new Set(getBundledLspMetaMap().keys());
  return cachedTrustedBundledLspCmds;
}

function lookupBundledLspMeta(rec) {
  const metaMap = getBundledLspMetaMap();
  const cmdName =
    typeof rec?.command === 'string'
      ? path.basename(rec.command.trim(), IS_WIN ? path.extname(rec.command.trim()) : '')
      : '';
  const cmdKey = IS_WIN ? cmdName.toLowerCase() : cmdName;
  if (cmdKey && metaMap.has(cmdKey)) return metaMap.get(cmdKey);
  if (typeof rec?.path === 'string' && rec.path.trim()) {
    const binBase = path.basename(rec.path.trim(), IS_WIN ? path.extname(rec.path.trim()) : '');
    const binKey = IS_WIN ? binBase.toLowerCase() : binBase;
    if (binKey && metaMap.has(binKey)) return metaMap.get(binKey);
  }
  return null;
}

function resolveLspVersionArgs(rec) {
  const explicit = validateVersionArgs(rec?.versionArgs);
  if (explicit) return explicit;
  const bundled = lookupBundledLspMeta(rec);
  if (bundled?.versionArgs) return bundled.versionArgs;
  return ['--version'];
}

function resolveLspNpmPkg(rec) {
  if (typeof rec?.npmPkg === 'string' && rec.npmPkg.trim()) return rec.npmPkg.trim();
  const bundled = lookupBundledLspMeta(rec);
  return bundled?.npmPkg || null;
}

const NPM_TEXT_SHIM_SCRIPT_RE =
  /["'](?:\$basedir[\\/]|%(?:~dp0|dp0%)[\\/]?)(?:\.[\\/])?((?:\.\.[\\/])?(?:lib[\\/])?node_modules[\\/][^"'\r\n]+)["']/i;

function extractNodeModulesScriptFromTextShim(filePath) {
  if (!filePath || typeof filePath !== 'string' || isRemoteUncPath(filePath)) return null;
  const res = readFileBoundedSingleFd(filePath, 16 * 1024);
  if (!res.ok || res.truncated) return null;
  const m = res.text.match(NPM_TEXT_SHIM_SCRIPT_RE);
  if (!m) return null;
  const rawRel = m[1].trim();
  if (!rawRel || rawRel.includes('\0') || LSP_CTRL_CHAR_RE.test(rawRel) || /^[A-Za-z]:/.test(rawRel) || /^[\\/]{2}/.test(rawRel)) {
    return null;
  }
  const parts = rawRel.split(/[\\/]+/);
  const nmIdx = parts.findIndex((p) => p.toLowerCase() === 'node_modules');
  if (nmIdx === -1 || nmIdx >= parts.length - 1) return null;
  if (parts.slice(nmIdx + 1).some((p) => !p || p === '.' || p === '..')) return null;
  return path.resolve(path.dirname(filePath), rawRel.replace(/[\\/]+/g, path.sep));
}

function pushNodeModulesPackageCandidates(candidates, seen, scriptPath) {
  if (!scriptPath || typeof scriptPath !== 'string') return;
  let cur = path.dirname(scriptPath);
  for (let depth = 0; depth < 4; depth++) {
    const baseLower = path.basename(cur).toLowerCase();
    if (baseLower === 'node_modules') break;
    const pkgPath = path.join(cur, 'package.json');
    const norm = normalizeFsPath(pkgPath);
    if (!seen.has(norm)) {
      seen.add(norm);
      candidates.push(pkgPath);
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function readLspNpmPackageVersion(activePath, npmPkg = null) {
  if (!activePath || typeof activePath !== 'string' || isRemoteUncPath(activePath)) return null;
  try {
    const candidates = [];
    const seen = new Set();
    const ext = path.extname(activePath).toLowerCase();
    const real = realpathSafe(activePath);

    if (IS_WIN && (ext === '.cmd' || ext === '.bat')) {
      const shimScript =
        resolveWindowsNpmNodeShim(activePath) || extractNodeModulesScriptFromTextShim(real || activePath);
      if (shimScript) {
        pushNodeModulesPackageCandidates(candidates, seen, shimScript);
      }
    } else if (IS_WIN && ext === '.ps1') {
      const psScript = extractNodeModulesScriptFromTextShim(real || activePath);
      if (psScript) {
        pushNodeModulesPackageCandidates(candidates, seen, psScript);
      }
    } else {
      if (real && /[\\/]node_modules[\\/]/i.test(real)) {
        pushNodeModulesPackageCandidates(candidates, seen, real);
      } else if (!ext || ext === '.sh') {
        const shScript = extractNodeModulesScriptFromTextShim(real || activePath);
        if (shScript) {
          pushNodeModulesPackageCandidates(candidates, seen, shScript);
        }
      }
    }

    for (const pkgPath of candidates) {
      const readRes = readFileBoundedSingleFd(pkgPath, 64 * 1024);
      if (!readRes.ok || readRes.truncated) continue;
      try {
        const parsed = JSON.parse(readRes.text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        if (npmPkg && parsed.name !== npmPkg) continue;
        if (typeof parsed.version === 'string') {
          const ver = extractLspSemver(parsed.version);
          if (ver) return ver;
        }
      } catch {}
    }
  } catch {}
  return null;
}

function extractLspSemver(text) {
  if (typeof text !== 'string' || !text) return null;
  const clean = text.replace(LSP_ANSI_CSI_RE_G, '');
  const m = clean.match(LSP_SEMVER_RE);
  if (m) return m[1];
  const twoPart = clean.match(LSP_TWO_PART_VER_RE);
  return twoPart ? `${twoPart[1]}.0` : null;
}

const DYNAMIC_LSP_SHIM_DIR_RE =
  /(?:^|\/)(?:\.(?:asdf|mise|rtx|pyenv|rbenv|nodenv|anyenv|volta|proto|shim)|asdf|mise|scoop|chocolatey|pyenv-win)\/(?:shims?|bin)\//i;

function isSafeBareLspCmdName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (LSP_CTRL_CHAR_RE.test(trimmed)) return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return false;
  return true;
}

function isDynamicLspShim(activePath) {
  if (!activePath || typeof activePath !== 'string') return false;
  return DYNAMIC_LSP_SHIM_DIR_RE.test(activePath.replace(/\\/g, '/'));
}

function resolveLspBinarySignature(activePath) {
  if (!activePath || typeof activePath !== 'string' || isRemoteUncPath(activePath)) return null;
  if (isDynamicLspShim(activePath)) return null;
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(activePath)) {
    const shimTarget = resolveWindowsNpmNodeShim(activePath);
    if (shimTarget) {
      if (isDynamicLspShim(shimTarget)) return null;
      const targetSig = getBinaryVersionSignature(shimTarget);
      if (!targetSig) return null;
      return { path: activePath, size: targetSig.size, mtimeMs: targetSig.mtimeMs };
    }
  }
  return getBinaryVersionSignature(activePath);
}

function resolveLspProbeInvocation(activePath, { env = process.env, versionArgs = ['--version'] } = {}) {
  if (!activePath || typeof activePath !== 'string' || LSP_CTRL_CHAR_RE.test(activePath)) return null;
  const ext = IS_WIN ? path.extname(activePath).toLowerCase() : '';
  let runCmd = activePath;
  let runArgs = [...versionArgs];
  let windowsVerbatimArguments = false;

  if (IS_WIN && (ext === '.cmd' || ext === '.bat')) {
    const nodeShimScript = resolveWindowsNpmNodeShim(activePath);
    if (nodeShimScript) {
      runCmd = process.execPath;
      runArgs = [nodeShimScript, ...versionArgs];
    } else {
      const cmdExe = resolveWindowsCmdExe({ env });
      if (!cmdExe) return null;
      try {
        runCmd = cmdExe;
        runArgs = buildSafeCmdBatchArgs(activePath, versionArgs);
        windowsVerbatimArguments = true;
      } catch {
        return null;
      }
    }
  } else if (IS_WIN && ext === '.ps1') {
    const resolvedPwsh = resolveWindowsCommand('pwsh', { env });
    let psExe = null;
    if (
      resolvedPwsh &&
      !resolvedPwsh.blockedCwdShadow &&
      !resolvedPwsh.isBatch &&
      typeof resolvedPwsh.path === 'string' &&
      path.isAbsolute(resolvedPwsh.path)
    ) {
      psExe = resolvedPwsh.path;
    } else {
      psExe = resolveWindowsPowerShellExe({ env });
    }
    if (!psExe) return null;
    runCmd = psExe;
    runArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', activePath, ...versionArgs];
  }
  return { runCmd, runArgs, windowsVerbatimArguments };
}

function probeLspBinaryVersionSync(
  activePath,
  {
    timeoutMs = DEFAULT_LSP_VERSION_TIMEOUT_MS,
    env = process.env,
    versionArgs = ['--version'],
    spawnSyncFn = spawnSync,
  } = {}
) {
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.trunc(timeoutMs), 10_000) : DEFAULT_LSP_VERSION_TIMEOUT_MS;
  const safeVersionArgs = validateVersionArgs(versionArgs) || ['--version'];
  const spec = resolveLspProbeInvocation(activePath, { env, versionArgs: safeVersionArgs });
  if (!spec) return null;
  try {
    const res = spawnSyncFn(spec.runCmd, spec.runArgs, {
      shell: false,
      timeout: safeTimeout,
      cwd: os.tmpdir(),
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: MAX_LSP_PROBE_BUFFER_BYTES,
      env,
    });
    if (!res || res.error || res.signal || res.status !== 0) return null;
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    return extractLspSemver(combined);
  } catch {
    return null;
  }
}

function terminateLspProbeChild(child) {
  if (!child) return;
  try {
    if (!IS_WIN && child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill?.('SIGKILL');
        } catch {}
      }
    } else if (child.pid) {
      killProcessTree(child);
    } else {
      child.kill?.('SIGKILL');
    }
  } catch {
    try {
      child.kill?.();
    } catch {}
  }
  try {
    child.stdout?.destroy?.();
    child.stderr?.destroy?.();
  } catch {}
}

function probeLspBinaryVersionAsync(
  activePath,
  {
    timeoutMs = DEFAULT_LSP_VERSION_TIMEOUT_MS,
    env = process.env,
    versionArgs = ['--version'],
    signal = null,
    spawnFn = spawn,
    probeDeadlineMs = 0,
    nowFn = Date.now,
  } = {}
) {
  if (signal?.aborted) return Promise.resolve(null);
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.trunc(timeoutMs), 10_000) : DEFAULT_LSP_VERSION_TIMEOUT_MS;
  const safeVersionArgs = validateVersionArgs(versionArgs) || ['--version'];
  const spec = resolveLspProbeInvocation(activePath, { env, versionArgs: safeVersionArgs });
  if (!spec) return Promise.resolve(null);

  let effectiveTimeout = safeTimeout;
  if (Number.isFinite(probeDeadlineMs) && probeDeadlineMs > 0) {
    const remainingBudgetMs = probeDeadlineMs - nowFn();
    if (remainingBudgetMs <= 0) return Promise.resolve(null);
    effectiveTimeout = Math.max(1, Math.min(safeTimeout, remainingBudgetMs));
  }

  return new Promise((resolve) => {
    let settled = false;
    let outLen = 0;
    const chunks = [];
    let child = null;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch {}
      }
      resolve(val);
    };

    const onAbort = () => {
      terminateLspProbeChild(child);
      finish(null);
    };

    const timer = setTimeout(() => {
      terminateLspProbeChild(child);
      finish(null);
    }, effectiveTimeout);
    timer.unref?.();

    if (signal) {
      if (signal.aborted) {
        finish(null);
        return;
      }
      signal.addEventListener?.('abort', onAbort, { once: true });
    }

    try {
      child = spawnFn(spec.runCmd, spec.runArgs, {
        shell: false,
        detached: !IS_WIN,
        cwd: os.tmpdir(),
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      if (!child) {
        finish(null);
        return;
      }
      const onChunk = (buf) => {
        if (outLen >= MAX_LSP_PROBE_BUFFER_BYTES) return;
        const slice = buf.subarray(0, MAX_LSP_PROBE_BUFFER_BYTES - outLen);
        chunks.push(slice);
        outLen += slice.length;
      };
      child.stdout?.on?.('data', onChunk);
      child.stderr?.on?.('data', onChunk);
      child.on?.('error', () => finish(null));
      child.on?.('close', (code, exitSignal) => {
        if (exitSignal || code !== 0) {
          finish(null);
          return;
        }
        const combined = Buffer.concat(chunks).toString('utf8').trim();
        finish(extractLspSemver(combined));
      });
    } catch {
      finish(null);
    }
  });
}

function findLspCheckoutRoot(startDir) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 32; i++) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function isLspInsideOrEqualDir(candidate, rootDir) {
  const normCand = normalizeFsPath(candidate);
  const normRoot = normalizeFsPath(rootDir);
  if (!normCand || !normRoot) return false;
  if (normCand === normRoot) return true;
  const sep = normRoot.endsWith(path.sep) ? '' : path.sep;
  return normCand.startsWith(normRoot + sep);
}

function computeLspExcludedCheckoutRoots({ cwd = process.cwd(), homeDir = HOME, allowCwdPath = false } = {}) {
  const excludedRoots = [];
  if (allowCwdPath || typeof cwd !== 'string' || !cwd.trim()) return excludedRoots;
  const normHome = homeDir ? normalizeFsPath(homeDir) : null;
  const absCwd = path.resolve(cwd);
  const isFsRoot = path.dirname(absCwd) === absCwd;
  const isHomeCwd = Boolean(normHome && normalizeFsPath(absCwd) === normHome);
  if (!isHomeCwd && !isFsRoot) {
    excludedRoots.push(absCwd);
    try {
      const realCwd = fs.realpathSync(absCwd);
      if (normalizeFsPath(realCwd) !== normalizeFsPath(absCwd)) excludedRoots.push(realCwd);
    } catch {}
  }
  const gitRoot = findLspCheckoutRoot(absCwd);
  if (gitRoot && path.dirname(gitRoot) !== gitRoot && (!normHome || normalizeFsPath(gitRoot) !== normHome)) {
    excludedRoots.push(gitRoot);
    try {
      const realRoot = fs.realpathSync(gitRoot);
      if (normalizeFsPath(realRoot) !== normalizeFsPath(gitRoot)) excludedRoots.push(realRoot);
    } catch {}
  }
  return excludedRoots;
}

function isLspExecutableInsideExcludedRoots(activePath, excludedRoots) {
  if (!activePath || !Array.isArray(excludedRoots) || excludedRoots.length === 0) return false;
  const targets = [path.resolve(activePath)];
  try {
    const real = fs.realpathSync(activePath);
    if (real) targets.push(real);
  } catch {}
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(activePath)) {
    const shimTarget = resolveWindowsNpmNodeShim(activePath);
    if (shimTarget) {
      targets.push(path.resolve(shimTarget));
      try {
        const realShim = fs.realpathSync(shimTarget);
        if (realShim) targets.push(realShim);
      } catch {}
    }
  }
  return targets.some((t) => excludedRoots.some((root) => isLspInsideOrEqualDir(t, root)));
}

function isLspDirSafeForProbe(dir, excludedRoots) {
  if (typeof dir !== 'string') return false;
  const cleaned = dir.trim();
  if (!cleaned || isRemoteUncPath(cleaned) || !path.isAbsolute(cleaned)) return false;
  const absDir = path.resolve(cleaned);
  let realDir = absDir;
  try {
    realDir = fs.realpathSync(absDir);
  } catch {}
  return !excludedRoots.some((root) => isLspInsideOrEqualDir(absDir, root) || isLspInsideOrEqualDir(realDir, root));
}

function buildSafeLspProbeEnv(baseEnv, excludedRoots = []) {
  const sep = IS_WIN ? ';' : ':';
  const rawEnv = baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env;
  const env = {};
  let rawPath = '';
  for (const [k, v] of Object.entries(rawEnv)) {
    if ((IS_WIN && k.toLowerCase() === 'path') || (!IS_WIN && k === 'PATH')) {
      rawPath = String(v || '');
      continue;
    }
    env[k] = v;
  }
  const safePathDirs = [];
  for (const part of rawPath.split(sep)) {
    const cleaned = part.trim().replace(/^"|"$/g, '').trim();
    if (!cleaned || !isLspDirSafeForProbe(cleaned, excludedRoots)) continue;
    safePathDirs.push(path.resolve(cleaned));
  }
  if (IS_WIN) {
    env.Path = safePathDirs.join(sep);
    env.NoDefaultCurrentDirectoryInExePath = '1';
  } else {
    env.PATH = safePathDirs.join(sep);
  }
  return env;
}

function isLspRecordTrustedForProbe(rec, trustedCmds, allowUntrustedProbes, excludedRoots = [], trustedDirsSet = null) {
  if (
    !rec ||
    rec.broken ||
    rec.workspaceRelative ||
    typeof rec.path !== 'string' ||
    !path.isAbsolute(rec.path) ||
    isRemoteUncPath(rec.path)
  ) {
    return false;
  }
  const absBinPath = path.resolve(rec.path);
  const binDir = path.dirname(absBinPath);
  if (!isLspDirSafeForProbe(binDir, excludedRoots) || isLspExecutableInsideExcludedRoots(absBinPath, excludedRoots)) {
    return false;
  }
  if (allowUntrustedProbes) return true;
  // Require the resolved binary directory to be inside an approved PATH/well-known directory regardless of rec.source.
  if (trustedDirsSet && !trustedDirsSet.has(normalizeFsPath(binDir))) {
    return false;
  }
  const cmdName = typeof rec.command === 'string' ? path.basename(rec.command.trim(), IS_WIN ? path.extname(rec.command.trim()) : '') : '';
  const binBase = path.basename(absBinPath, IS_WIN ? path.extname(absBinPath) : '');
  const cmdKey = IS_WIN ? cmdName.toLowerCase() : cmdName;
  const binKey = IS_WIN ? binBase.toLowerCase() : binBase;
  return Boolean((cmdKey && trustedCmds?.has(cmdKey)) || (binKey && trustedCmds?.has(binKey)));
}

/**
 * Return well-known user/system bin directories searched for LSP binaries alongside PATH.
 */
export function getLspExtraBinDirs(homeDir = HOME) {
  return IS_WIN
    ? [
        path.join(homeDir, '.local', 'bin'),
        path.join(homeDir, '.cargo', 'bin'),
        path.join(homeDir, 'go', 'bin'),
        path.join(APPDATA, 'npm'),
        path.join(homeDir, '.bun', 'bin'),
        path.join(homeDir, 'scoop', 'shims'),
      ]
    : [
        path.join(homeDir, '.local', 'bin'),
        path.join(homeDir, '.cargo', 'bin'),
        path.join(homeDir, 'go', 'bin'),
        path.join(homeDir, '.bun', 'bin'),
        path.join(homeDir, '.npm-global', 'bin'),
        '/usr/local/bin',
        '/usr/bin',
      ];
}

/**
 * Filter candidate bin directories against excluded checkout roots and return a normalized set
 * of directories trusted for LSP `--version` probing.
 */
export function buildTrustedLspBinDirsSet(dirs, excludedRoots = []) {
  return new Set(
    dirs
      .filter((d) => isLspDirSafeForProbe(d, excludedRoots))
      .map((d) => normalizeFsPath(path.resolve(d)))
  );
}

function resolveLspProbeDeadlineMs(opts = {}) {
  const pub = Number.isFinite(opts.probeDeadlineMs) && opts.probeDeadlineMs > 0 ? opts.probeDeadlineMs : 0;
  const priv = Number.isFinite(opts._probeDeadlineMs) && opts._probeDeadlineMs > 0 ? opts._probeDeadlineMs : 0;
  if (pub > 0 && priv > 0) return Math.min(pub, priv);
  return pub || priv || 0;
}

/**
 * Detect installed & harness-configured Language Servers (LSPs) across PATH, tool bins, and agent configs.
 * Hydrates cached binary versions from `version-cache.json` by `(path, size, mtimeMs)`, and when
 * `opts.probeVersions === true`, probes cache-missed trusted binaries with `shell: false` and persists results.
 */
export function scanLsps(opts = {}) {
  const home = opts.homeDir || HOME;
  const registry = opts.registry || getActiveRegistry();
  const pathDirs = parsePathEnvDirs(opts.pathEnv);
  const pathDirSet = new Set(pathDirs.map((d) => normalizeFsPath(d)));
  const winExts = IS_WIN ? getWinPathExts(opts.pathExt) : null;
  const probeVersions = Boolean(opts.probeVersions);
  const allowUntrustedProbes = Boolean(opts.allowUntrustedProbes);
  const spawnSyncFn = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;
  const versionTimeoutMs =
    Number.isFinite(opts.versionTimeoutMs) && opts.versionTimeoutMs > 0
      ? opts.versionTimeoutMs
      : DEFAULT_LSP_VERSION_TIMEOUT_MS;
  const probeDeadlineMs = resolveLspProbeDeadlineMs(opts);
  const cacheOpts = opts.cacheDir ? { cacheDir: opts.cacheDir } : {};
  const useVersionCache =
    opts.useVersionCache !== undefined
      ? Boolean(opts.useVersionCache)
      : Boolean(opts.cacheDir) || typeof opts.spawnSync !== 'function';
  const versionCache = useVersionCache ? readVersionCache(cacheOpts) : null;

  const extraDirs = getLspExtraBinDirs(home);

  const allDirs = [...pathDirs, ...extraDirs];
  const foundByKey = new Map();
  const foundByRegistryPath = new Map();
  const claimedRegistryRecords = new Set();

  for (const spec of registry.lsps || []) {
    if (!isSafeBareLspCmdName(spec?.checkCmd)) continue;
    const checkCmd = spec.checkCmd.trim();
    const hit = findExecutableInDirs(checkCmd, allDirs, winExts);
    if (!hit) continue;
    const inPath = pathDirSet.has(normalizeFsPath(hit.dir));
    const specNpmPkg = typeof spec.npmPkg === 'string' && spec.npmPkg.trim() ? spec.npmPkg.trim() : null;
    const specVersionArgs = validateVersionArgs(spec.versionArgs);
    const rec = {
      id: spec.id,
      name: spec.name,
      command: checkCmd,
      language: spec.language || spec.category || 'LSP',
      source: inPath ? 'on PATH' : `off PATH (${path.basename(hit.dir)})`,
      inPath,
      path: hit.path,
      configPath: null,
      configKey: null,
      broken: false,
      workspaceRelative: false,
      status: 'ok',
      configuredIn: [],
      ...(specNpmPkg ? { npmPkg: specNpmPkg } : {}),
      ...(specVersionArgs ? { versionArgs: specVersionArgs } : {}),
    };
    const regCmdBase = path.basename(checkCmd).replace(/\.exe$/i, '').toLowerCase();
    foundByKey.set(checkCmd.toLowerCase(), rec);
    foundByRegistryPath.set(`${canonicalFilePath(hit.path)}\0${regCmdBase}`, rec);
  }

  // Also inspect explicit LSP blocks in OpenCode (opencode.json `"lsp": {...}`)
  const opencodeCfgPath = opts.opencodeConfigPath || path.join(home, '.config', 'opencode', 'opencode.json');
  const opencodeObj = readJsonSafe(opencodeCfgPath);
  if (opencodeObj?.lsp && typeof opencodeObj.lsp === 'object') {
    for (const [lang, cfg] of Object.entries(opencodeObj.lsp)) {
      if (!cfg || typeof cfg !== 'object' || cfg.disabled === true) continue;
      const isArrayCmd = Array.isArray(cfg.command);
      const rawBin = isArrayCmd ? cfg.command[0] : cfg.command;
      if (typeof rawBin !== 'string' || rawBin.trim().length === 0) continue;
      const cmdBin = rawBin.trim();
      const cfgArgs = isArrayCmd ? cfg.command.slice(1).filter((a) => typeof a === 'string') : [];
      const hasCustomSettings = Boolean(
        (cfg.environment && typeof cfg.environment === 'object' && Object.keys(cfg.environment).length > 0) ||
          (cfg.env && typeof cfg.env === 'object' && Object.keys(cfg.env).length > 0) ||
          (cfg.initialization && typeof cfg.initialization === 'object' && Object.keys(cfg.initialization).length > 0)
      );

      // Workspace-relative commands (e.g. `./node_modules/.bin/...`, `../...`, `.venv/bin/...`)
      // must NOT probe process.cwd() or be falsely marked broken; still redact if inline flags are present.
      const unparsedCandidate = isUnparsedCommandString(cmdBin, isArrayCmd);
      if (!unparsedCandidate && isWorkspaceRelativePath(cmdBin)) {
        const safeBaseCmd = path.basename(cmdBin).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
        foundByKey.set(`cfg:opencode:${lang}`, {
          id: `lsp-cfg-opencode-${lang}`,
          name: safeBaseCmd ? `${lang} LSP (${safeBaseCmd})` : `${lang} LSP`,
          command: cmdBin,
          language: lang,
          source: 'OpenCode (workspace-relative)',
          inPath: false,
          path: null,
          configPath: opencodeCfgPath,
          configKey: lang,
          workspaceRelative: true,
          unparsedCommand: false,
          broken: false,
          status: 'workspace-relative',
          configuredIn: ['OpenCode'],
        });
        continue;
      }

      // Resolve the configured executable first BEFORE merging by resolved path
      // so a broken explicit path (e.g. /bad/gopls) is never masked by another binary on PATH.
      const hit = resolveConfiguredLspExecutable(cmdBin, allDirs, home, winExts);
      // Redact unresolved string-form commands with spaces or array element 0 containing inline flags
      // (both `--flag=value` and space-separated `--flag value`), while preserving valid paths with spaces.
      const unparsedStringCmd = !hit && unparsedCandidate;
      const safeBaseCmd = unparsedStringCmd
        ? null
        : path.basename(cmdBin).replace(/\.exe$/i, '').toLowerCase();

      if (hit) {
        const resolvedBase = canonicalFilePath(hit.path);
        const regLookupKey = `${resolvedBase}\0${safeBaseCmd}`;
        const isStandaloneLspArgs = cfgArgs.every((a) => /^(?:--?(?:stdio|lsp|language-server|server)|server|lsp)$/i.test(a));
        // Only merge into a PATH-discovered registry record when it has standalone LSP args,
        // no custom env/initialization overrides, and has not already been claimed by another OpenCode block.
        const regMatch = !hasCustomSettings && isStandaloneLspArgs ? foundByRegistryPath.get(regLookupKey) : null;
        if (regMatch && !claimedRegistryRecords.has(regMatch)) {
          claimedRegistryRecords.add(regMatch);
          if (!regMatch.configuredIn.includes('OpenCode')) {
            regMatch.configuredIn.push('OpenCode');
          }
          if (!regMatch.configPath) {
            regMatch.configPath = opencodeCfgPath;
          }
          regMatch.configKey = lang;
          continue;
        }
        // Keep each OpenCode server block distinct by its own config key (preserving separate env/init/args configs).
        const rec = {
          id: `lsp-cfg-opencode-${lang}`,
          name: `${lang} LSP (${safeBaseCmd})`,
          command: cmdBin,
          language: lang,
          source: 'OpenCode config',
          inPath: pathDirSet.has(normalizeFsPath(hit.dir)),
          path: hit.path,
          configPath: opencodeCfgPath,
          configKey: lang,
          workspaceRelative: false,
          broken: false,
          status: 'ok',
          configuredIn: ['OpenCode'],
        };
        foundByKey.set(`cfg:opencode:${lang}`, rec);
      } else {
        // For unresolved commands containing inline flags/args, omit the raw string
        // from command & name so inline tokens/credentials can never appear in CLI or TUI output.
        foundByKey.set(`cfg:opencode:${lang}`, {
          id: `lsp-cfg-opencode-${lang}`,
          name: safeBaseCmd ? `${lang} LSP (${safeBaseCmd})` : `${lang} LSP`,
          command: unparsedStringCmd ? '(unparsed command)' : cmdBin,
          language: lang,
          source: 'OpenCode (missing bin)',
          inPath: false,
          path: opencodeCfgPath,
          configPath: opencodeCfgPath,
          configKey: lang,
          workspaceRelative: false,
          unparsedCommand: unparsedStringCmd,
          broken: true,
          status: 'broken',
          configuredIn: ['OpenCode'],
        });
      }
    }
  }

  const results = [...foundByKey.values()].sort((a, b) => a.name.localeCompare(b.name));
  const probeMemo = new Map();
  const newBinaryCacheEntries = [];
  // Lazily build probe security context ONLY when `probeVersions` is true and a record misses cache.
  let probeCtx = null;
  const getProbeCtx = () => {
    if (probeCtx) return probeCtx;
    const trustedCmds = allowUntrustedProbes ? null : getTrustedBundledLspCmds();
    const excludedRoots = computeLspExcludedCheckoutRoots({
      cwd: opts.cwd || process.cwd(),
      homeDir: home,
      allowCwdPath: Boolean(opts.allowCwdPath),
    });
    const trustedDirsSet = buildTrustedLspBinDirsSet(allDirs, excludedRoots);
    const safeProbeEnv = buildSafeLspProbeEnv(opts.env, excludedRoots);
    probeCtx = { trustedCmds, excludedRoots, trustedDirsSet, safeProbeEnv };
    return probeCtx;
  };

  for (const rec of results) {
    if (rec.broken || rec.workspaceRelative || !rec.path || isRemoteUncPath(rec.path)) {
      if (rec.version === undefined) rec.version = null;
      continue;
    }
    // Zero-spawn npm package.json version resolution for npm-based LSP shims & symlinks.
    const fastPkgVer = readLspNpmPackageVersion(rec.path, resolveLspNpmPkg(rec));
    if (fastPkgVer) {
      rec.version = fastPkgVer;
      continue;
    }
    const sig = useVersionCache ? resolveLspBinarySignature(rec.path) : null;
    const cachedVer = sig && versionCache ? getCachedBinaryVersion(sig, versionCache) : null;
    if (cachedVer) {
      rec.version = cachedVer;
      continue;
    }
    if (probeVersions) {
      if (probeDeadlineMs > 0 && Date.now() >= probeDeadlineMs) {
        if (rec.version === undefined) rec.version = null;
        continue;
      }
      const { trustedCmds, excludedRoots, trustedDirsSet, safeProbeEnv } = getProbeCtx();
      if (isLspRecordTrustedForProbe(rec, trustedCmds, allowUntrustedProbes, excludedRoots, trustedDirsSet)) {
        const versionArgs = resolveLspVersionArgs(rec);
        const dedupKey = `${canonicalFilePath(rec.path)}\0${IS_WIN ? path.basename(rec.path).toLowerCase() : path.basename(rec.path)}\0${versionArgs.join('\0')}`;
        let ver;
        if (probeMemo.has(dedupKey)) {
          ver = probeMemo.get(dedupKey);
        } else {
          const remainingBudgetMs = probeDeadlineMs > 0 ? probeDeadlineMs - Date.now() : versionTimeoutMs;
          if (probeDeadlineMs > 0 && remainingBudgetMs <= 0) {
            if (rec.version === undefined) rec.version = null;
            continue;
          }
          ver = probeLspBinaryVersionSync(rec.path, {
            timeoutMs: probeDeadlineMs > 0 ? Math.max(1, Math.min(versionTimeoutMs, remainingBudgetMs)) : versionTimeoutMs,
            env: safeProbeEnv,
            versionArgs,
            spawnSyncFn,
          });
          probeMemo.set(dedupKey, ver);
        }
        rec.version = ver || null;
        if (ver && sig && useVersionCache && !opts.skipCacheWrite) {
          newBinaryCacheEntries.push({ ...sig, version: ver });
        }
      } else if (rec.version === undefined) {
        rec.version = null;
      }
    } else if (rec.version === undefined) {
      rec.version = null;
    }
  }

  if (newBinaryCacheEntries.length > 0 && !opts.skipCacheWrite) {
    recordBinaryVersionCache(newBinaryCacheEntries, cacheOpts);
  }

  return results;
}

/**
 * Asynchronously probe versions for discovered LSP records with bounded concurrency, AbortSignal
 * support, and `(path, size, mtimeMs)` binary-version signature caching in `version-cache.json`.
 */
export async function probeLspVersionsAsync(lsps, opts = {}) {
  if (!Array.isArray(lsps) || lsps.length === 0) return Array.isArray(lsps) ? lsps : [];
  const signal = opts.signal || null;
  if (signal?.aborted) return lsps;

  const allowUntrustedProbes = Boolean(opts.allowUntrustedProbes);
  const trustedCmds = allowUntrustedProbes ? null : getTrustedBundledLspCmds();
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const homeDir = opts.homeDir || HOME;
  const excludedRoots = computeLspExcludedCheckoutRoots({
    cwd: opts.cwd || process.cwd(),
    homeDir,
    allowCwdPath: Boolean(opts.allowCwdPath),
  });
  const env = buildSafeLspProbeEnv(opts.env, excludedRoots);
  const pathDirsForTrust = parsePathEnvDirs(opts.pathEnv);
  const trustedDirsSet = buildTrustedLspBinDirsSet(
    [...pathDirsForTrust, ...getLspExtraBinDirs(homeDir)],
    excludedRoots
  );
  const versionTimeoutMs =
    Number.isFinite(opts.versionTimeoutMs) && opts.versionTimeoutMs > 0
      ? opts.versionTimeoutMs
      : DEFAULT_LSP_VERSION_TIMEOUT_MS;
  const probeDeadlineMs = resolveLspProbeDeadlineMs(opts);
  const nowFn = typeof opts._now === 'function' ? opts._now : Date.now;
  const rawConc = Number(opts.concurrency);
  const concurrency = Number.isFinite(rawConc) && rawConc >= 1 ? Math.min(Math.trunc(rawConc), 8) : DEFAULT_LSP_PROBE_CONCURRENCY;
  const cacheOpts = opts.cacheDir ? { cacheDir: opts.cacheDir } : {};
  const useVersionCache =
    opts.useVersionCache !== undefined
      ? Boolean(opts.useVersionCache)
      : Boolean(opts.cacheDir) || typeof opts.spawn !== 'function';
  const versionCache = useVersionCache ? readVersionCache(cacheOpts) : null;

  const jobsByKey = new Map();
  for (const rec of lsps) {
    if (
      rec &&
      !rec.broken &&
      !rec.workspaceRelative &&
      typeof rec.path === 'string' &&
      path.isAbsolute(rec.path) &&
      !isRemoteUncPath(rec.path)
    ) {
      const fastPkgVer = readLspNpmPackageVersion(rec.path, resolveLspNpmPkg(rec));
      if (fastPkgVer) {
        rec.version = fastPkgVer;
        continue;
      }
    }
    if (!isLspRecordTrustedForProbe(rec, trustedCmds, allowUntrustedProbes, excludedRoots, trustedDirsSet)) continue;
    const versionArgs = resolveLspVersionArgs(rec);
    const dedupKey = `${canonicalFilePath(rec.path)}\0${IS_WIN ? path.basename(rec.path).toLowerCase() : path.basename(rec.path)}\0${versionArgs.join('\0')}`;
    let job = jobsByKey.get(dedupKey);
    if (!job) {
      job = { activePath: rec.path, versionArgs, sig: null, records: [] };
      jobsByKey.set(dedupKey, job);
    }
    job.records.push(rec);
  }

  const jobs = [];
  for (const job of jobsByKey.values()) {
    if (useVersionCache && versionCache) {
      const sig = resolveLspBinarySignature(job.activePath);
      job.sig = sig;
      const cachedVer = sig ? getCachedBinaryVersion(sig, versionCache) : null;
      if (cachedVer) {
        for (const rec of job.records) {
          rec.version = cachedVer;
        }
        continue;
      }
    }
    jobs.push(job);
  }

  if (jobs.length === 0) return lsps;

  const newBinaryCacheEntries = [];
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, jobs.length);
  const runWorker = async () => {
    while (nextIdx < jobs.length) {
      if (signal?.aborted) return;
      const job = jobs[nextIdx++];
      if (probeDeadlineMs > 0 && probeDeadlineMs - nowFn() <= 0) {
        for (const rec of job.records) {
          if (rec.version === undefined) rec.version = null;
        }
        continue;
      }
      const ver = await probeLspBinaryVersionAsync(job.activePath, {
        timeoutMs: versionTimeoutMs,
        env,
        versionArgs: job.versionArgs,
        signal,
        spawnFn,
        probeDeadlineMs,
        nowFn,
      });
      if (signal?.aborted) return;
      for (const rec of job.records) {
        rec.version = ver || null;
      }
      if (ver && job.sig && useVersionCache && !opts.skipCacheWrite) {
        newBinaryCacheEntries.push({ ...job.sig, version: ver });
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (!signal?.aborted && newBinaryCacheEntries.length > 0 && !opts.skipCacheWrite) {
    recordBinaryVersionCache(newBinaryCacheEntries, cacheOpts);
  }
  return lsps;
}

function formatPreviewBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Returns true if a file path or explicit metadata marks a protected auth/credential file
 * whose raw contents must never be displayed in previews.
 */
export function isProtectedAuthFile(filePath, explicitIsAuth = false) {
  if (explicitIsAuth === true) return true;
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const base = path.basename(filePath.trim()).toLowerCase();
  if (!base) return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (base === '.netrc' || base === '.npmrc' || base === '.pypirc') return true;
  if (/\.(?:pem|key|p12|pfx)$/i.test(base)) return true;
  if (
    /(?:^|[\W_])(?:auth|oauth|cred(?:ential)?s?|tokens?|secrets?|api[-_]?keys?|private[-_]?keys?|passwd|password)(?:$|[\W_])/i.test(
      base
    )
  ) {
    return true;
  }
  if (/(?:^|[\W_])keys?(?:\.(?:json|jsonc|yaml|yml|toml|ini|conf|cfg|txt|env))?$/i.test(base)) {
    return true;
  }
  return false;
}

function isAuthEcosystemItem(item, targetPath) {
  if (item?.isAuth === true || item?.file?.isAuth === true) return true;
  const normTarget = targetPath ? normalizeFsPath(targetPath) : null;
  if (item?.config) {
    if (
      item.config.primaryIsAuth === true &&
      (!normTarget || (item.config.primaryPath && normalizeFsPath(item.config.primaryPath) === normTarget))
    ) {
      return true;
    }
    if (normTarget && Array.isArray(item.config.configFiles)) {
      if (item.config.configFiles.some((f) => f?.isAuth === true && f.path && normalizeFsPath(f.path) === normTarget)) {
        return true;
      }
    }
  }
  return isProtectedAuthFile(targetPath, false);
}

function extractTomlTopSummary(text) {
  const sections = [];
  const topKeys = [];
  const seenSec = new Set();
  const seenKeys = new Set();
  let inSection = false;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secM = line.match(/^\[\[?\s*([^\]\r\n]+?)\s*\]\]?$/);
    if (secM) {
      inSection = true;
      const body = secM[1].trim();
      const firstSegM = body.match(/^"([^"]+)"/) || body.match(/^'([^']+)'/) || body.match(/^([^.\s]+)/);
      const topSec = firstSegM ? firstSegM[1].trim() : '';
      if (topSec && !seenSec.has(topSec) && sections.length < 30) {
        seenSec.add(topSec);
        sections.push(topSec);
      }
      continue;
    }
    if (!inSection) {
      const keyM = line.match(/^["']?([A-Za-z0-9_-]+)["']?\s*=/);
      if (keyM && !seenKeys.has(keyM[1]) && topKeys.length < 30) {
        seenKeys.add(keyM[1]);
        topKeys.push(keyM[1]);
      }
    }
  }
  return { sections, topKeys };
}

function extractYamlTopSections(text) {
  const sections = [];
  const seen = new Set();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    if (!rawLine || /^\s/.test(rawLine)) continue;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue;
    const keyM = trimmed.match(/^["']?([A-Za-z0-9_.-]+)["']?\s*:/);
    if (keyM && !seen.has(keyM[1]) && sections.length < 30) {
      seen.add(keyM[1]);
      sections.push(keyM[1]);
    }
  }
  return sections;
}

function extractJsonAllowlistedSummary(text) {
  const stripped = stripJsoncComments(String(text || ''));
  if (!stripped.ok) {
    throw new SyntaxError(stripped.errorMessage || 'Invalid JSONC');
  }
  const parsed = JSON.parse(stripped.text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { sections: [], mcps: [] };
  }
  const sections = Object.keys(parsed).slice(0, 30);
  const root = parsed.mcpServers || parsed.mcp_servers || parsed.mcp || null;
  const mcps = [];
  if (root && typeof root === 'object' && !Array.isArray(root)) {
    for (const [name, cfg] of Object.entries(root)) {
      if (typeof name !== 'string' || !name.trim()) continue;
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      const url = extractUrlString(cfg);
      const rawT = cfg.type ?? cfg.transport;
      const transport = normalizeTransport(rawT || (url ? 'http' : 'stdio'));
      mcps.push({ name: name.trim(), transport });
    }
  }
  return { sections, mcps };
}

/**
 * Build a safe preview payload for an ecosystem item (LSP, auth file, TOML/YAML/JSON config, directory, skill, or rule).
 * Auth/credential files always return metadata-only redacted output, and TOML/YAML/JSON configs always return
 * a strictly allowlisted summary (never dumping raw header, env, or token values).
 */
export function previewEcosystemItem(item) {
  if (item?.kind === 'lsp') {
    const l = item.lsp || item;
    const cfgPath = l?.configPath;
    if (!cfgPath || !fs.existsSync(cfgPath)) {
      return {
        ok: false,
        protected: false,
        kind: 'lsp',
        notice: {
          level: 'info',
          text: `${item?.name || l?.name || 'LSP'} is an LSP binary — press Enter to copy path or open its folder.`,
        },
        lines: [],
      };
    }
    const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
    const statusText = l.broken
      ? 'Missing executable'
      : isWsRel
        ? `workspace-relative (configured in ${cfgPath})`
        : l.inPath
          ? 'Installed (on PATH)'
          : 'Installed (off PATH)';
    const binaryPathText = l.broken ? '(not found)' : isWsRel ? '(workspace-relative)' : l.path || '—';
    const lines = [
      `Server:       ${l.unparsedCommand ? `${l.configKey || l.language || 'LSP'} LSP` : l.name}`,
      ...(l.version ? [`Version:      ${l.version}`] : []),
      `Language:     ${l.language || '—'}`,
      ...(l.configKey ? [`Config Key:   ${l.configKey}`] : []),
      `Executable:   ${l.unparsedCommand ? '(unparsed command string — omitted)' : l.command || '—'}`,
      `Status:       ${statusText}`,
      `Binary Path:  ${binaryPathText}`,
      `Config File:  ${cfgPath}`,
      `Configured:   ${(l.configuredIn || []).join(', ') || 'OpenCode'}`,
    ];
    try {
      const parsed = readJsonSafe(cfgPath);
      const langKey = l.configKey || (l.language || '').split(',')[0].trim();
      const block = parsed?.lsp && typeof parsed.lsp === 'object' ? parsed.lsp[langKey] : null;
      if (block && typeof block === 'object') {
        lines.push('', 'Allowlisted Config Metadata (args & env values omitted):');
        if (Array.isArray(block.extensions)) {
          const exts = block.extensions.filter((e) => typeof e === 'string').slice(0, 20);
          if (exts.length) lines.push(`  extensions:  ${exts.join(', ')}`);
        }
        if (typeof block.disabled === 'boolean') {
          lines.push(`  disabled:    ${block.disabled}`);
        }
        const envObj =
          block.environment && typeof block.environment === 'object'
            ? block.environment
            : block.env && typeof block.env === 'object'
              ? block.env
              : null;
        if (envObj) {
          const envKeys = Object.keys(envObj).slice(0, 20);
          if (envKeys.length) {
            lines.push(`  env keys:    ${envKeys.map((k) => `${k}=[REDACTED]`).join(', ')}`);
          }
        }
      }
    } catch {}
    return {
      ok: true,
      protected: false,
      kind: 'lsp',
      title: `${item?.name || l.name} · LSP config summary`,
      subtitle: 'safe metadata view',
      lines,
    };
  }

  const targetPath = item?.file?.path || item?.path || item?.config?.primaryPath || null;
  if (!targetPath) {
    return {
      ok: false,
      protected: false,
      kind: item?.kind || 'file',
      notice: { level: 'warn', text: 'File does not exist on disk: none' },
      lines: [],
    };
  }
  const resolvedPreview = resolveLocalPathSafe(targetPath, {
    rejectProtectedAuth: false,
    rejectStructuredConfig: false,
  });
  if (!resolvedPreview.ok) {
    const noticeText =
      resolvedPreview.reason === 'not-found'
        ? `File does not exist on disk: ${targetPath}`
        : resolvedPreview.reason === 'remote-unc'
          ? `Refused remote/WSL path: ${targetPath}`
          : `Unable to resolve symlink target: ${targetPath}`;
    return {
      ok: false,
      protected: false,
      kind: item?.kind || 'file',
      notice: { level: 'warn', text: noticeText },
      lines: [],
    };
  }

  const realPath = resolvedPreview.path;
  const st = lstatSafe(realPath);
  if (!st) {
    return {
      ok: false,
      protected: false,
      kind: item?.kind || 'file',
      notice: { level: 'warn', text: `Unable to stat file: ${targetPath}` },
      lines: [],
    };
  }

  const base = path.basename(targetPath);
  const realBase = path.basename(realPath);
  const label = item?.name || base;

  if (st.isDirectory()) {
    const entries = fs.readdirSync(realPath).slice(0, 60);
    return {
      ok: true,
      protected: false,
      kind: item?.kind || 'directory',
      title: `${label} · directory`,
      subtitle: `${entries.length} entries`,
      lines: [`Path: ${targetPath}`, '', ...entries.map((e) => `  • ${e}`)],
    };
  }

  // Always check explicit auth flags AND protected credential/auth filenames across EVERY symlink hop
  const isProtected =
    resolvedPreview.sawProtectedAuth ||
    isAuthEcosystemItem(item, targetPath) ||
    isAuthEcosystemItem(item, realPath) ||
    isProtectedAuthFile(realPath, false);
  if (isProtected) {
    let topKeys = [];
    try {
      if (base.toLowerCase().endsWith('.json') || realBase.toLowerCase().endsWith('.json')) {
        const parsed = readJsonSafe(realPath);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          topKeys = Object.keys(parsed).slice(0, 30);
        }
      }
    } catch {}
    return {
      ok: true,
      protected: true,
      kind: item?.kind || 'config',
      title: `${label} · ${base} (protected)`,
      subtitle: 'credentials hidden',
      lines: [
        `Path:     ${targetPath}`,
        `Size:     ${formatPreviewBytes(st.size)}`,
        `Modified: ${new Date(st.mtimeMs).toISOString()}`,
        '',
        'This file stores authentication credentials. Raw contents are intentionally suppressed.',
        ...(topKeys.length ? ['', 'Top-level keys present:', ...topKeys.map((k) => `  • ${k}: [REDACTED]`)] : []),
      ],
    };
  }

  const ext = path.extname(base).toLowerCase();
  const realExt = path.extname(realBase).toLowerCase();
  const structuredExts = new Set(['.toml', '.yaml', '.yml', '.json', '.jsonc']);
  const isStructuredConfig =
    resolvedPreview.sawStructuredConfig ||
    structuredExts.has(ext) ||
    structuredExts.has(realExt) ||
    item?.kind === 'config' ||
    item?.kind === 'mcp';

  // Never dump raw TOML, YAML, JSON, or config files verbatim — render strict allowlisted metadata only
  if (isStructuredConfig) {
    const effectiveExt = structuredExts.has(realExt) ? realExt : ext;
    const formatLabel =
      effectiveExt === '.toml'
        ? 'TOML'
        : effectiveExt === '.yaml' || effectiveExt === '.yml'
          ? 'YAML'
          : effectiveExt === '.json' || effectiveExt === '.jsonc'
            ? 'JSON'
            : 'Config';
    const lines = [
      `Path:     ${targetPath}`,
      `Size:     ${formatPreviewBytes(st.size)}`,
      `Modified: ${new Date(st.mtimeMs).toISOString()}`,
      `Format:   ${formatLabel}`,
      '',
      'Allowlisted Config Summary (raw values, headers, env & tokens omitted):',
    ];

    if (!structuredExts.has(effectiveExt)) {
      lines.push('Summary:        raw config contents intentionally omitted');
    } else {
      const boundedCfg = readFileBoundedSingleFd(
        realPath,
        MAX_ECO_READ_BYTES,
        resolvedPreview.identity ? { expectedIdentity: resolvedPreview.identity } : null
      );
      if (!boundedCfg.ok) {
        return {
          ok: false,
          protected: false,
          kind: item?.kind || 'config',
          notice: { level: 'warn', text: `Unable to read ${base}: ${boundedCfg.error || 'unreadable'}` },
          lines: [],
        };
      }
      const raw = boundedCfg.text;
      if (effectiveExt === '.toml') {
        const { sections, topKeys } = extractTomlTopSummary(raw);
        const mcps = parseTomlMcpServers(raw);
        if (topKeys.length) lines.push(`Top-level keys: ${topKeys.join(', ')}`);
        if (sections.length) lines.push(`Sections:       ${sections.join(', ')}`);
        if (mcps.length) {
          lines.push('', 'MCP servers:');
          for (const s of mcps) {
            lines.push(`  • ${s.name} (${normalizeTransport(s.transport)})`);
          }
        } else {
          lines.push('MCP servers:    none detected');
        }
      } else if (effectiveExt === '.yaml' || effectiveExt === '.yml') {
        const sections = extractYamlTopSections(raw);
        const mcps = parseYamlMcpServers(raw);
        if (sections.length) lines.push(`Sections:       ${sections.join(', ')}`);
        if (mcps.length) {
          lines.push('', 'MCP servers:');
          for (const s of mcps) {
            lines.push(`  • ${s.name} (${normalizeTransport(s.transport)})`);
          }
        } else {
          lines.push('MCP servers:    none detected');
        }
      } else if (effectiveExt === '.json' || effectiveExt === '.jsonc') {
        try {
          const { sections, mcps } = extractJsonAllowlistedSummary(raw);
          if (sections.length) lines.push(`Sections:       ${sections.join(', ')}`);
          if (mcps.length) {
            lines.push('', 'MCP servers:');
            for (const s of mcps) {
              lines.push(`  • ${s.name} (${s.transport})`);
            }
          } else {
            lines.push('MCP servers:    none detected');
          }
        } catch {
          lines.push('Summary:        unable to parse JSON structure (raw text omitted)');
        }
      }
      if (boundedCfg.truncated) {
        lines.push('', '[config summary truncated at 256 KiB cap]');
      }
    }

    return {
      ok: true,
      protected: false,
      kind: item?.kind || 'config',
      title: `${label} · ${base}`,
      subtitle: 'safe config summary',
      lines,
    };
  }

  const bounded = readFileBoundedSingleFd(
    realPath,
    MAX_ECO_READ_BYTES,
    resolvedPreview.identity ? { expectedIdentity: resolvedPreview.identity } : null
  );
  if (!bounded.ok) {
    return {
      ok: false,
      protected: false,
      kind: item?.kind || 'file',
      notice: { level: 'warn', text: `Unable to read ${base}: ${bounded.error || 'unreadable'}` },
      lines: [],
    };
  }
  if (bounded.text.includes('\0')) {
    return {
      ok: true,
      protected: false,
      kind: item?.kind || 'file',
      title: `${label} · ${base}`,
      subtitle: 'binary metadata only',
      lines: [
        `Path:   ${targetPath}`,
        `Size:   ${formatPreviewBytes(bounded.sizeBytes)}`,
        '',
        'Binary file content intentionally omitted.',
      ],
    };
  }
  const safeText = redactHookDisplayText(bounded.text);
  const previewLines = safeText.split(/\r?\n/).slice(0, 400);
  if (bounded.truncated) {
    previewLines.push('', '[preview truncated at 256 KiB cap]');
  }
  return {
    ok: true,
    protected: false,
    kind: item?.kind || 'file',
    title: `${label} · ${base}`,
    subtitle: `${item?.kind || 'file'} · redacted`,
    lines: previewLines,
  };
}
