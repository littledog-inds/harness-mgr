import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripAnsi } from '../text.js';
import { resolveWindowsNpmNodeShim } from '../updater.js';
import {
  CONTROL_CHAR_RE,
  HM_NPM_PACKAGE,
  HM_POSIX_BIN_NAMES,
  HM_SAFE_NPM_SPEC_RE,
  HM_SAFE_POSIX_PATH_RE,
  HM_WIN_BIN_NAMES,
  MAX_MANPAGE_INSPECT_BYTES,
  MAX_SHIM_INSPECT_BYTES,
  PS_TYPOGRAPHIC_QUOTE_RE,
  readBoundedRegularTextNoFollow,
  stripOptionalMatchingQuotes,
} from './constants.js';
import {
  guardFsAgainstForeignUnc,
  hasDotOrParentSegment,
  isForeignWindowsUncPath,
  sameDirStrict,
  windowsPathReachesForeignUnc,
} from './unc-guard.js';
import {
  isVerifiedHmManPage,
  isVerifiedPosixHmWrapper,
  isVerifiedWindowsCmdHmShim,
  isVerifiedWindowsPs1HmShim,
  matchNpmPosixHmShim,
  matchNpmPs1HmShim,
  verifyPackageRootIsHm,
} from './shim-verify.js';

/**
 * Parse npm stdout/stderr output for an `EEXIST` file-collision error and extract the colliding path.
 * Works across npm v7-v11+ (`npm ERR!` and `npm error`) on macOS, Linux, and Windows.
 *
 * @param {string | string[]} output
 * @returns {{ code: 'EEXIST', path: string | null } | null}
 */
export function parseNpmEexistCollision(output) {
  const rawLines = Array.isArray(output)
    ? output.flatMap((entry) => String(entry ?? '').split(/\r?\n/))
    : String(output ?? '').split(/\r?\n/);
  const lines = rawLines.map((line) => stripAnsi(line).trim()).filter(Boolean);
  if (lines.length === 0) return null;

  let sawEexist = false;
  let fileExistsPath = null;
  let bareFileExistsPath = null;
  let npmPathField = null;
  let npmDestField = null;
  let syscallPath = null;

  for (const line of lines) {
    if (
      /^npm\s+(?:error|err!)\s+code\s+EEXIST\b/i.test(line) ||
      /\bEEXIST\s*:\s*file already exists\b/i.test(line) ||
      /^npm\s+(?:error|err!)\s+EEXIST\b/i.test(line)
    ) {
      sawEexist = true;
    }

    // Only a line that npm prefixed is npm's record. A bare `File exists:` can come from a lifecycle
    // script, so it is the last resort, used when npm named no path at all.
    const mFile = /^(npm\s+(?:error|err!)\s+)?File exists:\s+(.+)$/i.exec(line);
    if (mFile) {
      const cand = stripOptionalMatchingQuotes(mFile[2]);
      if (cand && !CONTROL_CHAR_RE.test(cand)) {
        if (mFile[1]) fileExistsPath = fileExistsPath || cand;
        else bareFileExistsPath = bareFileExistsPath || cand;
      }
    }

    if (!npmPathField) {
      const mPath = /^npm\s+(?:error|err!)\s+path\s+(.+)$/i.exec(line);
      if (mPath) {
        const cand = stripOptionalMatchingQuotes(mPath[1]);
        if (cand && !CONTROL_CHAR_RE.test(cand)) npmPathField = cand;
      }
    }

    if (!npmDestField) {
      const mDest = /^npm\s+(?:error|err!)\s+dest\s+(.+)$/i.exec(line);
      if (mDest) {
        const cand = stripOptionalMatchingQuotes(mDest[1]);
        if (cand && !CONTROL_CHAR_RE.test(cand)) npmDestField = cand;
      }
    }

    if (!syscallPath) {
      const mSymlink =
        /\bEEXIST\s*:\s*file already exists,\s*(?:symlink|link|rename|copyfile)\s+(?:'[^']*'|"[^"]*"|\S+)\s*->\s*(?:'([^']+)'|"([^"]+)"|(\S+))/i.exec(
          line
        );
      if (mSymlink) {
        const cand = stripOptionalMatchingQuotes(mSymlink[1] || mSymlink[2] || mSymlink[3] || '');
        if (cand && !CONTROL_CHAR_RE.test(cand)) syscallPath = cand;
      } else {
        const mOp =
          /\bEEXIST\s*:\s*file already exists,\s*(?:open|link|mkdir|rename)\s+(?:'([^']+)'|"([^"]+)"|(\S+))/i.exec(line);
        if (mOp) {
          const cand = stripOptionalMatchingQuotes(mOp[1] || mOp[2] || mOp[3] || '');
          if (cand && !CONTROL_CHAR_RE.test(cand)) syscallPath = cand;
        }
      }
    }
  }

  if (!sawEexist) return null;

  return {
    code: 'EEXIST',
    path: fileExistsPath || npmDestField || syscallPath || npmPathField || bareFileExistsPath || null,
  };
}

