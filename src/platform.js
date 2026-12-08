import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

export const IS_WIN = process.platform === 'win32';
export const IS_LINUX = process.platform === 'linux';
export const IS_MAC = process.platform === 'darwin';

function detectWslEnv() {
  if (!IS_LINUX) return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try {
    if (fs.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop')) return true;
    const rel = fs.readFileSync('/proc/version', 'utf8');
    return /microsoft|wsl/i.test(rel);
  } catch {
    return false;
  }
}

export const IS_WSL = detectWslEnv();
export const WSL_DISTRO = IS_WSL ? (process.env.WSL_DISTRO_NAME || 'WSL') : null;

/**
 * Config directory: %LOCALAPPDATA%\harness-manager on Windows, XDG_CONFIG_HOME on Linux/macOS.
 */
export function getConfigDir() {
  if (IS_WIN) {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'harness-manager');
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'harness-manager');
}

/**
 * Cache directory: %LOCALAPPDATA%\harness-manager on Windows, XDG_CACHE_HOME on Linux/macOS.
 */
export function getCacheDir() {
  if (IS_WIN) {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'harness-manager');
  }
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'harness-manager');
}

export function getPlatformLabel() {
  if (IS_WIN) return 'Windows';
  if (IS_WSL) return `WSL (${WSL_DISTRO})`;
  if (IS_LINUX) return 'Linux';
  if (IS_MAC) return 'macOS';
  return process.platform;
}

/**
 * Normalize a filesystem directory path for deduplication (case-insensitive on Windows, case-sensitive on Linux).
 */
export function normalizeFsPath(p) {
  if (!p) return '';
  const cleaned = String(p).replace(/^"|"$/g, '').trim();
  if (!cleaned) return '';
  let resolved;
  try {
    resolved = path.resolve(cleaned);
  } catch {
    resolved = cleaned;
  }
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved;
  return IS_WIN ? trimmed.toLowerCase() : trimmed;
}

