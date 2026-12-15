// Doctor fixers: hook script CRLF fixer.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { isPathInsideDir, writeFileAtomic } from '../../fs-safe.js';
import {
  FIX_TIERS,
  MAX_FIX_TEXT_BYTES,
  invokeBackupStrict,
  isBinaryBufferLocal,
  isWorkspaceScopedItem,
  mergeExtraAllowedRoots,
  readFileSingleFd,
  verifyNoSymlinkedAncestors,
} from './shared.js';

// ═════════════════════════════════════════════════════════════════════════════
// Tier 1 Fixer 2: hook-crlf (lossless byte-level CRLF -> LF, preserving mode)
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Replace `\r\n` (`0x0d 0x0a`) byte pairs with `\n` (`0x0a`) directly on a Buffer
 * without UTF-8 transcoding (preserves arbitrary non-UTF-8 bytes losslessly).
 *
 * @param {Buffer} buf
 * @returns {{ outBuf: Buffer, crlfCount: number }}
 */
export function stripCrlfBuffer(buf) {
  let crlfCount = 0;
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) crlfCount++;
  }
  if (crlfCount === 0) return { outBuf: buf, crlfCount: 0 };
  const outBuf = Buffer.allocUnsafe(buf.length - crlfCount);
  let dst = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) {
      continue;
    }
    outBuf[dst++] = buf[i];
  }
  return { outBuf, crlfCount };
}

export function planHookCrlfFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const targetPath = typeof item?.path === 'string' ? item.path.trim() : '';
  const base = {
    kind: 'hook-crlf',
    key: item?.key || `hook-crlf:${targetPath}`,
    title: item?.title || 'Normalize hook CRLF line endings',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath,
    item,
  };
  const isWorkspaceScoped = isWorkspaceScopedItem(item);
  let workspaceAnchor = null;
  if (isWorkspaceScoped) {
    workspaceAnchor = path.resolve(opts.cwd || process.cwd());
    const anc = verifyNoSymlinkedAncestors(workspaceAnchor, targetPath, 'workspace hook script', platform);
    if (!anc.ok) {
      return { ...base, ok: false, status: 'failed', error: anc.error };
    }
  } else if (opts.cwd && targetPath) {
    const candidateAnchor = path.resolve(opts.cwd);
    if (isPathInsideDir(path.resolve(targetPath), candidateAnchor, platform)) {
      const anc = verifyNoSymlinkedAncestors(candidateAnchor, targetPath, 'workspace hook script', platform);
      if (anc.ok) {
        workspaceAnchor = candidateAnchor;
      }
    }
  }

  const read = readFileSingleFd(targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
  if (!read.ok) {
    return { ...base, ok: false, status: 'failed', error: read.error };
  }
  if (isBinaryBufferLocal(read.buf)) {
    return { ...base, ok: false, status: 'failed', error: 'Refusing to modify binary file' };
  }
  const { crlfCount } = stripCrlfBuffer(read.buf);
  if (crlfCount === 0) {
    return { ...base, ok: true, status: 'noop', crlfCount: 0, reason: 'Hook script already uses LF line endings' };
  }
  const modeBits = (Number(read.mode) & 0o777) || 0o755;
  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath: read.path,
    ...(workspaceAnchor ? { workspaceAnchor } : {}),
    beforeSha256: read.sha256,
    crlfCount,
    preserveMode: modeBits,
    summary: `Convert ${crlfCount} CRLF line ending(s) to LF in ${read.path} (preserving mode ${modeBits.toString(8).padStart(3, '0')})`,
    previewLines: [
      `Script: ${read.path}`,
      `Change: Normalize ${crlfCount} CRLF (\\r\\n) line ending(s) to LF (\\n)`,
      `Mode:   Preserve ${modeBits.toString(8).padStart(3, '0')} + pre-mutation backup`,
    ],
  };
}

/**
 * @feature config-writes
 * @boundary Atomically rewrites a hook script with LF line endings.
 */
export async function applyHookCrlfFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const workspaceAnchor =
    plan.workspaceAnchor ||
    (isWorkspaceScopedItem(plan.item)
      ? path.resolve(opts.cwd || process.cwd())
      : opts.cwd && isPathInsideDir(path.resolve(plan.targetPath), path.resolve(opts.cwd), platform)
        ? path.resolve(opts.cwd)
        : null);
  if (workspaceAnchor) {
    const anc = verifyNoSymlinkedAncestors(workspaceAnchor, plan.targetPath, 'workspace hook script', platform);
    if (!anc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${anc.error}` };
    }
  }
  const read = readFileSingleFd(plan.targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
  if (!read.ok) {
    return { ...plan, ok: false, status: 'failed', error: read.error };
  }
  if (isBinaryBufferLocal(read.buf)) {
    return { ...plan, ok: false, status: 'failed', error: 'Refusing to modify binary file' };
  }
  if (plan.beforeSha256 && read.sha256 !== plan.beforeSha256) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: hook script changed on disk since planning' };
  }
  const { outBuf, crlfCount } = stripCrlfBuffer(read.buf);
  if (crlfCount === 0) {
    return { ...plan, ok: true, status: 'noop', message: 'Hook script already uses LF line endings' };
  }
  const preserveMode = (Number(read.mode) & 0o777) || 0o755;

  const backup = await invokeBackupStrict('doctor-fix-hook-crlf', [read.path], {
    ...opts,
    ...(workspaceAnchor ? { extraAllowedRoots: mergeExtraAllowedRoots(opts.extraAllowedRoots, workspaceAnchor) } : {}),
    note: `Before normalizing CRLF line endings in ${path.basename(read.path)}`,
  });
  if (!backup.ok) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
  }

  // Re-verify workspace boundary and identity immediately before atomic write after backup completes
  if (workspaceAnchor) {
    const postAnc = verifyNoSymlinkedAncestors(workspaceAnchor, plan.targetPath, 'workspace hook script', platform);
    if (!postAnc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted after backup: ${postAnc.error}` };
    }
  }
  const postRead = readFileSingleFd(plan.targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
  if (!postRead.ok || postRead.sha256 !== read.sha256) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: hook script changed while backup ran' };
  }

  try {
    writeFileAtomic(read.path, outBuf, {
      mode: preserveMode,
      expectedHash: read.sha256,
      platform,
      tmpPrefix: '.hm-hook-lf',
    });
    const afterSha256 = crypto.createHash('sha256').update(outBuf).digest('hex');
    return {
      ...plan,
      ok: true,
      status: 'applied',
      crlfCount,
      backupId: backup.backupId,
      afterSha256,
      afterSha256ByPath: { [path.resolve(read.path)]: afterSha256 },
      ...(platform !== 'win32' && Number.isInteger(preserveMode) ? { afterModeByPath: { [path.resolve(read.path)]: preserveMode & 0o777 } } : {}),
      message: `Normalized ${crlfCount} CRLF line ending(s) to LF in ${path.basename(read.path)} (backup: ${backup.backupId})`,
    };
  } catch (err) {
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}
