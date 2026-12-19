// Sandbox, fake package managers, and host guard for the Fuzz Monkey lifecycle runner (#630).
//
// Each run gets a throwaway root with its own HOME, hm config and backup dirs, npm prefix, and bin
// directories for every fake package manager. `HM_SANDBOX_ROOT` + `HM_SANDBOX_PROBES=1` (#627) keep
// hm's probes inside it. The environment is an allowlist: no host `*_HOME`, token, or npm variable
// reaches a child process. A host manifest (content hash + mtime of the real ~/.claude, ~/.codex,
// ~/.gemini files and the real npm global prefix) is taken before and after every step.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeFileAtomic } from '../../src/fs-safe.js';
import { writeNodeLtsCache } from '../../src/node-runtime.js';
import { isConfinedToSandbox, isSandboxBlockedStub } from '../../src/sandbox-probes.js';
import { readVersionCache, writeVersionCache } from '../../src/versions.js';
import { NATIVE_LINUX_PM_BINS, writeBlockedShimStub, writeLauncher, writePmShims } from './fuzz-monkey-shim-runtime.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HM_BIN = path.resolve(HERE, '..', '..', 'bin', 'hm.js');
export const SHIM_RUNTIME = path.join(HERE, 'fuzz-monkey-shim-runtime.mjs');
const IS_WIN = process.platform === 'win32';

export const FIXTURE_VERSION = '9.8.7';
export const NODE_DOWNLEVEL_VERSION = '22.11.0';
export const NODE_LTS_TARGET = '26.1.0';
export const USER_MARKER = 'hmfuzzmonkey630';
// Synthetic and assembled at run time, so secret scanners do not flag this file.
export const CANARY = ['ghp', 'FuzzMonkey630Canary'.repeat(3)].join('_');
// Package managers the runner may let `hm install` really run: each resolves through PATH or nativePmDir to a shim.
export const SHIMMED_PMS = Object.freeze(['npm', 'npx', 'uv', 'pipx', 'cargo', 'go', 'bash', 'sudo', ...NATIVE_LINUX_PM_BINS]);
const ALL_SHIMS = ['npm', 'npx', 'uv', 'pipx', 'cargo', 'go', 'brew', 'winget', 'rustup', 'curl', 'bash', ...NATIVE_LINUX_PM_BINS];
export const RUNTIME_PROFILES = Object.freeze(['default', 'node-tarball', 'nvm', 'asdf', 'pipx', 'distro-apt', 'bare-linux']);
export const FOREIGN_RUNTIME_PROFILE_ITEMS = Object.freeze({
  'node-tarball': Object.freeze(['util-node']),
  nvm: Object.freeze(['util-node']),
  asdf: Object.freeze(['util-node']),
  pipx: Object.freeze(['util-gitingest']),
  'distro-apt': Object.freeze(['util-node']),
  'bare-linux': Object.freeze(['util-node']),
});
export const CORE_DOWNLEVEL_RUNTIMES = Object.freeze([
  { id: 'util-node', bin: 'node', version: NODE_DOWNLEVEL_VERSION, target: NODE_LTS_TARGET },
  { id: 'util-go', bin: 'go', version: '1.21.0', target: null },
  { id: 'util-uv', bin: 'uv', version: '0.4.0', target: FIXTURE_VERSION },
  { id: 'util-gh', bin: 'gh', version: '2.40.0', target: FIXTURE_VERSION },
  { id: 'util-ripgrep', bin: 'rg', version: '1.3.0', target: FIXTURE_VERSION },
]);
const HARNESS_BINS = { claude: 'claude', codex: 'codex', gemini: 'gemini' };
const SANDBOX_DIR_NAMES = { plain: 'sbx', spaces: 'sand box dir', unicode: 'sändbox-沙箱' };

const writePrivate = (file, text) => writeFileAtomic(file, text, { mode: 0o600 });

/**
 * Build the sandbox for one environment row (see ENV_AXES in fuzz-monkey-plan.mjs).
 *
 * @param {Record<string, string>} envRow
 * @param {{ parent?: string }} [opts]
 */
