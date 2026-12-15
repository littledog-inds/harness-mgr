// Node.js runtime visibility (#595): which manager owns the active `node`, cached Active LTS
// metadata from nodejs.org, EOL status, and the manager-specific upgrade path.
// Zero runtime dependencies. Every subprocess runs with shell: false and an explicit argv.

import fs from 'node:fs';
import { nodeTarballLayout } from './node-tarball-layout.js';
import os from 'node:os';
import path from 'node:path';
import { getCacheDir } from './platform.js';
import {
  hasCacheWipeOccurred,
  readCacheWipeMarker,
  readRegularFileNoFollowSafe,
  withCacheWipeLock,
  writeFileAtomic,
} from './fs-safe.js';
import { compareSemver, fetchJson } from './versions.js';
import { isOfflineMode } from './net.js';
import { getEnvCaseInsensitive } from './win-system-exe.js';
import { NEXT_MIN_NODE_MAJOR } from './cli/node-deprecation.js';
import { NODE_MANAGER_UPGRADE_COMMANDS } from './doctor-fix-node.js';
import {
  NODE_MANAGERS,
  OS_PKG_RE,
  SCOOP_APP_RE,
  TRUSTED_BREW_PREFIXES,
  buildNodeReinstallNotice,
  buildNodeUpgradePlan,
  parseNodeVersion,
  sanitizeBrewPrefix,
} from './node-runtime-plan.js';

export {
  NEXT_MIN_NODE_MAJOR,
  NODE_MANAGERS,
  NODE_MANAGER_UPGRADE_COMMANDS,
  TRUSTED_BREW_PREFIXES,
  buildNodeReinstallNotice,
  buildNodeUpgradePlan,
  parseNodeVersion,
};

export const NODE_DIST_INDEX_URL = 'https://nodejs.org/dist/index.json';
export const NODE_LTS_CACHE_FILE = 'node-lts.json';
export const NODE_LTS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const NODE_LTS_CACHE_MAX_BYTES = 64 * 1024;
const NODE_LTS_FETCH_DEFAULT_TIMEOUT_MS = 4000;
const WINGET_PROBE_TIMEOUT_MS = 8000;
const MAX_INDEX_ENTRIES = 5000;
/** Doctor warns this many days before a release line reaches end-of-life. */
export const NODE_APPROACHING_EOL_DAYS = 180;

/**
 * End-of-life dates of Node.js release lines (https://github.com/nodejs/Release).
 * A major below the table is treated as EOL; a major above it as not EOL.
 */
export const NODE_EOL_DATES = Object.freeze({
  16: '2023-09-11',
  17: '2022-06-01',
  18: '2025-04-30',
  19: '2023-06-01',
  20: '2026-04-30',
  21: '2024-06-01',
  22: '2027-04-30',
  23: '2025-06-01',
  24: '2028-04-30',
  25: '2026-06-01',
  26: '2029-04-30',
});
const EOL_TABLE_MIN_MAJOR = 16;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CODENAME_RE = /^[A-Za-z][A-Za-z0-9 _-]{0,31}$/;
const MISE_ENV_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
const MISE_TOML_FILES = Object.freeze([
  'mise.local.toml',
  '.mise.local.toml',
  '.config/mise.local.toml',
  '.config/mise/config.local.toml',
  'mise.toml',
  '.mise.toml',
  '.config/mise.toml',
  '.config/mise/config.toml',
]);
const MISE_IDIOMATIC_FILES = Object.freeze(['.node-version', '.nvmrc']);
const MISE_PIN_MAX_BYTES = 32 * 1024;
const MISE_WALK_MAX_DEPTH = 64;
const ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const WINGET_IDS = Object.freeze(['OpenJS.NodeJS.LTS', 'OpenJS.NodeJS']);
const DISTRO_MANAGERS = new Set(['apt', 'dnf', 'yum', 'zypper', 'rpm', 'pacman', 'apk']);

/** @param {number} major */
export function getNodeEolDate(major) {
  return Number.isInteger(major) && Object.hasOwn(NODE_EOL_DATES, String(major)) ? NODE_EOL_DATES[major] : null;
}

