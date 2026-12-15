// Leaf module for Doctor `toolchain` install-action resolution, host installer binary
// verification, tier classification, and manual-guided remediation steps (#924).
// Zero runtime dependencies and zero network imports so doctor-tier3 / doctor-worker /
// diagnostics can import it synchronously without pulling in the network stack.

import os from 'node:os';
import path from 'node:path';
import { IS_WSL } from './platform.js';
import { getWinPathExts } from './fs-safe.js';
import { nativePathEntry } from './inventory-cache.js';
import { isExecutableFilePure, isWslUncPath } from './doctor/helpers.js';

export const TOOLCHAIN_TO_UTILITY_ID = Object.freeze({
  node: 'util-node',
  npm: 'util-node',
  npx: 'util-node',
  git: 'util-git',
  go: 'util-go',
  cargo: 'util-rustup',
  rustup: 'util-rustup',
  uv: 'util-uv',
  uvx: 'util-uv',
  gh: 'util-gh',
  skills: 'util-skills-cli',
});

export const TOOLCHAIN_CANONICAL_NAME = Object.freeze({
  node: 'node',
  npm: 'node',
  npx: 'node',
  git: 'git',
  go: 'go',
  cargo: 'cargo',
  rustup: 'cargo',
  uv: 'uv',
  uvx: 'uv',
  gh: 'gh',
  skills: 'skills',
});

// Core toolchain install specs kept in sync with `catalog/registry.json` (`hmCore` utilities).
// Used both as a minimal fallback when a registry omits core entries and for synchronous tier checks.
export const CORE_TOOLCHAIN_INSTALL_FALLBACKS = Object.freeze({
  node: {
    win32: { label: 'winget install --id OpenJS.NodeJS.LTS -e', cmd: 'winget', args: ['install', '--id', 'OpenJS.NodeJS.LTS', '-e'] },
    darwin: { label: 'brew install node', cmd: 'brew', args: ['install', 'node'] },
    linux: { label: 'brew install node', cmd: 'brew', args: ['install', 'node'] },
  },
  git: {
    win32: { label: 'winget install --id Git.Git -e', cmd: 'winget', args: ['install', '--id', 'Git.Git', '-e'] },
    darwin: { label: 'brew install git', cmd: 'brew', args: ['install', 'git'] },
    linux: { label: 'brew install git', cmd: 'brew', args: ['install', 'git'] },
  },
  go: {
    win32: { label: 'winget install --id GoLang.Go -e', cmd: 'winget', args: ['install', '--id', 'GoLang.Go', '-e'] },
    darwin: { label: 'brew install go', cmd: 'brew', args: ['install', 'go'] },
    linux: { label: 'brew install go', cmd: 'brew', args: ['install', 'go'] },
  },
  cargo: {
    win32: { label: 'winget install --id Rustlang.Rustup -e', cmd: 'winget', args: ['install', '--id', 'Rustlang.Rustup', '-e'] },
    darwin: { label: 'brew install rustup', cmd: 'brew', args: ['install', 'rustup'] },
    linux: { label: 'brew install rustup', cmd: 'brew', args: ['install', 'rustup'] },
  },
  uv: {
    win32: { label: 'winget install --id astral-sh.uv -e', cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'] },
    darwin: { label: 'brew install uv', cmd: 'brew', args: ['install', 'uv'] },
    linux: { label: 'brew install uv', cmd: 'brew', args: ['install', 'uv'] },
    install: { label: 'cargo install uv --locked', cmd: 'cargo', args: ['install', 'uv', '--locked'] },
  },
  gh: {
    win32: { label: 'winget install --id GitHub.cli -e', cmd: 'winget', args: ['install', '--id', 'GitHub.cli', '-e'] },
    darwin: { label: 'brew install gh', cmd: 'brew', args: ['install', 'gh'] },
    linux: { label: 'brew install gh', cmd: 'brew', args: ['install', 'gh'] },
    install: { label: 'go install github.com/cli/cli/v2/cmd/gh@latest', cmd: 'go', args: ['install', 'github.com/cli/cli/v2/cmd/gh@latest'] },
  },
  skills: {
    install: { label: 'npm install -g skills', cmd: 'npm', args: ['install', '-g', 'skills'] },
  },
});

const SAFE_CMD_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RUNNABLE_WIN_EXTS = new Set(['.exe', '.cmd', '.bat', '.com']);

function getEnvCI(env, name) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.hasOwn(env, name)) return env[name];
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) return env[key];
  }
  return undefined;
}