export function createFuzzMonkeySandbox(envRow, { parent = os.tmpdir() } = {}) {
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'hm-fuzz-monkey-')));
  const root = path.join(top, SANDBOX_DIR_NAMES[envRow.sandboxPath] || SANDBOX_DIR_NAMES.plain);
  const home = path.join(root, 'home');
  const customXdg = envRow.xdg === 'custom';
  const dirs = {
    home,
    work: path.join(root, 'work'),
    hmConfig: path.join(root, 'hm-config'),
    hmBackups: path.join(root, 'hm-backups'),
    tmp: path.join(root, 'tmp'),
    shims: path.join(root, 'shims'),
    nativePmDir: path.join(root, 'native-pm'),
    offPath: path.join(root, 'offpath-bin'),
    fuzzMonkey: path.join(root, 'fuzz-monkey'),
    npmPrefix: envRow.npmPrefix === 'custom' ? path.join(root, 'custom npm prefix') : path.join(root, 'npm-global'),
    npmCache: path.join(root, 'npm-cache'),
    localBin: path.join(home, '.local', 'bin'),
    cargoBin: path.join(home, '.cargo', 'bin'),
    goBin: path.join(home, 'go', 'bin'),
    brewBin: path.join(root, 'brew', 'bin'),
    wingetBin: path.join(home, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links'),
    codexHome: envRow.codexHome === 'custom' ? path.join(root, 'codex home') : path.join(home, '.codex'),
    xdgConfig: customXdg ? path.join(root, 'xdg', 'config') : path.join(home, '.config'),
    xdgCache: customXdg ? path.join(root, 'xdg', 'cache') : path.join(home, '.cache'),
    xdgData: customXdg ? path.join(root, 'xdg', 'data') : path.join(home, '.local', 'share'),
    xdgState: customXdg ? path.join(root, 'xdg', 'state') : path.join(home, '.local', 'state'),
    appData: path.join(home, 'AppData', 'Roaming'),
    localAppData: path.join(home, 'AppData', 'Local'),
  };
  for (const d of [...Object.values(dirs), path.join(home, '.claude', 'skills'), path.join(home, '.gemini'), path.join(home, '.agents', 'skills')]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const npmBin = IS_WIN ? dirs.npmPrefix : path.join(dirs.npmPrefix, 'bin');
  fs.mkdirSync(npmBin, { recursive: true, mode: 0o700 });
  const configs = {
    claude: path.join(home, '.claude.json'),
    claudeSettings: path.join(home, '.claude', 'settings.json'),
    codex: path.join(dirs.codexHome, 'config.toml'),
    gemini: path.join(home, '.gemini', 'settings.json'),
  };
  const targets = envRow.targets === 'all' || !envRow.targets ? ['claude', 'codex', 'gemini'] : envRow.targets.split('+');
  writePrivate(configs.claude, `${JSON.stringify({ numStartups: 2, mcpServers: { 'keep-me': { type: 'stdio', command: 'node', args: ['keep.js'] } } }, null, 2)}\n`);
  writePrivate(configs.claudeSettings, `${JSON.stringify({ permissions: { allow: [] }, hooks: {} }, null, 2)}\n`);
  writePrivate(configs.codex, 'model = "gpt-5"\n\n[mcp_servers.keep-me]\ncommand = "node"\nargs = ["keep.js"]\n');
  writePrivate(configs.gemini, `${JSON.stringify({ theme: 'Default', mcpServers: { 'keep-me': { command: 'node', args: ['keep.js'] } } }, null, 2)}\n`);
  // A credential file with the canary: hm may read it, but it must never print it.
  writePrivate(path.join(dirs.codexHome, 'auth.json'), `${JSON.stringify({ OPENAI_API_KEY: CANARY }, null, 2)}\n`);
  writePrivate(path.join(dirs.hmConfig, 'config.json'), `${JSON.stringify({ detectDesktopApps: false }, null, 2)}\n`);
  writePrivate(path.join(home, '.npmrc'), '');

  const launchers = [];
  for (const t of targets) {
    const name = HARNESS_BINS[t];
    if (name) launchers.push(writeLauncher(npmBin, name, { node: process.execPath, runtime: SHIM_RUNTIME, kind: 'harness', version: FIXTURE_VERSION }));
  }
  writePmShims(dirs.shims, ALL_SHIMS, { node: process.execPath, runtime: SHIM_RUNTIME });

  const shimConfig = path.join(dirs.fuzzMonkey, 'shim-config.json');
  const shimFaults = path.join(dirs.fuzzMonkey, 'shim-faults.json');
  const osPkgOwners = path.join(dirs.fuzzMonkey, 'os-pkg-owners.json');
  writePrivate(shimFaults, '{}\n');
  writePrivate(osPkgOwners, '{}\n');

  const inherited = {};
  for (const key of ['SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'SystemDrive', 'ProgramFiles', 'ProgramData']) {
    if (process.env[key]) inherited[key] = process.env[key];
  }
  const systemDirs = IS_WIN ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')] : ['/usr/bin', '/bin'];
  const binDirs = [dirs.shims, npmBin, dirs.localBin, dirs.cargoBin, dirs.goBin, dirs.brewBin, ...(IS_WIN ? [dirs.wingetBin] : [])];
  const env = {
    ...inherited,
    PATH: [...binDirs, path.dirname(process.execPath), ...systemDirs].join(path.delimiter),
    HOME: home,
    USERPROFILE: home,
    USER: USER_MARKER,
    USERNAME: USER_MARKER,
    LOGNAME: USER_MARKER,
    APPDATA: dirs.appData,
    LOCALAPPDATA: dirs.localAppData,
    XDG_CONFIG_HOME: dirs.xdgConfig,
    XDG_CACHE_HOME: dirs.xdgCache,
    XDG_DATA_HOME: dirs.xdgData,
    XDG_STATE_HOME: dirs.xdgState,
    TMPDIR: dirs.tmp,
    TEMP: dirs.tmp,
    TMP: dirs.tmp,
    LANG: envRow.lang === 'C' ? 'C' : 'en_US.UTF-8',
    LC_ALL: envRow.lang === 'C' ? 'C' : 'en_US.UTF-8',
    TERM: envRow.term || 'xterm-256color',
    HM_CONFIG_DIR: dirs.hmConfig,
    HM_NO_AUTO_BACKUP: '1',
    HM_CACHE_DIR: dirs.hmConfig,
    HM_BACKUP_DIR: dirs.hmBackups,
    HM_SANDBOX_ROOT: root,
    HM_SANDBOX_PROBES: '1',
    HM_SANDBOX_OS_PKG_OWNERS: osPkgOwners,
    HM_FUZZ_MONKEY_SHIM_CONFIG: shimConfig,
    HM_FUZZ_MONKEY_SHIM_FAULTS: shimFaults,
    npm_config_prefix: dirs.npmPrefix,
    npm_config_cache: dirs.npmCache,
    npm_config_userconfig: path.join(home, '.npmrc'),
    npm_config_registry: 'http://127.0.0.1:9/',
    npm_config_update_notifier: 'false',
    // Every outbound request goes to a dead proxy and fails fast: the run never needs the network.
    HTTPS_PROXY: 'http://127.0.0.1:9',
    HTTP_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '',
    // The canary as an inherited token: hm must never write or print it.
    GITHUB_TOKEN: CANARY,
  };
  if (envRow.color === 'NO_COLOR') env.NO_COLOR = '1';
  else env.FORCE_COLOR = '0';
  if (envRow.codexHome === 'custom') env.CODEX_HOME = dirs.codexHome;
  if (envRow.offline === 'offline') env.HM_OFFLINE = '1';

  const binDirByPm = {
    npm: npmBin, npx: npmBin, uv: dirs.localBin, pipx: dirs.localBin, cargo: dirs.cargoBin, rustup: dirs.cargoBin,
    go: dirs.goBin, brew: dirs.brewBin, winget: dirs.wingetBin, curl: dirs.localBin,
    'apt-get': dirs.localBin, dnf: dirs.localBin, yum: dirs.localBin, pacman: dirs.localBin, apk: dirs.localBin, zypper: dirs.localBin,
    default: dirs.localBin,
  };
  const sb = { top, root, ...dirs, npmBin, configs, targets, env, launchers, shimConfig, shimFaults, osPkgOwners, binDirByPm, slowMs: envRow.shims === 'slow' ? 1500 : 0, foreignSeeded: [] };
  if (envRow.runtimeProfile && envRow.runtimeProfile !== 'default') {
    sb.foreignSeeded = seedForeignRuntimeProfile(sb, envRow.runtimeProfile);
  }
  return sb;
}

/**
 * Configure `sandbox.nativePmDir` with fake shims for `pmName` (`apt-get`, `dnf`, `yum`, `pacman`,
 * `apk`, `zypper`) plus a fake `sudo` shim, and expose `HM_SANDBOX_NATIVE_PM_DIR` so hm resolves
 * that native distro package manager inside the sandbox without touching host `/usr/bin/*`.
 *
 * @param {any} sandbox
 * @param {string} pmName
 */
export function setupNativePmShims(sandbox, pmName) {
  if (!NATIVE_LINUX_PM_BINS.has(pmName)) throw new Error(`unknown native Linux package manager: ${pmName}`);
  fs.mkdirSync(sandbox.nativePmDir, { recursive: true, mode: 0o700 });
  for (const existing of fs.readdirSync(sandbox.nativePmDir)) {
    fs.rmSync(path.join(sandbox.nativePmDir, existing), { force: true });
  }
  writePmShims(sandbox.nativePmDir, [pmName, 'sudo'], { node: process.execPath, runtime: SHIM_RUNTIME });
  sandbox.env.HM_SANDBOX_NATIVE_PM_DIR = sandbox.nativePmDir;
  return sandbox.nativePmDir;
}

/**
 * Record sandbox-confined OS package ownership for `binPath` so `hm` resolves real distro
 * package ownership and update guidance inside `HM_SANDBOX_ROOT` without touching host `/usr/bin`.
 *
 * @param {any} sandbox
 * @param {string} binPath
 * @param {{ manager: string, packageName: string }} owner
 */
export function recordSandboxOsPkgOwner(sandbox, binPath, { manager, packageName }) {
  if (!sandbox?.osPkgOwners || !binPath || !manager || !packageName) return;
  let current = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(sandbox.osPkgOwners, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
  } catch {}
  let real = binPath;
  try {
    real = fs.realpathSync(binPath);
  } catch {}
  current[binPath] = { manager, packageName };
  if (real !== binPath) current[real] = { manager, packageName };
  writePrivate(sandbox.osPkgOwners, `${JSON.stringify(current, null, 2)}\n`);
}

/**
 * Predicate checking whether `cmd` is executable inside `sandbox` (ignoring marked blocked PM
 * stubs; `'hm'` is always treated as available because `hm` itself is running).
 *
 * @param {any} sandbox
 * @returns {(cmd: string) => boolean}
 */
export function sandboxCommandAvailable(sandbox) {
  const lexRoot = path.resolve(sandbox.root || sandbox.top);
  let realRoot = lexRoot;
  try {
    realRoot = fs.realpathSync(lexRoot);
  } catch {}
  const probeCandidate = (cand) => {
    if (!isConfinedToSandbox(cand, lexRoot, realRoot)) return 'missing';
    try {
      const st = fs.statSync(cand);
      if (!st.isFile() || st.size <= 0) return 'missing';
      if (!IS_WIN) fs.accessSync(cand, fs.constants.X_OK);
      return isSandboxBlockedStub(cand, fs) ? 'blocked' : 'ok';
    } catch {
      return 'missing';
    }
  };
  return (rawCmd) => {
    const cmd = typeof rawCmd === 'string' ? rawCmd.trim().replace(/^["']|["']$/g, '') : '';
    if (!cmd) return false;
    if (path.isAbsolute(cmd) || /[\\/]/.test(cmd)) {
      return path.isAbsolute(cmd) && probeCandidate(cmd) === 'ok';
    }
    const hasWinExt = IS_WIN && /\.(?:exe|cmd|bat|ps1|com)$/i.test(cmd);
    const base = IS_WIN ? cmd.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|com)$/i, '') : cmd;
    if (base === 'hm' && !hasWinExt) return true;
    const exts = IS_WIN ? (hasWinExt ? [''] : ['.exe', '.com', '.cmd', '.bat']) : [''];
    const dirs = String(sandbox.env?.PATH || '')
      .split(path.delimiter)
      .filter((d) => d && isConfinedToSandbox(d, lexRoot, realRoot));
    for (const dir of dirs) {
      for (const ext of exts) {
        const state = probeCandidate(path.join(dir, cmd + ext));
        if (state === 'blocked') return false;
        if (state === 'ok') return true;
      }
    }
    return false;
  };
}

/**
 * Seed a foreign-install / downlevel runtime profile inside `sandbox` (#723): standalone Node.js
 * tarball symlink (`~/.local/bin/node -> ~/.local/share/node-v<old>-<plat>-<arch>/bin/node`),
 * `nvm`, `asdf`, `pipx`, `distro-apt` (apt-owned `nodejs`), or `bare-linux` (zero `brew`, zero `go`).
 *
 * Returns the list of seeded foreign runtime records `{ id, kind, bin, from, target, manager }`.
 *
 * @param {any} sandbox
 * @param {string} profile
 * @param {{ nodeVersion?: string, nodeLtsTarget?: string, skipIds?: Set<string> | string[] | null }} [opts]
 */
export function seedForeignRuntimeProfile(sandbox, profile, { nodeVersion = NODE_DOWNLEVEL_VERSION, nodeLtsTarget = NODE_LTS_TARGET, skipIds = null } = {}) {
  const skipSet = skipIds instanceof Set ? skipIds : Array.isArray(skipIds) ? new Set(skipIds) : null;
  const profileItems = Object.hasOwn(FOREIGN_RUNTIME_PROFILE_ITEMS, profile) ? FOREIGN_RUNTIME_PROFILE_ITEMS[profile] : [];
  if (skipSet && profileItems.some((id) => skipSet.has(id))) return [];
  const seeded = [];
  const launcherOpts = (version) => ({ node: process.execPath, runtime: SHIM_RUNTIME, kind: 'utility', version });
  const seedNodeCache = () => {
    writeNodeLtsCache(
      { schemaVersion: 1, fetchedAt: new Date().toISOString(), activeLts: { version: nodeLtsTarget, major: Number(nodeLtsTarget.split('.')[0]) || 26 }, latestByMajor: {} },
      { cacheDir: sandbox.hmConfig }
    );
  };
  const mergeVersionCache = (entries) => {
    const existing = readVersionCache({ cacheDir: sandbox.hmConfig }) || {};
    const ts = Date.now();
    const next = { ...existing };
    for (const [k, v] of Object.entries(entries)) next[k] = { version: v, ts };
    writeVersionCache(next, { cacheDir: sandbox.hmConfig });
  };
  const prependPath = (dir) => {
    sandbox.env.PATH = `${dir}${path.delimiter}${sandbox.env.PATH || ''}`;
  };
  const blockDroppedPms = () => {
    // Preserve a deterministic helper-tool PATH (/usr/bin, /bin) and hide only excluded managers
    // behind marked exit-127 stubs that confined discovery treats as unavailable.
    for (const drop of ['brew', 'go', 'winget']) {
      for (const n of [drop, `${drop}.cmd`]) fs.rmSync(path.join(sandbox.shims, n), { force: true });
      writeBlockedShimStub(sandbox.shims, drop);
    }
  };

  if (profile === 'node-tarball') {
    seedNodeCache();
    if (IS_WIN) {
      writeLauncher(sandbox.localBin, 'node', launcherOpts(nodeVersion));
    } else {
      const plat = process.platform === 'darwin' ? 'darwin' : 'linux';
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
      const extractBin = path.join(sandbox.home, '.local', 'share', `node-v${nodeVersion}-${plat}-${arch}`, 'bin');
      fs.mkdirSync(extractBin, { recursive: true, mode: 0o700 });
      const target = writeLauncher(extractBin, 'node', launcherOpts(nodeVersion));
      const link = path.join(sandbox.localBin, 'node');
      fs.rmSync(link, { force: true });
      fs.symlinkSync(target, link);
    }
    seeded.push({ id: 'util-node', kind: 'utility', bin: 'node', from: nodeVersion, target: nodeLtsTarget, manager: 'tarball' });
  } else if (profile === 'nvm') {
    seedNodeCache();
    const nvmBin = path.join(sandbox.home, '.nvm', 'versions', 'node', `v${nodeVersion}`, 'bin');
    fs.mkdirSync(nvmBin, { recursive: true, mode: 0o700 });
    writeLauncher(nvmBin, 'node', launcherOpts(nodeVersion));
    prependPath(nvmBin);
    seeded.push({ id: 'util-node', kind: 'utility', bin: 'node', from: nodeVersion, target: nodeLtsTarget, manager: 'nvm' });
  } else if (profile === 'asdf') {
    seedNodeCache();
    const asdfBin = path.join(sandbox.home, '.asdf', 'installs', 'nodejs', nodeVersion, 'bin');
    fs.mkdirSync(asdfBin, { recursive: true, mode: 0o700 });
    writeLauncher(asdfBin, 'node', launcherOpts(nodeVersion));
    prependPath(asdfBin);
    seeded.push({ id: 'util-node', kind: 'utility', bin: 'node', from: nodeVersion, target: nodeLtsTarget, manager: 'asdf' });
  } else if (profile === 'pipx') {
    mergeVersionCache({ 'github:cyclotruc/gitingest': FIXTURE_VERSION });
    const pipxVenv = path.join(sandbox.home, '.local', 'pipx', 'venvs', 'gitingest');
    if (!IS_WIN) {
      const pipxBin = path.join(pipxVenv, 'bin');
      fs.mkdirSync(pipxBin, { recursive: true, mode: 0o700 });
      const target = writeLauncher(pipxBin, 'gitingest', launcherOpts('0.1.0'));
      const link = path.join(sandbox.localBin, 'gitingest');
      fs.rmSync(link, { force: true });
      fs.symlinkSync(target, link);
    } else {
      // Windows pipx copies launchers into ~/.local/bin and records ownership in pipx_metadata.json.
      writeLauncher(sandbox.localBin, 'gitingest', launcherOpts('0.1.0'));
      writePrivate(path.join(pipxVenv, 'pipx_metadata.json'), `${JSON.stringify({ main_package: { package: 'gitingest' } })}\n`);
    }
    seeded.push({ id: 'util-gitingest', kind: 'utility', bin: 'gitingest', from: '0.1.0', target: FIXTURE_VERSION, manager: 'pipx' });
  } else if (profile === 'distro-apt') {
    blockDroppedPms();
    if (!IS_WIN) setupNativePmShims(sandbox, 'apt-get');
    seedNodeCache();
    if (!IS_WIN) {
      const distroBin = path.join(sandbox.root, 'distro-bin');
      fs.mkdirSync(distroBin, { recursive: true, mode: 0o700 });
      const nodePath = writeLauncher(distroBin, 'node', launcherOpts(nodeVersion));
      prependPath(distroBin);
      recordSandboxOsPkgOwner(sandbox, nodePath, { manager: 'apt', packageName: 'nodejs' });
      seeded.push({ id: 'util-node', kind: 'utility', bin: 'node', from: nodeVersion, target: nodeLtsTarget, manager: 'apt' });
    }
  } else if (profile === 'bare-linux') {
    blockDroppedPms();
    if (!IS_WIN) setupNativePmShims(sandbox, 'apt-get');
    seedNodeCache();
    if (!IS_WIN) {
      const plat = process.platform === 'darwin' ? 'darwin' : 'linux';
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
      const extractBin = path.join(sandbox.home, '.local', 'share', `node-v${nodeVersion}-${plat}-${arch}`, 'bin');
      fs.mkdirSync(extractBin, { recursive: true, mode: 0o700 });
      const target = writeLauncher(extractBin, 'node', launcherOpts(nodeVersion));
      const link = path.join(sandbox.localBin, 'node');
      fs.rmSync(link, { force: true });
      fs.symlinkSync(target, link);
      seeded.push({ id: 'util-node', kind: 'utility', bin: 'node', from: nodeVersion, target: nodeLtsTarget, manager: 'tarball' });
    }
  }
  return seeded;
}

/**
 * The argv an install spec really runs: `bash -lc "<simple command>"` is unwrapped one level.
 *
 * @param {{ cmd?: string, args?: string[] } | null | undefined} spec
 * @returns {string[] | null}
 */
export function installArgv(spec) {
  if (!spec || typeof spec.cmd !== 'string') return null;
  const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
  if (spec.cmd === 'bash' && (args[0] === '-lc' || args[0] === '-c')) {
    const text = String(args[1] || '').replace(/^\s*set -o pipefail\s*;\s*/, '');
    const curl = /^curl\s.*?(https:\/\/\S+)\s*\|\s*(?:ba)?sh(?:\s+-s\s+--\s+-y)?$/.exec(text);
    if (curl) return ['curl', curl[1]];
    if (/[|;&$`<>()]/.test(text)) return null;
    return text.split(/\s+/).filter(Boolean);
  }
  const baseCmd = path.posix.basename(spec.cmd.replace(/\\/g, '/'));
  if (baseCmd === 'sudo') {
    let idx = 0;
    while (idx < args.length && (args[idx] === '-n' || args[idx] === '--non-interactive')) idx++;
    const inner = args[idx];
    if (!inner) return null;
    return [path.posix.basename(inner.replace(/\\/g, '/')), ...args.slice(idx + 1)];
  }
  if (NATIVE_LINUX_PM_BINS.has(baseCmd)) return [baseCmd, ...args];
  return [spec.cmd, ...args];
}

/**
 * The shim package map, from the sandbox's own `hm discover --json` (so each platform gets its own
 * install specs), and the set of item ids whose install runs only through shimmed package managers.
 *
 * @param {any[]} discovered
 * @param {(pm: string, args: string[]) => { op: string, keys: string[] } | null} classify
 */
export function buildShimPackages(discovered, classify) {
  /** @type {Record<string, any>} */
  const packages = {};
  const runnable = new Set();
  for (const item of Array.isArray(discovered) ? discovered : []) {
    const id = String(item?.id || '');
    const kind = kindOfId(id, item);
    const argv = installArgv(item?.defaultInstall || item?.install);
    if (!id || !argv) continue;
    const cls = classify(argv[0], argv.slice(1));
    if (!cls || cls.op !== 'install' || cls.keys.length === 0) continue;
    const bins = kind === 'mcp'
      ? [item?.mcpConfig?.command].filter((c) => c && !/^(?:npx|uvx|node|python3?|docker)$/.test(c))
      : kind === 'harness'
        ? item?.commands || []
        : [...new Set([item?.checkCmd, ...(Array.isArray(item?.altCmds) ? item.altCmds : [])].filter(Boolean))];
    const spec = { id, kind, pm: argv[0], bins: bins.filter((b) => /^[\w.-]{1,64}$/.test(b)), skills: kind === 'skill' ? (item?.skillIds || []).slice(0, 4) : [], repo: item?.skillRepo || '' };
    // The item's own package (catalog `npmPkg`, else the last one named — or first for native multi-package installs like nodejs+npm) provides the commands.
    const own = cls.keys.find((k) => item?.npmPkg && k === `npm:${item.npmPkg}`) || (NATIVE_LINUX_PM_BINS.has(argv[0]) ? cls.keys[0] : cls.keys[cls.keys.length - 1]);
    packages[own] = spec;
    if (NATIVE_LINUX_PM_BINS.has(argv[0]) && cls.keys.length > 1) {
      for (const extra of cls.keys) if (extra !== own && !packages[extra]) packages[extra] = { id, kind, bins: [], skills: [], repo: '', companion: true };
    }
    if (SHIMMED_PMS.includes(argv[0]) || (argv[0] === 'curl' && item?.defaultInstall?.cmd === 'bash')) runnable.add(id);
  }
  return { packages, runnable };
}

/** The stratum of a discovered item. */
export function kindOfId(id, item = {}) {
  if (id.startsWith('mcp-')) return 'mcp';
  if (id.startsWith('skill-')) return 'skill';
  if (id.startsWith('lsp-')) return 'lsp';
  if (id.startsWith('util-')) return 'utility';
  if (id.startsWith('app-') || item?.category === 'Desktop App') return 'app';
  return 'harness';
}

/** Write the shim config the fake package managers read. */
export function writeShimConfig(sandbox, packages) {
  const config = {
    node: process.execPath,
    runtime: SHIM_RUNTIME,
    version: FIXTURE_VERSION,
    skillVersion: '1.0.0',
    slowMs: sandbox.slowMs || 0,
    packages,
    binDirs: sandbox.binDirByPm,
    shimsDir: sandbox.shims || null,
    offPathDir: sandbox.offPath,
    callLog: path.join(sandbox.fuzzMonkey, 'shim-calls.jsonl'),
  };
  writePrivate(sandbox.shimConfig, `${JSON.stringify(config, null, 2)}\n`);
}

/** Arm (or clear, with `{}`) the shim faults: item id -> fault mode. */
export function setShimFaults(sandbox, faults) {
  writePrivate(sandbox.shimFaults, `${JSON.stringify(faults || {}, null, 2)}\n`);
}

// ---------------------------------------------------------------------------------------------
// Child processes

const liveChildren = new Set();
let shuttingDown = false;

// Allow hm's signal handler to cancel any installer in a separate process group.
export async function shutdownChildren() {
  shuttingDown = true;
  await Promise.all([...liveChildren].map((child) => new Promise((resolve) => {
    const timer = setTimeout(() => killTree(child), 5000);
    child.once('close', () => { clearTimeout(timer); resolve(undefined); });
    if (IS_WIN) killTree(child);
    else child.kill('SIGTERM');
  })));
}

function killTree(child) {
  if (!child?.pid) return;
  if (IS_WIN) {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

export function stopAllChildren() {
  for (const child of liveChildren) killTree(child);
  liveChildren.clear();
}

/**
 * Run a command without a shell in the sandbox.
 *
 * @returns {Promise<{ args: string[], code: number | null, stdout: string, stderr: string, json: any, timedOut: boolean, ms: number }>}
 */
export function runIn(sandbox, command, args, { timeoutMs = 90_000, input = null } = {}) {
  if (shuttingDown) return Promise.reject(new Error('Fuzz Monkey sandbox is shutting down'));
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let child;
    let timer = null;
    const done = (code, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      liveChildren.delete(child);
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {}
      resolve({ args, code, stdout, stderr: stderr + extra, json, timedOut, ms: Date.now() - started });
    };
    try {
      child = spawn(command, args, { cwd: sandbox.work, env: sandbox.env, shell: false, windowsHide: true, detached: !IS_WIN });
    } catch (err) {
      done(-1, String(err?.message || err));
      return;
    }
    liveChildren.add(child);
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? undefined);
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.once('error', (err) => done(-1, String(err?.message || err)));
    child.once('close', (code) => done(code));
  });
}

/** `hm <args>` in the sandbox; the result's `args` are hm's own arguments. */
export async function runHm(sandbox, args, opts = {}) {
  const r = await runIn(sandbox, process.execPath, [HM_BIN, ...args], opts);
  return { ...r, args };
}

// ---------------------------------------------------------------------------------------------
// Host guard

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** The real npm global prefix, without running npm. */
function hostNpmPrefix() {
  const fromEnv = process.env.npm_config_prefix || process.env.NPM_CONFIG_PREFIX;
  if (fromEnv) return fromEnv;
  return IS_WIN ? path.join(process.env.APPDATA || os.homedir(), 'npm') : path.dirname(path.dirname(process.execPath));
}

/**
 * Content hash + mtime of the host files a run must never touch, and the entry names of the host
 * directories. Keys are `~`-relative; host paths are never part of the result.
 */
export function hostManifest({ home = os.homedir() } = {}) {
  const files = [['.claude.json'], ['.claude', 'settings.json'], ['.codex', 'config.toml'], ['.codex', 'auth.json'], ['.gemini', 'settings.json'], ['.agents', '.skill-lock.json'], ['.npmrc']];
  const dirs = [['.claude', 'skills'], ['.codex', 'skills'], ['.agents', 'skills'], ['.gemini', 'antigravity', 'skills']];
  /** @type {Record<string, string>} */
  const out = {};
  for (const rel of files) {
    const key = `~/${rel.join('/')}`;
    try {
      const fd = fs.openSync(path.join(home, ...rel), 'r');
      try {
        const body = fs.readFileSync(fd);
        // Claude Code rewrites ~/.claude.json counters while it runs; only its MCP sections count.
        if (rel[0] === '.claude.json') {
          let parsed = null;
          try {
            parsed = JSON.parse(body.toString('utf8'));
          } catch {}
          out[key] = parsed ? sha256(JSON.stringify([parsed.mcpServers ?? null])) : sha256(body);
        } else {
          out[key] = `${fs.fstatSync(fd).mtimeMs}:${sha256(body)}`;
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      out[key] = 'absent';
    }
  }
  for (const rel of dirs) {
    try {
      out[`~/${rel.join('/')}/`] = fs.readdirSync(path.join(home, ...rel)).sort().join('\n');
    } catch {
      out[`~/${rel.join('/')}/`] = 'absent';
    }
  }
  const prefix = hostNpmPrefix();
  const modules = IS_WIN ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules');
  try {
    out['npm-global/'] = fs.readdirSync(modules).sort().join('\n');
  } catch {
    out['npm-global/'] = 'absent';
  }
  return out;
}

/**
 * Call one tool on `hm mcp-server` over stdio (initialize, then tools/call). Resolves with the run
 * result plus the tool's parsed JSON payload (`payload`), or `null` when the call failed.
 *
 * @param {any} sandbox
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 */
export async function callHmMcpTool(sandbox, name, args = {}) {
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'hm-fuzz-monkey-qa', version: '1.0.0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
  ];
  const r = await runIn(sandbox, process.execPath, [HM_BIN, 'mcp-server'], { input: `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, timeoutMs: 60_000 });
  let payload = null;
  for (const line of r.stdout.split('\n')) {
    try {
      const msg = JSON.parse(line);
      if (msg?.id === 2 && msg.result && !msg.result.isError) payload = msg.result.structuredContent ?? JSON.parse(msg.result.content?.[0]?.text ?? 'null');
    } catch {}
  }
  return { ...r, args: ['mcp-server', `(${name})`], payload };
}

/** True when an npm package record for `pkg` exists under the sandbox npm prefix. */
export function hasNpmRecord(sandbox, pkg) {
  if (!pkg) return false;
  const root = IS_WIN ? path.join(sandbox.npmPrefix, 'node_modules') : path.join(sandbox.npmPrefix, 'lib', 'node_modules');
  return fs.existsSync(path.join(root, ...String(pkg).split('/'), 'package.json'));
}
