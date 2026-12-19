import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describePythonUtilityPackageOwner } from '../python-tool-owner.js';
import { getSandboxProbeGuard, loadSandboxOsPkgOwners, resolveSandboxOsPkgOwner } from '../sandbox-probes.js';
import { CTRL_CHAR_RE, HOME, MAX_PROBE_BUFFER_BYTES, readSafeRegularJsonFile } from './paths.js';

/** Utility sources owned by an OS package manager: hm never auto-updates these (sudo / system state). */
export const OS_MANAGED_UTILITY_SOURCES = Object.freeze([
  'apt',
  'dnf',
  'yum',
  'zypper',
  'rpm',
  'pacman',
  'apk',
  'snap',
  'nix',
  'port',
  'system',
]);
const OS_MANAGED_UTILITY_SOURCE_SET = new Set(OS_MANAGED_UTILITY_SOURCES);

export function isOsManagedUtilitySource(source) {
  return typeof source === 'string' && OS_MANAGED_UTILITY_SOURCE_SET.has(source);
}

const OS_PKG_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9.+_@-]{0,127}$/;
const OS_PKG_PROBE_TIMEOUT_MS = 1500;
const OS_PKG_PROBE_ENV = Object.freeze({ PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C', LANG: 'C' });
const OS_PKG_CACHE_TTL_MS = 10 * 60 * 1000;
// Total wall time one scan may spend in ownership queries before the rest fall back to `system`.
const OS_PKG_PROBE_BUDGET_MS = 3000;
export const TRUSTED_BREW_PREFIXES = new Set(['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew']);
const OS_SYSTEM_BIN_PREFIXES = ['/usr/bin/', '/bin/', '/usr/sbin/', '/sbin/'];
const sharedOsPkgOwnerCache = new Map();

function isSafeOsPkgName(name) {
  return typeof name === 'string' && OS_PKG_NAME_RE.test(name);
}

function toPosixAbsPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || CTRL_CHAR_RE.test(rawPath)) return null;
  return path.posix.normalize(rawPath);
}

/**
 * Classify a POSIX executable path by OS-package-manager prefix:
 * `snap` (/snap/), `nix` (/nix/store/, /run/current-system/), `port` (/opt/local/), `system` (/usr/bin etc.).
 */
export function detectOsPackagePrefix(rawPath) {
  const p = toPosixAbsPath(rawPath);
  if (!p) return null;
  if (p.startsWith('/snap/')) return 'snap';
  if (p.startsWith('/nix/store/') || p.startsWith('/run/current-system/')) return 'nix';
  if (p.startsWith('/opt/local/bin/') || p.startsWith('/opt/local/sbin/')) return 'port';
  if (OS_SYSTEM_BIN_PREFIXES.some((prefix) => p.startsWith(prefix))) return 'system';
  return null;
}

const MAX_SYMLINK_HOPS = 8;

/**
 * Return the first OS-package-owned path in the symlink chain of `rawPath` (itself included), or null.
 * The first hop wins over the final realpath: Debian's `/usr/bin/fdfind` points into `/usr/lib/`, and
 * `/snap/bin/*` points at `/usr/bin/snap`, so the fully resolved path names the wrong owner or none.
 */
export function resolveOsPackageTarget(rawPath, { realpathSync, readlinkSync }) {
  let cur = toPosixAbsPath(rawPath);
  for (let hop = 0; cur && hop < MAX_SYMLINK_HOPS; hop++) {
    if (detectOsPackagePrefix(cur)) return cur;
    if (!readlinkSync) break;
    try {
      cur = toPosixAbsPath(path.posix.resolve(path.posix.dirname(cur), String(readlinkSync(cur))));
    } catch {
      break;
    }
  }
  // Symlinked parent directories are invisible to readlink on the full path.
  try {
    const real = toPosixAbsPath(realpathSync(rawPath));
    if (real && detectOsPackagePrefix(real)) return real;
  } catch {
    // Unresolvable path or broken symlink: no OS package target.
  }
  return null;
}

function firstOutputLine(stdout) {
  if (typeof stdout !== 'string') return '';
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (t) return t;
  }
  return '';
}

