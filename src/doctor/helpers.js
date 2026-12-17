// Doctor submodule: helpers.js

import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from '../platform.js';
import { lstatSafe } from '../fs-safe.js';
import { isProtectedAuthFile, stripJsoncComments, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { readFileBoundedSingleFd } from '../diff.js';
import { formatBytes } from '../updater.js';
import { MAX_CONFIG_VALIDATION_BYTES } from './constants.js';

const WSL_UNC_PATH_RE = /^(?:(?:\\\\|\/\/)(?:\?|\.)[\\/]UNC[\\/]|\\\\|\/\/)wsl(?:\.localhost|\$)(?:[\\/]|$)/i;

export function formatLimitBytes(bytes) {
  return formatBytes(bytes).replace(/\.0(?=\s)/, '');
}

export function isWslUncPath(dirPath) {
  return typeof dirPath === 'string' && WSL_UNC_PATH_RE.test(dirPath.trim());
}

export function isExecutableFilePure(candidate, isWin) {
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (!isWin) {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveEnvOverrideDir(explicitDir, envKey, opts, fallbackDir) {
  if (typeof explicitDir === 'string' && explicitDir.trim()) return explicitDir.trim();
  const callerEnv = opts?.env && typeof opts.env === 'object' ? opts.env : null;
  if (callerEnv && typeof callerEnv[envKey] === 'string' && callerEnv[envKey].trim()) {
    return callerEnv[envKey].trim();
  }
  const isIsolatedHome = Boolean(opts && opts.homeDir !== undefined && !opts._isDefaultHomeDir);
  if (!isIsolatedHome && !callerEnv && typeof process.env[envKey] === 'string' && process.env[envKey].trim()) {
    return process.env[envKey].trim();
  }
  return fallbackDir;
}

export function verifyNoSymlinkSegments(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath) return false;
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  if (!root) return false;
  const rel = resolved.slice(root.length);
  if (!rel) return true;
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let cur = root;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    const lst = lstatSafe(cur);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return false;
  }
  return true;
}

/**
 * Open and read a local non-symlink regular file through a single file descriptor with O_NOFOLLOW
 * (and ancestor resolution + parent/leaf identity re-verification) to prevent TOCTOU symlink swaps.
 */
export function openAndReadNoFollowSingleFd(filePath, maxBytes = MAX_CONFIG_VALIDATION_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }
  if (isRemoteOrWslUncPathLocal(filePath) || isProtectedAuthFile(filePath)) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }
  const parentRes = resolveLocalPathSafe(path.dirname(filePath), { rejectProtectedAuth: false });
  if (!parentRes.ok || !parentRes.isDirectory) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }
  const parentPreStat = lstatSafe(parentRes.path);
  if (!parentPreStat || parentPreStat.isSymbolicLink() || !parentPreStat.isDirectory()) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }
  if (!verifyNoSymlinkSegments(parentRes.path)) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }
  const leafName = path.basename(filePath);
  const leafPath = path.join(parentRes.path, leafName);
  if (isProtectedAuthFile(leafPath) || isRemoteOrWslUncPathLocal(leafPath)) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }

  // Capture leaf lstat identity prior to openSync(..., O_NOFOLLOW) on all platforms.
  const leafPreStat = lstatSafe(leafPath);
  if (!leafPreStat || leafPreStat.isSymbolicLink() || !leafPreStat.isFile()) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }
  if (IS_WIN && /~[0-9]/.test(leafName)) {
    try {
      const nativePath = fs.realpathSync.native(leafPath);
      if (!nativePath || isProtectedAuthFile(nativePath) || isRemoteOrWslUncPathLocal(nativePath)) {
        return { status: 'skip', text: '', sizeBytes: 0 };
      }
    } catch {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
  }

  const cap =
    typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes >= 0
      ? Math.floor(maxBytes)
      : MAX_CONFIG_VALIDATION_BYTES;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    fd = fs.openSync(leafPath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    if (leafPreStat.ino && st.ino && (leafPreStat.ino !== st.ino || leafPreStat.dev !== st.dev)) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    // Re-verify parent directory identity & symlink-free segment walk after opening fd
    const parentPostStat = lstatSafe(parentRes.path);
    if (!parentPostStat || parentPostStat.isSymbolicLink() || !parentPostStat.isDirectory()) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    if (
      parentPreStat.ino &&
      parentPostStat.ino &&
      (parentPreStat.ino !== parentPostStat.ino || parentPreStat.dev !== parentPostStat.dev)
    ) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    if (!verifyNoSymlinkSegments(parentRes.path)) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    const leafPostStat = lstatSafe(leafPath);
    if (!leafPostStat || leafPostStat.isSymbolicLink() || !leafPostStat.isFile()) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    if (leafPostStat.ino && st.ino && (leafPostStat.ino !== st.ino || leafPostStat.dev !== st.dev)) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    const fileSize = Number(st.size);
    if (fileSize > cap) {
      return { status: 'oversized', text: '', sizeBytes: fileSize };
    }
    const chunks = [];
    let offset = 0;
    const chunkSize = Math.min(Math.max(fileSize + 1, 4096), Math.min(cap + 1, 65536));
    while (offset <= cap) {
      const toRead = Math.min(chunkSize, cap + 1 - offset);
      const buf = Buffer.allocUnsafe(toRead);
      const n = fs.readSync(fd, buf, 0, toRead, offset);
      if (n <= 0) break;
      chunks.push(n === toRead ? buf : buf.subarray(0, n));
      offset += n;
    }
    if (offset > cap) {
      return { status: 'oversized', text: '', sizeBytes: Math.max(fileSize, offset) };
    }
    const text =
      chunks.length === 0
        ? ''
        : chunks.length === 1
          ? chunks[0].toString('utf8')
          : Buffer.concat(chunks, offset).toString('utf8');
    return { status: 'ok', text, sizeBytes: offset };
  } catch (err) {
    const code = err?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'EMLINK' || code === 'EISDIR') {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    return { status: 'unreadable', text: '', sizeBytes: 0 };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort fd close
      }
    }
  }
}