function getSafeWinExts(pathExtRaw) {
  const out = [];
  const seen = new Set();
  for (const ext of getWinPathExts(pathExtRaw ?? '.EXE;.CMD;.BAT;.COM')) {
    if (!RUNNABLE_WIN_EXTS.has(ext) || seen.has(ext)) continue;
    seen.add(ext);
    out.push(ext);
  }
  for (const fb of ['.exe', '.cmd', '.bat', '.com']) {
    if (!seen.has(fb)) {
      seen.add(fb);
      out.push(fb);
    }
  }
  return out;
}

/**
 * Collect ordered platform-eligible install action candidates from a validated utility entry
 * or core toolchain fallback object.
 *
 * @param {any} entry
 * @param {string} platform
 * @param {{ hasBrew?: boolean, brewCmd?: string | null, validateAction?: (a: any) => any }} [opts]
 * @returns {Array<{ label: string, cmd: string, args: string[] }>}
 */
export function collectToolchainInstallCandidates(entry, platform, opts = {}) {
  if (!entry || typeof entry !== 'object') return [];
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  const isLinux = platform === 'linux';
  const validate = typeof opts.validateAction === 'function' ? opts.validateAction : (a) => a;

  const raw = [
    ...(isWin ? [entry.installWin ?? entry.win32] : []),
    ...(isMac ? [entry.installMac ?? entry.darwin, entry.installUnix] : []),
    ...(isLinux ? [entry.installLinux ?? entry.linux, entry.installUnix] : []),
    entry.install,
  ];

  /** @type {Array<{ label: string, cmd: string, args: string[] }>} */
  const out = [];
  for (const rawAct of raw) {
    const act = validate(rawAct);
    if (!act || typeof act !== 'object' || typeof act.cmd !== 'string' || !act.cmd.trim()) continue;
    const baseCmd = act.cmd.trim();
    const args = Array.isArray(act.args) ? act.args.map((a) => String(a)) : [];
    if (baseCmd === 'winget' && !isWin) continue;
    if (baseCmd === 'flatpak' && !isLinux) continue;
    if (baseCmd === 'brew') {
      if (isWin) continue;
      if (!isMac && args.includes('--cask')) continue;
      if (opts.hasBrew === false || opts.brewCmd === null) continue;
    }
    const cmd = baseCmd === 'brew' && typeof opts.brewCmd === 'string' && opts.brewCmd.trim() ? opts.brewCmd.trim() : baseCmd;
    const label = typeof act.label === 'string' && act.label.trim() ? act.label.trim() : [cmd, ...args].join(' ');
    out.push({ label, cmd, args });
  }
  return out;
}

/**
 * Locate an executable installer binary on PATH or standard platform/user bin directories
 * using pure filesystem checks (zero subprocess spawns). Never probes host system dirs when
 * simulating another platform or running inside `HM_SANDBOX_ROOT`.
 *
 * @param {string} cmd
 * @param {any} [opts]
 * @returns {{ path: string, onPath: boolean } | null}
 */