function inspectCollidingSymlink(filePath, { fsOps, pathMod, originalDir }) {
  let rawTarget = null;
  try {
    rawTarget = fsOps.readlinkSync(filePath);
  } catch {
    // An unreadable link target stays null: the UNC guard below treats null as unverified, and
    // ownership checks use the realpath, not this value.
  }
  const linkBaseDir = originalDir || pathMod.dirname(filePath);
  if (
    pathMod === path.win32 &&
    (typeof rawTarget !== 'string' ||
      !rawTarget ||
      windowsPathReachesForeignUnc(path.win32.resolve(linkBaseDir, rawTarget), filePath, fsOps))
  ) {
    return {
      exists: true,
      verified: false,
      kind: 'unverified-symlink',
      path: filePath,
      target: rawTarget,
      reason: 'Symlink leads to a network (UNC) path on another share; it was not followed.',
    };
  }
  let resolvedTarget = null;
  try {
    if (originalDir && typeof rawTarget === 'string' && rawTarget.trim() && !pathMod.isAbsolute(rawTarget)) {
      const targetFromOrigin = pathMod.resolve(originalDir, rawTarget);
      resolvedTarget = fsOps.realpathSync(targetFromOrigin);
    } else {
      resolvedTarget = fsOps.realpathSync(filePath);
    }
  } catch {
    return {
      exists: true,
      verified: false,
      kind: 'dangling-symlink',
      path: filePath,
      target: rawTarget,
      reason: 'Symlink target does not exist; cannot verify Harness Manager ownership.',
    };
  }
  const normResolved = String(resolvedTarget).replace(/\\/g, '/');
  let targetIsFile = false;
  try {
    targetIsFile = fsOps.statSync(resolvedTarget).isFile();
  } catch {
    // Fail closed: a target that cannot be stat'ed is never verified as a Harness Manager entry.
  }
  if (targetIsFile && /(?:^|\/)bin\/hm\.js$/i.test(normResolved)) {
    const pkgRoot = path.resolve(path.dirname(resolvedTarget), '..');
    if (verifyPackageRootIsHm(pkgRoot, fsOps)) {
      return {
        exists: true,
        verified: true,
        kind: 'hm-symlink',
        path: filePath,
        target: rawTarget,
        resolvedTarget,
        reason: 'Verified symlink pointing to a Harness Manager package entry.',
      };
    }
  }
  if (targetIsFile && /(?:^|\/)man\/hm\.1$/i.test(normResolved)) {
    const pkgRoot = path.resolve(path.dirname(resolvedTarget), '..');
    if (verifyPackageRootIsHm(pkgRoot, fsOps)) {
      return {
        exists: true,
        verified: true,
        kind: 'hm-manpage-symlink',
        path: filePath,
        target: rawTarget,
        resolvedTarget,
        reason: 'Verified symlink pointing to a Harness Manager man page.',
      };
    }
  }
  return {
    exists: true,
    verified: false,
    kind: 'unverified-symlink',
    path: filePath,
    target: rawTarget,
    resolvedTarget,
    reason: 'Symlink does not point to a verified Harness Manager package.',
  };
}

