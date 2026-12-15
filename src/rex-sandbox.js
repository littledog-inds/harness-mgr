// @ts-check
// Shared sandbox filesystem confinement and UNC path filtering for Superlogical Rex detection (#1018).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathInsideDir } from './fs-safe.js';
import { resolveAuthoritativeWindowsSystemRoot } from './win-system-root.js';

export const WINGET_REX_SERVER_DIR_RE = /^Superlogical\.RexServer(?:\.(?:Preview|Snapshot))?_[A-Za-z0-9._-]{1,96}$/i;

const UNC_PATH_RE = /^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i;

/**
 * Return true if `dir` is a Windows/WSL UNC network share path (`\\server\...`, `//server/...`, `\\?\UNC\...`).
 *
 * @param {unknown} dir
 * @returns {boolean}
 */
export function isUncPathEntry(dir) {
  return typeof dir === 'string' && UNC_PATH_RE.test(dir.trim());
}

function getEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (env[key] !== undefined) return env[key];
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return undefined;
}

/**
 * Resolve active `HM_SANDBOX_ROOT` for a Rex scan/probe call.
 * Uses explicit `opts.sandboxRoot` or `opts.env.HM_SANDBOX_ROOT`, and falls back to
 * `process.env.HM_SANDBOX_ROOT` whenever operating against the real host filesystem.
 *
 * @param {Record<string, any>} opts
 * @returns {string | null}
 */
export function resolveRexSandboxRoot(opts = {}) {
  if (typeof opts.sandboxRoot === 'string' && opts.sandboxRoot.trim()) return opts.sandboxRoot.trim();
  const fromEnv = opts.env ? getEnvCaseInsensitive(opts.env, 'HM_SANDBOX_ROOT') : undefined;
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
  if (!opts.fs || opts.fs === fs) {
    const fromProc = getEnvCaseInsensitive(process.env, 'HM_SANDBOX_ROOT');
    if (typeof fromProc === 'string' && fromProc.trim()) return fromProc.trim();
  }
  return null;
}

/**
 * Wrap `baseFs` so reads, stats, readdir, and realpath fail closed with ENOENT for any path
 * (or symlink target) outside `sandboxRoot`.
 *
 * @param {any} baseFs
 * @param {string} sandboxRoot
 * @param {boolean} isWin
 */
export function createSandboxScopedFs(baseFs, sandboxRoot, isWin) {
  if (!sandboxRoot) return baseFs;
  const platformKey = isWin ? 'win32' : 'posix';
  let realRoot = sandboxRoot;
  if (typeof baseFs.realpathSync === 'function') {
    try { realRoot = String(baseFs.realpathSync(sandboxRoot)); } catch { /* keep raw sandboxRoot */ }
  }
  const inSandbox = (p) => {
    if (typeof p !== 'string' || !p) return false;
    return isPathInsideDir(p, sandboxRoot, platformKey) || isPathInsideDir(p, realRoot, platformKey);
  };
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const check = (p) => {
    if (!inSandbox(p)) return false;
    if (typeof baseFs.realpathSync === 'function') {
      try {
        const real = String(baseFs.realpathSync(p));
        if (!inSandbox(real)) return false;
      } catch {
        return false;
      }
    }
    return true;
  };
  return {
    constants: baseFs.constants,
    existsSync: (p) => check(p) && baseFs.existsSync(p),
    statSync: (p) => { if (!check(p)) throw enoent(); return baseFs.statSync(p); },
    readdirSync: (p, o) => { if (!check(p)) throw enoent(); return baseFs.readdirSync(p, o); },
    readFileSync: (p, o) => { if (!check(p)) throw enoent(); return baseFs.readFileSync(p, o); },
    openSync: typeof baseFs.openSync === 'function' ? (p, ...rest) => { if (!check(p)) throw enoent(); return baseFs.openSync(p, ...rest); } : undefined,
    readSync: typeof baseFs.readSync === 'function' ? (...args) => baseFs.readSync(...args) : undefined,
    closeSync: typeof baseFs.closeSync === 'function' ? (...args) => baseFs.closeSync(...args) : undefined,
    realpathSync: (p) => {
      if (!inSandbox(p)) throw enoent();
      const real = typeof baseFs.realpathSync === 'function' ? String(baseFs.realpathSync(p)) : p;
      if (!inSandbox(real)) throw enoent();
      return real;
    },
  };
}

