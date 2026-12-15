// @ts-check
// Superlogical Rex client/server split detection, Perl (R)?ex disambiguation,
// `rex version` probing, PATH-shadowing checks, and official remediation helpers (#1018).

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { evaluateArchMatch, getHostArch, readElfArch, readMachOArch, readPeArch } from './arch.js';
import { getPosixCommandPathDirs } from './inventory-cache.js';
import { captureSubprocess } from './subprocess.js';
import { WINGET_REX_SERVER_DIR_RE, classifyStaticPosixRexEvidence, hasEarlierWinRexWrapper, isCanonicalWindowsRexPath, isSystemWindowsRexPath, isUncPathEntry, resolveScopedRexFs, verifyLegacyRexCandidate } from './rex-sandbox.js';

export const REX_DOCS_URL = 'https://www.superlogical.com/rex/docs/installation';
export const REX_WINDOWS_DOCS_URL = 'https://www.superlogical.com/rex/docs/windows/installation';
export const REX_LINUX_DOCS_URL = 'https://www.superlogical.com/rex/docs/linux/installation';
export const REX_MAC_DMG_URL = 'https://blob.superlogical.com/download/rex-app/stable/latest.dmg';
export const REX_LINUX_INSTALL_CMD = 'curl -fsSL https://pkgs.superlogical.com/rex/install.sh | sh';
export const REX_WIN_WINGET_SOURCE_CMD =
  'winget source add --name rex --arg https://pkgs.superlogical.com/rex/winget --type Microsoft.Rest --explicit';
export const REX_WIN_WINGET_INSTALL_CMD =
  'winget install Superlogical.RexServer --source rex --installer-type msi';
export const REX_WIN_WINGET_REMEDIATION_STEPS = Object.freeze([
  `Add the official Rex WinGet source (skip if already added): ${REX_WIN_WINGET_SOURCE_CMD}`,
  `Install native ARM64 Rex Server MSI: ${REX_WIN_WINGET_INSTALL_CMD}`,
]);
export const REX_WIN_WINGET_REMEDIATION =
  `1) ${REX_WIN_WINGET_SOURCE_CMD} (skip if already added)  2) ${REX_WIN_WINGET_INSTALL_CMD}`;

const PERL_REX_OUTPUT_RE = /\(R\)\?ex|\bRexify\b|\bRex::|No Rexfile|Can't locate Rex|Usage:\s*rex\s+\[options\]|unknown flag:\s*--version/i;
const REX_VERSION_LINE_RE = /^\s*rex\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/im;
const SUPERLOGICAL_MARKER_RE = /\bapi:\s*revision\b|\bsuperlogical\b/i;
const SUPERLOGICAL_EXTRA_META_RE = /\b(?:api|commit|protocol|server|build)\s*:/i;
const UNSAFE_TEMP_TARGET_RE = /^\/(?:private\/)?(?:var\/)?tmp(?:\/|$)/;
const TRUSTED_POSIX_SYSTEM_REX_DIRS = Object.freeze([
  '/usr/bin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/opt/local/bin',
  '/home/linuxbrew/.linuxbrew/bin',
  '/opt/Superlogical/Rex/bin',
  '/opt/superlogical/rex/bin',
]);

function joinWinPath(base, ...parts) {
  const s = String(base || '');
  return s.includes('\\') || /^[A-Za-z]:/.test(s) ? path.win32.join(s, ...parts) : path.join(s, ...parts);
}

function normalizeWinKey(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function isRunnableFile(filePath, platform, fsOps) {
  if (typeof filePath !== 'string' || !filePath.trim() || isUncPathEntry(filePath)) return false;
  try {
    if (!fsOps.existsSync(filePath)) return false;
    const st = fsOps.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32' && typeof st.mode === 'number' && (st.mode & 0o111) === 0) return false;
    return true;
  } catch {
    return false;
  }
}

function readHeadBytes(filePath, maxBytes, fsOps) {
  if (typeof fsOps.openSync === 'function' && typeof fsOps.readSync === 'function') {
    let fd = null;
    try {
      fd = fsOps.openSync(filePath, 'r');
      const buf = Buffer.alloc(maxBytes);
      const n = fsOps.readSync(fd, buf, 0, maxBytes, 0);
      return n > 0 ? buf.subarray(0, n) : null;
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try { fsOps.closeSync(fd); } catch { /* ignore close error on read-only fd */ }
      }
    }
  }
  try {
    const raw = fsOps.readFileSync(filePath);
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
    return buf.length > 0 ? buf.subarray(0, maxBytes) : null;
  } catch {
    return null;
  }
}

function sanitizeRexVersion(raw) {
  if (!raw) return null;
  const cleaned = String(raw)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .trim()
    .replace(/^v(?=\d)/i, '')
    .slice(0, 64);
  return cleaned && !/^0+(?:\.0+)*$/.test(cleaned) ? cleaned : null;
}

/**
 * Parse output from `rex version` and distinguish Superlogical Rex from unrelated Perl `(R)?ex`.
 *
 * @param {string} stdout
 * @param {string} [stderr]
 * @param {{ anchored?: boolean }} [opts]
 * @returns {{ isSuperlogicalRex: boolean, version: string | null }}
 */
export function parseRexVersionOutput(stdout, stderr = '', opts = {}) {
  const combined = `${stdout || ''}\n${stderr || ''}`.trim();
  if (!combined) return { isSuperlogicalRex: false, version: null };
  if (PERL_REX_OUTPUT_RE.test(combined)) return { isSuperlogicalRex: false, version: null };

  const verMatch = combined.match(REX_VERSION_LINE_RE);
  const version = verMatch ? sanitizeRexVersion(verMatch[1]) : null;
  const hasStrongMarker = SUPERLOGICAL_MARKER_RE.test(combined);
  const hasMetaWithVersion = Boolean(version && (opts.anchored || SUPERLOGICAL_EXTRA_META_RE.test(combined)));

  if (hasStrongMarker || hasMetaWithVersion) {
    return { isSuperlogicalRex: true, version };
  }
  return { isSuperlogicalRex: false, version: null };
}