function inspectCollidingRegularFile(filePath, { fsOps, pathMod, baseName, lowerBase, originalDir }) {
  const maxInspectBytes = lowerBase === 'hm.1' ? MAX_MANPAGE_INSPECT_BYTES : MAX_SHIM_INSPECT_BYTES;
  const rawText = readBoundedRegularTextNoFollow(filePath, maxInspectBytes, fsOps);
  if (rawText === null) {
    return {
      exists: true,
      verified: false,
      kind: 'unverified-file',
      path: filePath,
      reason: 'Existing file is binary, empty, oversized, or unreadable; not a recognized hm launcher.',
    };
  }

  if (lowerBase !== 'hm.1' && isVerifiedPosixHmWrapper(rawText, fsOps)) {
    return {
      exists: true,
      verified: true,
      kind: 'standalone-posix-wrapper',
      path: filePath,
      reason: 'Verified Harness Manager standalone POSIX launcher.',
    };
  }

  if (
    (lowerBase === 'hm.cmd' || lowerBase === 'harness-mgr.cmd') &&
    isVerifiedWindowsCmdHmShim(rawText, { shimDir: originalDir || path.dirname(filePath), fsOps })
  ) {
    return {
      exists: true,
      verified: true,
      kind: 'standalone-win-cmd-shim',
      path: filePath,
      reason: 'Verified Harness Manager standalone Windows cmd shim.',
    };
  }

  if ((lowerBase === 'hm.ps1' || lowerBase === 'harness-mgr.ps1') && isVerifiedWindowsPs1HmShim(rawText)) {
    return {
      exists: true,
      verified: true,
      kind: 'standalone-win-ps1-shim',
      path: filePath,
      reason: 'Verified Harness Manager standalone Windows PowerShell shim.',
    };
  }

  if (lowerBase.endsWith('.cmd') || lowerBase.endsWith('.bat')) {
    const resolvedScript = resolveWindowsNpmNodeShim(filePath, fsOps, originalDir ? { baseDir: originalDir } : undefined);
    if (resolvedScript) {
      const normScript = resolvedScript.replace(/\\/g, '/');
      if (/(?:^|\/)node_modules\/harness-(?:mgr|manager)\/bin\/hm\.js$/i.test(normScript)) {
        return {
          exists: true,
          verified: true,
          kind: 'npm-hm-shim',
          path: filePath,
          resolvedTarget: resolvedScript,
          reason: 'Verified npm-generated Windows shim for Harness Manager.',
        };
      }
    }
  }

  if (lowerBase === 'hm.ps1' || lowerBase === 'harness-mgr.ps1') {
    const ps1Rel = matchNpmPs1HmShim(rawText);
    if (ps1Rel) {
      return {
        exists: true,
        verified: true,
        kind: 'npm-hm-shim',
        path: filePath,
        resolvedTarget: path.resolve(originalDir || path.dirname(filePath), ps1Rel),
        reason: 'Verified npm-generated PowerShell shim for Harness Manager.',
      };
    }
  }

  // `hm.cmd` / `hm.ps1` holding a shell script cannot run on Windows: only an extensionless name is a POSIX launcher.
  const posixShimRel = pathMod.extname(lowerBase) === '' ? matchNpmPosixHmShim(rawText) : null;
  if (posixShimRel) {
    return {
      exists: true,
      verified: true,
      kind: 'npm-hm-shim',
      path: filePath,
      resolvedTarget: path.resolve(originalDir || path.dirname(filePath), posixShimRel),
      reason: 'Verified npm-generated POSIX shim for Harness Manager.',
    };
  }

  if (isVerifiedHmManPage(baseName, rawText)) {
    return {
      exists: true,
      verified: true,
      kind: 'hm-manpage',
      path: filePath,
      reason: 'Verified Harness Manager man page.',
    };
  }

  return {
    exists: true,
    verified: false,
    kind: 'unverified-file',
    path: filePath,
    reason: 'Existing file is not a recognized Harness Manager standalone launcher or shim.',
  };
}

/**
 * Inspect a colliding file path reported by npm `EEXIST` and verify whether it is a genuine
 * Harness Manager standalone launcher, shim, symlink, or man page.
 * Fails closed: any unverified file, unknown symlink, directory, binary, or custom script returns `verified: false`.
 *
 * @param {string} filePath
 * @param {{ platform?: string, fsOps?: typeof fs, originalDir?: string | null, symlinkOriginDir?: string | null }} [opts]
 */