const WIN_SYSTEM_ROOT_RE = /^C:[\\/]Windows$/i;
const NT_SYSTEM_ROOT_PATH = '\\\\?\\GLOBALROOT\\SystemRoot';
const TRUSTED_WIN_DRIVES = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const AUTHORITATIVE_WIN_ROOT_RE = /^([A-Za-z]):[\\/]([^\\/:*?"<>|]+)$/;
const SAFE_WIN_ROOT_DIR_RE = /^[A-Za-z0-9._ -]{1,64}$/;

/**
 * Resolve the authoritative Windows SystemRoot directly from the NT kernel `\SystemRoot`
 * object-manager symlink (`\\?\GLOBALROOT\SystemRoot`), independent of mutable env vars.
 * Returns a canonical `<Drive>:\<Dir>` path (e.g. `C:\Windows` or `D:\Windows`), or `null`.
 */
export function resolveAuthoritativeWindowsSystemRoot(opts = {}) {
  const fsOps = opts.fs || fs;
  const canQuery = opts.fs !== undefined || IS_WIN;
  if (!canQuery) return null;
  const realpathFn =
    typeof fsOps.realpathSync?.native === 'function'
      ? fsOps.realpathSync.native
      : typeof fsOps.realpathSync === 'function'
        ? fsOps.realpathSync
        : null;
  if (!realpathFn) return null;

  try {
    const raw = String(realpathFn(NT_SYSTEM_ROOT_PATH) || '').trim();
    if (!raw) return null;
    const stripped = raw.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '');
    const m = stripped.match(AUTHORITATIVE_WIN_ROOT_RE);
    if (!m) return null;
    const driveIdx = TRUSTED_WIN_DRIVES.indexOf(m[1].toUpperCase());
    if (driveIdx === -1) return null;
    const dir = m[2];
    if (!dir || dir === '.' || dir === '..' || dir.includes('..') || !SAFE_WIN_ROOT_DIR_RE.test(dir)) {
      return null;
    }
    return `${TRUSTED_WIN_DRIVES[driveIdx]}:\\${dir}`;
  } catch {
    return null;
  }
}

export function resolveWindowsClipExe(opts = {}) {
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const rawSystemRoot = String(env.SystemRoot || env.SYSTEMROOT || '').trim();
  const rawWinDir = String(env.windir || env.WINDIR || '').trim();
  const hasFile = (p) => {
    try {
      return fsOps.statSync(p).isFile();
    } catch {
      return false;
    }
  };

  // Prefer authoritative NT kernel \SystemRoot (works on non-C: installs like D:\Windows and
  // ignores spoofed SYSTEMROOT/WINDIR env vars). Never fall back to C: when kernel root resolved.
  const authRoot = resolveAuthoritativeWindowsSystemRoot(opts);
  if (authRoot) {
    const candidate = `${authRoot}\\System32\\clip.exe`;
    return hasFile(candidate) ? candidate : null;
  }

  // Fallback only when kernel \SystemRoot is unavailable (e.g. virtual test fs):
  // require every supplied env root to match C:\Windows (decline conflicting or non-C: overrides).
  if (rawSystemRoot || rawWinDir) {
    const matched = [rawSystemRoot, rawWinDir]
      .filter(Boolean)
      .every((rawRoot) => WIN_SYSTEM_ROOT_RE.test(rawRoot.replace(/[\\/]+$/, '')));
    if (!matched) return null;
  }

  const candidate = 'C:\\Windows\\System32\\clip.exe';
  return hasFile(candidate) ? candidate : null;
}

export function resolveWindowsExplorerExe(opts = {}) {
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const rawSystemRoot = String(env.SystemRoot || env.SYSTEMROOT || '').trim();
  const rawWinDir = String(env.windir || env.WINDIR || '').trim();
  const hasFile = (p) => {
    try {
      return fsOps.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const authRoot = resolveAuthoritativeWindowsSystemRoot(opts);
  if (authRoot) {
    const candidate = `${authRoot}\\explorer.exe`;
    return hasFile(candidate) ? candidate : null;
  }
  // Fail closed when kernel \SystemRoot is unavailable and any supplied env root disagrees with C:\Windows.
  if (rawSystemRoot || rawWinDir) {
    const matched = [rawSystemRoot, rawWinDir]
      .filter(Boolean)
      .every((rawRoot) => WIN_SYSTEM_ROOT_RE.test(rawRoot.replace(/[\\/]+$/, '')));
    if (!matched) return null;
  }
  const fallback = 'C:\\Windows\\explorer.exe';
  return hasFile(fallback) ? fallback : null;
}

const TRUSTED_POSIX_CLIPBOARD_DIRS = [
  '/usr/bin',
  '/bin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/run/current-system/sw/bin',
];

function resolveTrustedPosixClipboardBin(binName, opts = {}) {
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  for (const dir of TRUSTED_POSIX_CLIPBOARD_DIRS) {
    const candidate = `${dir}/${binName}`;
    try {
      if (!fsOps.statSync(candidate).isFile()) continue;
      if (typeof fsOps.accessSync === 'function') {
        fsOps.accessSync(candidate, fs.constants.X_OK);
      }
      return candidate;
    } catch {}
  }
  // Support known Nix profile bin directories (never scanning arbitrary PATH dirs)
  // and verify the canonical target resolves to the expected binary inside read-only /nix/store.
  if (typeof fsOps.realpathSync === 'function') {
    const home = typeof env.HOME === 'string' && env.HOME.startsWith('/') ? env.HOME.replace(/\/+$/, '') : '';
    const xdgState =
      typeof env.XDG_STATE_HOME === 'string' && env.XDG_STATE_HOME.startsWith('/')
        ? env.XDG_STATE_HOME.replace(/\/+$/, '')
        : home
          ? `${home}/.local/state`
          : '';
    const user = typeof env.USER === 'string' && /^[A-Za-z0-9._-]+$/.test(env.USER) ? env.USER : '';
    const nixProfileDirs = [
      '/nix/var/nix/profiles/default/bin',
      home ? `${home}/.nix-profile/bin` : null,
      xdgState ? `${xdgState}/nix/profile/bin` : null,
      user ? `/etc/profiles/per-user/${user}/bin` : null,
    ].filter(Boolean);
    for (const dir of nixProfileDirs) {
      const candidate = `${dir}/${binName}`;
      try {
        const realTarget = fsOps.realpathSync(candidate);
        if (!realTarget.startsWith('/nix/store/') || !realTarget.endsWith(`/bin/${binName}`)) continue;
        if (!fsOps.statSync(realTarget).isFile()) continue;
        if (typeof fsOps.accessSync === 'function') {
          fsOps.accessSync(realTarget, fs.constants.X_OK);
        }
        return realTarget;
      } catch {}
    }
  }
  return null;
}

function unescapeProcMountField(raw) {
  return raw
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\');
}

const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

function extractWslDriveLetter(source, fsType, rawOptions) {
  const directMatch = source.match(/^([A-Za-z]):\\?$/);
  if (directMatch) {
    return directMatch[1].toUpperCase();
  }
  if (fsType === '9p' && rawOptions) {
    const options = unescapeProcMountField(rawOptions);
    if (/(?:^|,)aname=drvfs(?:;|,|$)/i.test(options)) {
      const pathMatch = options.match(/(?:^|;|,)path=([A-Za-z]):[\\/]?(?:;|,|$)/i);
      if (pathMatch) {
        return pathMatch[1].toUpperCase();
      }
    }
  }
  return null;
}

function statDirIdentity(fsOps, targetPath) {
  const readStat = (fn) => {
    try {
      return fn(targetPath, { bigint: true });
    } catch {
      try {
        return fn(targetPath);
      } catch {
        return null;
      }
    }
  };
  const st =
    typeof fsOps.lstatSync === 'function'
      ? readStat(fsOps.lstatSync.bind(fsOps))
      : typeof fsOps.statSync === 'function'
        ? readStat(fsOps.statSync.bind(fsOps))
        : null;
  if (!st || st.isSymbolicLink?.() || !st.isDirectory?.()) return null;
  const rawIno = st.ino;
  const ino =
    typeof rawIno === 'bigint'
      ? rawIno > 0n
        ? rawIno.toString()
        : null
      : typeof rawIno === 'number' && Number.isFinite(rawIno) && rawIno > 0
        ? String(Math.trunc(rawIno))
        : null;
  if (!ino) return null;
  const rawMtime = st.mtimeMs;
  const mtimeSec =
    typeof rawMtime === 'bigint'
      ? Number(rawMtime / 1000n)
      : typeof rawMtime === 'number' && Number.isFinite(rawMtime)
        ? Math.trunc(rawMtime / 1000)
        : null;
  return { ino, mtimeSec };
}

const WSL_STATFS_FREE_TOLERANCE_BLOCKS = 1024n;

function readStatFsVolume(fsOps, targetPath) {
  if (typeof fsOps.statfsSync !== 'function') return null;
  let st = null;
  try {
    st = fsOps.statfsSync(targetPath, { bigint: true });
  } catch {
    try {
      st = fsOps.statfsSync(targetPath);
    } catch {
      return null;
    }
  }
  if (!st) return null;
  const toBig = (v) => {
    if (typeof v === 'bigint') return v >= 0n ? v : null;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return BigInt(Math.trunc(v));
    return null;
  };
  const bsize = toBig(st.bsize);
  const blocks = toBig(st.blocks);
  const bfree = toBig(st.bfree);
  if (bsize === null || blocks === null || bfree === null || bsize === 0n || blocks === 0n) {
    return null;
  }
  return { bsize, blocks, bfree };
}

function statFsMatchesHostVolume(hostVol, candVol) {
  if (!hostVol || !candVol) return false;
  if (hostVol.bsize !== candVol.bsize || hostVol.blocks !== candVol.blocks) return false;
  const diff = hostVol.bfree >= candVol.bfree ? hostVol.bfree - candVol.bfree : candVol.bfree - hostVol.bfree;
  return diff <= WSL_STATFS_FREE_TOLERANCE_BLOCKS;
}

export function resolveWslClipExe(opts = {}) {
  const fsOps = opts.fs || fs;
  const isRegularNonSymlinkFile = (p) => {
    try {
      if (typeof fsOps.lstatSync === 'function') {
        const lst = fsOps.lstatSync(p);
        if (lst.isSymbolicLink?.() || !lst.isFile()) return false;
        return true;
      }
      return fsOps.statSync(p).isFile();
    } catch {
      return false;
    }
  };

  // Inspect only authoritative drvfs/9p drive-root mounts from /proc/mounts (never trust PATH/WINDIR/SYSTEMROOT).
  // Also locate the read-only WSL2 host drivers mount (aname=drivers), which mirrors the running host's
  // <SystemRoot>\System32\DriverStore\FileRepository with matching NTFS inode identity and live volume geometry.
  const matches = [];
  const seenDrives = new Set();
  let hostDriversMount = null;
  try {
    const mountsText = fsOps.readFileSync('/proc/mounts', 'utf8');
    for (const line of String(mountsText || '').split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const source = unescapeProcMountField(parts[0]);
      const mountPoint = unescapeProcMountField(parts[1]).replace(/\/+$/, '');
      const fsType = parts[2].toLowerCase();
      const rawOptions = parts[3] || '';
      if (!mountPoint || !mountPoint.startsWith('/') || CTRL_CHAR_RE.test(mountPoint)) continue;
      if (mountPoint.split('/').some((seg) => seg === '..')) continue;

      if (
        !hostDriversMount &&
        fsType === '9p' &&
        source === 'drivers' &&
        rawOptions &&
        /(?:^|,)ro(?:,|$)/i.test(rawOptions) &&
        /(?:^|,)aname=drivers(?:;|,|$)/i.test(unescapeProcMountField(rawOptions))
      ) {
        hostDriversMount = mountPoint;
        continue;
      }

      if (fsType !== 'drvfs' && fsType !== '9p') continue;
      if (rawOptions && /(?:^|,)noexec(?:,|$)/i.test(rawOptions)) continue;

      const drive = extractWslDriveLetter(source, fsType, rawOptions);
      if (!drive || seenDrives.has(drive)) continue;

      const kernelPath = `${mountPoint}/Windows/System32/ntoskrnl.exe`;
      const clipPath = `${mountPoint}/Windows/System32/clip.exe`;
      if (isRegularNonSymlinkFile(kernelPath) && isRegularNonSymlinkFile(clipPath)) {
        seenDrives.add(drive);
        matches.push({ drive, mountPoint, clipPath });
      }
    }
  } catch {
    return null;
  }

  if (matches.length === 0) return null;

  // Primary WSL2 verification: match the running host's read-only 9p DriverStore mount identity
  // (NTFS FileId inode + mtime + live statfs volume size & free blocks) against
  // <mount>/Windows/System32/DriverStore/FileRepository.
  // Authoritatively verifies non-C: host volumes (e.g. D:\Windows) and rejects removable or cloned disks.
  if (hostDriversMount) {
    const hostId = statDirIdentity(fsOps, hostDriversMount);
    const hostVol = readStatFsVolume(fsOps, hostDriversMount);
    if (!hostId || !hostVol) return null;
    const verified = matches.filter((m) => {
      const repoDir = `${m.mountPoint}/Windows/System32/DriverStore/FileRepository`;
      const candId = statDirIdentity(fsOps, repoDir);
      if (!candId || candId.ino !== hostId.ino) return false;
      if (hostId.mtimeSec !== null && candId.mtimeSec !== null && candId.mtimeSec !== hostId.mtimeSec) {
        return false;
      }
      const candVol = readStatFsVolume(fsOps, m.mountPoint);
      return statFsMatchesHostVolume(hostVol, candVol);
    });
    return verified.length === 1 ? verified[0].clipPath : null;
  }

  // Fallback when WSL2 host drivers mount is absent (e.g. WSL1): only trust C:\, never unverified non-C: disks.
  const cMatch = matches.find((m) => m.drive === 'C');
  return cMatch ? cMatch.clipPath : null;
}

function getClipboardCandidates(opts = {}) {
  if (Array.isArray(opts.candidates)) return opts.candidates;
  if (IS_WIN) {
    const clipExe = resolveWindowsClipExe(opts);
    return clipExe ? [[clipExe, []]] : [];
  }
  const fsOps = opts.fs || fs;
  if (IS_MAC) {
    const pbcopy = resolveTrustedPosixClipboardBin('pbcopy', { fs: fsOps });
    return pbcopy ? [[pbcopy, []]] : [];
  }
  const out = [];
  if (IS_WSL) {
    const wslClip = resolveWslClipExe(opts);
    if (wslClip) out.push([wslClip, []]);
  }
  for (const [bin, args] of [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ]) {
    const resolved = resolveTrustedPosixClipboardBin(bin, { fs: fsOps });
    if (resolved) out.push([resolved, args]);
  }
  return out;
}

/**
 * Copy text to the system clipboard across Windows, WSL, Linux (Wayland/X11), and macOS.
 * Waits synchronously for exit status/errors (with a short timeout) so missing or failing
 * Linux/WSL clipboard backends fall through cleanly to the next candidate.
 */
export function copyToClipboard(text, opts = {}) {
  if (!text) return false;
  const candidates = getClipboardCandidates(opts);
  const timeout = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 2000;
  const runSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;
  const payload = String(text);

  for (const [cmd, args] of candidates) {
    try {
      const res = runSync(cmd, args, {
        input: payload,
        encoding: 'utf8',
        timeout,
        shell: false,
        windowsHide: true,
        // Ignore stdout/stderr so clipboard-holder forks (wl-copy, xclip) do not keep pipes open
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      if (!res?.error && res?.status === 0) {
        return true;
      }
    } catch {}
  }
  return false;
}

function tryCopyCandidateAsync(spawnFn, cmd, args, payload, timeoutMs, abortSignal = null) {
  return new Promise((resolve) => {
    if (abortSignal?.aborted) {
      resolve(false);
      return;
    }

    let child;
    try {
      child = spawnFn(cmd, args, {
        shell: false,
        windowsHide: true,
        // Ignore stdout/stderr so clipboard-holder forks (wl-copy, xclip) do not keep pipes open
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    } catch {
      resolve(false);
      return;
    }

    if (!child) {
      resolve(false);
      return;
    }

    let settled = false;
    let cancelled = false;
    let timer = null;

    const killChild = () => {
      try {
        child.stdin?.destroy?.();
      } catch {}
      try {
        child.kill?.('SIGKILL');
      } catch {
        try {
          child.kill?.();
        } catch {}
      }
    };

    const onAbort = () => {
      cancelled = true;
      killChild();
      finish(false);
    };

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal) {
        try {
          abortSignal.removeEventListener?.('abort', onAbort);
        } catch {}
      }
      resolve(Boolean(ok));
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener?.('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      cancelled = true;
      killChild();
      finish(false);
    }, timeoutMs);

    child.on?.('error', () => finish(false));
    child.on?.('close', (code, closeSignal) => finish(!cancelled && !abortSignal?.aborted && code === 0 && !closeSignal));

    if (child.stdin) {
      child.stdin.on?.('error', () => {});
      try {
        child.stdin.end?.(payload);
      } catch {}
    }
  });
}

/**
 * Asynchronously copy text to the system clipboard without blocking the event loop.
 * Enforces a per-candidate timeout and optional AbortSignal, kills stalled clipboard children
 * cleanly, ignores stdin EPIPE errors, and falls through to the next candidate on failure or timeout.
 */
export async function copyToClipboardAsync(text, opts = {}) {
  const signal = opts.signal || null;
  if (!text || signal?.aborted) return false;
  const candidates = getClipboardCandidates(opts);
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 2000;
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const payload = String(text);

  for (const [cmd, args] of candidates) {
    if (signal?.aborted) return false;
    const ok = await tryCopyCandidateAsync(spawnFn, cmd, args, payload, timeoutMs, signal);
    if (ok) return true;
    if (signal?.aborted) return false;
  }
  return false;
}

/**
 * Build the platform-specific command and arguments for `openExternalTarget`.
 * Supports `opts.platform`, `opts.isWsl`, and `opts.fs` for deterministic cross-platform testing.
 */
export function buildOpenExternalInvocation(target, selectFile = false, opts = {}) {
  if (!target || typeof target !== 'string') return null;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : platform === 'linux' && IS_WSL;
  const fsOps = opts.fs || fs;
  const pathMod = isWin ? path.win32 : path.posix;
  const isUrl = /^https?:\/\//i.test(target);

  const statTarget = () => {
    try {
      return fsOps.statSync(target);
    } catch {
      return null;
    }
  };

  if (isWin) {
    const explorerExe = resolveWindowsExplorerExe(opts);
    if (!explorerExe) return null;
    let args;
    if (isUrl) {
      args = [target];
    } else {
      const st = statTarget();
      if (selectFile && st?.isFile()) {
        args = ['/select,', target];
      } else {
        const dir = st?.isDirectory() ? target : pathMod.dirname(target);
        args = [dir];
      }
    }
    return {
      cmd: explorerExe,
      args,
      spawnOptions: { detached: true, stdio: 'ignore', shell: false, windowsHide: false },
    };
  }

  if (isMac) {
    let args;
    if (isUrl) {
      args = [target];
    } else {
      const st = statTarget();
      if (selectFile && st?.isFile()) {
        args = ['-R', target];
      } else if (st?.isDirectory()) {
        args = [target];
      } else {
        args = [pathMod.dirname(target)];
      }
    }
    return {
      cmd: 'open',
      args,
      spawnOptions: { detached: true, stdio: 'ignore', shell: false },
    };
  }

  const st = isUrl ? null : statTarget();
  const openTarget = isUrl ? target : st?.isDirectory() ? target : pathMod.dirname(target);
  const cmd = isWsl && isUrl ? 'wslview' : 'xdg-open';
  return {
    cmd,
    args: [openTarget],
    spawnOptions: { detached: true, stdio: 'ignore', shell: false },
  };
}

/**
 * Open a URL, file, or folder in the platform's file manager / browser.
 */
export function openExternalTarget(target, selectFile = false, opts = {}) {
  if (!target) return false;
  try {
    const spec = buildOpenExternalInvocation(target, selectFile, opts);
    if (!spec) return false;
    const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
    const child = spawnFn(spec.cmd, spec.args, spec.spawnOptions);
    child?.on?.('error', () => {});
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}

const HOMEBREW_KNOWN_CELLAR_RE =
  /^(?:\/opt\/homebrew|\/usr\/local|\/home\/linuxbrew\/\.linuxbrew)\/Cellar\/[^/]+\/[^/]+(?:\/|$)/i;
const HOMEBREW_CUSTOM_CELLAR_LIBEXEC_RE =
  /\/Cellar\/[A-Za-z0-9][A-Za-z0-9@._+-]*\/(?:\d[A-Za-z0-9._+-]*|HEAD(?:-[A-Za-z0-9._+-]+)?)\/libexec\//;

/**
 * Return true when `rawPath` is inside a POSIX Homebrew/Linuxbrew Cellar keg directory
 * (anchored `/opt/homebrew/Cellar/...`, `/usr/local/Cellar/...`, `/home/linuxbrew/.linuxbrew/Cellar/...`,
 * or a custom Homebrew prefix matching `Cellar/<formula>/<version>/libexec/`).
 * Returns false on native Windows, and never matches real npm global packages under
 * `<brew-prefix>/lib/node_modules` or unrelated directories such as `/srv/Cellar/node/22/lib/node_modules`.
 */
export function isHomebrewCellarPath(rawPath, isWin = IS_WIN) {
  if (isWin || !rawPath || typeof rawPath !== 'string') return false;
  const slash = rawPath.replace(/\\/g, '/');
  return HOMEBREW_KNOWN_CELLAR_RE.test(slash) || HOMEBREW_CUSTOM_CELLAR_LIBEXEC_RE.test(slash);
}