function hasMiseTomlNodePin(raw) {
  let section = '';
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) {
      const close = trimmed.indexOf(']');
      if (close > 1) {
        section = trimmed.slice(trimmed.startsWith('[[') ? 2 : 1, close).replace(/[\s"']/g, '');
        if (section === 'tools.node' || section === 'tools.nodejs') return true;
      }
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().replace(/["']/g, '');
    const val = trimmed.slice(eq + 1).replace(/#.*$/, '').trim();
    if (!val || val === '""' || val === "''" || val === '[]' || val === '{}') continue;
    if (section === 'tools' && (key === 'node' || key === 'nodejs')) return true;
    if (!section && (key === 'tools.node' || key === 'tools.nodejs')) return true;
    if (!section && key === 'tools' && val.startsWith('{') && /(?:^|[{,\s])["']?(?:node|nodejs)["']?\s*=/.test(val)) return true;
  }
  return false;
}

function detectMiseLocalPin({ envGet, home, inHome, winRoaming, isWin, sameHost, norm, opts }) {
  if (envGet('MISE_NODE_VERSION')) return 'MISE_NODE_VERSION';
  if (opts.cwd === null) return null;
  const startDir = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd.trim() : sameHost ? safeCwd() : '';
  if (!startDir) return null;
  const readText = (/** @type {string} */ p) => {
    if (typeof opts.readFileSync === 'function') {
      try {
        const out = opts.readFileSync(p);
        return typeof out === 'string' ? out : null;
      } catch {
        return null;
      }
    }
    if (typeof opts.existsSync === 'function' && !opts.existsSync(p)) return null;
    if (!sameHost && typeof opts.cwd !== 'string') return null;
    const res = readRegularFileNoFollowSafe(p, { maxBytes: MISE_PIN_MAX_BYTES });
    return res.status === 'ok' ? res.raw : null;
  };
  const globalConfigs = new Set();
  const addGlobal = (/** @type {string} */ p) => {
    if (p) globalConfigs.add(norm(p));
  };
  addGlobal(envGet('MISE_GLOBAL_CONFIG_FILE'));
  const miseCfgDir = envGet('MISE_CONFIG_DIR');
  const xdgConfig = envGet('XDG_CONFIG_HOME') || inHome('.config');
  if (miseCfgDir) addGlobal(`${miseCfgDir}/config.toml`);
  if (xdgConfig) addGlobal(`${xdgConfig}/mise/config.toml`);
  if (home) addGlobal(`${home}/.config/mise/config.toml`);
  if (isWin && winRoaming) addGlobal(`${winRoaming}/mise/config.toml`);
  const envNames = envGet('MISE_ENV')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => MISE_ENV_NAME_RE.test(s));
  const tomlNames = [
    ...envNames.flatMap((n) => [`mise.${n}.local.toml`, `.mise.${n}.local.toml`, `mise.${n}.toml`, `.mise.${n}.toml`]),
    ...MISE_TOML_FILES,
  ];
  const idiomaticOff = /^(?:0|false|no)$/i.test(envGet('MISE_IDIOMATIC_VERSION_FILE') || envGet('MISE_LEGACY_VERSION_FILE'));
  const pathMod = isWin || /^[A-Za-z]:[\\/]/.test(startDir) ? path.win32 : path.posix;
  let dir = startDir;
  for (let depth = 0; depth < MISE_WALK_MAX_DEPTH; depth++) {
    const rel = depth === 0 ? '' : '../'.repeat(depth);
    for (const name of tomlNames) {
      const full = pathMod.join(dir, ...name.split('/'));
      if (globalConfigs.has(norm(full))) continue;
      const raw = readText(full);
      if (raw !== null && hasMiseTomlNodePin(raw)) return `${rel}${name}`;
    }
    const tvRaw = readText(pathMod.join(dir, '.tool-versions'));
    if (tvRaw !== null && tvRaw.split(/\r?\n/).some((l) => /^(?:node|nodejs)\s+\S/.test(l.split('#')[0].trim()))) {
      return `${rel}.tool-versions`;
    }
    if (!idiomaticOff) {
      for (const name of MISE_IDIOMATIC_FILES) {
        const raw = readText(pathMod.join(dir, name));
        if (raw !== null && raw.split(/\r?\n/).some((l) => Boolean(l.split('#')[0].trim()))) return `${rel}${name}`;
      }
    }
    const parent = pathMod.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return null;
}

function makeManager(id, extra = {}) {
  const meta = Object.hasOwn(NODE_MANAGERS, id) ? NODE_MANAGERS[id] : NODE_MANAGERS.unknown;
  return {
    id: Object.hasOwn(NODE_MANAGERS, id) ? id : 'unknown',
    label: meta.label,
    kind: meta.kind,
    perVersionPrefix: meta.perVersionPrefix,
    packageName: typeof extra.packageName === 'string' && extra.packageName ? extra.packageName : null,
    ...(typeof extra.brewPrefix === 'string' ? { brewPrefix: extra.brewPrefix } : {}),
    ...(extra.scope === 'global' ? { scope: 'global' } : {}),
    ...(extra.rootMismatch ? { rootMismatch: true } : {}),
    ...(typeof extra.localPin === 'string' && extra.localPin ? { localPin: extra.localPin } : {}),
    ...(extra.installStyle === 'archive' ? { installStyle: 'archive' } : {}),
  };
}

function classifyDirectWingetNode(rawNorm, realNorm, winLocal, env, norm) {
  const pkgRoots = [
    ...(winLocal ? [`${norm(winLocal)}/microsoft/winget/packages`] : []),
    ...listMachineProgramFilesRoots(env)
      .filter((d) => typeof d === 'string' && d.trim())
      .map((d) => `${norm(d)}/winget/packages`),
  ];
  const pkgIdFor = (/** @type {string | null} */ p) => {
    if (!p) return null;
    for (const root of pkgRoots) {
      const prefix = `${root}/`;
      if (!p.startsWith(prefix)) continue;
      const seg = p.slice(prefix.length).split('/')[0] || '';
      const m = /^(openjs\.nodejs(?:\.lts)?)_[^/]+$/i.exec(seg);
      if (m) return /\.lts$/i.test(m[1]) ? 'OpenJS.NodeJS.LTS' : 'OpenJS.NodeJS';
    }
    return null;
  };
  const targetNorm = realNorm || rawNorm;
  const targetPkg = pkgIdFor(targetNorm);
  const rawPkg = realNorm && realNorm !== rawNorm ? pkgIdFor(rawNorm) : targetPkg;
  if (targetPkg) {
    if (rawPkg && rawPkg !== targetPkg) return makeManager('winget');
    return makeManager('winget', { packageName: targetPkg });
  }
  const linkRoots = [
    ...(winLocal ? [`${norm(winLocal)}/microsoft/winget/links`] : []),
    ...listMachineProgramFilesRoots(env)
      .filter((d) => typeof d === 'string' && d.trim())
      .map((d) => `${norm(d)}/winget/links`),
  ];
  if (linkRoots.some((root) => rawNorm === `${root}/node.exe` || rawNorm === `${root}/node` || targetNorm === `${root}/node.exe` || targetNorm === `${root}/node`)) {
    return makeManager('winget');
  }
  return null;
}

/**
 * Classify the manager that owns a `node` executable from its path (and its resolved target).
 * Pure apart from an optional realpath/existence check; inject them for cross-platform tests.
 *
 * @param {string} execPath Absolute path of the `node` binary (usually `process.execPath`).
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   realpathSync?: ((p: string) => string) | null,
 *   existsSync?: (p: string) => boolean,
 *   osPkgResolver?: { resolve: (p: string) => { manager?: string, packageName?: string } | null } | null,
 *   wingetPackageId?: string | null,
 *   homedir?: string | null,
 *   localAppDataDir?: string | null,
 *   cwd?: string | null,
 *   readFileSync?: ((p: string) => string | null) | null,
 * }} [opts]
 */
export function classifyNodeManager(execPath, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const sameHost = platform === process.platform;
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  if (typeof execPath !== 'string' || !execPath.trim() || execPath.includes('\0')) return makeManager('unknown');
  const raw = execPath.trim();
  const realpathFn = opts.realpathSync === undefined ? (sameHost ? fs.realpathSync : null) : opts.realpathSync;
  const existsFn = typeof opts.existsSync === 'function' ? opts.existsSync : sameHost ? fs.existsSync : () => false;
  let real = null;
  try {
    real = typeof realpathFn === 'function' ? realpathFn(raw) : null;
  } catch {
    // Best-effort symlink resolution for runtime classification; fall back to raw execPath.
  }

  const norm = (/** @type {string} */ p) => {
    let s = String(p).replace(/\\/g, '/');
    if (isWin) s = s.toLowerCase();
    return s.replace(/\/+$/, '');
  };
  const cands = [...new Set([raw, real].filter((p) => typeof p === 'string' && p).map(norm))];
  const envGet = (/** @type {string} */ key) => String(getEnvCaseInsensitive(env, key) || '').trim();
  const under = (/** @type {string} */ dir) => {
    if (!dir) return false;
    const d = norm(dir);
    return Boolean(d) && cands.some((c) => c.startsWith(`${d}/`));
  };
  const match = (/** @type {RegExp} */ re) => {
    for (const c of cands) {
      const m = re.exec(c);
      if (m) return m;
    }
    return null;
  };

  let home = opts.homedir === undefined ? (sameHost ? safeHomedir() : envGet(isWin ? 'USERPROFILE' : 'HOME')) : opts.homedir;
  home = typeof home === 'string' ? home.trim() : '';
  const inHome = (/** @type {string} */ rel) => (home ? `${home}/${rel}` : '');
  const xdgData = envGet('XDG_DATA_HOME') || inHome('.local/share');
  const winLocal = (typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()) || envGet('LOCALAPPDATA') || inHome('AppData/Local');
  const winRoaming = envGet('APPDATA') || inHome('AppData/Roaming');
  // Each manager CLI changes one root: the one its env var names, else its platform default (the first
  // default that exists, in the manager's own order). A Node.js outside that root belongs to another
  // install, and an unknown home leaves the root unknown: both keep the upgrade manual (`rootMismatch`).
  const ownedRoot = (/** @type {string} */ envRoot, /** @type {string[]} */ defaults) => {
    if (envRoot) return under(envRoot);
    const known = defaults.filter(Boolean);
    const root = known.find((d) => existsFn(d));
    return root ? under(root) : known.some((d) => under(d));
  };
  const voltaDefault = isWin ? (winLocal ? `${winLocal}/Volta` : '') : inHome('.volta');
  // fnm prefers its data dir, then the legacy ~/.fnm, then (macOS) the old Application Support dir.
  const fnmDefaults = [
    isWin ? (winRoaming ? `${winRoaming}/fnm` : '') : xdgData ? `${xdgData}/fnm` : '',
    inHome('.fnm'),
    platform === 'darwin' ? inHome('Library/Application Support/fnm') : '',
  ];
  const miseDefault = isWin ? (winLocal ? `${winLocal}/mise` : '') : xdgData ? `${xdgData}/mise` : '';

  // Version managers first: their binaries can sit under a package manager's prefix.
  if (isWin) {
    const nvmSymlink = envGet('NVM_SYMLINK');
    if (nvmSymlink && cands.some((c) => path.posix.dirname(c) === norm(nvmSymlink))) return makeManager('nvm-windows');
    if (under(envGet('NVM_HOME')) || match(/\/appdata\/roaming\/nvm\/v\d/)) return makeManager('nvm-windows');
  }
  const voltaHome = envGet('VOLTA_HOME');
  if (under(voltaHome) || match(/\/\.?volta\/(?:tools\/image\/node\/|bin\/node(?:\.exe)?$)/)) {
    return makeManager('volta', { rootMismatch: !ownedRoot(voltaHome, [voltaDefault]) });
  }
  const fnmDir = envGet('FNM_DIR');
  if (under(fnmDir) || match(/\/\.?fnm\/node-versions\//) || match(/\/fnm_multishells\//)) {
    return makeManager('fnm', { rootMismatch: !ownedRoot(fnmDir, fnmDefaults) });
  }
  if (!isWin && (under(envGet('NVM_DIR')) || match(/\/\.nvm\/versions\/node\//))) return makeManager('nvm');
  const miseData = envGet('MISE_DATA_DIR');
  const miseInstalls = miseData ? path.join(miseData, 'installs') : '';
  const miseShims = miseData ? path.join(miseData, 'shims') : '';
  const isMiseInstall = under(miseInstalls) || Boolean(match(/\/mise\/installs\/node(?:js)?\//));
  const isMiseShim = !isMiseInstall && (under(miseShims) || Boolean(match(/\/mise\/shims\/node(?:\.exe)?$/)));
  if (isMiseInstall || isMiseShim) {
    const localPin = detectMiseLocalPin({ envGet, home, inHome, winRoaming, isWin, sameHost, norm, opts });
    const miseOwned = isMiseInstall
      ? ownedRoot(miseInstalls, [miseDefault ? `${miseDefault}/installs` : ''])
      : ownedRoot(miseShims, [miseDefault ? `${miseDefault}/shims` : '']);
    return makeManager('mise', {
      rootMismatch: !miseOwned,
      ...(localPin ? { localPin } : {}),
    });
  }
  const asdfData = envGet('ASDF_DATA_DIR');
  if (
    (asdfData && (under(path.join(asdfData, 'installs')) || under(path.join(asdfData, 'shims')))) ||
    match(/\/\.asdf\/(?:installs\/nodejs\/|shims\/node$)/)
  ) {
    return makeManager('asdf');
  }

  // Scoop apps live in `<root>/apps/<app>/`: the default `scoop` roots, or custom `SCOOP` / `SCOOP_GLOBAL` roots.
  const scoopUserRoot = envGet('SCOOP');
  const scoopGlobalRoot = envGet('SCOOP_GLOBAL');
  const scoopUserDefault = inHome('scoop');
  const scoopGlobalDefault = isWin ? `${envGet('ProgramData') || 'C:\\ProgramData'}/scoop` : '';
  const appUnder = (/** @type {string} */ root) => {
    if (!root) return null;
    const prefix = `${norm(root)}/apps/`;
    const hit = cands.find((c) => c.startsWith(prefix));
    return hit ? hit.slice(prefix.length).split('/')[0] : null;
  };
  const scoopGlobalApp = appUnder(scoopGlobalRoot);
  const scoopUserApp = appUnder(scoopUserRoot);
  const scoopApp = scoopGlobalApp || scoopUserApp || match(/\/scoop\/apps\/([^/]+)\//)?.[1] || null;
  if (scoopApp && SCOOP_APP_RE.test(scoopApp)) {
    const globalScoop = Boolean(scoopGlobalApp) || (!scoopUserApp && Boolean(match(/^[a-z]:\/programdata\/scoop\/apps\//)));
    const scoopOwned = globalScoop
      ? Boolean(scoopGlobalRoot ? scoopGlobalApp : appUnder(scoopGlobalDefault))
      : Boolean(scoopUserRoot ? scoopUserApp : appUnder(scoopUserDefault));
    return makeManager('scoop', { packageName: scoopApp, scope: globalScoop ? 'global' : 'user', rootMismatch: !scoopOwned });
  }
  if (match(/\/scoop\/shims\/node(?:\.exe)?$/)) {
    const shimGlobal = Boolean(match(/^[a-z]:\/programdata\/scoop\/shims\//));
    const shimOwned = shimGlobal ? ownedRoot(scoopGlobalRoot, [scoopGlobalDefault]) : ownedRoot(scoopUserRoot, [scoopUserDefault]);
    return makeManager('scoop', { scope: shimGlobal ? 'global' : 'user', rootMismatch: !shimOwned });
  }
  const chocoLib = match(/\/chocolatey\/lib\/(nodejs[^/]*)\//);
  if (chocoLib) return makeManager('choco', { packageName: chocoLib[1].replace(/\.install$/, '') });
  if (match(/\/chocolatey\/bin\/node(?:\.exe)?$/)) return makeManager('choco');
  const rawNorm = norm(raw);
  const realNorm = typeof real === 'string' && real ? norm(real) : null;
  const directWinget = classifyDirectWingetNode(rawNorm, realNorm, winLocal, env, norm);
  if (directWinget) return directWinget;

  if (!isWin) {
    if (nodeTarballLayout(real || raw)) return makeManager('tarball');
    const cellar = match(/^(.*)\/Cellar\/(node(?:@\d{1,3})?)\/[^/]+\/bin\/node$/);
    if (cellar) {
      const brewPrefix = sanitizeBrewPrefix(cellar[1]);
      return makeManager('brew', { packageName: cellar[2], ...(brewPrefix ? { brewPrefix } : {}) });
    }
    if (match(/^\/opt\/homebrew\//)) return makeManager('brew', { brewPrefix: '/opt/homebrew' });
    if (match(/^\/home\/linuxbrew\/\.linuxbrew\//)) return makeManager('brew', { brewPrefix: '/home/linuxbrew/.linuxbrew' });
    if (match(/^\/opt\/local\//)) return makeManager('port');
    const snapRev = match(/^(?:\/var\/lib\/snapd)?\/snap\/([^/]+)\/[^/]+\//);
    if (snapRev && snapRev[1] !== 'bin') {
      return snapRev[1] === 'node' ? makeManager('snap', { packageName: 'node' }) : makeManager('unknown');
    }
    if (match(/^(?:\/var\/lib\/snapd)?\/snap\/bin\/node$/)) return makeManager('snap', { packageName: 'node' });
    if (match(/^\/nix\/store\//) || match(/\/\.nix-profile\//)) return makeManager('nix');
  }

  if (isWin) {
    if (cands.some((c) => isProgramFilesNode(c, env))) {
      const chocoRoot = envGet('ChocolateyInstall') || 'C:\\ProgramData\\chocolatey';
      for (const name of ['nodejs-lts', 'nodejs']) {
        if (existsFn(path.win32.join(chocoRoot, 'lib', name))) return makeManager('choco', { packageName: name });
      }
      const wingetId = typeof opts.wingetPackageId === 'string' ? opts.wingetPackageId : null;
      if (wingetId && WINGET_IDS.includes(wingetId) && !hasCoexistingSecondaryNode(env, existsFn)) {
        return makeManager('winget', { packageName: wingetId });
      }
      return makeManager('official');
    }
    if (cands.some((c) => isSecondaryProgramFilesNode(c, env))) {
      return makeManager('official');
    }
    return makeManager('unknown');
  }

  const target = norm(real || raw);
  if (target.startsWith('/usr/local/lib/nodejs/') || /^\/opt\/node[^/]*(?:\/(?:node[^/]*|current))?\/bin\/node$/.test(target)) {
    return makeManager('official', { installStyle: 'archive' });
  }
  if (/^\/(?:usr\/)?bin\/node(?:js)?(?:\d{1,3})?$/.test(target) || target.startsWith('/usr/lib/node')) {
    const resolver = opts.osPkgResolver;
    const owner = resolver && typeof resolver.resolve === 'function' ? resolver.resolve(real || raw) : null;
    if (owner?.manager && DISTRO_MANAGERS.has(owner.manager)) {
      const pkg = typeof owner.packageName === 'string' && OS_PKG_RE.test(owner.packageName) ? owner.packageName : null;
      return makeManager(owner.manager, { packageName: pkg });
    }
    return makeManager('system');
  }
  if (target.startsWith('/usr/local/bin/')) return makeManager('official', platform === 'darwin' ? {} : { installStyle: 'archive' });
  if (!real && match(/^\/(?:usr\/)?bin\/node(?:js)?$/)) {
    const resolver = opts.osPkgResolver;
    const owner = resolver && typeof resolver.resolve === 'function' ? resolver.resolve(raw) : null;
    if (owner?.manager && DISTRO_MANAGERS.has(owner.manager)) {
      const pkg = typeof owner.packageName === 'string' && OS_PKG_RE.test(owner.packageName) ? owner.packageName : null;
      return makeManager(owner.manager, { packageName: pkg });
    }
    return makeManager('system');
  }
  return makeManager('unknown');
}

function safeHomedir() {
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

function safeCwd() {
  try {
    return process.cwd();
  } catch {
    return '';
  }
}

function listPrimaryProgramFilesRoots(env = process.env) {
  const pf = String(getEnvCaseInsensitive(env, 'ProgramFiles') || '').trim();
  const pw64 = String(getEnvCaseInsensitive(env, 'ProgramW6432') || '').trim();
  const pfArm = String(getEnvCaseInsensitive(env, 'ProgramFiles(Arm)') || '').trim();
  const pf86 = String(getEnvCaseInsensitive(env, 'ProgramFiles(x86)') || '').trim();
  const sysDriveEnv = /^[A-Za-z]:/.exec(String(getEnvCaseInsensitive(env, 'SystemDrive') || '').trim())?.[0] || null;
  const hasExplicitPf = Boolean(pf || pw64 || pfArm || pf86);
  const sysDrive = sysDriveEnv || 'C:';
  // Under WOW64, ProgramW6432 points to the native 64-bit Program Files while ProgramFiles points to (x86).
  if (pw64) return [pw64];
  if (pf) return [pf];
  return [!hasExplicitPf || sysDriveEnv ? `${sysDrive}\\Program Files` : ''];
}

function listSecondaryProgramFilesRoots(env = process.env) {
  const pf = String(getEnvCaseInsensitive(env, 'ProgramFiles') || '').trim();
  const pw64 = String(getEnvCaseInsensitive(env, 'ProgramW6432') || '').trim();
  const pfArm = String(getEnvCaseInsensitive(env, 'ProgramFiles(Arm)') || '').trim();
  const pf86 = String(getEnvCaseInsensitive(env, 'ProgramFiles(x86)') || '').trim();
  const sysDriveEnv = /^[A-Za-z]:/.exec(String(getEnvCaseInsensitive(env, 'SystemDrive') || '').trim())?.[0] || null;
  const hasExplicitPf = Boolean(pf || pw64 || pfArm || pf86);
  const sysDrive = sysDriveEnv || 'C:';
  return [
    ...(pw64 && pf && pf.toLowerCase() !== pw64.toLowerCase() ? [pf] : []),
    pfArm || (!hasExplicitPf || sysDriveEnv ? `${sysDrive}\\Program Files (Arm)` : ''),
    pf86 || (!hasExplicitPf || sysDriveEnv ? `${sysDrive}\\Program Files (x86)` : ''),
  ];
}

function listMachineProgramFilesRoots(env = process.env) {
  return [...listPrimaryProgramFilesRoots(env), ...listSecondaryProgramFilesRoots(env)];
}

const WINGET_NO_APP_FOUND_CODES = new Set([-1978335212, 0x8a150014]);

function isNodeUnderRoots(execPath, rawRoots) {
  if (typeof execPath !== 'string' || !execPath) return false;
  const raw = execPath.replace(/^"|"$/g, '').trim();
  if (!raw || /^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i.test(raw)) return false;
  const p = path.win32.normalize(raw.replace(/\//g, '\\')).replace(/\\/g, '/').toLowerCase();
  const dirs = rawRoots
    .filter((d) => typeof d === 'string' && d.trim() && !/^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i.test(d.trim()))
    .map((d) => path.win32.normalize(d.trim().replace(/\//g, '\\')).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, ''))
    .filter((d) => d.length > 1 && !/^[a-z]:$/.test(d))
    .map((d) => `${d}/nodejs/`);
  return dirs.some((d) => {
    if (!p.startsWith(d)) return false;
    const rel = p.slice(d.length);
    return rel === 'node.exe' || rel === 'node' || rel === 'node.cmd';
  });
}

function isSecondaryProgramFilesNode(execPath, env = process.env) {
  return isNodeUnderRoots(execPath, listSecondaryProgramFilesRoots(env));
}

/** True when a secondary Windows Program Files architecture root (e.g. x86/Arm) also has `nodejs\node.exe`. */
export function hasCoexistingSecondaryNode(env = process.env, existsFn = process.platform === 'win32' ? fs.existsSync : () => false) {
  if (typeof existsFn !== 'function') return false;
  const primaryRoots = listPrimaryProgramFilesRoots(env).filter((d) => typeof d === 'string' && d.trim());
  const primarySet = new Set(
    primaryRoots.map((d) => path.win32.normalize(d.trim().replace(/\//g, '\\')).toLowerCase().replace(/\\+$/, ''))
  );
  const inferredDrive =
    /^[A-Za-z]:/.exec(String(getEnvCaseInsensitive(env, 'SystemDrive') || '').trim())?.[0] ||
    primaryRoots.map((d) => /^[A-Za-z]:/.exec(d.trim())?.[0]).find(Boolean) ||
    null;
  const candidateRoots = [
    ...listSecondaryProgramFilesRoots(env),
    ...(inferredDrive ? [`${inferredDrive}\\Program Files (Arm)`, `${inferredDrive}\\Program Files (x86)`] : []),
  ];
  const seen = new Set();
  for (const root of candidateRoots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const normRoot = path.win32.normalize(root.trim().replace(/\//g, '\\')).toLowerCase().replace(/\\+$/, '');
    if (!normRoot || primarySet.has(normRoot) || seen.has(normRoot)) continue;
    seen.add(normRoot);
    try {
      if (existsFn(path.win32.join(root.trim(), 'nodejs', 'node.exe'))) return true;
    } catch {
      // Unreadable secondary root is ignored rather than throwing during classification.
    }
  }
  return false;
}

/** True when a Windows `node.exe` lives in the primary native `%ProgramFiles%\nodejs` MSI install root. */
export function isProgramFilesNode(execPath, env = process.env) {
  return isNodeUnderRoots(execPath, listPrimaryProgramFilesRoots(env));
}

/**
 * Ask WinGet whether it can upgrade the MSI Node.js install (read-only `winget list`).
 * Returns the matching package id, or `null`. It never accepts source agreements: when WinGet needs
 * consent, the probe finds nothing and ownership stays `official`.
 *
 * @param {{ signal?: AbortSignal | null, env?: Record<string, string | undefined>, timeoutMs?: number, runCapture?: (cmd: string, args: string[], o: any) => Promise<{ ok: boolean, code?: number | null, stdout?: string, stderr?: string, timedOut?: boolean, aborted?: boolean, truncated?: boolean, error?: string | null }> }} [opts]
 * @feature subprocess
 * @boundary Runs read-only `winget list --id OpenJS.NodeJS[.LTS] -e --disable-interactivity` (no agreement acceptance) with shell: false and a bounded timeout to find the package that owns an MSI Node.js install.
 */
export async function probeWingetNodePackage(opts = {}) {
  let run = opts.runCapture;
  let cmdPath = 'winget';
  let runOpts = {};
  if (typeof run !== 'function') {
    const [{ resolveStandaloneInstallerCommand }, { captureSubprocess }] = await Promise.all([
      import('./utilities.js'),
      import('./subprocess.js'),
    ]);
    const resolved = resolveStandaloneInstallerCommand('winget', { env: opts.env });
    if (!resolved.ok || !resolved.path) return null;
    cmdPath = resolved.path;
    runOpts = { env: resolved.env, cwd: resolved.cwd };
    run = captureSubprocess;
  }
  const matched = [];
  for (const id of WINGET_IDS) {
    if (opts.signal?.aborted) return null;
    const res = await run(cmdPath, ['list', '--id', id, '-e', '--disable-interactivity'], {
      ...runOpts,
      timeoutMs: opts.timeoutMs || WINGET_PROBE_TIMEOUT_MS,
      signal: opts.signal || undefined,
      maxStdoutBytes: 64 * 1024,
    });
    if (!res || res.timedOut || res.aborted || res.truncated || res.error || opts.signal?.aborted) return null;
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.toLowerCase();
    if (combined.includes('agreement')) return null;
    // Whole-token case-insensitive match (stripping ANSI escapes): the ID column is whitespace-delimited in `winget list` output.
    const clean = String(res.stdout || '').replace(ANSI_CSI_RE_G, '');
    const idLower = id.toLowerCase();
    if (res.ok && clean.split(/\s+/).some((tok) => tok.toLowerCase() === idLower)) {
      matched.push(id);
      continue;
    }
    const cleanNotFound = WINGET_NO_APP_FOUND_CODES.has(Number(res.code)) || combined.includes('no installed package found');
    if (!cleanNotFound) return null;
  }
  // If both OpenJS.NodeJS.LTS and OpenJS.NodeJS are installed side by side, ownership of the active binary is ambiguous.
  return matched.length === 1 ? matched[0] : null;
}

/**
 * Reduce `https://nodejs.org/dist/index.json` to the Active LTS release and the newest patch per major.
 * @param {unknown} data
 * @returns {{ activeLts: { version: string, major: number, codename: string | null, date: string | null } | null, latestByMajor: Record<string, string> } | null}
 */
export function parseNodeDistIndex(data) {
  if (!Array.isArray(data)) return null;
  /** @type {Record<string, string>} */
  const latestByMajor = {};
  let activeLts = null;
  for (const entry of data.slice(0, MAX_INDEX_ENTRIES)) {
    if (!entry || typeof entry !== 'object') continue;
    const v = parseNodeVersion(entry.version);
    if (!v || v.major < EOL_TABLE_MIN_MAJOR - 2) continue;
    const key = String(v.major);
    if (!Object.hasOwn(latestByMajor, key) || compareSemver(v.version, latestByMajor[key]) === 1) {
      latestByMajor[key] = v.version;
    }
    if (typeof entry.lts === 'string' && entry.lts && (!activeLts || compareSemver(v.version, activeLts.version) === 1)) {
      activeLts = {
        version: v.version,
        major: v.major,
        codename: CODENAME_RE.test(entry.lts) ? entry.lts : null,
        date: typeof entry.date === 'string' && DATE_RE.test(entry.date) ? entry.date : null,
      };
    }
  }
  if (!activeLts && Object.keys(latestByMajor).length === 0) return null;
  return { activeLts, latestByMajor };
}

function sanitizeLtsCache(raw) {
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1) return null;
  const fetchedMs = Date.parse(String(raw.fetchedAt || ''));
  if (!Number.isFinite(fetchedMs)) return null;
  const lts = raw.activeLts;
  const v = lts && typeof lts === 'object' ? parseNodeVersion(lts.version) : null;
  /** @type {Record<string, string>} */
  const latestByMajor = {};
  if (raw.latestByMajor && typeof raw.latestByMajor === 'object') {
    for (const [k, val] of Object.entries(raw.latestByMajor).slice(0, 64)) {
      const pv = parseNodeVersion(val);
      if (/^\d{1,4}$/.test(k) && pv && String(pv.major) === k) latestByMajor[k] = pv.version;
    }
  }
  return {
    schemaVersion: 1,
    fetchedAt: new Date(fetchedMs).toISOString(),
    activeLts: v
      ? {
          version: v.version,
          major: v.major,
          codename: typeof lts.codename === 'string' && CODENAME_RE.test(lts.codename) ? lts.codename : null,
          date: typeof lts.date === 'string' && DATE_RE.test(lts.date) ? lts.date : null,
        }
      : null,
    latestByMajor,
  };
}

/** Path of the Node.js LTS cache file (`HM_CACHE_DIR` aware). */
export function getNodeLtsCachePath(cacheDir = null) {
  const dir = typeof cacheDir === 'string' && cacheDir.trim() ? path.resolve(cacheDir.trim()) : getCacheDir();
  return path.join(dir, NODE_LTS_CACHE_FILE);
}

/**
 * Read the cached Active LTS metadata without following a symlinked cache file.
 * @param {{ cacheDir?: string | null }} [opts]
 */
export function readNodeLtsCache(opts = {}) {
  const res = readRegularFileNoFollowSafe(getNodeLtsCachePath(opts.cacheDir), { maxBytes: NODE_LTS_CACHE_MAX_BYTES });
  if (res.status !== 'ok' || res.truncated || !res.raw.trim()) return null;
  try {
    return sanitizeLtsCache(JSON.parse(res.raw));
  } catch {
    return null;
  }
}

/**
 * Persist Active LTS metadata atomically with mode 0600.
 * @feature config-writes
 * @boundary Atomically writes the sanitized node-lts.json Active LTS cache (mode 0600) under the hm cache directory.
 */
export function writeNodeLtsCache(payload, opts = {}) {
  const clean = sanitizeLtsCache(payload);
  if (!clean) return false;
  const dest = getNodeLtsCachePath(opts.cacheDir);
  const dir = path.dirname(dest);
  try {
    return withCacheWipeLock(dir, () => {
      if (opts.startWipeMarker !== undefined && hasCacheWipeOccurred(dir, opts.startWipeMarker)) return false;
      writeFileAtomic(dest, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600, tmpPrefix: '.node-lts' });
      return true;
    });
  } catch {
    return false;
  }
}

function ltsView(cache, status, extra = {}) {
  return {
    status,
    fetchedAt: cache?.fetchedAt ?? null,
    activeLts: cache?.activeLts ?? null,
    latestByMajor: cache?.latestByMajor ?? {},
    ...extra,
  };
}

/**
 * Active LTS metadata: the cache when fresh, else one bounded fetch of the Node.js release index.
 * Offline mode (`--offline`, `HM_OFFLINE`, `offlineMode`) never fetches; a failed fetch falls back
 * to a stale cache. `status` is `fresh`, `cached`, `stale`, `offline` or `unavailable`.
 *
 * @param {{ cacheDir?: string | null, force?: boolean, offline?: boolean, env?: Record<string, string | undefined>,
 *   timeoutMs?: number, signal?: AbortSignal | null, fetchFn?: typeof fetch, now?: number, skipCacheWrite?: boolean }} [opts]
 * @feature network
 * @boundary Fetches https://nodejs.org/dist/index.json via fetchWithNetPolicy (honors --offline and --timeout) and reuses a cached copy for 24 h; the cache holds the Active LTS summary and the latest version per major.
 */
export async function getNodeLtsInfo(opts = {}) {
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const env = opts.env || process.env;
  const cache = readNodeLtsCache(opts);
  const age = cache ? now - Date.parse(cache.fetchedAt) : Infinity;
  if (cache && !opts.force && age >= 0 && age < NODE_LTS_CACHE_TTL_MS) return ltsView(cache, 'cached');
  if (isOfflineMode({ env, offline: opts.offline })) {
    return ltsView(cache, cache ? 'offline' : 'unavailable', { offline: true });
  }
  const cacheDir = path.dirname(getNodeLtsCachePath(opts.cacheDir));
  const startWipeMarker = readCacheWipeMarker(cacheDir);
  const data = await fetchJson(NODE_DIST_INDEX_URL, opts.timeoutMs, {
    env,
    signal: opts.signal || null,
    defaultTimeoutMs: NODE_LTS_FETCH_DEFAULT_TIMEOUT_MS,
    ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
    ...(typeof opts.fetchFn === 'function' ? { fetchFn: opts.fetchFn } : {}),
    purpose: 'Node.js release index',
  }).catch(() => null);
  const parsed = parseNodeDistIndex(data);
  if (!parsed) return ltsView(cache, cache ? 'stale' : 'unavailable', { error: 'Node.js release index unavailable' });
  const fresh = { schemaVersion: 1, fetchedAt: new Date(now).toISOString(), ...parsed };
  if (!opts.skipCacheWrite) writeNodeLtsCache(fresh, { cacheDir: opts.cacheDir, startWipeMarker });
  return ltsView(sanitizeLtsCache(fresh), 'fresh');
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * EOL / Active LTS status of a Node.js version.
 * @param {{ nodeVersion: string, lts?: { activeLts?: { version: string, major: number } | null, latestByMajor?: Record<string, string> } | null, now?: number }} input
 */
export function evaluateNodeRuntimeStatus({ nodeVersion, lts = null, now = Date.now() }) {
  const v = parseNodeVersion(nodeVersion);
  if (!v) return { version: null, major: null, eolDate: null, isEol: false, approachingEol: false, daysToEol: null, belowNextMin: false, activeLtsVersion: null, latestInMajor: null, outdated: false, status: 'unknown' };
  const eolDate = getNodeEolDate(v.major);
  const eolMs = eolDate ? Date.parse(`${eolDate}T00:00:00Z`) : NaN;
  const isEol = Number.isFinite(eolMs) ? now >= eolMs : v.major < EOL_TABLE_MIN_MAJOR;
  const daysToEol = Number.isFinite(eolMs) ? Math.ceil((eolMs - now) / DAY_MS) : null;
  const belowNextMin = v.major < NEXT_MIN_NODE_MAJOR;
  const approachingEol = !isEol && (belowNextMin || (daysToEol !== null && daysToEol <= NODE_APPROACHING_EOL_DAYS));
  const activeLts = lts?.activeLts && parseNodeVersion(lts.activeLts.version) ? lts.activeLts : null;
  const latestInMajor =
    lts?.latestByMajor && Object.hasOwn(lts.latestByMajor, String(v.major)) ? lts.latestByMajor[String(v.major)] : null;
  const outdated = Boolean(activeLts && v.major <= activeLts.major && compareSemver(v.version, activeLts.version) === -1);
  let status = 'current';
  if (isEol) status = 'eol';
  else if (approachingEol) status = 'approaching-eol';
  else if (outdated) status = 'outdated';
  else if (!activeLts) status = 'unknown';
  return {
    version: v.version,
    major: v.major,
    eolDate,
    isEol,
    approachingEol,
    daysToEol,
    belowNextMin,
    activeLtsVersion: activeLts?.version ?? null,
    latestInMajor,
    outdated,
    status,
  };
}

/**
 * Plain, JSON-safe runtime report for Doctor, Status and Utilities.
 * @param {{ nodeVersion: string, execPath: string, manager: ReturnType<typeof classifyNodeManager>, lts?: any, now?: number, platform?: string }} input
 */
export function buildNodeRuntimeReport({ nodeVersion, execPath, manager, lts = null, now = Date.now(), platform = process.platform }) {
  const status = evaluateNodeRuntimeStatus({ nodeVersion, lts, now });
  const ltsMajor = lts?.activeLts?.major ?? null;
  return {
    version: status.version,
    major: status.major,
    execPath: typeof execPath === 'string' ? execPath : null,
    manager,
    lts: {
      status: typeof lts?.status === 'string' ? lts.status : 'unavailable',
      fetchedAt: lts?.fetchedAt ?? null,
      activeVersion: lts?.activeLts?.version ?? null,
      activeMajor: ltsMajor,
      codename: lts?.activeLts?.codename ?? null,
      latestInMajor: status.latestInMajor,
    },
    eol: {
      date: status.eolDate,
      isEol: status.isEol,
      approaching: status.approachingEol,
      daysLeft: status.daysToEol,
      belowNextMin: status.belowNextMin,
      nextMinMajor: NEXT_MIN_NODE_MAJOR,
    },
    status: status.status,
    upgrade: buildNodeUpgradePlan(manager, { ltsMajor, ltsVersion: lts?.activeLts?.version ?? null, platform }),
  };
}

/**
 * Cache-only runtime report: no network and no subprocess (Utilities rows, sync callers).
 * @param {{ nodeVersion?: string, execPath?: string, platform?: string, env?: Record<string, string | undefined>, cacheDir?: string | null, now?: number, osPkgResolver?: any, realpathSync?: any, existsSync?: any, cwd?: string | null, readFileSync?: any }} [opts]
 */
export function detectNodeRuntimeSync(opts = {}) {
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const cache = readNodeLtsCache(opts);
  const age = cache ? now - Date.parse(cache.fetchedAt) : Infinity;
  const lts = ltsView(cache, cache ? (age >= 0 && age < NODE_LTS_CACHE_TTL_MS ? 'cached' : 'stale') : 'unavailable');
  const execPath = opts.execPath ?? process.execPath;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  return buildNodeRuntimeReport({
    nodeVersion: opts.nodeVersion ?? process.versions.node,
    execPath,
    manager: classifyNodeManager(execPath, opts),
    lts,
    now,
    platform,
  });
}

/** False in a sandbox session or with host discovery disabled: no package-owner or WinGet probes. */
export function hostProbesAllowed(env = process.env) {
  if (String(env.HM_SANDBOX_ROOT || '').trim()) return false;
  return !/^(?:1|true|yes)$/i.test(String(env.HM_DISABLE_HOST_DISCOVERY || '').trim());
}

/**
 * Runtime report for the `node` running hm: manager, EOL status and Active LTS (cached, else one
 * bounded fetch). On Windows an MSI install in `%ProgramFiles%\nodejs` is matched to WinGet with a
 * read-only `winget list` probe.
 *
 * @param {Parameters<typeof getNodeLtsInfo>[0] & { nodeVersion?: string, execPath?: string, platform?: string, ltsInfo?: ReturnType<typeof getNodeLtsInfo>, probeWinget?: boolean, runCapture?: any, osPkgResolver?: any, realpathSync?: any, existsSync?: any, cwd?: string | null, readFileSync?: any }} [opts]
 */
export async function resolveNodeRuntime(opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const env = opts.env || process.env;
  const execPath = opts.execPath ?? process.execPath;
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  // A sandbox session (HM_SANDBOX_ROOT) or HM_DISABLE_HOST_DISCOVERY never runs host probes.
  const hostProbes = hostProbesAllowed() && hostProbesAllowed(env);
  // A distro `node` (`/usr/bin/node`) needs the OS package owner (dpkg/rpm/pacman/apk, read-only and bounded).
  // Pass `osPkgResolver: null` to skip the queries (the TUI refines ownership in its worker thread).
  let osPkgResolver = opts.osPkgResolver;
  if (osPkgResolver === undefined && hostProbes && platform !== 'win32' && platform === process.platform) {
    osPkgResolver = await import('./utilities.js')
      .then((m) => m.createOsPackageOwnerResolver({ platform }))
      .catch(() => null);
  }
  const classifyOpts = { ...opts, env, platform, osPkgResolver };
  let manager = classifyNodeManager(execPath, classifyOpts);
  // Only an MSI install that nothing else claims (nvm-windows, Chocolatey) needs the WinGet probe.
  const wantsWinget =
    platform === 'win32' &&
    manager.id === 'official' &&
    opts.probeWinget !== false &&
    (hostProbes || typeof opts.runCapture === 'function') &&
    isProgramFilesNode(execPath, env) &&
    !isOfflineMode({ env, offline: opts.offline });
  const [lts, wingetPackageId] = await Promise.all([
    opts.ltsInfo ?? getNodeLtsInfo({ ...opts, env, now }),
    wantsWinget
      ? probeWingetNodePackage({ signal: opts.signal, env, runCapture: opts.runCapture }).catch(() => null)
      : Promise.resolve(null),
  ]);
  if (wingetPackageId) manager = classifyNodeManager(execPath, { ...classifyOpts, wingetPackageId });
  return buildNodeRuntimeReport({
    nodeVersion: opts.nodeVersion ?? process.versions.node,
    execPath,
    manager,
    lts,
    now,
    platform,
  });
}

/**
 * Re-classify a `system` (distro) Node.js with the OS package owner and rebuild its upgrade plan.
 * The TUI runs this inside the Doctor worker thread, because the owner queries are synchronous.
 * @param {ReturnType<typeof buildNodeRuntimeReport>} report
 * @param {{ osPkgResolver?: any, platform?: string }} [opts]
 */
export function refineNodeRuntimeOwner(report, opts = {}) {
  if (!report || report.manager?.id !== 'system' || !report.execPath || !opts.osPkgResolver) return report;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const manager = classifyNodeManager(report.execPath, { platform, osPkgResolver: opts.osPkgResolver });
  if (manager.id === report.manager.id) return report;
  return { ...report, manager, upgrade: buildNodeUpgradePlan(manager, { ltsMajor: report.lts?.activeMajor ?? null, ltsVersion: report.lts?.activeVersion ?? null, platform }) };
}

/**
 * One-line summary such as `v22.11.0 · nvm · EOL 2027-04-30 (approaching) · Active LTS v24.12.0`.
 * @param {ReturnType<typeof buildNodeRuntimeReport> | null | undefined} report
 */
export function formatNodeRuntimeSummary(report) {
  if (!report || !report.version) return 'unknown';
  const parts = [`v${report.version}`, report.manager?.label || 'unknown'];
  if (report.eol?.isEol) parts.push(`EOL since ${report.eol.date || 'unknown date'}`);
  else if (report.eol?.approaching && report.eol.date) parts.push(`EOL ${report.eol.date}`);
  if (report.lts?.activeVersion) {
    parts.push(`Active LTS v${report.lts.activeVersion}${report.version === report.lts.activeVersion ? ' (current)' : ''}`);
  } else {
    parts.push(report.lts?.status === 'offline' ? 'LTS unknown (offline)' : 'LTS unknown');
  }
  return parts.join(' · ');
}