export function inspectCollidingHmLauncher(filePath, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim() || CONTROL_CHAR_RE.test(filePath)) {
    return {
      exists: false,
      verified: false,
      kind: 'invalid',
      path: null,
      reason: 'Invalid or missing colliding file path.',
    };
  }

  const fsOps = guardFsAgainstForeignUnc(opts.fsOps || fs, filePath);
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const pathMod = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(filePath) ? path.win32 : path.posix;
  const baseName = pathMod.basename(filePath);
  const lowerBase = baseName.toLowerCase();
  const originalDir =
    typeof opts.originalDir === 'string' && opts.originalDir.trim()
      ? opts.originalDir.trim()
      : typeof opts.symlinkOriginDir === 'string' && opts.symlinkOriginDir.trim()
        ? opts.symlinkOriginDir.trim()
        : null;

  let lst;
  try {
    lst = fsOps.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        exists: false,
        verified: false,
        kind: 'missing',
        path: filePath,
        reason: 'Colliding path does not exist.',
      };
    }
    return {
      exists: false,
      verified: false,
      kind: 'unreadable',
      path: filePath,
      reason: `Could not inspect colliding path (${err?.code || err?.message || 'error'}).`,
    };
  }

  if (lst.isDirectory()) {
    return {
      exists: true,
      verified: false,
      kind: 'directory',
      path: filePath,
      reason: 'Colliding path is a directory, not a standalone hm launcher.',
    };
  }

  if (lst.isSymbolicLink()) {
    return inspectCollidingSymlink(filePath, { fsOps, pathMod, originalDir });
  }

  if (!lst.isFile()) {
    return {
      exists: true,
      verified: false,
      kind: 'special-file',
      path: filePath,
      reason: 'Colliding path is not a regular file.',
    };
  }

  return inspectCollidingRegularFile(filePath, { fsOps, pathMod, baseName, lowerBase, originalDir });
}

export function resolveVerifiedNpmDestination(candidatePath, npmGlobalRoot, opts = {}) {
  if (
    typeof candidatePath !== 'string' ||
    !candidatePath.trim() ||
    CONTROL_CHAR_RE.test(candidatePath) ||
    typeof npmGlobalRoot !== 'string' ||
    !npmGlobalRoot.trim() ||
    CONTROL_CHAR_RE.test(npmGlobalRoot)
  ) {
    return { ok: false, physicalPath: null };
  }

  const fsOps = guardFsAgainstForeignUnc(opts.fsOps || fs, npmGlobalRoot);
  const hasExplicitPlatform = typeof opts.platform === 'string' && opts.platform.trim().length > 0;
  const platform = hasExplicitPlatform ? opts.platform.trim() : process.platform;
  const isWinPlatform = platform === 'win32';
  const usesWinPaths =
    isWinPlatform || /^[A-Za-z]:[\\/]/.test(candidatePath) || /^[A-Za-z]:[\\/]/.test(npmGlobalRoot);
  const pathMod = usesWinPaths ? path.win32 : path.posix;

  // Before any filesystem call below (`sameDirStrict` runs `realpathSync`).
  if (isForeignWindowsUncPath(candidatePath, npmGlobalRoot, platform)) {
    return { ok: false, physicalPath: null, foreignUnc: true };
  }
  if (!pathMod.isAbsolute(candidatePath) || !pathMod.isAbsolute(npmGlobalRoot)) {
    return { ok: false, physicalPath: null };
  }
  if (hasDotOrParentSegment(candidatePath, usesWinPaths)) {
    return { ok: false, physicalPath: null };
  }
  if (usesWinPaths ? /[\\/]$/.test(candidatePath) : candidatePath.endsWith('/')) {
    return { ok: false, physicalPath: null };
  }

  const resolvedRoot = pathMod.resolve(npmGlobalRoot);
  const rootBase = pathMod.basename(resolvedRoot);
  if ((usesWinPaths ? rootBase.toLowerCase() : rootBase) !== 'node_modules') {
    return { ok: false, physicalPath: null };
  }

  const rootParent = pathMod.dirname(resolvedRoot);
  const rootParentBase = pathMod.basename(rootParent);
  let prefixDir;
  if (isWinPlatform) {
    // On Windows, `npm root -g` is always `<prefix>\node_modules` (never strip a trailing `lib` folder).
    prefixDir = rootParent;
  } else {
    // On POSIX, `npm root -g` is `<prefix>/lib/node_modules`.
    if (rootParentBase !== 'lib') return { ok: false, physicalPath: null };
    prefixDir = pathMod.dirname(rootParent);
  }
  if (!prefixDir) return { ok: false, physicalPath: null };

  // Inspect the unmodified candidate's parent directory and filename (never normalize away symlink+`..`).
  const rawCandDir = pathMod.dirname(candidatePath);
  const candName = pathMod.basename(candidatePath);
  const candNameKey = isWinPlatform ? candName.toLowerCase() : candName;

  const allowedBinDirs = isWinPlatform ? [prefixDir] : [pathMod.join(prefixDir, 'bin')];
  const allowedBinNames = isWinPlatform ? HM_WIN_BIN_NAMES : HM_POSIX_BIN_NAMES;

  // Reuse the exact physical parent that the ownership comparison resolved (never re-resolve: TOCTOU).
  // `physicalPath` stays null when the physical lookup failed, and callers must then refuse cleanup.
  const buildResult = (physicalParent) => ({
    ok: true,
    physicalPath: physicalParent ? pathMod.join(physicalParent, candName) : null,
    physicalParent: physicalParent || null,
    candName,
  });

  if (allowedBinNames.has(candNameKey)) {
    for (const binDir of allowedBinDirs) {
      const cmp = sameDirStrict(rawCandDir, binDir, pathMod, usesWinPaths, fsOps);
      if (cmp.same) return buildResult(cmp.physicalDir);
    }
  }

  // npm installs man pages only on POSIX (`<prefix>/share/man/man1/hm.1`), never on Windows.
  if (!isWinPlatform && candName === 'hm.1') {
    const man1Dir = pathMod.join(prefixDir, 'share', 'man', 'man1');
    const cmp = sameDirStrict(rawCandDir, man1Dir, pathMod, usesWinPaths, fsOps);
    if (cmp.same) return buildResult(cmp.physicalDir);
  }

  return { ok: false, physicalPath: null };
}