export function findToolchainInstallerBinary(cmd, opts = {}) {
  if (typeof cmd !== 'string') return null;
  const trimmed = cmd.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;

  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const isWsl = platform === 'linux' && (typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL);
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const isSandbox =
    Boolean(String(getEnvCI(env, 'HM_SANDBOX_ROOT') || '').trim()) ||
    /^(?:1|true|yes)$/i.test(String(getEnvCI(env, 'HM_DISABLE_HOST_DISCOVERY') || '').trim());
  const simulatedOtherPlatform = typeof opts.platform === 'string' && opts.platform !== process.platform;
  const isHostWin = process.platform === 'win32';
  const isAbsForProbe = (p) =>
    isWin
      ? /^[A-Za-z]:[\\/]/.test(p) || (simulatedOtherPlatform && !isHostWin && p.startsWith('/') && !p.startsWith('//'))
      : p.startsWith('/') || (simulatedOtherPlatform && isHostWin && /^[A-Za-z]:[\\/]/.test(p));

  const isExplicitPath = trimmed.includes('/') || trimmed.includes('\\');
  if (isExplicitPath) {
    if (isWslUncPath(trimmed)) return null;
    if (!isAbsForProbe(trimmed)) return null;
    if (isWsl && !nativePathEntry(trimmed, true, opts.cwd)) return null;
    return isExecutableFilePure(trimmed, isWin) ? { path: trimmed, onPath: true } : null;
  }

  if (!SAFE_CMD_RE.test(trimmed)) return null;

  const delimiter = opts.delimiter || (isWin ? ';' : ':');
  const rawPath = opts.pathEnv !== undefined ? String(opts.pathEnv || '') : String(getEnvCI(env, 'PATH') || '');
  const hasExplicitHome = typeof opts.homeDir === 'string' && Boolean(opts.homeDir.trim());
  const homeDir = hasExplicitHome
    ? opts.homeDir.trim()
    : String(getEnvCI(env, 'HOME') || getEnvCI(env, 'USERPROFILE') || os.homedir() || '');

  const pathDirs = [];
  const fallbackDirs = [];
  const seen = new Set();
  const pushDir = (target, rawDir) => {
    if (typeof rawDir !== 'string') return;
    const cleaned = rawDir.trim().replace(/^"|"$/g, '');
    if (!cleaned) return;
    if (isWin && isWslUncPath(cleaned)) return;
    // Ignore relative PATH entries (e.g. `.`) so CWD cannot spoof an installer binary.
    if (!isAbsForProbe(cleaned)) return;
    const dir = isWsl ? nativePathEntry(cleaned, true, opts.cwd) : cleaned;
    if (!dir) return;
    const norm = isWin ? dir.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : dir.replace(/\/+$/, '') || '/';
    if (seen.has(norm)) return;
    seen.add(norm);
    target.push(dir);
  };

  for (const entry of rawPath.split(delimiter)) pushDir(pathDirs, entry);

  if (homeDir) {
    pushDir(fallbackDirs, path.join(homeDir, '.local', 'bin'));
    pushDir(fallbackDirs, path.join(homeDir, '.cargo', 'bin'));
    pushDir(fallbackDirs, path.join(homeDir, '.npm-global', 'bin'));
    pushDir(fallbackDirs, path.join(homeDir, 'go', 'bin'));
    pushDir(fallbackDirs, path.join(homeDir, '.bun', 'bin'));
    if (isWin) {
      const appData = String(opts.appDataDir || getEnvCI(env, 'APPDATA') || path.join(homeDir, 'AppData', 'Roaming'));
      const localAppData = String(opts.localAppDataDir || getEnvCI(env, 'LOCALAPPDATA') || path.join(homeDir, 'AppData', 'Local'));
      pushDir(fallbackDirs, path.join(appData, 'npm'));
      pushDir(fallbackDirs, path.join(localAppData, 'Microsoft', 'WinGet', 'Links'));
      pushDir(fallbackDirs, path.join(localAppData, 'Microsoft', 'WindowsApps'));
    }
  }

  if (!isSandbox && !simulatedOtherPlatform) {
    if (platform === 'darwin') {
      pushDir(fallbackDirs, '/opt/homebrew/bin');
      pushDir(fallbackDirs, '/usr/local/bin');
    } else if (platform === 'linux') {
      pushDir(fallbackDirs, '/home/linuxbrew/.linuxbrew/bin');
      pushDir(fallbackDirs, '/usr/local/bin');
    }
  }

  const exts = isWin ? getSafeWinExts(opts.pathExt ?? getEnvCI(env, 'PATHEXT')) : [''];
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, trimmed + ext);
      if (isExecutableFilePure(candidate, isWin)) return { path: candidate, onPath: true };
    }
  }
  for (const dir of fallbackDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, trimmed + ext);
      if (isExecutableFilePure(candidate, isWin)) return { path: candidate, onPath: false };
    }
  }
  return null;
}

/**
 * Find the utility entry in `registry.utilities` matching a toolchain name, if any.
 *
 * @param {string} toolName
 * @param {any} registry
 */
export function matchToolchainRegistryUtility(toolName, registry) {
  const norm = String(toolName || '').trim().toLowerCase();
  if (!norm) return { queryName: '', entry: null };
  const targetUtilId = Object.hasOwn(TOOLCHAIN_TO_UTILITY_ID, norm) ? TOOLCHAIN_TO_UTILITY_ID[norm] : null;
  const queryName = Object.hasOwn(TOOLCHAIN_CANONICAL_NAME, norm) ? TOOLCHAIN_CANONICAL_NAME[norm] : norm;
  const utilities = Array.isArray(registry?.utilities) ? registry.utilities : [];
  const matched =
    (targetUtilId
      ? utilities.find((u) => typeof u?.id === 'string' && u.id.trim().toLowerCase() === targetUtilId)
      : null) ||
    utilities.find((u) => {
      const alt = Array.isArray(u?.altCmds) ? u.altCmds : [];
      const hay = [u?.id, u?.checkCmd, ...alt, u?.name]
        .filter((x) => typeof x === 'string')
        .map((x) => x.trim().toLowerCase());
      return hay.includes(norm) || hay.includes(queryName) || hay.includes(`util-${queryName}`);
    }) ||
    null;
  return { queryName, entry: matched };
}