export function isRemoteOrWslUncPathLocal(p) {
  if (typeof p !== 'string') return false;
  const trimmed = p.trimStart();
  if (!trimmed) return false;
  if (/^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/.test(trimmed)) return false;
  return /^[\\/]{2}/.test(trimmed) || isWslUncPath(trimmed);
}

export function readTextFileBoundedSafe(filePath, maxBytes = MAX_CONFIG_VALIDATION_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  if (isRemoteOrWslUncPathLocal(filePath) || isProtectedAuthFile(filePath)) return null;
  const resolved = resolveLocalPathSafe(filePath, { rejectProtectedAuth: true });
  if (!resolved.ok || !resolved.isFile) return null;
  const res = readFileBoundedSingleFd(
    resolved.path,
    maxBytes,
    resolved.identity ? { expectedIdentity: resolved.identity } : null
  );
  if (!res.ok || res.truncated) return null;
  return res.text;
}

export function readJsonFileBoundedSafe(filePath, isJsonc = false) {
  const raw = readTextFileBoundedSafe(filePath, MAX_CONFIG_VALIDATION_BYTES);
  if (raw === null) return null;
  let text = raw.replace(/^\uFEFF/, '');
  if (isJsonc) {
    const stripped = stripJsoncComments(text);
    if (!stripped.ok) return null;
    text = stripped.text;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveOptionalCwd(opts) {
  if (opts && Object.hasOwn(opts, 'cwd') && opts.cwd !== undefined) {
    return typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : null;
  }
  return process.cwd();
}

export function readConfigTextNoFollowSafe(filePath, maxBytes = MAX_CONFIG_VALIDATION_BYTES) {
  const res = openAndReadNoFollowSingleFd(filePath, maxBytes);
  return res.status === 'ok' ? res.text : null;
}

export function readJsonNoFollowSafe(filePath, isJsonc = false) {
  const raw = readConfigTextNoFollowSafe(filePath, MAX_CONFIG_VALIDATION_BYTES);
  if (raw === null) return null;
  let text = raw.replace(/^\uFEFF/, '');
  if (isJsonc) {
    const stripped = stripJsoncComments(text);
    if (!stripped.ok) return null;
    text = stripped.text;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
