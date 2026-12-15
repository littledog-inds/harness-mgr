// Native Linux package-manager resolution (#639, #723) covering all 6 major distro families:
// apt (Ubuntu/Debian/Mint), dnf (Fedora/RHEL 9+), yum (RHEL/CentOS/Alma/Rocky/Amazon Linux),
// zypper (openSUSE), pacman (Arch), and apk (Alpine). Zero runtime dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { getSandboxProbeGuard } from './sandbox-probes.js';

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

// Native Linux package managers in preference order, each at fixed absolute paths (never resolved via PATH,
// so a checkout or user-writable PATH entry cannot stand in for the system package manager).
// `dnf` precedes `yum` because RHEL 9+/Fedora/Rocky/Alma ship `/usr/bin/yum` as a symlink to `dnf`.
/** @type {ReadonlyArray<{ id: string, bins: readonly string[], args: readonly string[], hiddenArgs?: readonly string[] }>} */
export const NATIVE_LINUX_PACKAGE_MANAGERS = Object.freeze([
  // No `env` wrapper: sudo must see `/usr/bin/apt-get install ...` so `NOPASSWD: /usr/bin/apt-get` and
  // `NOPASSWD: /usr/bin/apt-get install *` sudoers rules both match (which also rules out DEBIAN_FRONTEND).
  // stdin is closed, so dpkg keeps existing conffiles instead of prompting. A debconf question falls back to the
  // Teletype frontend, which reads EOF and takes the default; that is best-effort and can print warnings.
  Object.freeze({
    id: 'apt',
    bins: Object.freeze(['/usr/bin/apt-get']),
    hiddenArgs: Object.freeze(['-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold']),
    args: Object.freeze(['install', '-y']),
  }),
  Object.freeze({ id: 'dnf', bins: Object.freeze(['/usr/bin/dnf']), args: Object.freeze(['install', '-y']) }),
  Object.freeze({ id: 'yum', bins: Object.freeze(['/usr/bin/yum']), args: Object.freeze(['install', '-y']) }),
  Object.freeze({
    id: 'zypper',
    bins: Object.freeze(['/usr/bin/zypper']),
    args: Object.freeze(['--non-interactive', 'install']),
  }),
  Object.freeze({
    id: 'pacman',
    bins: Object.freeze(['/usr/bin/pacman']),
    args: Object.freeze(['-S', '--needed', '--noconfirm']),
  }),
  Object.freeze({
    id: 'apk',
    bins: Object.freeze(['/sbin/apk', '/usr/sbin/apk', '/usr/bin/apk']),
    args: Object.freeze(['add']),
  }),
]);

/** @type {readonly string[]} */
export const NATIVE_LINUX_PACKAGE_MANAGER_IDS = Object.freeze(NATIVE_LINUX_PACKAGE_MANAGERS.map((m) => m.id));
const SUDO_BINS = Object.freeze(['/usr/bin/sudo', '/bin/sudo']);
// Debian/RPM/Arch/Alpine/SUSE package names: lowercase alphanumerics plus `+._-`, never a leading dash.
const NATIVE_PKG_NAME_RE = /^[a-z0-9][a-z0-9+._-]{0,63}$/;

// Hardcoded, binary-signed Unix fallback for core prerequisites that distro package managers do not
// provide (e.g., `rustup` when Homebrew is absent). Never sourced from remote registry JSON.
const RUSTUP_UNIX_INSTALL = "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y";

function hasUnixTool(name, env, fsOps) {
  const dirs = [
    ...String(env?.PATH || '')
      .split(':')
      .map((d) => d.trim().replace(/\/+$/, ''))
      .filter((d) => d.startsWith('/')),
    '/usr/bin',
    '/bin',
  ];
  for (const dir of new Set(dirs)) {
    if (isExecutableFileSync(fsOps, `${dir}/${name}`)) return true;
  }
  return false;
}

/**
 * Resolve a hardcoded official Unix standalone installer for core toolchain utilities when neither
 * Homebrew nor a native Linux package manager provides them (#723). On a live host (when
 * `opts.platform` is unset and not inside a sandbox), requires `bash` and `curl` to be present so
 * minimal containers lacking those tools (e.g. bare Alpine) are not handed an unrunnable command.
 *
 * @param {any} entry
 * @param {string} kind
 * @param {string} platform
 * @param {{ platform?: string, env?: Record<string, string | undefined>, fs?: any }} [opts]
 * @returns {{ label: string, cmd: string, args: string[] } | null}
 */
export function resolveBuiltinUnixCoreFallback(entry, kind, platform, opts = {}) {
  if (kind !== 'utility' || (platform !== 'linux' && platform !== 'darwin')) return null;
  if (entry?.id === 'util-rustup' && entry?.hmCore === true) {
    const env = opts.env || process.env;
    const checkHostTools = typeof opts.platform !== 'string' && !env?.HM_SANDBOX_ROOT;
    if (checkHostTools) {
      const fsOps = opts.fs || fs;
      if (!hasUnixTool('bash', env, fsOps) || !hasUnixTool('curl', env, fsOps)) return null;
    }
    return { label: RUSTUP_UNIX_INSTALL, cmd: 'bash', args: ['-lc', RUSTUP_UNIX_INSTALL] };
  }
  return null;
}

/**
 * Validate a utility's `linuxPackages` map (`{ apt?, dnf?, yum?, zypper?, pacman?, apk? }`, each a
 * package name or a list of 1-3 names). Returns a frozen `{ manager: string[] }` map, or `null`
 * when the field is absent or malformed.
 *
 * @param {any} raw
 */