function parseDpkgOwner(stdout) {
  if (typeof stdout !== 'string') return null;
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('diversion ')) continue;
    const idx = t.indexOf(': /');
    if (idx <= 0) continue;
    // `pkg: /path`, `pkg:amd64: /path`, or `pkg-a, pkg-b: /path`
    const name = t.slice(0, idx).split(',')[0].trim().split(':')[0];
    if (isSafeOsPkgName(name)) return name;
  }
  return null;
}

function parseSingleNameOwner(stdout) {
  const name = firstOutputLine(stdout);
  return isSafeOsPkgName(name) ? name : null;
}

function parseApkOwner(stdout) {
  const m = firstOutputLine(stdout).match(/ is owned by (\S+)$/);
  if (!m) return null;
  // `ripgrep-14.1.1-r0` -> `ripgrep`
  const name = m[1].replace(/-\d[^-]*-r\d+$/, '');
  return isSafeOsPkgName(name) ? name : null;
}

function parsePortOwner(stdout) {
  const m = firstOutputLine(stdout).match(/ is provided by: (\S+)$/);
  return m && isSafeOsPkgName(m[1]) ? m[1] : null;
}

// Absolute, root-owned query tool locations only: never resolve a package-query tool through PATH.
const OS_PKG_QUERY_TOOLS = Object.freeze([
  { id: 'dpkg', bins: ['/usr/bin/dpkg'], args: (p) => ['-S', p], parse: parseDpkgOwner },
  { id: 'rpm', bins: ['/usr/bin/rpm', '/bin/rpm'], args: (p) => ['-qf', '--qf', '%{NAME}\n', p], parse: parseSingleNameOwner },
  { id: 'pacman', bins: ['/usr/bin/pacman'], args: (p) => ['-Qoq', p], parse: parseSingleNameOwner },
  { id: 'apk', bins: ['/sbin/apk', '/usr/sbin/apk', '/usr/bin/apk'], args: (p) => ['info', '--who-owns', p], parse: parseApkOwner },
]);
const PORT_QUERY_TOOL = Object.freeze({
  id: 'port',
  bins: ['/opt/local/bin/port'],
  args: (p) => ['provides', p],
  parse: parsePortOwner,
});
const RPM_FRONTENDS = Object.freeze([
  { manager: 'zypper', bins: ['/usr/bin/zypper'] },
  { manager: 'dnf', bins: ['/usr/bin/dnf', '/usr/bin/dnf5'] },
  { manager: 'yum', bins: ['/usr/bin/yum'] },
]);