/**
 * Check whether `candidatePath` is an absolute expected `bin` or `man` destination for `harness-mgr`
 * owned by the active global npm prefix derived from `npmGlobalRoot` (`npm root -g`).
 * Rejects relative paths, `..` / `.` segments, and symlink-escaped parent directories.
 *
 * @param {string} candidatePath
 * @param {string} npmGlobalRoot
 * @param {{ platform?: string, fsOps?: typeof fs }} [opts]
 * @returns {boolean}
 */
export function isExpectedNpmPrefixDestination(candidatePath, npmGlobalRoot, opts = {}) {
  return resolveVerifiedNpmDestination(candidatePath, npmGlobalRoot, opts).ok;
}

function formatPosixShellPath(filePath, homeDir = null) {
  if (typeof filePath !== 'string' || !filePath || CONTROL_CHAR_RE.test(filePath)) {
    return null;
  }
  if (typeof homeDir === 'string' && homeDir.trim() && !CONTROL_CHAR_RE.test(homeDir)) {
    const trimmedHome = homeDir.trim().replace(/\/+$/, '');
    if (trimmedHome && filePath.startsWith(`${trimmedHome}/`)) {
      const rel = filePath.slice(trimmedHome.length + 1);
      if (rel && HM_SAFE_POSIX_PATH_RE.test(rel)) {
        return `~/${rel}`;
      }
    }
  }
  if (HM_SAFE_POSIX_PATH_RE.test(filePath)) {
    return filePath;
  }
  return `'${filePath.replace(/'/g, "'\\''")}'`;
}

/**
 * Format a PowerShell single-quoted literal string, safely escaping both ASCII single quotes (`''`)
 * and Unicode typographic single quotes (`\u2018`, `\u2019`, `\u201a`, `\u201b`) which PowerShell
 * parses as string delimiters. Returns `null` if the string contains control characters.
 */
function formatPowerShellStringLiteral(str) {
  if (typeof str !== 'string' || !str || CONTROL_CHAR_RE.test(str)) {
    return null;
  }
  if (!PS_TYPOGRAPHIC_QUOTE_RE.test(str)) {
    return `'${str.replace(/'/g, "''")}'`;
  }
  const parts = [];
  let buf = '';
  for (const ch of str) {
    const code = ch.charCodeAt(0);
    if (code === 0x2018 || code === 0x2019 || code === 0x201a || code === 0x201b) {
      if (buf) {
        parts.push(`'${buf.replace(/'/g, "''")}'`);
        buf = '';
      }
      parts.push(`[char]0x${code.toString(16)}`);
    } else {
      buf += ch;
    }
  }
  if (buf) {
    parts.push(`'${buf.replace(/'/g, "''")}'`);
  }
  return `(${parts.join(' + ')})`;
}