function getSafeProbeCwd(platform) {
  if (platform === 'win32') return process.env.SystemRoot || os.tmpdir();
  return '/';
}

function isTargetInTempDir(normReal, fsOps) {
  if (UNSAFE_TEMP_TARGET_RE.test(normReal)) return true;
  const rawTmp = os.tmpdir();
  const candidates = [rawTmp];
  try {
    if (typeof fsOps.realpathSync === 'function') candidates.push(String(fsOps.realpathSync(rawTmp)));
  } catch { /* fallback to raw tmpdir */ }
  try {
    candidates.push(String(fs.realpathSync(rawTmp)));
  } catch { /* fallback to raw tmpdir */ }
  for (const tmp of candidates) {
    if (!tmp) continue;
    const normTmp = tmp.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normTmp && normTmp !== '/' && (normReal === normTmp || normReal.startsWith(`${normTmp}/`))) {
      return true;
    }
  }
  return false;
}

function findGitCheckoutRoot(startDir, fsOps) {
  let cur = path.posix.resolve(startDir.replace(/\\/g, '/')).replace(/\/+$/, '') || '/';
  while (cur && cur !== '/') {
    try {
      if (fsOps.existsSync(path.posix.join(cur, '.git'))) return cur;
    } catch { /* stop probing unreadable parent */ break; }
    const parent = path.posix.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

function isTargetInsideCheckout(realNorm, opts, fsOps) {
  const normPosix = (p) => path.posix.resolve(String(p || '').replace(/\\/g, '/')).replace(/\/+$/, '');
  const matchesRoot = (root) => Boolean(root && root !== '/' && (realNorm === root || realNorm.startsWith(`${root}/`)));
  if (Array.isArray(opts.excludedRoots)) {
    for (const root of opts.excludedRoots) {
      if (typeof root === 'string' && root && matchesRoot(normPosix(root))) return true;
    }
  }
  const hasExplicitCwd = typeof opts.cwd === 'string' && opts.cwd.length > 0;
  const rawCwd = hasExplicitCwd ? opts.cwd : !opts.fs || opts.fs === fs ? process.cwd() : null;
  if (!rawCwd) return false;
  let realCwd = rawCwd;
  if (typeof fsOps.realpathSync === 'function') {
    try { realCwd = String(fsOps.realpathSync(rawCwd)); } catch { /* fallback to raw cwd */ }
  }
  const cwdNorm = normPosix(realCwd);
  if (!cwdNorm || cwdNorm === '/') return false;
  const gitRoot = findGitCheckoutRoot(cwdNorm, fsOps);
  if (gitRoot && matchesRoot(gitRoot)) return true;
  const rawHome = typeof opts.home === 'string' && opts.home ? opts.home : os.homedir();
  let realHome = rawHome;
  if (typeof fsOps.realpathSync === 'function') {
    try { realHome = String(fsOps.realpathSync(rawHome)); } catch { /* fallback to raw home */ }
  }
  if (cwdNorm === normPosix(rawHome) || cwdNorm === normPosix(realHome)) return false;
  return matchesRoot(cwdNorm);
}

function buildSafeRexProbeEnv(platform, opts, fsOps) {
  const hasExplicitEnv = Boolean(opts.env && typeof opts.env === 'object');
  if (platform === 'win32') return hasExplicitEnv ? opts.env : undefined;
  const baseEnv = hasExplicitEnv ? opts.env : process.env;
  const rawPath = typeof baseEnv.PATH === 'string' ? baseEnv.PATH : '';
  const safePath = rawPath
    .split(':')
    .filter((d) => {
      const s = d.trim().replace(/\/+$/, '');
      if (!s || !s.startsWith('/') || s.split('/').includes('..')) return false;
      return !isTargetInsideCheckout(s, opts, fsOps) && !isTargetInTempDir(s, fsOps);
    })
    .join(':');
  return { ...baseEnv, PATH: safePath };
}

function prepareSuperlogicalRexProbe(binPath, opts = {}) {
  if (!binPath || typeof binPath !== 'string' || isUncPathEntry(binPath) || opts.signal?.aborted) {
    return { done: true, result: { isSuperlogicalRex: false, version: null } };
  }
  const platform = opts.platform || process.platform;
  const { fsOps, sandboxRoot } = resolveScopedRexFs(opts, platform);
  const hasInjectedFs = Boolean(opts.fs && opts.fs !== fs);
  let realPath = binPath;
  if (typeof fsOps.realpathSync === 'function') {
    try {
      realPath = String(fsOps.realpathSync(binPath));
    } catch {
      return { done: true, result: { isSuperlogicalRex: false, version: null } };
    }
  }
  const normReal = realPath.replace(/\\/g, '/');
  const winCanonicalTrusted = platform === 'win32' && isCanonicalWindowsRexPath(normReal, opts);
  const anchored = platform === 'win32' ? winCanonicalTrusted : Boolean(opts.anchored);

  // On Windows, require the canonical target itself to reside inside an approved Rex install root;
  // user-writable `%LOCALAPPDATA%` candidates are detect-only (version comes from PE metadata, never executed).
  if (platform === 'win32') {
    if (!winCanonicalTrusted) {
      return { done: true, result: { isSuperlogicalRex: false, version: null } };
    }
    if (!isSystemWindowsRexPath(normReal, opts)) {
      return { done: true, result: { isSuperlogicalRex: true, version: null } };
    }
  }

  // Never execute symlinks targeting temp directories (including os.tmpdir() / /private/var/folders)
  // or the active checkout root (even for anchored helpers).
  if (platform !== 'win32' && (isTargetInTempDir(normReal, fsOps) || isTargetInsideCheckout(normReal, opts, fsOps))) {
    return { done: true, result: { isSuperlogicalRex: false, version: null } };
  }
  // If a macOS bundle root was supplied, ensure the helper's canonical target stays inside that bundle (case-sensitive).
  if (platform === 'darwin' && typeof opts.bundleRoot === 'string' && opts.bundleRoot) {
    let realBundle = opts.bundleRoot;
    if (typeof fsOps.realpathSync === 'function') {
      try {
        realBundle = String(fsOps.realpathSync(opts.bundleRoot));
      } catch {
        return { done: true, result: { isSuperlogicalRex: false, version: null } };
      }
    }
    const bundlePrefix = `${realBundle.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
    if (!normReal.startsWith(bundlePrefix)) {
      return { done: true, result: { isSuperlogicalRex: false, version: null } };
    }
  }

  const headBuf = readHeadBytes(realPath, 512, fsOps);
  let trustedOwnership = anchored;
  if (platform !== 'win32') {
    const ev = classifyStaticPosixRexEvidence(realPath, normReal, headBuf, { platform, anchored, hasInjectedFs, fsOps, readHeadBytes });
    if (ev.decision === 'reject') {
      return { done: true, result: { isSuperlogicalRex: false, version: null } };
    }
    if (ev.decision === 'detect-only') {
      return { done: true, result: { isSuperlogicalRex: true, version: null } };
    }
    trustedOwnership = ev.trustedOwnership;
  }

  // Under noExec, or when a test supplies a virtual filesystem without a spawnSync runner that the probe actually calls,
  // never execute host binaries.
  const noExec = opts.noExec === true || Boolean(sandboxRoot) || (hasInjectedFs && typeof opts.spawnSync !== 'function');
  if (noExec) {
    if (trustedOwnership) {
      return { done: true, result: { isSuperlogicalRex: true, version: null } };
    }
    return { done: true, result: { isSuperlogicalRex: false, version: null } };
  }

  return { done: false, execPath: realPath, anchored: trustedOwnership, safeCwd: getSafeProbeCwd(platform), safeEnv: buildSafeRexProbeEnv(platform, opts, fsOps) };
}

function interpretRexProbeResult(res, anchored, signal) {
  if (signal?.aborted) return { isSuperlogicalRex: false, version: null };
  const stdout = String(res?.stdout || '');
  const stderr = String(res?.stderr || '');
  const ok = Boolean(res && !res.error && (res.status === 0 || res.code === 0));
  if (!ok) {
    const errOut = `${stdout}\n${stderr}`;
    if (anchored && !PERL_REX_OUTPUT_RE.test(errOut)) {
      return { isSuperlogicalRex: true, version: null };
    }
    return { isSuperlogicalRex: false, version: null };
  }
  const parsed = parseRexVersionOutput(stdout, stderr, { anchored });
  if (!parsed.isSuperlogicalRex && anchored && !PERL_REX_OUTPUT_RE.test(`${stdout}\n${stderr}`)) {
    return { isSuperlogicalRex: true, version: null };
  }
  return parsed;
}

/**
 * Verify whether a `rex` binary is Superlogical Rex (and extract its version via `rex version`,
 * never `rex --version`). Explicitly rejects Perl `(R)?ex` scripts and runs from a neutral CWD
 * outside the user's project so Perl Rex cannot load a project `Rexfile`.
 *
 * @feature subprocess
 * @boundary Runs `rex version` with shell: false from a neutral CWD to verify Superlogical Rex identity and read version without matching Perl (R)?ex.
 * @param {string} binPath
 * @param {Record<string, any>} [opts]
 * @returns {{ isSuperlogicalRex: boolean, version: string | null }}
 */
export function probeSuperlogicalRexBinary(binPath, opts = {}) {
  const prep = prepareSuperlogicalRexProbe(binPath, opts);
  if (prep.done) return prep.result;
  const runSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;
  try {
    const res = runSync(prep.execPath, ['version'], {
      cwd: prep.safeCwd,
      ...(prep.safeEnv ? { env: prep.safeEnv } : {}),
      encoding: 'utf8',
      timeout: 1500,
      killSignal: 'SIGKILL',
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return interpretRexProbeResult(res, prep.anchored, opts.signal);
  } catch {
    return prep.anchored ? { isSuperlogicalRex: true, version: null } : { isSuperlogicalRex: false, version: null };
  }
}

/**
 * Abort-aware asynchronous variant of `probeSuperlogicalRexBinary` for async desktop scans.
 *
 * @param {string} binPath
 * @param {Record<string, any>} [opts]
 * @returns {Promise<{ isSuperlogicalRex: boolean, version: string | null }>}
 */
export async function probeSuperlogicalRexBinaryAsync(binPath, opts = {}) {
  const prep = prepareSuperlogicalRexProbe(binPath, opts);
  if (prep.done) return prep.result;
  if (typeof opts.spawnSync === 'function') {
    return probeSuperlogicalRexBinary(binPath, opts);
  }
  try {
    const res = await captureSubprocess(prep.execPath, ['version'], {
      cwd: prep.safeCwd,
      ...(prep.safeEnv ? { env: prep.safeEnv } : {}),
      timeoutMs: 1500,
      maxStdoutBytes: 16384,
      maxStderrBytes: 16384,
      signal: opts.signal,
    });
    return interpretRexProbeResult(res, prep.anchored, opts.signal);
  } catch {
    return prep.anchored ? { isSuperlogicalRex: true, version: null } : { isSuperlogicalRex: false, version: null };
  }
}

/**
 * Windows GUI client candidate paths (`rexapp.exe`, never server `rex.exe`).
 *
 * @param {{ programFiles?: string, localAppData?: string, home?: string }} [opts]
 * @returns {string[]}
 */
export function resolveRexWindowsClientPaths(opts = {}) {
  const home = opts.home || os.homedir();
  const programFiles = opts.programFiles || process.env.ProgramFiles || 'C:\\Program Files';
  const localAppData = opts.localAppData || process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return [
    joinWinPath(programFiles, 'Superlogical', 'Rex', 'rexapp.exe'),
    joinWinPath(localAppData, 'Superlogical', 'Rex', 'rexapp.exe'),
    joinWinPath(localAppData, 'Programs', 'Superlogical', 'Rex', 'rexapp.exe'),
    joinWinPath(localAppData, 'Programs', 'Rex', 'rexapp.exe'),
  ].filter((p) => !isUncPathEntry(p));
}

/**
 * Discover user-scope and machine-scope WinGet package installs of `Superlogical.RexServer`
 * (stable, Preview, Snapshot).
 *
 * @param {{ programFiles?: string, localAppData?: string, home?: string, fs?: any }} [opts]
 * @returns {string[]}
 */
export function resolveRexWindowsWingetServerPaths(opts = {}) {
  const fsOps = opts.fs || fs;
  const home = opts.home || os.homedir();
  const programFiles = opts.programFiles || process.env.ProgramFiles || 'C:\\Program Files';
  const localAppData = opts.localAppData || process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const pkgRoots = [
    joinWinPath(programFiles, 'WinGet', 'Packages'),
    joinWinPath(localAppData, 'Microsoft', 'WinGet', 'Packages'),
  ];
  const rank = (n) => {
    const low = n.toLowerCase();
    if (low.startsWith('superlogical.rexserver_')) return 0;
    if (low.startsWith('superlogical.rexserver.preview_')) return 1;
    return 2;
  };
  const out = [];
  for (const pkgRoot of pkgRoots) {
    if (isUncPathEntry(pkgRoot)) continue;
    try {
      if (!fsOps.existsSync(pkgRoot) || typeof fsOps.readdirSync !== 'function') continue;
      const entries = fsOps.readdirSync(pkgRoot);
      const matching = [];
      for (const raw of Array.isArray(entries) ? entries : []) {
        const name = typeof raw === 'string' ? raw : raw?.name;
        if (typeof name !== 'string' || name.includes('..') || name.includes('/') || name.includes('\\')) continue;
        if (!WINGET_REX_SERVER_DIR_RE.test(name)) continue;
        matching.push(name);
      }
      matching.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
      for (const dirName of matching) {
        out.push(joinWinPath(pkgRoot, dirName, 'rex.exe'));
        out.push(joinWinPath(pkgRoot, dirName, 'bin', 'rex.exe'));
      }
    } catch { /* ignore unreadable WinGet package root */ }
  }
  return out;
}

/**
 * Candidate Windows unified `rex.exe` server/CLI paths in official preference order.
 *
 * @param {{ programFiles?: string, localAppData?: string, home?: string, fs?: any }} [opts]
 * @returns {Array<{ path: string, kind: 'standalone-msi' | 'winget-zip' | 'bundled' }>}
 */
export function resolveRexWindowsServerCandidates(opts = {}) {
  const home = opts.home || os.homedir();
  const programFiles = opts.programFiles || process.env.ProgramFiles || 'C:\\Program Files';
  const localAppData = opts.localAppData || process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const candidates = [
    { path: joinWinPath(programFiles, 'Rex Server', 'rex.exe'), kind: /** @type {'standalone-msi'} */ ('standalone-msi') },
    ...resolveRexWindowsWingetServerPaths(opts).map((p) => ({
      path: p,
      kind: /** @type {'winget-zip'} */ ('winget-zip'),
    })),
    { path: joinWinPath(localAppData, 'Superlogical', 'Rex', 'bin', 'rex.exe'), kind: /** @type {'bundled'} */ ('bundled') },
    { path: joinWinPath(programFiles, 'Superlogical', 'Rex', 'bin', 'rex.exe'), kind: /** @type {'bundled'} */ ('bundled') },
    { path: joinWinPath(programFiles, 'Superlogical', 'Rex', 'rex.exe'), kind: /** @type {'bundled'} */ ('bundled') },
    { path: joinWinPath(localAppData, 'Superlogical', 'Rex', 'rex.exe'), kind: /** @type {'bundled'} */ ('bundled') },
    { path: joinWinPath(localAppData, 'Programs', 'Superlogical', 'Rex', 'bin', 'rex.exe'), kind: /** @type {'bundled'} */ ('bundled') },
    { path: joinWinPath(localAppData, 'Programs', 'Superlogical', 'Rex', 'rex.exe'), kind: /** @type {'bundled'} */ ('bundled') },
    { path: joinWinPath(localAppData, 'Programs', 'Rex', 'rex.exe'), kind: /** @type {'bundled'} */ ('bundled') },
  ];
  const seen = new Set();
  return candidates.filter((c) => {
    if (isUncPathEntry(c.path)) return false;
    const k = normalizeWinKey(c.path);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function findWinPathMatch(filePath, pathEnv, fsOps = fs) {
  if (typeof pathEnv !== 'string' || !pathEnv.trim()) return { index: -1, dir: null };
  const dirKey = normalizeWinKey(path.win32.dirname(filePath.replace(/\//g, '\\')));
  let canonicalTarget = normalizeWinKey(filePath);
  if (typeof fsOps.realpathSync === 'function') {
    try { canonicalTarget = normalizeWinKey(String(fsOps.realpathSync(filePath))); } catch { /* use raw path */ }
  }
  const baseName = path.win32.basename(filePath.replace(/\//g, '\\'));
  const dirs = pathEnv
    .split(';')
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter((d) => d && !isUncPathEntry(d) && (d.includes('\\') || /^[A-Za-z]:/.test(d)));
  for (let i = 0; i < dirs.length; i++) {
    if (normalizeWinKey(dirs[i]) === dirKey) return { index: i, dir: dirs[i] };
    // Resolve WinGet\Links (or symlinked) shims pointing to the same canonical target.
    const shimCandidate = joinWinPath(dirs[i], baseName);
    try {
      if (fsOps.existsSync(shimCandidate) && typeof fsOps.realpathSync === 'function') {
        if (normalizeWinKey(String(fsOps.realpathSync(shimCandidate))) === canonicalTarget) return { index: i, dir: dirs[i] };
      }
    } catch { /* ignore unreadable link candidate */ }
  }
  return { index: -1, dir: null };
}

/**
 * Build actionable arch remediation note for a mismatched Rex server/CLI companion.
 *
 * @param {any} archEval
 * @param {{ platform: string, binaryName: string, activePath?: string | null, activePathDir?: string | null, shadowedNativePath?: string | null, shadowedNativePathDir?: string | null, nativeOnPath?: boolean }} info
 * @returns {{ archNote: string | null, remediation: string | null, remediationSteps: readonly string[] | null, docsUrl: string | null }}
 */
export function buildRexCompanionArchGuidance(archEval, info) {
  if (!archEval?.mismatch || archEval.status === 'incompatible') {
    return { archNote: null, remediation: null, remediationSteps: null, docsUrl: null };
  }
  if (info.platform === 'win32' && archEval.hostArch === 'arm64') {
    if (info.shadowedNativePath) {
      const nativeDir = info.shadowedNativePathDir || path.win32.dirname(info.shadowedNativePath.replace(/\//g, '\\'));
      const activeDir =
        info.activePathDir ||
        (info.activePath ? path.win32.dirname(info.activePath.replace(/\//g, '\\')) : 'the emulated x64 Rex directory');
      const verb = info.nativeOnPath === false ? 'Add' : 'Move';
      const remediation = `${verb} "${nativeDir}" ahead of "${activeDir}" on PATH (or remove the emulated copy in "${activeDir}").`;
      const relation = info.nativeOnPath === false
        ? `is active on PATH while native ARM64 Rex Server (${info.shadowedNativePath}) is not on PATH`
        : `shadows native ARM64 Rex Server (${info.shadowedNativePath}) on PATH`;
      return {
        archNote: `Emulated ${archEval.arch} ${info.binaryName} (${info.activePath || activeDir}) ${relation}. ${remediation} Docs: ${REX_DOCS_URL}`,
        remediation,
        remediationSteps: [remediation],
        docsUrl: REX_DOCS_URL,
      };
    }
    return {
      archNote: `Rex server/CLI (${info.binaryName}) is running under ${archEval.arch} emulation on ARM64. Install native ARM64 Rex Server MSI: ${REX_WIN_WINGET_REMEDIATION} (docs: ${REX_DOCS_URL})`,
      remediation: REX_WIN_WINGET_REMEDIATION,
      remediationSteps: REX_WIN_WINGET_REMEDIATION_STEPS,
      docsUrl: REX_DOCS_URL,
    };
  }
  return { archNote: null, remediation: null, remediationSteps: null, docsUrl: null };
}

function collectPosixRexCandidates(platform, entry, home, opts) {
  const posixCandidates = [];
  const seenPosix = new Set();
  const homePosix = String(home || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const guiInstallPath =
    entry?.installed === true && typeof entry?.installPath === 'string' && entry.installPath.trim()
      ? entry.installPath.replace(/\\/g, '/').replace(/\/+$/, '')
      : null;
  const addPosix = (p, anchored = false) => {
    if (!p || typeof p !== 'string' || seenPosix.has(p)) return;
    if (guiInstallPath && p.replace(/\\/g, '/').replace(/\/+$/, '') === guiInstallPath) return;
    seenPosix.add(p);
    posixCandidates.push({ path: p, anchored });
  };
  const verifiedMacAppPath =
    platform === 'darwin' &&
    entry?.installed === true &&
    typeof entry?.installPath === 'string' &&
    /\.app$/i.test(entry.installPath)
      ? entry.installPath.replace(/\\/g, '/').replace(/\/+$/, '')
      : null;

  // Prefer trusted PATH directories in PATH order first so the active `rex` command wins.
  if (typeof opts.pathEnv === 'string' && opts.pathEnv.trim()) {
    const trustedDirs = new Set([...TRUSTED_POSIX_SYSTEM_REX_DIRS, `${homePosix}/.local/bin`]);
    const rawAbsDirs = opts.pathEnv
      .split(':')
      .map((d) => d.trim().replace(/\/+$/, ''))
      .filter((d) => d.startsWith('/') && !d.split('/').includes('..'));
    for (const dir of getPosixCommandPathDirs(rawAbsDirs.join(':'), { isWsl: opts.isWsl })) {
      const normDir = dir.replace(/\/+$/, '');
      if (!trustedDirs.has(normDir)) continue;
      addPosix(path.posix.join(normDir, 'rex'), false);
    }
  }

  // Fallback to verified macOS bundle helper and standard installation locations.
  const homeLocalRex = home ? path.posix.join(homePosix || '/', '.local', 'bin', 'rex') : null;
  if (platform === 'darwin') {
    if (verifiedMacAppPath) {
      addPosix(path.posix.join(verifiedMacAppPath, 'Contents', 'Helpers', 'rex'), true);
    }
    addPosix('/opt/homebrew/bin/rex', false);
    addPosix('/usr/local/bin/rex', false);
    if (homeLocalRex) addPosix(homeLocalRex, false);
  } else {
    addPosix('/usr/bin/rex', false);
    addPosix('/usr/local/bin/rex', false);
    if (homeLocalRex) addPosix(homeLocalRex, false);
    addPosix('/opt/Superlogical/Rex/bin/rex', false);
    addPosix('/opt/superlogical/rex/bin/rex', false);
  }
  return { posixCandidates, verifiedMacAppPath };
}

function buildCompanionRecord(companion, found, version, archEval, extra = {}) {
  const base = {
    id: companion.id,
    name: extra.name || companion.name || companion.id,
    installed: Boolean(found),
    path: found || null,
    version: version || null,
    arch: archEval.arch,
    hostArch: archEval.hostArch,
    archStatus: archEval.status,
    archMismatch: archEval.mismatch,
    archLabel: archEval.label,
  };
  if (extra.archNote) base.archNote = extra.archNote;
  if (extra.remediation) base.remediation = extra.remediation;
  if (Array.isArray(extra.remediationSteps) && extra.remediationSteps.length > 0) {
    base.remediationSteps = [...extra.remediationSteps];
  }
  if (extra.docsUrl) base.docsUrl = extra.docsUrl;
  if (extra.shadowedNativePath) base.shadowedNativePath = extra.shadowedNativePath;
  return base;
}

/**
 * Detect Superlogical Rex's server/CLI companion across Windows, macOS, Linux, and WSL.
 * Checks unified `rex` / `rex.exe` first (with Perl `(R)?ex` disambiguation on POSIX and
 * PATH-shadowing detection on Windows), then falls back to legacy `rex-server` / `rex-server.exe`.
 *
 * @param {any} companion
 * @param {any} entry
 * @param {Record<string, any>} [opts]
 */
export function detectSuperlogicalRexCompanion(companion, entry, opts = {}) {
  const platform = opts.platform || process.platform;
  const { fsOps, sandboxRoot } = resolveScopedRexFs(opts, platform);
  const home = typeof opts.home === 'string' && opts.home ? opts.home : os.homedir();
  const hostArch = opts.hostArch || getHostArch();
  const readArchFn = platform === 'win32'
    ? (typeof opts.readPeArch === 'function' ? opts.readPeArch : readPeArch)
    : platform === 'darwin'
      ? (typeof opts.readMachOArch === 'function' ? opts.readMachOArch : readMachOArch)
      : (typeof opts.readElfArch === 'function' ? opts.readElfArch : readElfArch);
  const archOpts = { platform, ...(typeof opts.linuxX64EmulationSupported === 'boolean' ? { linuxX64EmulationSupported: opts.linuxX64EmulationSupported } : {}) };

  if (platform === 'win32') {
    const candidates = resolveRexWindowsServerCandidates({ programFiles: opts.programFiles, localAppData: opts.localAppData, home, fs: fsOps });
    const present = [];
    for (const cand of candidates) {
      if (opts.signal?.aborted || !isRunnableFile(cand.path, 'win32', fsOps)) continue;
      let realCand = cand.path;
      if (typeof fsOps.realpathSync === 'function') {
        try { realCand = String(fsOps.realpathSync(cand.path)); } catch { continue; }
      }
      if (!isCanonicalWindowsRexPath(realCand.replace(/\\/g, '/'), opts)) continue;
      let rawArch = null;
      try { rawArch = readArchFn(cand.path) || null; } catch { /* arch header read is best-effort */ }
      present.push({ ...cand, archEval: evaluateArchMatch(rawArch, hostArch, archOpts) });
    }

    if (present.length > 0) {
      const pathEnv = opts.pathEnv !== undefined ? opts.pathEnv : '';
      let chosen = present[0];
      let chosenPathDir = null;
      let shadowedNativePath = null;
      let shadowedNativePathDir = null;
      let nativeOnPath = true;
      if (present.length > 1 && typeof pathEnv === 'string' && pathEnv.trim()) {
        const withRank = present.map((item, idx) => {
          const match = findWinPathMatch(item.path, pathEnv, fsOps);
          return { item, idx, pathIdx: match.index, pathDir: match.dir };
        });
        const ranked = withRank
          .filter((r) => r.pathIdx >= 0)
          .sort((a, b) => a.pathIdx - b.pathIdx || a.idx - b.idx);
        const envPathExt = opts.env && typeof opts.env === 'object'
          ? Object.entries(opts.env).find(([k, v]) => k.toUpperCase() === 'PATHEXT' && v !== undefined)?.[1]
          : undefined;
        const effectivePathExt = opts.pathExt ?? envPathExt ?? (!opts.fs || opts.fs === fs ? process.env.PATHEXT : undefined);
        if (ranked.length > 0 && !hasEarlierWinRexWrapper(pathEnv, effectivePathExt, ranked[0].pathIdx, fsOps)) {
          chosen = ranked[0].item;
          chosenPathDir = ranked[0].pathDir;
          const chosenRank = ranked[0].pathIdx;
          if (chosen.archEval.mismatch) {
            const nativeEntry =
              withRank.find((r) => r.item !== chosen && r.item.archEval.status === 'native' && r.pathIdx > chosenRank) ||
              withRank.find((r) => r.item !== chosen && r.item.archEval.status === 'native');
            if (nativeEntry) {
              shadowedNativePath = nativeEntry.item.path;
              shadowedNativePathDir = nativeEntry.pathDir;
              nativeOnPath = nativeEntry.pathIdx >= 0;
            }
          }
        }
      }
      const guidance = buildRexCompanionArchGuidance(chosen.archEval, {
        platform: 'win32',
        binaryName: 'rex.exe',
        activePath: chosen.path,
        activePathDir: chosenPathDir,
        shadowedNativePath,
        shadowedNativePathDir,
        nativeOnPath,
      });
      return buildCompanionRecord(companion, chosen.path, null, chosen.archEval, {
        name: 'rex.exe',
        ...guidance,
        shadowedNativePath,
      });
    }
  } else {
    // 2. POSIX (Linux / WSL / macOS) unified `rex` detection with strict Superlogical Rex verification
    const { posixCandidates, verifiedMacAppPath } = collectPosixRexCandidates(platform, entry, home, opts);

    for (const cand of posixCandidates) {
      if (opts.signal?.aborted) break;
      if (!isRunnableFile(cand.path, platform, fsOps)) continue;
      const probe = probeSuperlogicalRexBinary(cand.path, {
        fs: fsOps,
        platform,
        home,
        cwd: opts.cwd,
        env: opts.env,
        excludedRoots: opts.excludedRoots,
        bundleRoot: cand.anchored ? verifiedMacAppPath : null,
        spawnSync: opts.spawnSync,
        noExec: opts.noExec || Boolean(sandboxRoot),
        sandboxRoot,
        signal: opts.signal,
        anchored: cand.anchored,
      });
      if (!probe.isSuperlogicalRex) continue;
      let rawArch = null;
      try { rawArch = readArchFn(cand.path) || null; } catch { /* arch header read is best-effort */ }
      const archEval = evaluateArchMatch(rawArch, hostArch, archOpts);
      return buildCompanionRecord(companion, cand.path, probe.version, archEval, { name: 'rex' });
    }
  }

  return detectLegacyRexServerCompanion(companion, entry, { ...opts, hasInjectedFs: Boolean(opts.fs && opts.fs !== fs), platform, fs: fsOps, home, hostArch, readArchFn, archOpts });
}

function detectLegacyRexServerCompanion(companion, entry, ctx) {
  const { platform, fs: fsOps, home, hostArch, readArchFn, archOpts, signal } = ctx;
  // Legacy `rex-server` / `rex-server.exe` fallback (never executed; #273 backward compatibility)
  const legacyCandidates = [];
  const bundleRoot =
    platform === 'darwin' && entry?.installed === true && typeof entry?.installPath === 'string' && /\.app$/i.test(entry.installPath)
      ? entry.installPath.replace(/\\/g, '/').replace(/\/+$/, '')
      : null;
  if (platform === 'win32') {
    for (const p of Array.isArray(companion?.winPaths) ? companion.winPaths : []) {
      if (typeof p === 'string' && p && !isUncPathEntry(p)) legacyCandidates.push({ path: p, isBundleHelper: false });
    }
  } else {
    if (bundleRoot) {
      legacyCandidates.push({ path: path.posix.join(bundleRoot, 'Contents', 'Helpers', 'rex-server'), isBundleHelper: true });
    }
    for (const rel of Array.isArray(companion?.homeRelPaths) ? companion.homeRelPaths : []) {
      if (typeof rel === 'string' && rel) legacyCandidates.push({ path: path.join(home, rel), isBundleHelper: false });
    }
    for (const p of Array.isArray(companion?.posixPaths) ? companion.posixPaths : []) {
      if (typeof p === 'string' && p) legacyCandidates.push({ path: p, isBundleHelper: false });
    }
  }

  let legacyFound = null;
  for (const cand of legacyCandidates) {
    if (signal?.aborted) break;
    if (!isRunnableFile(cand.path, platform, fsOps)) continue;
    if (!verifyLegacyRexCandidate(cand.path, {
      ...ctx, fsOps, readHeadBytes, isBundleHelper: cand.isBundleHelper, bundleRoot,
      isTargetInsideCheckout: (normReal) => isTargetInsideCheckout(normReal, ctx, fsOps),
    })) continue;
    legacyFound = cand.path;
    break;
  }
  let rawArch = null;
  if (legacyFound) {
    try { rawArch = readArchFn(legacyFound) || null; } catch { /* arch header read is best-effort */ }
  }
  const archEval = evaluateArchMatch(rawArch, hostArch, archOpts);
  const guidance = legacyFound
    ? buildRexCompanionArchGuidance(archEval, {
        platform,
        binaryName: platform === 'win32' ? 'rex-server.exe' : 'rex-server',
      })
    : { archNote: null, remediation: null, remediationSteps: null, docsUrl: null };
  return buildCompanionRecord(companion, legacyFound, null, archEval, guidance);
}

/**
 * Abort-aware asynchronous companion detector for Superlogical Rex used by async desktop scans.
 * On POSIX, probes candidate `rex` binaries asynchronously so `opts.signal` cancels promptly.
 *
 * @param {any} companion
 * @param {any} entry
 * @param {Record<string, any>} [opts]
 */
export async function detectSuperlogicalRexCompanionAsync(companion, entry, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform === 'win32' || typeof opts.spawnSync === 'function') {
    return detectSuperlogicalRexCompanion(companion, entry, opts);
  }
  const { fsOps, sandboxRoot } = resolveScopedRexFs(opts, platform);
  const home = typeof opts.home === 'string' && opts.home ? opts.home : os.homedir();
  const hostArch = opts.hostArch || getHostArch();
  const readArchFn = platform === 'darwin'
    ? (typeof opts.readMachOArch === 'function' ? opts.readMachOArch : readMachOArch)
    : (typeof opts.readElfArch === 'function' ? opts.readElfArch : readElfArch);
  const archOpts = { platform, ...(typeof opts.linuxX64EmulationSupported === 'boolean' ? { linuxX64EmulationSupported: opts.linuxX64EmulationSupported } : {}) };

  const { posixCandidates, verifiedMacAppPath } = collectPosixRexCandidates(platform, entry, home, opts);

  for (const cand of posixCandidates) {
    if (opts.signal?.aborted) break;
    if (!isRunnableFile(cand.path, platform, fsOps)) continue;
    const probe = await probeSuperlogicalRexBinaryAsync(cand.path, {
      fs: fsOps,
      platform,
      home,
      cwd: opts.cwd,
      env: opts.env,
      excludedRoots: opts.excludedRoots,
      bundleRoot: cand.anchored ? verifiedMacAppPath : null,
      noExec: opts.noExec || Boolean(sandboxRoot),
      sandboxRoot,
      signal: opts.signal,
      anchored: cand.anchored,
    });
    if (opts.signal?.aborted) break;
    if (!probe.isSuperlogicalRex) continue;
    let rawArch = null;
    try { rawArch = readArchFn(cand.path) || null; } catch { /* arch header read is best-effort */ }
    const archEval = evaluateArchMatch(rawArch, hostArch, archOpts);
    return buildCompanionRecord(companion, cand.path, probe.version, archEval, { name: 'rex' });
  }
  // Fall back strictly to legacy `rex-server` (never re-checks rejected unified `rex` via noExec).
  return detectLegacyRexServerCompanion(companion, entry, { ...opts, hasInjectedFs: Boolean(opts.fs && opts.fs !== fs), platform, fs: fsOps, home, hostArch, readArchFn, archOpts });
}

/**
 * Probe version for a Windows unified `rex.exe` companion when PE VersionInfo is absent.
 * Never runs legacy `rex-server.exe`. Always invokes `rex.exe version` (never `--version`).
 *
 * @param {any} comp
 * @param {Record<string, any>} [opts]
 * @returns {Promise<string | null>}
 */
export async function probeWindowsRexCompanionVersionAsync(comp, opts = {}) {
  if (!comp?.installed || !comp.path || opts.noExec === true || opts.signal?.aborted) return null;
  const base = path.win32.basename(String(comp.path).replace(/\//g, '\\')).toLowerCase();
  if (base !== 'rex.exe') return null;
  if (typeof opts.spawnSync !== 'function' && typeof opts.execCapture === 'function') return null;
  const probe = await probeSuperlogicalRexBinaryAsync(comp.path, {
    fs: opts.fs,
    platform: 'win32',
    programFiles: opts.programFiles,
    localAppData: opts.localAppData,
    env: opts.env,
    sandboxRoot: opts.sandboxRoot,
    excludedRoots: opts.excludedRoots,
    spawnSync: opts.spawnSync,
    noExec: opts.noExec,
    signal: opts.signal,
    anchored: true,
  });
  return probe.version;
}

/**
 * Synchronous version probe helper for Windows unified `rex.exe` companion.
 *
 * @param {any} comp
 * @param {Record<string, any>} [opts]
 * @returns {string | null}
 */
export function probeWindowsRexCompanionVersion(comp, opts = {}) {
  if (!comp?.installed || !comp.path || opts.noExec === true || opts.signal?.aborted) return null;
  const base = path.win32.basename(String(comp.path).replace(/\//g, '\\')).toLowerCase();
  if (base !== 'rex.exe') return null;
  if (typeof opts.spawnSync !== 'function' && typeof opts.execCapture === 'function') return null;
  const probe = probeSuperlogicalRexBinary(comp.path, {
    fs: opts.fs,
    platform: 'win32',
    programFiles: opts.programFiles,
    localAppData: opts.localAppData,
    env: opts.env,
    sandboxRoot: opts.sandboxRoot,
    excludedRoots: opts.excludedRoots,
    spawnSync: opts.spawnSync,
    noExec: opts.noExec,
    signal: opts.signal,
    anchored: true,
  });
  return probe.version;
}

/**
 * Return installed companion binaries of a desktop app that have an architecture mismatch.
 *
 * @param {any} app
 * @returns {any[]}
 */
export function getMismatchedDesktopCompanions(app) {
  if (!app || !Array.isArray(app.companions)) return [];
  return app.companions.filter((comp) => comp && comp.installed && comp.archMismatch);
}

/**
 * Collect arch mismatch summary entries across installed desktop apps AND their companions
 * (even when the GUI client itself is native ARM64).
 *
 * @param {{ installed?: any[] } | null | undefined} desktopInfo
 * @returns {Array<{ app: any, companion: any | null, label: string, arch: string | null, hostArch: string | null, archStatus: string | null, path: string | null, archNote: string | null, remediation: string | null, docsUrl: string | null }>}
 */
export function collectDesktopArchWarnings(desktopInfo) {
  const out = [];
  for (const app of desktopInfo?.installed || []) {
    if (!app) continue;
    if (app.archMismatch) {
      out.push({
        app,
        companion: null,
        label: app.name || app.id,
        arch: app.arch || null,
        hostArch: app.hostArch || null,
        archStatus: app.archStatus || null,
        path: app.installPath || null,
        archNote: app.archNote || app.arm64Note || null,
        remediation: app.headless ? app.companions?.find((c) => c?.installed && c?.remediation)?.remediation || null : null,
        docsUrl: app.docsUrl || app.companions?.find((c) => c?.installed && c?.docsUrl)?.docsUrl || null,
      });
    }
    if (!app.headless) {
      for (const comp of getMismatchedDesktopCompanions(app)) {
        out.push({
          app,
          companion: comp,
          label: `${app.name || app.id} (${comp.name || comp.id})`,
          arch: comp.arch || null,
          hostArch: comp.hostArch || null,
          archStatus: comp.archStatus || null,
          path: comp.path || null,
          archNote: comp.archNote || null,
          remediation: comp.remediation || null,
          docsUrl: comp.docsUrl || app.docsUrl || null,
        });
      }
    }
  }
  return out;
}

/**
 * Print desktop app + companion architecture mismatch warnings (with actionable remediation)
 * for `hm status` and `hm desktop`.
 */
export function printDesktopArchWarnings(desktopInfo, cols, { c, cleanSingleLine, wrapSegments, wrapIndentedText }, withDetails = false) {
  if (withDetails) {
    for (const app of desktopInfo?.installed || []) {
      if (!app || app.headless || !Array.isArray(app.companions)) continue;
      for (const comp of app.companions) {
        if (!comp?.installed) continue;
        const archText = comp.arch ? (comp.archMismatch ? c.yellow(comp.archLabel || comp.arch) : c.green(comp.arch)) : c.gray('—');
        const verText = comp.version ? cleanSingleLine(comp.version) : 'installed';
        const pathText = comp.path ? ` · ${c.gray(cleanSingleLine(comp.path))}` : '';
        for (const line of wrapIndentedText(
          `${cleanSingleLine(app.name || app.id)} → ${cleanSingleLine(comp.name || comp.id)} ${verText} (${archText})${pathText}`,
          cols,
          { indent: 2, continuationIndent: 4, prefix: `${c.bold('Companion:')} ` }
        )) {
          console.log(line);
        }
      }
    }
  }
  const warnings = collectDesktopArchWarnings(desktopInfo);
  if (warnings.length === 0) return;
  const badges = warnings.map((w) => {
    const style = w.archStatus === 'incompatible' ? c.red : c.yellow;
    return style(`${cleanSingleLine(w.label)}: ${cleanSingleLine(w.arch || '?')} on ${cleanSingleLine(w.hostArch || '?')}`);
  });
  if (!withDetails) badges.push(c.gray('(`hm doctor` or `hm desktop` for fix)'));
  for (const line of wrapSegments(badges, cols, {
    indent: 2,
    continuationIndent: 4,
    sep: ', ',
    prefix: `${c.bold('App arch mismatch:')} `,
  })) {
    console.log(line);
  }
  for (const w of warnings) {
    const note = w.archNote || (w.remediation ? `${w.remediation}${w.docsUrl ? ` (docs: ${w.docsUrl})` : ''}` : null);
    if (!note) continue;
    for (const line of wrapIndentedText(cleanSingleLine(note), cols, {
      indent: 4,
      continuationIndent: 6,
      prefix: `${c.cyan(withDetails ? 'Note:' : 'Fix:')} `,
    })) {
      console.log(line);
    }
  }
}