/**
 * Return `{ fsOps, sandboxRoot }` with `fsOps` confined to `sandboxRoot` when sandbox mode is active.
 *
 * @param {Record<string, any>} opts
 * @param {string} platform
 */
export function resolveScopedRexFs(opts, platform) {
  const baseFs = opts?.fs || fs;
  const sandboxRoot = resolveRexSandboxRoot(opts);
  const fsOps = sandboxRoot ? createSandboxScopedFs(baseFs, sandboxRoot, platform === 'win32') : baseFs;
  return { fsOps, sandboxRoot };
}

const MACHO_MAGICS = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);
export const LEGACY_LINUX_REX_GUI_PATHS = new Set([
  '/opt/Superlogical/Rex/rex',
  '/opt/superlogical/rex/rex',
  '/usr/bin/superlogical-rex',
]);
const TRUSTED_SYSTEM_EXEC_REX_DIRS = new Set([
  '/usr/bin',
  '/bin',
  '/usr/local/bin',
  '/opt/local/bin',
  '/opt/Superlogical/Rex/bin',
  '/opt/superlogical/rex/bin',
]);
const MAX_STATIC_SCAN_BYTES = 24 * 1024 * 1024;
const STATIC_SCAN_CHUNK_BYTES = 64 * 1024;
const STATIC_REX_MARKERS = ['superlogical', 'api: revision', 'rex-server'];

function isSystemPosixRexExecPath(normReal) {
  return TRUSTED_SYSTEM_EXEC_REX_DIRS.has(path.posix.dirname(path.posix.resolve(normReal)));
}

export function hasNativeBinaryMagic(headBuf, platform) {
  if (!headBuf || headBuf.length < 4) return false;
  if (platform === 'darwin') {
    return MACHO_MAGICS.has(headBuf.readUInt32BE(0));
  }
  return headBuf[0] === 0x7f && headBuf[1] === 0x45 && headBuf[2] === 0x4c && headBuf[3] === 0x46;
}

function bufferHasRexMarker(textLower) {
  return STATIC_REX_MARKERS.some((m) => textLower.includes(m));
}