/**
 * Check whether an installer candidate's required binary is actually available on the host.
 *
 * @param {{ cmd: string, args: string[], label: string }} candidate
 * @param {any} [opts]
 * @returns {{ ok: boolean, resolvedCmd?: string }}
 */
export function checkToolchainCandidateAvailability(candidate, opts = {}) {
  if (!candidate || typeof candidate.cmd !== 'string' || !candidate.cmd.trim()) return { ok: false };
  const cmd = candidate.cmd.trim();
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isBrew = cmd === 'brew' || path.posix.basename(cmd) === 'brew';

  if (isBrew && (opts.hasBrew === false || opts.brewCmd === null)) {
    return { ok: false };
  }

  if (typeof opts.resolveInstallerCommand === 'function') {
    const res = opts.resolveInstallerCommand(cmd, {
      platform: opts.platform,
      env: opts.env,
      pathEnv: opts.pathEnv,
      pathExt: opts.pathExt,
      homeDir: opts.homeDir,
      cwd: opts.cwd,
      processCwd: process.cwd(),
    });
    return res?.ok ? { ok: true, resolvedCmd: typeof res.path === 'string' && res.path ? res.path : cmd } : { ok: false };
  }

  // Explicit test/caller assertion that Homebrew is available on the simulated host.
  if (isBrew && opts.hasBrew === true) {
    return { ok: true, resolvedCmd: cmd };
  }

  const found = findToolchainInstallerBinary(cmd, opts);
  if (!found) return { ok: false };

  // When running on the real host with an async checkout-exclusion resolver supplied by doctor-fixers,
  // also verify the executable is outside the active project checkout.
  const simulatedOtherPlatform = typeof opts.platform === 'string' && opts.platform !== process.platform;
  if (typeof opts.verifyOutsideCheckout === 'function' && !simulatedOtherPlatform) {
    // Pass the resolved absolute path for standard prefix binaries (e.g. Linuxbrew not yet on PATH)
    // so checkout-exclusion verification succeeds when the binary lives outside PATH.
    const checkTarget = isBrew && !found.onPath ? found.path : cmd;
    const verified = opts.verifyOutsideCheckout(checkTarget, {
      platform,
      env: opts.env,
      pathEnv: opts.pathEnv,
      pathExt: opts.pathExt,
      homeDir: opts.homeDir,
      cwd: opts.cwd,
      processCwd: process.cwd(),
    });
    if (!verified?.ok) return { ok: false };
  }

  const resolvedCmd = isBrew && !found.onPath && !cmd.includes('/') && !cmd.includes('\\') ? found.path : cmd;
  return { ok: true, resolvedCmd };
}

/**
 * Resolve the first platform-appropriate toolchain install action whose installer binary is
 * verified available on the host, or `null` if no automated installer is available.
 *
 * @param {string} toolName
 * @param {any} [opts]
 * @returns {{ entry: any, installAction: { label: string, cmd: string, args: string[] } | null, discoverFilter: 'utility', discoverQuery: string }}
 */
export function resolveAvailableToolchainInstall(toolName, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const norm = String(toolName || '').trim().toLowerCase();
  const { queryName, entry } = matchToolchainRegistryUtility(norm, opts.registry);

  const fallbackSpec =
    !entry && Object.hasOwn(CORE_TOOLCHAIN_INSTALL_FALLBACKS, queryName)
      ? CORE_TOOLCHAIN_INSTALL_FALLBACKS[queryName]
      : null;

  const candidates = collectToolchainInstallCandidates(entry || fallbackSpec, platform, {
    hasBrew: opts.hasBrew,
    brewCmd: opts.brewCmd,
    validateAction: entry ? opts.validateAction : undefined,
  });

  for (const cand of candidates) {
    const avail = checkToolchainCandidateAvailability(cand, opts);
    if (!avail.ok) continue;
    const effectiveCmd = avail.resolvedCmd && path.isAbsolute(avail.resolvedCmd) && cand.cmd === 'brew' ? avail.resolvedCmd : cand.cmd;
    return {
      entry: entry || null,
      installAction: { label: cand.label, cmd: effectiveCmd, args: [...cand.args] },
      discoverFilter: 'utility',
      discoverQuery: entry?.checkCmd || queryName || norm,
    };
  }

  return {
    entry: entry || null,
    installAction: null,
    discoverFilter: 'utility',
    discoverQuery: entry?.checkCmd || queryName || norm,
  };
}

