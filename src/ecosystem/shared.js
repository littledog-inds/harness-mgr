import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { IS_WIN, IS_WSL, normalizeFsPath } from '../platform.js';
import { isWslInteropDir } from '../inventory-cache.js';
import { readFileBoundedSingleFd } from '../diff.js';
import {
  getWinPathExts,
  isExecutableFile,
  lstatSafe,
  realpathSafe,
  statSafe,
} from '../fs-safe.js';
import { redactSecretsText, redactSensitiveOutput } from '../redaction.js';

export {
  getWinPathExts,
  isExecutableFile,
  lstatSafe,
  realpathSafe,
  statSafe,
  redactSecretsText,
  redactSensitiveOutput,
};

export function redactHookDisplayText(text) {
  if (typeof text !== 'string' || !text) return text;
  return redactSensitiveOutput(text);
}

function isExtendedLocalDrivePath(p) {
  return IS_WIN && typeof p === 'string' && /^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/.test(p);
}

export function isWslUncPath(p) {
  return typeof p === 'string' && /^[\\/]{2}(?:\?[\\/]UNC[\\/])?wsl(?:\.localhost|\$)(?:[\\/]|$)/i.test(p.trimStart());
}

export function isRemoteUncPath(p) {
  if (typeof p !== 'string') return false;
  const trimmedStart = p.trimStart();
  if (!trimmedStart) return false;
  if (isExtendedLocalDrivePath(trimmedStart)) return false;
  return /^[\\/]{2}/.test(trimmedStart);
}