export function validateLinuxPackages(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!NATIVE_LINUX_PACKAGE_MANAGER_IDS.includes(key)) return null;
    const list = typeof val === 'string' ? [val] : val;
    if (!Array.isArray(list) || list.length === 0 || list.length > 3) return null;
    if (!list.every((p) => typeof p === 'string' && NATIVE_PKG_NAME_RE.test(p) && !p.includes('..'))) return null;
    out[key] = Object.freeze([...new Set(list)]);
  }
  return Object.keys(out).length > 0 ? Object.freeze(out) : null;
}

function isExecutableFileSync(fsOps, cand) {
  try {
    if (!fsOps.statSync(cand).isFile()) return false;
    if (typeof fsOps.accessSync === 'function') fsOps.accessSync(cand, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Detect the host's native Linux package manager (`apt`, `dnf`, `yum`, `zypper`, `pacman`, `apk`)
 * and how to elevate it. Returns `{ manager, path, sudoPath, isRoot }` or `null` (not Linux,
 * sandbox session without confined shims, no manager, or no root and no `sudo`).
 * Only fixed system paths are probed in production; PATH is never consulted.
 *
 * In a confined probe sandbox (`HM_SANDBOX_ROOT` + `HM_SANDBOX_PROBES=1`), an explicit
 * `HM_SANDBOX_NATIVE_PM_DIR` whose real path lies inside the sandbox root may supply fake native
 * package-manager shims so Fuzz Monkey can exercise every native distro route end-to-end without
 * ever reaching host `/usr/bin/*`.
 *
 * @param {{ platform?: string, env?: Record<string, string | undefined>, fs?: any, isRoot?: boolean }} [opts]
 */
export function resolveNativeLinuxPackageManager(opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform !== 'linux') return null;
  const env = opts.env || process.env;
  const fsOps = opts.fs || fs;
  const isRoot =
    typeof opts.isRoot === 'boolean' ? opts.isRoot : typeof process.geteuid === 'function' && process.geteuid() === 0;

  if (env?.HM_SANDBOX_ROOT) {
    const guard = getSandboxProbeGuard(env);
    const shimDir = String(env.HM_SANDBOX_NATIVE_PM_DIR || '').trim();
    if (!guard || !shimDir || !path.isAbsolute(shimDir) || !guard.contains(shimDir)) return null;
    for (const mgr of NATIVE_LINUX_PACKAGE_MANAGERS) {
      const binName = path.posix.basename(mgr.bins[0]);
      const cand = path.join(shimDir, binName);
      if (!guard.contains(cand) || !isExecutableFileSync(fsOps, cand)) continue;
      if (isRoot) return { manager: mgr.id, path: cand, sudoPath: null, isRoot: true };
      const sudoCand = path.join(shimDir, 'sudo');
      if (!guard.contains(sudoCand) || !isExecutableFileSync(fsOps, sudoCand)) return null;
      return { manager: mgr.id, path: cand, sudoPath: sudoCand, isRoot: false };
    }
    return null;
  }

  for (const mgr of NATIVE_LINUX_PACKAGE_MANAGERS) {
    const bin = mgr.bins.find((cand) => isExecutableFileSync(fsOps, cand));
    if (!bin) continue;
    const sudoPath = isRoot ? null : SUDO_BINS.find((cand) => isExecutableFileSync(fsOps, cand)) || null;
    if (!isRoot && !sudoPath) return null;
    return { manager: mgr.id, path: bin, sudoPath, isRoot };
  }
  return null;
}

/**
 * Build a `shell: false` install action for `pkgs` with a detected native package manager. Without root it runs
 * `sudo -n` (non-interactive: hm streams output with stdin closed, so sudo must not wait on a password prompt);
 * `manualHint` carries the interactive command to show when sudo needs a password.
 *
 * @feature subprocess
 * @boundary Builds the elevated (`sudo -n`) native package-manager install argv from fixed system paths and validated package names only.
 * @param {{ manager?: string, path?: string, sudoPath?: string | null, isRoot?: boolean } | null | undefined} native
 * @param {readonly string[]} pkgs
 */
export function buildNativeLinuxPackageInstallAction(native, pkgs) {
  const mgr = NATIVE_LINUX_PACKAGE_MANAGERS.find((m) => m.id === native?.manager);
  if (!mgr || typeof native?.path !== 'string' || !Array.isArray(pkgs) || pkgs.length === 0) return null;
  const hiddenArgs = mgr.hiddenArgs || [];
  const argv = [native.path, ...mgr.args, ...hiddenArgs, ...pkgs];
  const baseName = path.posix.basename(native.path.replace(/\\/g, '/'));
  const shown = [baseName, ...mgr.args, ...hiddenArgs, ...pkgs].join(' ');
  // The interactive command a user runs by hand has a TTY, so it needs none of the stdin-closed overrides.
  const shownCmd = [baseName, ...mgr.args, ...pkgs].join(' ');
  if (native.isRoot) {
    return { label: shown, cmd: argv[0], args: argv.slice(1), nativePackageManager: mgr.id, manualHint: shownCmd };
  }
  if (typeof native.sudoPath !== 'string') return null;
  return {
    label: `sudo -n ${shown}`,
    cmd: native.sudoPath,
    args: ['-n', ...argv],
    nativePackageManager: mgr.id,
    manualHint: `sudo ${shownCmd}`,
  };
}