function defaultOsPkgProbeRunner(cmd, args) {
  return spawnSync(cmd, args, {
    shell: false,
    encoding: 'utf8',
    timeout: OS_PKG_PROBE_TIMEOUT_MS,
    env: { ...OS_PKG_PROBE_ENV },
    maxBuffer: MAX_PROBE_BUFFER_BYTES,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function parseNixStorePackage(posixPath) {
  const m = typeof posixPath === 'string' ? posixPath.match(/^\/nix\/store\/[a-z0-9]{32}-([^/]+)\//) : null;
  if (!m) return null;
  const name = m[1].replace(/-\d[A-Za-z0-9.+_]*(?:-(?:bin|out|dev|man))?$/, '');
  return isSafeOsPkgName(name) ? name : null;
}

/**
 * Create a per-scan resolver that maps an executable path to the OS package manager that owns it.
 *
 * Probes run with `shell: false`, a fixed minimal env, absolute query-tool paths, and a short timeout.
 * Results are cached per path; a missing query tool (ENOENT) is remembered so it is never spawned twice.
 * `opts.runner(cmd, args)` (spawnSync-shaped result) and `opts.existsSync` are injectable for tests.
 *
 * @feature subprocess
 * @boundary Executes read-only OS package ownership queries (dpkg -S, rpm -qf, pacman -Qoq, apk info --who-owns, port provides).
 * @returns {{ resolve: (activePath: string) => ({ manager: string, packageName: string | null } | null) }}
 */
export function createOsPackageOwnerResolver(opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const injectedRunner = typeof opts.runner === 'function' ? opts.runner : null;
  const runner = injectedRunner || defaultOsPkgProbeRunner;
  const existsSyncFn = typeof opts.existsSync === 'function' ? opts.existsSync : fs.existsSync;
  const realpathSyncFn = typeof opts.realpathSync === 'function' ? opts.realpathSync : fs.realpathSync;
  const env = opts.env || process.env;
  const sandboxGuard = getSandboxProbeGuard(env);
  const probesEnabled = opts.probes !== false && platform !== 'win32';
  const useSharedCache = !sandboxGuard && !injectedRunner && typeof opts.existsSync !== 'function' && platform === process.platform;
  const cache = useSharedCache ? sharedOsPkgOwnerCache : new Map();
  const sandboxOwnersMap = platform !== 'win32' ? loadSandboxOsPkgOwners(env, sandboxGuard, (f) => readSafeRegularJsonFile(f, opts)) : null;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const readlinkSyncFn = typeof opts.readlinkSync === 'function' ? opts.readlinkSync : fs.readlinkSync;
  const budgetMs = Number.isFinite(opts.budgetMs) && opts.budgetMs >= 0 ? opts.budgetMs : OS_PKG_PROBE_BUDGET_MS;
  const missingBins = new Set();
  let rpmFrontend;
  let preferredToolId = null;
  let spentMs = 0;
  // Every answer of this scan, inconclusive ones too: a path is never queried twice by one resolver.
  const scanLocal = new Map();
  // Set when a probe timed out, failed to spawn, or the scan budget ran out: that answer is not cached.
  let inconclusive = false;

  const runTool = (tool, targetPath) => {
    for (const bin of tool.bins) {
      if (missingBins.has(bin)) continue;
      if (spentMs >= budgetMs) {
        inconclusive = true;
        return { ran: false, name: null };
      }
      let res = null;
      const startedAt = now();
      try {
        res = runner(bin, tool.args(targetPath));
      } catch {
        res = null;
      }
      spentMs += Math.max(0, now() - startedAt);
      if (!res || res.error?.code === 'ENOENT') {
        missingBins.add(bin);
        continue;
      }
      if (res.error) {
        // Timeout or spawn failure: stop querying this path instead of trying more candidates.
        inconclusive = true;
        return { ran: false, name: null };
      }
      if (res.status !== 0) return { ran: true, name: null };
      return { ran: true, name: tool.parse(typeof res.stdout === 'string' ? res.stdout : String(res.stdout ?? '')) };
    }
    return { ran: false, name: null };
  };

  const resolveRpmFrontend = () => {
    if (rpmFrontend === undefined) {
      rpmFrontend = 'rpm';
      for (const fe of RPM_FRONTENDS) {
        let found = false;
        try {
          found = fe.bins.some((b) => Boolean(existsSyncFn(b)));
        } catch {
          found = false;
        }
        if (found) {
          rpmFrontend = fe.manager;
          break;
        }
      }
    }
    return rpmFrontend;
  };

  const candidatePaths = (posixPath) => {
    const out = [posixPath];
    const add = (p) => {
      if (p && !out.includes(p) && detectOsPackagePrefix(p) === 'system') out.push(p);
    };
    try {
      add(toPosixAbsPath(realpathSyncFn(posixPath)));
    } catch {
      // Unresolvable symlink: fall back to the lexical path candidates.
    }
    // Merged-/usr distros record a file under only one of /bin/x and /usr/bin/x.
    for (const p of out.slice()) {
      add(p.startsWith('/usr/') ? p.slice(4) : `/usr${p}`);
    }
    return out.slice(0, 4);
  };

  const querySystemOwner = (posixPath) => {
    if (!probesEnabled || platform !== 'linux') return { manager: 'system', packageName: null };
    const tools = [...OS_PKG_QUERY_TOOLS].sort(
      (a, b) => Number(b.id === preferredToolId) - Number(a.id === preferredToolId)
    );
    const candidates = candidatePaths(posixPath);
    for (const tool of tools) {
      for (const cand of candidates) {
        const res = runTool(tool, cand);
        if (inconclusive) return { manager: 'system', packageName: null };
        if (!res.ran) break;
        if (res.name) {
          preferredToolId = tool.id;
          const manager = tool.id === 'dpkg' ? 'apt' : tool.id === 'rpm' ? resolveRpmFrontend() : tool.id;
          return { manager, packageName: res.name };
        }
      }
    }
    return { manager: 'system', packageName: null };
  };

  const compute = (posixPath) => {
    const kind = detectOsPackagePrefix(posixPath);
    if (kind === 'snap') {
      // /snap/bin/<snap> and /snap/bin/<snap>.<app> link to the snap launcher; an alias (rg) links to
      // `<snap>.<app>` (ripgrep.rg). Anything else: no package name, so no guessed command.
      let name = null;
      try {
        const target = String(readlinkSyncFn(posixPath));
        const own = path.posix.basename(posixPath);
        name = (target.includes('/') ? (path.posix.basename(target) === 'snap' ? own : '') : target).split('.')[0];
      } catch {
        // Non-symlink or unreadable snap entry: report snap with unknown package name.
      }
      return { manager: 'snap', packageName: isSafeOsPkgName(name) ? name : null };
    }
    if (kind === 'port') {
      const res = probesEnabled ? runTool(PORT_QUERY_TOOL, posixPath) : { name: null };
      return { manager: 'port', packageName: res.name };
    }
    if (kind === 'system') return querySystemOwner(posixPath);
    if (kind === 'nix') {
      let nixPath = posixPath;
      if (!nixPath.startsWith('/nix/store/')) {
        // /run/current-system/... resolves into the store, which carries the package name.
        try {
          const real = toPosixAbsPath(realpathSyncFn(posixPath));
          if (real && real.startsWith('/nix/store/')) nixPath = real;
        } catch {
          // Unresolvable /run/current-system path: report nix without package name.
        }
      }
      return { manager: 'nix', packageName: parseNixStorePackage(nixPath) };
    }
    // A symlink from elsewhere (/usr/local/bin, ~/.local/bin, ~/.nix-profile) into an OS package path.
    const target = resolveOsPackageTarget(posixPath, { realpathSync: realpathSyncFn, readlinkSync: readlinkSyncFn });
    return target ? compute(target) : null;
  };

  return {
    resolve(activePath) {
      if (platform === 'win32') return null;
      const posixPath = toPosixAbsPath(activePath);
      if (!posixPath) return null;
      const sandboxOwner = resolveSandboxOsPkgOwner(sandboxOwnersMap, sandboxGuard, posixPath, realpathSyncFn);
      if (sandboxOwner) return sandboxOwner;
      if (scanLocal.has(posixPath)) return scanLocal.get(posixPath);
      const hit = cache.get(posixPath);
      if (hit) {
        const age = useSharedCache ? now() - hit.at : 0;
        if (!useSharedCache || (age >= 0 && age < OS_PKG_CACHE_TTL_MS)) return hit.value;
      }
      inconclusive = false;
      const value = compute(posixPath);
      scanLocal.set(posixPath, value);
      // A probe-less (cache-only) or inconclusive answer must not mask a later real probe.
      const needsProbe = Boolean(value) && (value.manager === 'system' || value.manager === 'port');
      if (!inconclusive && (probesEnabled || !needsProbe)) cache.set(posixPath, { value, at: now() });
      return value;
    },
  };
}

/**
 * Build the exact copyable upgrade command for an OS-/externally-managed utility, or null when no
 * precise command exists (unknown package name, plain `rpm`, or generic `system`).
 */
export function buildUtilityUpdateGuidance(source, packageName, opts = {}) {
  const pkg = isSafeOsPkgName(packageName) ? packageName : null;
  if (source === 'nix') {
    // Only NixOS has one known command. A user profile may be nix-env, `nix profile`, or home-manager,
    // and nix-darwin uses darwin-rebuild: no command is better than a wrong one.
    return opts.nixSystemProfile ? 'sudo nixos-rebuild switch --upgrade' : null;
  }
  if (!pkg) return null;
  switch (source) {
    case 'apt':
      return `sudo apt update && sudo apt install --only-upgrade ${pkg}`;
    case 'dnf':
      return `sudo dnf upgrade ${pkg}`;
    case 'yum':
      return `sudo yum update ${pkg}`;
    case 'zypper':
      return `sudo zypper update ${pkg}`;
    case 'pacman':
      return `sudo pacman -Syu ${pkg}`;
    case 'apk':
      return `sudo apk upgrade ${pkg}`;
    case 'snap':
      return `sudo snap refresh ${pkg}`;
    case 'port':
      return `sudo port selfupdate && sudo port upgrade ${pkg}`;
    case 'brew':
      return `brew upgrade ${pkg}`;
    case 'scoop':
      return opts.scoopGlobal ? `scoop update ${pkg} --global` : `scoop update ${pkg}`;
    case 'choco':
      return `choco upgrade ${pkg} -y`;
    default:
      return null;
  }
}

const BREW_KEG_FORMULA_RE = /^(.*?)\/Cellar\/([A-Za-z0-9][A-Za-z0-9@._+-]*)\/[^/]+\//;

/**
 * Resolve the Homebrew keg that owns `activePath` (never a cask): `{ formula, prefix }`, where
 * `prefix` is the Homebrew prefix that holds the Cellar.
 */
export function resolveBrewKeg(activePath, opts = {}) {
  const realpathSyncFn = typeof opts.realpathSync === 'function' ? opts.realpathSync : fs.realpathSync;
  const paths = [activePath];
  try {
    paths.push(realpathSyncFn(activePath));
  } catch {
    // Missing or unreadable symlink: inspect the raw path only.
  }
  for (const p of paths) {
    if (typeof p !== 'string') continue;
    const slash = p.replace(/\\/g, '/');
    if (slash.includes('/Caskroom/')) return null;
    const m = slash.match(BREW_KEG_FORMULA_RE);
    if (m && isSafeOsPkgName(m[2])) return { formula: m[2], prefix: m[1] };
  }
  // No keg evidence (e.g. a pip script dropped into the brew prefix): do not guess a formula.
  return null;
}

/** Resolve the Scoop app that owns a `scoop/shims/<cmd>` shim from its sibling `.shim` file. */
export function resolveScoopApp(activePath, opts = {}) {
  if (typeof activePath !== 'string' || !activePath) return null;
  const readFileSyncFn = typeof opts.readFileSync === 'function' ? opts.readFileSync : fs.readFileSync;
  const shimFile = activePath.replace(/\.[A-Za-z0-9]+$/, '') + '.shim';
  let text = '';
  try {
    text = String(readFileSyncFn(shimFile, 'utf8')).slice(0, 4096);
  } catch {
    return null;
  }
  const m = text.replace(/\\/g, '/').match(/\/scoop\/apps\/([A-Za-z0-9][A-Za-z0-9.+_-]*)\//i);
  return m && isSafeOsPkgName(m[1]) ? m[1] : null;
}

export function isGlobalScoopPath(activePath) {
  return typeof activePath === 'string' && /[\\/]programdata[\\/]/i.test(activePath);
}

/**
 * Describe who owns an installed utility and how to upgrade it by hand.
 * @returns {{ osPackageManager: string | null, osPackageName: string | null, updateGuidance: string | null }}
 */
export function describeUtilityPackageOwner(u, source, activePath, opts = {}) {
  const none = { osPackageManager: null, osPackageName: null, updateGuidance: null };
  if (!activePath || typeof source !== 'string') return none;
  if (isOsManagedUtilitySource(source)) {
    const owner = opts.osPkgResolver && typeof opts.osPkgResolver.resolve === 'function' ? opts.osPkgResolver.resolve(activePath) : null;
    const packageName = owner && owner.manager === source ? owner.packageName : null;
    const posixPath = toPosixAbsPath(activePath);
    return {
      osPackageManager: source,
      osPackageName: packageName,
      updateGuidance: buildUtilityUpdateGuidance(source, packageName, {
        nixSystemProfile:
          (typeof opts.platform === 'string' ? opts.platform : process.platform) === 'linux' &&
          Boolean(posixPath && posixPath.startsWith('/run/current-system/')),
      }),
    };
  }
  if (source === 'brew') {
    const formula = resolveBrewKeg(activePath, opts)?.formula || null;
    return { osPackageManager: 'brew', osPackageName: formula, updateGuidance: buildUtilityUpdateGuidance('brew', formula) };
  }
  if (source === 'scoop') {
    const app = resolveScoopApp(activePath, opts);
    return {
      osPackageManager: 'scoop',
      osPackageName: app,
      updateGuidance: buildUtilityUpdateGuidance('scoop', app, { scoopGlobal: isGlobalScoopPath(activePath) }),
    };
  }
  if (source === 'choco') {
    // A Chocolatey shim does not record its package, and `choco upgrade <id>` installs an id that is
    // absent: only an explicit catalog `chocoPkg` yields a command, never a guess from the command name.
    const guess = isSafeOsPkgName(u?.chocoPkg) ? u.chocoPkg : null;
    return { osPackageManager: 'choco', osPackageName: guess, updateGuidance: buildUtilityUpdateGuidance('choco', guess) };
  }
  return describePythonUtilityPackageOwner(u, activePath, opts, HOME) || none;
}