export function isRemoteOrWslUncPath(p) {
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
export function resolveLocalPathSafe(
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

export function resolveSymlinkTargetSafe(filePath, opts = undefined) {
  const res = resolveLocalPathSafe(filePath, opts);
  return res.ok ? res.path : null;
}

export const HOME = os.homedir();

export const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');

export const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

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

export function parseJsoncSafe(text) {
  const stripped = stripJsoncComments(text);
  if (!stripped.ok) return null;
  try {
    return JSON.parse(stripped.text);
  } catch {
    return null;
  }
}

export function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return parseJsoncSafe(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function parsePathEnvDirs(pathEnv) {
  const sep = IS_WIN ? ';' : ':';
  const raw = pathEnv ?? (process.env.PATH || process.env.Path || '');
  const dirs = [];
  const seen = new Set();
  for (const part of String(raw).split(sep)) {
    const cleaned = part.trim().replace(/^"|"$/g, '');
    if (!cleaned || isWslInteropDir(cleaned, { isWsl: IS_WSL })) continue;
    const norm = normalizeFsPath(cleaned);
    if (!seen.has(norm)) {
      seen.add(norm);
      dirs.push(cleaned);
    }
  }
  return dirs;
}

export function findExecutableInDirs(cmdName, dirs, winExts = null) {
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

export function createPathCommandResolver(opts = {}) {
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

export function isAbsolutePathAnyPlatform(p) {
  if (typeof p !== 'string' || !p) return false;
  return path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('/');
}

export function isWorkspaceRelativePath(cmdBin) {
  if (typeof cmdBin !== 'string' || !cmdBin) return false;
  if (isAbsolutePathAnyPlatform(cmdBin)) return false;
  if (/^~[\\/]/.test(cmdBin)) return false;
  return cmdBin.includes('/') || cmdBin.includes('\\');
}

export function expandHomePath(p, homeDir = HOME) {
  if (typeof p !== 'string') return p;
  if (/^~[\\/]/.test(p)) {
    return path.join(homeDir, p.slice(2));
  }
  return p;
}

export function isLspInsideOrEqualDir(candidate, rootDir) {
  const normCand = normalizeFsPath(candidate);
  const normRoot = normalizeFsPath(rootDir);
  if (!normCand || !normRoot) return false;
  if (normCand === normRoot) return true;
  const sep = normRoot.endsWith(path.sep) ? '' : path.sep;
  return normCand.startsWith(normRoot + sep);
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

export function resolveExplicitFileExecutable(rawPath, homeDir = HOME, winExts = null) {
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

/**
 * Parse a TOML dotted table key path (e.g. `projects."/work/repo"` or `mcp_servers."my.demo".env`)
 * into individual decoded key segments. Returns `null` if malformed.
 *
 * @param {string} keyBody
 * @returns {string[] | null}
 */
export function parseTomlKeySegments(keyBody) {
  const s = String(keyBody || '').trim();
  if (!s) return null;
  /** @type {string[]} */
  const segments = [];
  let i = 0;

  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) return null;

    if (s[i] === '"') {
      let val = '';
      i++;
      let closed = false;
      while (i < s.length) {
        if (s[i] === '\\' && i + 1 < s.length) {
          val += s[i + 1];
          i += 2;
          continue;
        }
        if (s[i] === '"') {
          closed = true;
          i++;
          break;
        }
        val += s[i++];
      }
      if (!closed) return null;
      segments.push(val);
    } else if (s[i] === "'") {
      const closeIdx = s.indexOf("'", i + 1);
      if (closeIdx === -1) return null;
      segments.push(s.slice(i + 1, closeIdx));
      i = closeIdx + 1;
    } else {
      const start = i;
      while (i < s.length && /[A-Za-z0-9_-]/.test(s[i])) i++;
      if (i === start) return null;
      segments.push(s.slice(start, i));
    }

    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) break;
    if (s[i] !== '.') return null;
    i++;
    if (i >= s.length) return null;
  }

  return segments.length > 0 ? segments : null;
}

export function parseTomlStringValue(rhs) {
  if (typeof rhs !== 'string') return null;
  const trimmed = rhs.trim();
  if (!trimmed || (trimmed[0] !== '"' && trimmed[0] !== "'")) return null;
  const tok = parseTomlStringToken(trimmed, 0);
  if (!tok.ok) return null;
  const rest = trimmed.slice(tok.nextIdx).trim();
  if (rest && !rest.startsWith('#')) return null;
  return tok.value;
}

/**
 * Advance TOML multiline-string state (`"""` / `'''`) across one physical line.
 * Returns the still-open delimiter after the line, or `null` when no multiline string is open.
 *
 * @param {string} line
 * @param {string | null} currentDelim
 * @returns {string | null}
 */
export function advanceTomlMultilineState(line, currentDelim) {
  let delim = currentDelim;
  let i = 0;
  let inSingleQuote = null;
  while (i < line.length) {
    if (delim) {
      if (delim === '"""' && line[i] === '\\' && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (line.startsWith(delim, i)) {
        delim = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (inSingleQuote) {
      if (inSingleQuote === '"' && line[i] === '\\' && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (line[i] === inSingleQuote) {
        inSingleQuote = null;
      }
      i++;
      continue;
    }
    if (line[i] === '#') break;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      delim = line.slice(i, i + 3);
      i += 3;
      continue;
    }
    if (line[i] === '"' || line[i] === "'") {
      inSingleQuote = line[i];
      i++;
      continue;
    }
    i++;
  }
  return delim;
}

export function parseTomlStringArray(lines, startLineIdx, startCol) {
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

export function stripYamlScalar(rawVal) {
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

export const MAX_ECO_READ_BYTES = 256 * 1024;

export function readEcosystemFileBoundedSafe(filePath, maxBytes = MAX_ECO_READ_BYTES) {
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

export function readJsonBoundedSafe(filePath, maxBytes = MAX_ECO_READ_BYTES) {
  const res = readEcosystemFileBoundedSafe(filePath, maxBytes);
  if (!res.ok) return null;
  return parseJsoncSafe(res.text);
}

export function hashTextNormalized(text) {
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

export function readFileHashInfoSingleFd(filePath, maxBytes = MAX_ECO_READ_BYTES) {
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

export function formatSymlinkTargetDisplay(rawTarget, homeDir = HOME, linkParentDir = null) {
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) return null;
  let cleaned = rawTarget.trim();
  if (isExtendedLocalDrivePath(cleaned)) {
    cleaned = cleaned.slice(4);
  }
  if (isRemoteOrWslUncPath(cleaned)) return null;
  if (isProtectedAuthFile(cleaned)) return '[protected path]';
  let resolved = cleaned;
  if (linkParentDir && !isAbsolutePathAnyPlatform(cleaned)) {
    resolved = path.resolve(linkParentDir, cleaned);
    if (isRemoteOrWslUncPath(resolved)) return null;
    if (isProtectedAuthFile(resolved)) return '[protected path]';
  }
  // Strip trailing path separator except for filesystem roots (e.g. `/` or `C:\`)
  if (resolved.length > 1 && !/^[A-Za-z]:[\\/]$/.test(resolved)) {
    resolved = resolved.replace(/[\\/]+$/, '');
  }
  let redacted = redactSensitiveOutput(resolved, homeDir);
  if (typeof homeDir === 'string' && homeDir.trim()) {
    const realHome = realpathSafe(homeDir);
    if (realHome && realHome !== homeDir) {
      redacted = redactSensitiveOutput(redacted, realHome);
    }
  }
  redacted = redacted
    .replace(/[\x80-\x9f]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  return redacted || null;
}

export function isPhysicalSkillCopyReferencedBySymlink(rec, symlinkReferencedKeys) {
  if (!rec || rec.isSymlink || rec.isDanglingSymlink) {
    return false;
  }
  if (rec.referencedBySymlink === true) return true;
  if (!symlinkReferencedKeys || symlinkReferencedKeys.size === 0) {
    return false;
  }
  const candidate = typeof rec.realPath === 'string' && rec.realPath.trim() ? rec.realPath : rec.path;
  if (typeof candidate !== 'string' || !candidate.trim()) return false;
  const normFile = normalizeFsPath(candidate);
  if (normFile && symlinkReferencedKeys.has(normFile)) return true;
  const candDir = path.basename(candidate) === 'SKILL.md' ? path.dirname(candidate) : candidate;
  const normDir = normalizeFsPath(candDir);
  if (normDir && symlinkReferencedKeys.has(normDir)) return true;
  // Also protect physical skill folders that contain ANY active symlink target inside them
  // (e.g. Universal/foo containing vendor/foo linked by Claude/foo), since recursive folder deletion would break it.
  if (normDir) {
    for (const symTargetKey of symlinkReferencedKeys) {
      if (isLspInsideOrEqualDir(symTargetKey, normDir)) return true;
    }
  }
  return false;
}

export function buildSymlinkReferencedRealKeySet(symlinkLocations) {
  const keys = new Set();
  for (const sym of Array.isArray(symlinkLocations) ? symlinkLocations : []) {
    if (!sym || sym.isDanglingSymlink || !sym.isSymlink) continue;
    const rawReal = typeof sym.realPath === 'string' && sym.realPath.trim() ? sym.realPath : null;
    if (!rawReal) continue;
    const normFile = normalizeFsPath(rawReal);
    if (normFile) keys.add(normFile);
    if (path.basename(rawReal) === 'SKILL.md') {
      const normDir = normalizeFsPath(path.dirname(rawReal));
      if (normDir) keys.add(normDir);
    }
  }
  return keys;
}

function isGlobalRemovableSkillScope(rec) {
  const sc = String(rec?.scope || '').trim().toLowerCase();
  return !sc.startsWith('workspace');
}

/**
 * Order physical skill copies so that:
 * 1. Symlink-referenced physical copies come first (index 0 is always protected).
 * 2. Among remaining physical copies, removable global duplicates come at index 1
 *    so `sk.paths[1]` (used by TUI `[d]`) matches the first removable candidate in the Action Menu.
 */
export function orderSkillPhysicalLocations(physicalLocations, symlinkLocations = []) {
  const list = Array.isArray(physicalLocations) ? physicalLocations.filter((c) => c && !c.isSymlink && !c.isDanglingSymlink) : [];
  if (list.length <= 1) return list;
  const refKeys = buildSymlinkReferencedRealKeySet(symlinkLocations);
  const referenced = [];
  const unreferenced = [];
  for (const rec of list) {
    if (isPhysicalSkillCopyReferencedBySymlink(rec, refKeys)) {
      referenced.push(rec);
    } else {
      unreferenced.push(rec);
    }
  }
  const sortRemovableFirst = (arr) => [
    ...arr.filter((r) => isGlobalRemovableSkillScope(r)),
    ...arr.filter((r) => !isGlobalRemovableSkillScope(r)),
  ];
  if (referenced.length > 0) {
    return [referenced[0], ...sortRemovableFirst(unreferenced), ...referenced.slice(1)];
  }
  // Keep original index 0 as primary when no symlinks reference any copy; put removable global duplicates first after index 0.
  return [list[0], ...sortRemovableFirst(list.slice(1))];
}

/**
 * Return the ordered list of safely removable duplicate/override physical copies for a skill.
 * Never returns valid symlinks, dangling symlinks, workspace copies, or any physical copy
 * whose canonical file/directory is referenced by an active valid symlink (same-skill or cross-skill).
 * Guarantees at least one distinct canonical target remains intact.
 */
export function getRemovableSkillDuplicateCopies(sk) {
  const copyHashes = Array.isArray(sk?.copyHashes)
    ? sk.copyHashes.filter((c) => c && typeof c === 'object' && typeof c.path === 'string' && c.path.trim())
    : [];
  const allPaths = Array.isArray(sk?.paths) && sk.paths.length > 0 ? sk.paths : sk?.path ? [sk.path] : [];
  const scopes = Array.isArray(sk?.scopes) ? sk.scopes : [];
  const records =
    copyHashes.length > 0
      ? copyHashes
      : allPaths.map((p, idx) => ({ path: p, realPath: p, scope: scopes[idx] || null, isSymlink: false, isDanglingSymlink: false }));
  const validRecords = records.filter((rec) => !rec.isDanglingSymlink);
  const physicalRecords = validRecords.filter((rec) => !rec.isSymlink);
  const symlinkRecords = validRecords.filter((rec) => Boolean(rec.isSymlink));
  const dedupedTargets = deduplicatePhysicalCopies(validRecords);
  if (dedupedTargets.length <= 1 || physicalRecords.length === 0) return [];

  const refKeys = buildSymlinkReferencedRealKeySet(symlinkRecords);
  const hasExternalLinkedTarget = dedupedTargets.length > physicalRecords.length;
  if (hasExternalLinkedTarget) {
    // At least one other distinct canonical target exists via a symlink to an external location,
    // so any unreferenced global physical copy can be removed while leaving that target intact.
    return physicalRecords.filter(
      (r) => !isPhysicalSkillCopyReferencedBySymlink(r, refKeys) && isGlobalRemovableSkillScope(r)
    );
  }
  if (physicalRecords.length <= 1) return [];

  const referenced = physicalRecords.filter((r) => isPhysicalSkillCopyReferencedBySymlink(r, refKeys));
  if (referenced.length > 0) {
    // At least one referenced physical copy stays intact; any unreferenced global physical copy is safely removable.
    return physicalRecords.filter(
      (r) => !isPhysicalSkillCopyReferencedBySymlink(r, refKeys) && isGlobalRemovableSkillScope(r)
    );
  }
  return physicalRecords.slice(1).filter((r) => isGlobalRemovableSkillScope(r));
}

export function classifySkillLocations(sk) {
  const copyHashes = Array.isArray(sk?.copyHashes) ? sk.copyHashes.filter((c) => c && typeof c === 'object') : [];
  const danglingLocations = Array.isArray(sk?.danglingLocations)
    ? sk.danglingLocations
    : copyHashes.filter((c) => Boolean(c.isDanglingSymlink));
  const validLocations = copyHashes.filter((c) => !c.isDanglingSymlink);
  const physicalLocations = Array.isArray(sk?.physicalLocations)
    ? sk.physicalLocations
    : validLocations.filter((c) => !c.isSymlink);
  const symlinkLocations = Array.isArray(sk?.symlinkLocations)
    ? sk.symlinkLocations
    : validLocations.filter((c) => Boolean(c.isSymlink));
  const dedupedTargets = deduplicatePhysicalCopies(validLocations);
  const physicalCopyCount =
    typeof sk?.physicalCopyCount === 'number'
      ? sk.physicalCopyCount
      : dedupedTargets.length > 0
        ? dedupedTargets.length
        : danglingLocations.length > 0
          ? 0
          : Array.isArray(sk?.paths) && sk.paths.length > 0
            ? sk.paths.length
            : Array.isArray(sk?.scopes)
              ? sk.scopes.length
              : 0;
  return {
    copyHashes,
    validLocations,
    physicalLocations,
    symlinkLocations,
    danglingLocations,
    dedupedTargets,
    physicalCopyCount,
    symlinkCount: typeof sk?.symlinkCount === 'number' ? sk.symlinkCount : symlinkLocations.length,
    danglingCount: typeof sk?.danglingCount === 'number' ? sk.danglingCount : danglingLocations.length,
  };
}

function formatSkillSymlinkEntry(rec, { compactScope = false } = {}) {
  const rawScope = typeof rec?.scope === 'string' && rec.scope.trim() ? rec.scope.trim() : rec?.path || 'symlink';
  const scopeLabel = compactScope
    ? (rawScope.indexOf('(') > 0 ? rawScope.slice(0, rawScope.indexOf('(')).trim() : rawScope)
    : rawScope;
  const target = typeof rec?.symlinkTarget === 'string' && rec.symlinkTarget.trim() ? rec.symlinkTarget.trim() : null;
  return target ? `${scopeLabel} -> ${target}` : scopeLabel;
}

export function formatSkillLocationBreakdown(sk, { compactScope = false } = {}) {
  const {
    physicalLocations,
    symlinkLocations,
    dedupedTargets,
    physicalCopyCount,
    symlinkCount,
    danglingLocations,
  } = classifySkillLocations(sk);
  const formatScope = (s) => {
    const raw = typeof s === 'string' && s.trim() ? s.trim() : 'Universal';
    if (!compactScope) return raw;
    const paren = raw.indexOf('(');
    return (paren > 0 ? raw.slice(0, paren) : raw).trim() || raw;
  };

  // List physical copies first; if distinct targets exceed direct physical copies (e.g. external symlink targets),
  // use deduplicated canonical targets so every counted copy is accounted for without double-listing shared symlinks.
  const countedCopies =
    physicalLocations.length >= physicalCopyCount && physicalLocations.length > 0
      ? physicalLocations
      : dedupedTargets;
  const countedSet = new Set(countedCopies);
  const sharedSymlinks = symlinkLocations.filter((s) => !countedSet.has(s));

  let copyLabels;
  if (countedCopies.length > 0) {
    copyLabels = countedCopies.map((rec) =>
      rec.isSymlink ? formatSkillSymlinkEntry(rec, { compactScope }) : formatScope(rec.scope || rec.path)
    );
  } else if (Array.isArray(sk?.scopes) && sk.scopes.length > 0 && danglingLocations.length === 0) {
    copyLabels = sk.scopes.map(formatScope);
  } else {
    copyLabels = [];
  }

  const symlinkLabels = sharedSymlinks.map((rec) => formatSkillSymlinkEntry(rec, { compactScope }));
  const allSymlinkLabels = symlinkLocations.map((rec) => formatSkillSymlinkEntry(rec, { compactScope }));

  const parts = [];
  if (physicalCopyCount > 0) {
    const noun = physicalCopyCount === 1 ? 'copy' : 'copies';
    const listPart = copyLabels.length > 0 ? `: ${copyLabels.join(', ')}` : '';
    parts.push(`${physicalCopyCount} ${noun}${listPart}`);
  }
  const extraSymlinks = physicalCopyCount > 0 ? symlinkLabels : allSymlinkLabels;
  if (extraSymlinks.length > 0) {
    const noun = extraSymlinks.length === 1 ? 'symlink' : 'symlinks';
    parts.push(`${physicalCopyCount > 0 ? '+' : ''}${extraSymlinks.length} ${noun}: ${extraSymlinks.join(', ')}`);
  }

  return {
    text: parts.join('; '),
    physicalCopyCount,
    symlinkCount,
    sharedSymlinkCount: sharedSymlinks.length,
    danglingCount: danglingLocations.length,
    copyLabels,
    symlinkLabels,
    allSymlinkLabels,
    countedCopies,
    sharedSymlinks,
    danglingLocations,
  };
}

export function deduplicatePhysicalCopies(copyHashes) {
  if (!Array.isArray(copyHashes)) return [];
  const indexByReal = new Map();
  const physical = [];
  for (const c of copyHashes) {
    if (!c || typeof c !== 'object') continue;
    if (c.isDanglingSymlink) continue;
    const key =
      typeof c.realPath === 'string' && c.realPath
        ? normalizeFsPath(c.realPath)
        : typeof c.path === 'string' && c.path
          ? normalizeFsPath(c.path)
          : null;
    if (key) {
      if (indexByReal.has(key)) {
        const existingIdx = indexByReal.get(key);
        // Prefer a direct physical copy over a symlink pointing to the same canonical target.
        if (physical[existingIdx]?.isSymlink && !c.isSymlink) {
          physical[existingIdx] = c;
        }
        continue;
      }
      indexByReal.set(key, physical.length);
    }
    physical.push(c);
  }
  return physical;
}

export function hasConfirmedPrefixDifference(physicalCopies, prefixLookup = null) {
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

export function classifyDuplicateStatus(copyHashes, prefixLookup = null) {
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

export function canonicalizeForFingerprint(val) {
  if (val === null || val === undefined) return null;
  if (typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(canonicalizeForFingerprint);
  const out = {};
  for (const k of Object.keys(val).sort()) {
    out[k] = canonicalizeForFingerprint(val[k]);
  }
  return out;
}

const ECOSYSTEM_ASYNC_CONTROL_KEYS = new Set(['signal', 'timeoutMs', 'workerFactory']);

export function createEmptyEcosystemResult() {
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

export function extractCloneableEcosystemWorkerOpts(rawOpts) {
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

export function buildEcosystemWorkerEnv() {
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

export function reconstructWorkerError(errData) {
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
