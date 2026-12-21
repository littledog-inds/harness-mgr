// Doctor fixers: auth file permission fixer (chmod 0600).
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import fs from 'node:fs';
import path from 'node:path';
import { isPathOrSubtreeWindowsMountInWsl } from '../../checked-removal.js';
import { FIX_TIERS, isRemoteOrWslUncPathLocal, isWslUncPathLocal } from './shared.js';

// ═════════════════════════════════════════════════════════════════════════════
// Tier 1 Fixer 1: auth-perms (POSIX symlink-safe single-FD fchmod 0600)
// ═════════════════════════════════════════════════════════════════════════════

export function planAuthPermsFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const fsOps = opts.fsOps || fs;
  const targetPath = typeof item?.path === 'string' ? item.path.trim() : '';
  const base = {
    kind: 'auth-perms',
    key: item?.key || `auth-perms:${targetPath}`,
    title: item?.title || 'Restrict credential permissions',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath,
    item,
  };

  if (!targetPath || targetPath.includes('\0')) {
    return { ...base, ok: false, status: 'failed', error: 'Missing credential file path' };
  }
  if (isRemoteOrWslUncPathLocal(targetPath) || isWslUncPathLocal(targetPath)) {
    return { ...base, ok: false, status: 'failed', error: 'Refusing remote/UNC/WSL path' };
  }
  if (platform === 'win32') {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: 'POSIX chmod 0600 is not applicable on Windows',
    };
  }

  const resolved = path.resolve(targetPath);
  if (isPathOrSubtreeWindowsMountInWsl(resolved, { isWsl: opts.isWsl, mountsText: opts.mountsText, checkSubtree: false })) {
    return { ...base, ok: false, status: 'failed', error: 'Refusing to chmod credential file on a Windows-backed WSL mount' };
  }
  const noFollow = typeof fsOps.constants?.O_NOFOLLOW === 'number' ? fsOps.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsOps.constants?.O_NONBLOCK === 'number' ? fsOps.constants.O_NONBLOCK : 0;
  const flags = (fsOps.constants?.O_RDONLY ?? 0) | noFollow | nonBlock;
  let fd;
  try {
    fd = fsOps.openSync(resolved, flags);
    const st = fsOps.fstatSync(fd);
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      return { ...base, ok: false, status: 'failed', error: 'Refusing to chmod symlinked credential file' };
    }
    if (!st.isFile()) {
      return { ...base, ok: false, status: 'failed', error: 'Refusing to chmod non-regular file or directory' };
    }
    const modeBits = Number(st.mode) & 0o777;
    const fromMode = modeBits.toString(8).padStart(3, '0');
    if ((modeBits & 0o077) === 0) {
      return {
        ...base,
        ok: true,
        status: 'noop',
        fromMode,
        toMode: '600',
        reason: `Permissions already owner-only (${fromMode})`,
      };
    }
    return {
      ...base,
      ok: true,
      status: 'planned',
      targetPath: resolved,
      fromMode,
      toMode: '600',
      summary: `chmod 0600 ${resolved} (currently ${fromMode})`,
      previewLines: [`File: ${resolved}`, `Mode: ${fromMode} -> 600 (owner read/write only)`],
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return { ...base, ok: false, status: 'failed', error: 'Refusing to chmod symlinked credential file (ELOOP)' };
    }
    return { ...base, ok: false, status: 'failed', error: err?.message || String(err) };
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // Best-effort close; the read result is already decided.
      }
    }
  }
}

export function applyAuthPermsFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const fsOps = opts.fsOps || fs;
  if (platform === 'win32') {
    return {
      ...plan,
      ok: true,
      status: 'skipped',
      message: 'POSIX chmod 0600 is not applicable on Windows',
    };
  }
  const resolved = path.resolve(plan.targetPath);
  if (isPathOrSubtreeWindowsMountInWsl(resolved, { isWsl: opts.isWsl, mountsText: opts.mountsText, checkSubtree: false })) {
    return { ...plan, ok: false, status: 'failed', error: 'Refusing to chmod credential file on a Windows-backed WSL mount' };
  }
  const noFollow = typeof fsOps.constants?.O_NOFOLLOW === 'number' ? fsOps.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsOps.constants?.O_NONBLOCK === 'number' ? fsOps.constants.O_NONBLOCK : 0;
  const flags = (fsOps.constants?.O_RDONLY ?? 0) | noFollow | nonBlock;
  let fd;
  try {
    fd = fsOps.openSync(resolved, flags);
    const st = fsOps.fstatSync(fd);
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      return { ...plan, ok: false, status: 'failed', error: 'Refusing to chmod symlinked credential file' };
    }
    if (!st.isFile()) {
      return { ...plan, ok: false, status: 'failed', error: 'Refusing to chmod non-regular file or directory' };
    }
    const modeBits = Number(st.mode) & 0o777;
    if ((modeBits & 0o077) === 0) {
      return { ...plan, ok: true, status: 'noop', message: 'Permissions already owner-only' };
    }
    if (typeof fsOps.fchmodSync !== 'function') {
      return { ...plan, ok: false, status: 'failed', error: 'fchmodSync unavailable on this runtime' };
    }
    fsOps.fchmodSync(fd, 0o600);
    return {
      ...plan,
      ok: true,
      status: 'applied',
      message: `Restricted ${path.basename(resolved)} permissions from ${modeBits.toString(8).padStart(3, '0')} to 600`,
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return { ...plan, ok: false, status: 'failed', error: 'Refusing to chmod symlinked credential file (ELOOP)' };
    }
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // Best-effort close; the read result is already decided.
      }
    }
  }
}