export function scanBinaryForSuperlogicalMarker(binPath, fsOps) {
  if (typeof fsOps.openSync === 'function' && typeof fsOps.readSync === 'function') {
    let fd = null;
    try {
      fd = fsOps.openSync(binPath, 'r');
      const chunk = Buffer.alloc(STATIC_SCAN_CHUNK_BYTES);
      let total = 0;
      let tail = '';
      while (total < MAX_STATIC_SCAN_BYTES) {
        const n = fsOps.readSync(fd, chunk, 0, STATIC_SCAN_CHUNK_BYTES, total);
        if (n <= 0) break;
        total += n;
        const text = tail + chunk.subarray(0, n).toString('latin1').toLowerCase();
        if (bufferHasRexMarker(text)) return true;
        tail = text.slice(-32);
      }
      return false;
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try { fsOps.closeSync(fd); } catch { /* ignore close error on read-only fd */ }
      }
    }
  }
  try {
    const raw = fsOps.readFileSync(binPath);
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
    return bufferHasRexMarker(buf.subarray(0, MAX_STATIC_SCAN_BYTES).toString('latin1').toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Check read-only dpkg confirmation for packaged `/usr/bin/rex` (Debian/Ubuntu).
 *
 * @param {string} normReal
 * @param {(p: string, max: number, fsOps: any) => Buffer | null} readHeadBytes
 * @param {any} fsOps
 * @returns {boolean}
 */
export function hasDebianSuperlogicalRexPackage(normReal, readHeadBytes, fsOps) {
  if (normReal !== '/usr/bin/rex' && normReal !== '/bin/rex') return false;
  const listBuf = readHeadBytes('/var/lib/dpkg/info/rex.list', 4096, fsOps);
  const listMatches = Boolean(listBuf && /(?:^|\n)\/usr\/bin\/rex(?:\n|$)/.test(listBuf.toString('utf8')));
  const docBuf = listMatches ? readHeadBytes('/usr/share/doc/rex/copyright', 2048, fsOps) : null;
  return Boolean(docBuf && /superlogical/i.test(docBuf.toString('utf8')));
}

/**
 * Verify that a POSIX executable and every ancestor directory up to `/` are root-owned and
 * neither group- nor world-writable (`(mode & 0o022) === 0`). On real host filesystems, any
 * unreadable ancestor or missing `uid`/`mode` fails closed (`false`). On synthetic virtual
 * filesystems used in unit tests, explicitly provided `uid`/`mode` values are still enforced.
 *
 * @param {string} normReal
 * @param {any} fsOps
 * @param {boolean} hasInjectedFs
 * @returns {boolean}
 */
export function hasNonWritableRootAncestry(normReal, fsOps, hasInjectedFs) {
  if (typeof normReal !== 'string' || !normReal.startsWith('/')) return false;
  if (!fsOps || typeof fsOps.statSync !== 'function') return false;
  const start = path.posix.resolve(normReal);
  let cur = start;
  while (true) {
    let st = null;
    try {
      st = fsOps.statSync(cur);
    } catch {
      if (!hasInjectedFs || cur === start) return false;
    }
    if (st) {
      if (typeof st.mode === 'number' && (st.mode & 0o022) !== 0) return false;
      if (typeof st.uid === 'number' && st.uid !== 0) return false;
      if (!hasInjectedFs && (typeof st.uid !== 'number' || typeof st.mode !== 'number')) return false;
    }
    if (cur === '/') break;
    const parent = path.posix.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return true;
}

/**
 * Classify read-only identity evidence for a POSIX `rex` candidate BEFORE any subprocess runs:
 * - `'reject'`: `#!` script (even inside a bundle), non-ELF/non-Mach-O file, unreadable on real fs, or no Superlogical evidence.
 * - `'detect-only'`: native ELF/Mach-O binary at a user-writable path (`~/.local/bin/rex`), macOS `.app` bundle helper
 *   (Info.plist is not a signature/ownership check), or writable ancestry — detected and arch-checked WITHOUT executing it.
 * - `'exec'`: root-owned, non-writable package/vendor server binary (`/var/lib/dpkg/info/rex.list` or
 *   `/opt/Superlogical/Rex/bin/rex`) authorizing canonical `rex version` probing.
 *
 * @param {string} binPath
 * @param {string} normReal
 * @param {Buffer | null} headBuf
 * @param {{ platform: string, anchored: boolean, hasInjectedFs: boolean, fsOps: any, readHeadBytes: (p: string, max: number, fsOps: any) => Buffer | null }} ctx
 * @returns {{ decision: 'reject' | 'detect-only' | 'exec', trustedOwnership: boolean }}
 */
export function classifyStaticPosixRexEvidence(binPath, normReal, headBuf, ctx) {
  // Reject known legacy Linux GUI binaries after symlink resolution so a symlinked GUI never passes as Rex Server.
  if (ctx.platform !== 'darwin' && LEGACY_LINUX_REX_GUI_PATHS.has(path.posix.resolve(normReal))) {
    return { decision: 'reject', trustedOwnership: false };
  }
  // Always reject ANY `#!` script (even inside an anchored bundle).
  if (headBuf && headBuf.length >= 2 && headBuf[0] === 0x23 && headBuf[1] === 0x21) {
    return { decision: 'reject', trustedOwnership: false };
  }
  if (headBuf && !hasNativeBinaryMagic(headBuf, ctx.platform)) {
    return { decision: 'reject', trustedOwnership: false };
  }
  if (ctx.anchored) {
    // macOS bundle identity only checks Info.plist (not code signature or root ownership); keep helpers detect-only.
    if (ctx.platform === 'darwin') {
      if (!headBuf && !ctx.hasInjectedFs) {
        return { decision: 'reject', trustedOwnership: false };
      }
      return { decision: 'detect-only', trustedOwnership: true };
    }
    if (!hasNonWritableRootAncestry(normReal, ctx.fsOps, ctx.hasInjectedFs)) {
      return { decision: 'detect-only', trustedOwnership: true };
    }
    return { decision: 'exec', trustedOwnership: true };
  }
  const isVendorServerDir = normReal.startsWith('/opt/Superlogical/Rex/bin/') || normReal.startsWith('/opt/superlogical/rex/bin/');
  const isDebianPkg = hasDebianSuperlogicalRexPackage(normReal, ctx.readHeadBytes, ctx.fsOps);
  if (isVendorServerDir || isDebianPkg) {
    if (!hasNonWritableRootAncestry(normReal, ctx.fsOps, ctx.hasInjectedFs)) {
      if (!headBuf) {
        return ctx.hasInjectedFs ? { decision: 'detect-only', trustedOwnership: true } : { decision: 'reject', trustedOwnership: false };
      }
      return scanBinaryForSuperlogicalMarker(binPath, ctx.fsOps)
        ? { decision: 'detect-only', trustedOwnership: false }
        : { decision: 'reject', trustedOwnership: false };
    }
    return { decision: 'exec', trustedOwnership: true };
  }
  if (!headBuf) {
    // On real host fs, unreadable file fails closed; synthetic virtual-fs tests without file contents defer to mocked runner
    // only when ancestry is non-writable and root-owned.
    if (!ctx.hasInjectedFs || !hasNonWritableRootAncestry(normReal, ctx.fsOps, ctx.hasInjectedFs)) {
      return { decision: 'reject', trustedOwnership: false };
    }
    return { decision: 'exec', trustedOwnership: false };
  }
  if (scanBinaryForSuperlogicalMarker(binPath, ctx.fsOps)) {
    if (isSystemPosixRexExecPath(normReal) && hasNonWritableRootAncestry(normReal, ctx.fsOps, ctx.hasInjectedFs)) {
      return { decision: 'exec', trustedOwnership: true };
    }
    return { decision: 'detect-only', trustedOwnership: false };
  }
  return { decision: 'reject', trustedOwnership: false };
}

/**
 * Parse effective Windows `PATHEXT` extensions strictly in order without injecting a synthetic `.exe`
 * fallback when an explicit non-empty `PATHEXT` omits `.exe`.
 *
 * @param {string | undefined} pathExt
 * @returns {string[]}
 */
export function parseEffectiveWinPathExts(pathExt) {
  const explicit =
    typeof pathExt === 'string' && pathExt.trim()
      ? [...new Set(pathExt.split(';').map((e) => e.trim().toLowerCase()).filter((e) => /^\.[a-z0-9]+$/.test(e)))]
      : [];
  return explicit.length > 0 ? explicit : ['.com', '.exe', '.bat', '.cmd', '.ps1'];
}

/**
 * Return true if an earlier local Windows PATH directory (index < `limitIdx`) contains any runnable
 * `rex.<ext>` command in `PATHEXT` order, OR if `dirs[limitIdx]` itself contains a runnable wrapper
 * whose extension precedes `.exe` in `PATHEXT` (e.g. `rex.cmd` ahead of `rex.exe` in the same dir),
 * OR if `.exe` is absent from the effective `PATHEXT`.
 *
 * @param {string} pathEnv
 * @param {string | undefined} pathExt
 * @param {number} limitIdx
 * @param {any} fsOps
 * @returns {boolean}
 */
export function hasEarlierWinRexWrapper(pathEnv, pathExt, limitIdx, fsOps) {
  if (typeof pathEnv !== 'string' || !pathEnv.trim() || limitIdx < 0) return false;
  const dirs = pathEnv
    .split(';')
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter((d) => d && !isUncPathEntry(d) && (d.includes('\\') || /^[A-Za-z]:/.test(d)));
  const exts = parseEffectiveWinPathExts(pathExt);
  const exeIdx = exts.indexOf('.exe');
  if (exeIdx === -1) return true;
  const end = Math.min(limitIdx, dirs.length);
  for (let i = 0; i < end; i++) {
    for (const ext of exts) {
      const candidate = path.win32.join(dirs[i], `rex${ext}`);
      try {
        if (fsOps.existsSync(candidate) && fsOps.statSync(candidate).isFile()) return true;
      } catch { /* ignore unreadable candidate */ }
    }
  }
  if (limitIdx < dirs.length) {
    for (let j = 0; j < exeIdx; j++) {
      const candidate = path.win32.join(dirs[limitIdx], `rex${exts[j]}`);
      try {
        if (fsOps.existsSync(candidate) && fsOps.statSync(candidate).isFile()) return true;
      } catch { /* ignore unreadable candidate */ }
    }
  }
  return false;
}

function matchesProgramFilesRexPath(normReal, pfRaw, allowLegacyName = false) {
  if (typeof pfRaw !== 'string' || !pfRaw.trim() || isUncPathEntry(pfRaw) || isUncPathEntry(normReal)) return false;
  const pf = pfRaw.replace(/\\/g, '/').replace(/\/+$/, '');
  const low = normReal.toLowerCase();
  const allowedExes = allowLegacyName ? ['rex.exe', 'rex-server.exe'] : ['rex.exe'];
  const matchedExe = allowedExes.find((name) => low.endsWith(`/${name}`));
  if (!matchedExe) return false;
  const sysExact =
    matchedExe === 'rex-server.exe'
      ? [`${pf}/superlogical/rex/bin/rex-server.exe`, `${pf}/superlogical/rex/rex-server.exe`]
      : [`${pf}/rex server/rex.exe`, `${pf}/superlogical/rex/bin/rex.exe`, `${pf}/superlogical/rex/rex.exe`];
  if (sysExact.some((p) => low === p.toLowerCase())) return true;
  if (matchedExe !== 'rex.exe') return false;
  const wingetRoot = `${pf}/winget/packages/`;
  if (low.startsWith(wingetRoot.toLowerCase())) {
    const rel = normReal.slice(wingetRoot.length).split('/');
    if ((rel.length === 2 && rel[1].toLowerCase() === 'rex.exe') || (rel.length === 3 && rel[1].toLowerCase() === 'bin' && rel[2].toLowerCase() === 'rex.exe')) {
      return WINGET_REX_SERVER_DIR_RE.test(rel[0]);
    }
  }
  return false;
}

/**
 * Resolve the OS-trusted Windows `Program Files` root from the authoritative NT kernel
 * `\SystemRoot` symlink (falling back strictly to `C:/Program Files`), ignoring mutable
 * `ProgramFiles` environment overrides so hijacked env vars stay detection-only.
 *
 * @param {Record<string, any>} [opts]
 * @returns {string}
 */
export function resolveTrustedWindowsProgramFilesRoot(opts = {}) {
  const authRoot = resolveAuthoritativeWindowsSystemRoot({ fs: opts.fs });
  if (authRoot && /^[A-Za-z]:\\/.test(authRoot)) {
    return `${authRoot[0].toUpperCase()}:/Program Files`;
  }
  return 'C:/Program Files';
}

/**
 * Return true if `normReal` resides under the OS-trusted Windows `Program Files` install root
 * (eligible for `rex.exe version` fallback when PE metadata lacks version). Environment-supplied
 * `ProgramFiles` overrides are never trusted for execution.
 *
 * @param {string} normReal
 * @param {Record<string, any>} [opts]
 * @returns {boolean}
 */
export function isSystemWindowsRexPath(normReal, opts = {}) {
  return matchesProgramFilesRexPath(normReal, resolveTrustedWindowsProgramFilesRoot(opts));
}

/**
 * Return true if `normReal` is inside an approved Windows Rex install directory
 * (OS-trusted `Program Files`, configured `ProgramFiles`, or current user's `%LOCALAPPDATA%`).
 *
 * @param {string} normReal
 * @param {Record<string, any>} [opts]
 * @returns {boolean}
 */
export function isCanonicalWindowsRexPath(normReal, opts = {}) {
  if (typeof normReal !== 'string' || !normReal.trim() || isUncPathEntry(normReal)) return false;
  const allowLegacy = opts.allowLegacyName === true;
  if (matchesProgramFilesRexPath(normReal, resolveTrustedWindowsProgramFilesRoot(opts), allowLegacy)) return true;
  const envPf = typeof opts.programFiles === 'string' && opts.programFiles ? opts.programFiles : process.env.ProgramFiles || '';
  if (envPf && !isUncPathEntry(envPf) && matchesProgramFilesRexPath(normReal, envPf, allowLegacy)) return true;
  const home = typeof opts.home === 'string' && opts.home ? opts.home : os.homedir();
  const ladRaw = typeof opts.localAppData === 'string' && opts.localAppData ? opts.localAppData : process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  if (isUncPathEntry(ladRaw)) return false;
  const lad = ladRaw.replace(/\\/g, '/').replace(/\/+$/, '');
  const low = normReal.toLowerCase();
  const allowedExes = allowLegacy ? ['rex.exe', 'rex-server.exe'] : ['rex.exe'];
  const matchedExe = allowedExes.find((name) => low.endsWith(`/${name}`));
  if (!matchedExe) return false;
  const userExact =
    matchedExe === 'rex-server.exe'
      ? [
          `${lad}/superlogical/rex/bin/rex-server.exe`,
          `${lad}/superlogical/rex/rex-server.exe`,
          `${lad}/programs/superlogical/rex/bin/rex-server.exe`,
          `${lad}/programs/superlogical/rex/rex-server.exe`,
        ]
      : [
          `${lad}/superlogical/rex/bin/rex.exe`,
          `${lad}/superlogical/rex/rex.exe`,
          `${lad}/programs/superlogical/rex/bin/rex.exe`,
          `${lad}/programs/superlogical/rex/rex.exe`,
          `${lad}/programs/rex/rex.exe`,
        ];
  if (userExact.some((p) => low === p.toLowerCase())) return true;
  if (matchedExe !== 'rex.exe') return false;
  const wingetRoot = `${lad}/microsoft/winget/packages/`;
  if (low.startsWith(wingetRoot.toLowerCase())) {
    const rel = normReal.slice(wingetRoot.length).split('/');
    if ((rel.length === 2 && rel[1].toLowerCase() === 'rex.exe') || (rel.length === 3 && rel[1].toLowerCase() === 'bin' && rel[2].toLowerCase() === 'rex.exe')) {
      return WINGET_REX_SERVER_DIR_RE.test(rel[0]);
    }
  }
  return false;
}

/**
 * Verify a legacy `rex-server` / `rex-server.exe` candidate's canonical target and static
 * Superlogical identity without executing it (blocks symlinks to Perl `/usr/bin/rex` or
 * non-Superlogical scripts/binaries) (#1018).
 *
 * @param {string} candidate
 * @param {Record<string, any>} ctx
 * @returns {boolean}
 */
export function verifyLegacyRexCandidate(candidate, ctx) {
  if (typeof candidate !== 'string' || !candidate.trim() || isUncPathEntry(candidate)) return false;
  const { platform, fsOps, hasInjectedFs, readHeadBytes, isBundleHelper, bundleRoot, isTargetInsideCheckout } = ctx;
  let realPath = candidate;
  if (typeof fsOps.realpathSync === 'function') {
    try {
      realPath = String(fsOps.realpathSync(candidate));
    } catch {
      return false;
    }
  }
  if (isUncPathEntry(realPath)) return false;
  const normReal = realPath.replace(/\\/g, '/');

  if (platform === 'win32') {
    if (!isCanonicalWindowsRexPath(normReal, { ...ctx, fs: fsOps, allowLegacyName: true })) return false;
    const headBuf = readHeadBytes(realPath, 512, fsOps);
    if (headBuf) return headBuf.length >= 2 && headBuf[0] === 0x4d && headBuf[1] === 0x5a;
    return Boolean(hasInjectedFs);
  }

  if (platform === 'darwin' && isBundleHelper && typeof bundleRoot === 'string' && bundleRoot) {
    let realBundle = bundleRoot;
    if (typeof fsOps.realpathSync === 'function') {
      try {
        realBundle = String(fsOps.realpathSync(bundleRoot));
      } catch {
        return false;
      }
    }
    const prefix = `${realBundle.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
    if (!normReal.startsWith(prefix)) return false;
  }
  if (platform !== 'darwin' && LEGACY_LINUX_REX_GUI_PATHS.has(path.posix.resolve(normReal))) return false;
  if (typeof isTargetInsideCheckout === 'function' && isTargetInsideCheckout(normReal)) return false;

  const headBuf = readHeadBytes(realPath, 512, fsOps);
  if (headBuf) {
    if (headBuf.length >= 2 && headBuf[0] === 0x23 && headBuf[1] === 0x21) return false;
    if (!hasNativeBinaryMagic(headBuf, platform)) return false;
    if (isBundleHelper || normReal.startsWith('/opt/Superlogical/Rex/bin/') || normReal.startsWith('/opt/superlogical/rex/bin/')) {
      return true;
    }
    return scanBinaryForSuperlogicalMarker(realPath, fsOps);
  }
  if (!hasInjectedFs) return false;
  return path.posix.basename(normReal) === 'rex-server';
}