const REGULAR_FILE_INSPECTION_KINDS = new Set([
  'unverified-file',
  'standalone-posix-wrapper',
  'standalone-win-cmd-shim',
  'standalone-win-ps1-shim',
  'npm-hm-shim',
  'hm-manpage',
]);

/**
 * Build a structured, safe remediation payload for an npm `EEXIST` collision.
 * Emits a direct remove-and-install one-liner ONLY when `inspection.verified === true`
 * and `opts.ownedByActivePrefix !== false`; otherwise emits safe inspect-first guidance
 * and sets `remediationCommand: null`.
 *
 * @param {{ code: 'EEXIST', path: string | null } | null} collision
 * @param {{ exists?: boolean, verified?: boolean, kind?: string, reason?: string, path?: string | null } | null} inspection
 * @param {{ packageSpec?: string, platform?: string, homeDir?: string, ownedByActivePrefix?: boolean, physicalPathResolved?: boolean, physicalPath?: string | null, foreignUnc?: boolean }} [opts]
 */
export function buildNpmEexistRemediation(collision, inspection, opts = {}) {
  const collidingPath = collision?.path || inspection?.path || null;
  const hasExplicitPlatform = typeof opts.platform === 'string' && opts.platform.trim().length > 0;
  const platform = hasExplicitPlatform ? opts.platform.trim() : process.platform;
  const isWin = hasExplicitPlatform
    ? platform === 'win32'
    : platform === 'win32' || (typeof collidingPath === 'string' && /^[A-Za-z]:[\\/]/.test(collidingPath));
  const homeDir = typeof opts.homeDir === 'string' ? opts.homeDir : os.homedir();
  const rawSpec = typeof opts.packageSpec === 'string' && opts.packageSpec.trim() ? opts.packageSpec.trim() : HM_NPM_PACKAGE;
  const safeSpec = HM_SAFE_NPM_SPEC_RE.test(rawSpec) ? rawSpec : HM_NPM_PACKAGE;
  const ownedByActivePrefix = opts.ownedByActivePrefix !== false;
  const verified = Boolean(inspection?.verified && collidingPath);
  // Without a resolved physical path the inspected object may not be the one npm collided with:
  // neither auto-removal nor a printed removal command is safe.
  const physicalPathResolved = opts.physicalPathResolved !== false;

  if (opts.foreignUnc === true && collidingPath) {
    // No inspect or remove command here: any command that touches this path contacts the named server.
    const reason = 'Colliding path is a network (UNC) path outside the active global npm prefix; it was not inspected.';
    return {
      code: 'EEXIST',
      path: collidingPath,
      verifiedLauncher: false,
      ownedByActivePrefix: false,
      canAutoRemove: false,
      kind: 'foreign-unc-path',
      reason,
      remediationCommand: null,
      message: `npm install failed with EEXIST at ${collidingPath}, a network (UNC) path outside the active global npm prefix.`,
      guidance: [
        `Refusing to inspect or remove a network path outside the active global npm prefix: ${collidingPath}`,
        'Do not open this path unless you trust that server: Windows sends your credentials to any share it opens.',
        'Check the prefix with `npm config get prefix`, correct it if it is wrong, then re-run `npm install -g harness-mgr`.',
      ],
    };
  }

  if (verified && ownedByActivePrefix && physicalPathResolved && collidingPath) {
    let remediationCommand = null;
    // The command removes the object that was inspected. `collidingPath` can be an alias through a prefix
    // symlink that a version manager retargets later, so it is kept for the messages only.
    const removalPath = typeof opts.physicalPath === 'string' && opts.physicalPath ? opts.physicalPath : collidingPath;
    if (isWin) {
      const psLit = formatPowerShellStringLiteral(removalPath);
      if (psLit) {
        remediationCommand = `Remove-Item -LiteralPath ${psLit} -Force; if ($?) { npm install -g ${safeSpec} }`;
      }
    } else {
      const posixPath = formatPosixShellPath(removalPath, homeDir);
      if (posixPath) {
        remediationCommand = `rm -f ${posixPath} && npm install -g ${safeSpec}`;
      }
    }
    const message = `npm install failed with EEXIST because a standalone Harness Manager launcher already exists at ${collidingPath}.`;
    const guidance = [
      `Detected EEXIST collision with verified Harness Manager launcher (${inspection.kind}): ${collidingPath}`,
      'This happens when your global npm prefix (e.g. ~/.local) shares a bin directory with the standalone installer.',
      remediationCommand
        ? `Remove the standalone launcher and re-run npm install: ${remediationCommand}`
        : `Remove the standalone launcher at ${collidingPath} manually and re-run: npm install -g ${safeSpec}`,
    ];
    return {
      code: 'EEXIST',
      path: collidingPath,
      verifiedLauncher: true,
      ownedByActivePrefix: true,
      canAutoRemove: true,
      kind: inspection.kind || 'standalone-posix-wrapper',
      reason: inspection.reason || 'Verified Harness Manager launcher.',
      remediationCommand,
      message,
      guidance,
    };
  }

  const unresolvedPhysical = verified && ownedByActivePrefix && !physicalPathResolved;
  const reason =
    verified && !ownedByActivePrefix
      ? 'Colliding path is outside the active global npm prefix (`npm root -g`).'
      : unresolvedPhysical
        ? 'Could not resolve the physical location of the colliding path.'
        : inspection?.reason || 'Could not verify colliding file as a Harness Manager launcher.';
  if (collidingPath) {
    // Reading content is suggested only for paths inspected as regular files. FIFOs, devices, sockets,
    // symlinks, directories and uninspected paths get metadata-only commands (`head` can block or read a device).
    const contentReadable = Boolean(inspection?.exists) && REGULAR_FILE_INSPECTION_KINDS.has(inspection?.kind);
    let inspectCmd = null;
    if (isWin) {
      const psLit = formatPowerShellStringLiteral(collidingPath);
      if (psLit) {
        inspectCmd = contentReadable
          ? `Get-Item -LiteralPath ${psLit}; Get-Content -LiteralPath ${psLit} -TotalCount 20`
          : `Get-Item -LiteralPath ${psLit} -Force | Format-List`;
      }
    } else {
      const posixPath = formatPosixShellPath(collidingPath, homeDir);
      if (posixPath) {
        inspectCmd = contentReadable
          ? `ls -la ${posixPath} && head -n 20 ${posixPath}`
          : `ls -lad ${posixPath}; stat ${posixPath}`;
      }
    }
    const message =
      verified && !ownedByActivePrefix
        ? `npm install failed with EEXIST at ${collidingPath}, which is outside the active global npm prefix.`
        : unresolvedPhysical
          ? `npm install failed with EEXIST at ${collidingPath}, whose physical location could not be resolved.`
          : `npm install failed with EEXIST at ${collidingPath}, which could not be verified as a Harness Manager launcher (${reason}).`;
    const guidance = [
      verified && !ownedByActivePrefix
        ? `Refusing to remove a path outside the active global npm prefix automatically: ${collidingPath}`
        : unresolvedPhysical
          ? `Refusing to remove a path whose physical location could not be resolved: ${collidingPath}`
          : `Refusing to remove unverified path automatically: ${collidingPath}`,
      inspectCmd
        ? `Inspect the existing file first before moving or removing it manually: ${inspectCmd}`
        : `Inspect the existing file at ${collidingPath} before moving or removing it manually.`,
      'Alternatively, configure a separate global npm prefix (e.g. `npm config set prefix ~/.npm-global`) and re-run `npm install -g harness-mgr`.',
    ];
    return {
      code: 'EEXIST',
      path: collidingPath,
      verifiedLauncher: verified && !unresolvedPhysical,
      ownedByActivePrefix,
      canAutoRemove: false,
      kind: inspection?.kind || 'unverified-file',
      reason,
      remediationCommand: null,
      message,
      guidance,
    };
  }

  return {
    code: 'EEXIST',
    path: null,
    verifiedLauncher: false,
    ownedByActivePrefix: false,
    canAutoRemove: false,
    kind: inspection?.kind || 'unknown',
    reason,
    remediationCommand: null,
    message: 'npm install failed with EEXIST because a target bin path already exists.',
    guidance: [
      'Inspect the colliding path printed by npm above before moving or removing it manually.',
      'Alternatively, configure a separate global npm prefix (e.g. `npm config set prefix ~/.npm-global`) and re-run `npm install -g harness-mgr`.',
    ],
  };
}