/**
 * Synchronous check returning true iff `toolName` has an available automated installer on the host.
 *
 * @param {string} toolName
 * @param {any} [opts]
 * @returns {boolean}
 */
export function hasAvailableToolchainInstaller(toolName, opts = {}) {
  return Boolean(resolveAvailableToolchainInstall(toolName, opts).installAction?.cmd);
}

function hasToolchainProbeOverrides(item, opts) {
  if (!opts || typeof opts !== 'object') return false;
  const platformOverridden =
    opts.platform !== undefined &&
    (typeof item?.platform !== 'string' || opts.platform !== item.platform);
  return (
    platformOverridden ||
    opts.env !== undefined ||
    opts.pathEnv !== undefined ||
    opts.pathExt !== undefined ||
    opts.homeDir !== undefined ||
    opts.appDataDir !== undefined ||
    opts.localAppDataDir !== undefined ||
    opts.isWsl !== undefined ||
    opts.hasBrew !== undefined ||
    opts.brewCmd !== undefined ||
    typeof opts.resolveInstallerCommand === 'function' ||
    opts.registry !== undefined
  );
}

/**
 * Synchronous tier/auto-fixability check for a `toolchain` Doctor item (#924).
 * Returns true only when an automated installer binary is actually available on the current OS/host.
 *
 * @param {any} item
 * @param {any} [opts]
 * @returns {boolean}
 */
export function isToolchainAutoFixable(item, opts) {
  if (!item || typeof item !== 'object' || item.kind !== 'toolchain') return false;
  if (!hasToolchainProbeOverrides(item, opts) && typeof item.installerAvailable === 'boolean') {
    return item.installerAvailable;
  }
  const toolName = String(item.toolchain?.name || '').trim().toLowerCase();
  if (!toolName) return false;
  return hasAvailableToolchainInstaller(toolName, opts || {});
}

/**
 * Guided manual remediation steps for a `toolchain` finding when no automated installer is available.
 *
 * @param {any} item
 * @returns {string[]}
 */
export function buildToolchainGuidance(item) {
  const rawName = String(item?.toolchain?.name || item?.discoverQuery || '').trim().toLowerCase();
  const canonical = Object.hasOwn(TOOLCHAIN_CANONICAL_NAME, rawName) ? TOOLCHAIN_CANONICAL_NAME[rawName] : rawName;
  switch (canonical) {
    case 'uv':
      return [
        'Install uv using the official installer at https://docs.astral.sh/uv/getting-started/installation/ (or install Homebrew/Cargo first).',
        'Ensure ~/.local/bin (or your uv install directory) is on PATH, open a new shell, and re-run `hm doctor`.',
      ];
    case 'cargo':
      return [
        'Install Rust and Cargo via rustup at https://rustup.rs/ (or install Homebrew/WinGet first).',
        'Ensure ~/.cargo/bin is on PATH, open a new shell, and re-run `hm doctor`.',
      ];
    case 'go':
      return [
        'Install Go from https://go.dev/dl/ or your OS package manager (for example `sudo apt-get install golang-go` on Ubuntu/Debian).',
        'Ensure the Go bin directory is on PATH, open a new shell, and re-run `hm doctor`.',
      ];
    case 'git':
      return [
        'Install Git from https://git-scm.com/downloads or your OS package manager (for example `sudo apt-get install git`).',
        'Re-run `hm doctor` after installing Git.',
      ];
    case 'node':
      return [
        'Install Node.js LTS from https://nodejs.org/ or a Node.js version manager (nvm, fnm, Volta, mise).',
        'Open a new shell and re-run `hm doctor` to confirm node and npm are on PATH.',
      ];
    case 'gh':
      return [
        'Install GitHub CLI (gh) from https://cli.github.com/ or your OS package manager.',
        'Re-run `hm doctor` after installing gh.',
      ];
    default: {
      const label = SAFE_CMD_RE.test(rawName) ? rawName : 'the missing toolchain';
      return [
        `Install ${label} using your OS package manager or inspect options in \`hm discover utils\`.`,
        'Ensure the executable is on PATH, open a new shell, and re-run `hm doctor`.',
      ];
    }
  }
}
