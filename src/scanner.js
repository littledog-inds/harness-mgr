import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { HARNESS_CATALOG, getEffectiveCatalog } from './catalog.js';
import { loadConfig } from './config.js';
import { getHostArch, detectHarnessArch, evaluateArchMatch, inspectShebangRuntime } from './arch.js';
import { IS_WIN, IS_WSL, getPlatformLabel, isHomebrewCellarPath, normalizeFsPath } from './platform.js';
import {
  buildSafeCmdBatchArgs,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  resolveWindowsNpmNodeShim,
  resolveWindowsTaskkillExe,
} from './updater.js';
import {
  readVersionCache,
  getCachedInstalledVersion,
  recordInstalledVersionCache,
  hydrateHarnessesFromVersionCache,
} from './versions.js';

const HOME = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
const PROGRAM_FILES = process.env.ProgramFiles || 'C:\\Program Files';

function normalizeDir(dir) {
  return normalizeFsPath(dir);
}

function isWindowsMountInWsl(dir) {
  return IS_WSL && /^\/mnt\/[a-z](?:\/|$)/i.test(String(dir || '').trim());
}

function isExecutableFile(candidate) {
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (!IS_WIN) return (st.mode & 0o111) !== 0;
    return true;
  } catch {
    return false;
  }
}

function getPathDirInfo(pathDirsOverride = null) {
  const rawDirs = Array.isArray(pathDirsOverride)
    ? pathDirsOverride
    : (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  const dirs = [];
  const dirSet = new Set();
  for (const raw of rawDirs) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.replace(/^"|"$/g, '').trim();
    if (!cleaned || isWindowsMountInWsl(cleaned)) continue;
    const norm = normalizeDir(cleaned);
    if (!norm || dirSet.has(norm)) continue;
    dirSet.add(norm);
    dirs.push(cleaned);
  }
  return { dirs, dirSet };
}

/**
 * Resolve optional discovery-root overrides for `scanHostHarnesses` / `scanHostHarnessesFast`
 * so benchmarks and tests can run against fixture-only roots with zero host directory leakage.
 */
function resolveDiscoveryRoots(opts = {}) {
  const dr = opts?.discoveryRoots && typeof opts.discoveryRoots === 'object' ? opts.discoveryRoots : null;
  const isolateHost = Boolean(opts?.disableHostDiscoveryRoots || dr);

  const pathDirs = Array.isArray(opts?.pathDirs)
    ? opts.pathDirs
    : Array.isArray(dr?.pathDirs)
      ? dr.pathDirs
      : isolateHost
        ? []
        : null;

  const knownBinDirs = Array.isArray(opts?.knownBinDirs)
    ? opts.knownBinDirs
    : Array.isArray(dr?.knownBinDirs)
      ? dr.knownBinDirs
      : isolateHost
        ? []
        : null;

  const rawNpmPrefixDirs = Array.isArray(opts?.npmPrefixDirs)
    ? opts.npmPrefixDirs
    : Array.isArray(dr?.npmPrefixDirs)
      ? dr.npmPrefixDirs
      : null;

  const rawNpmNodeModulesDirs = Array.isArray(opts?.npmNodeModulesDirs)
    ? opts.npmNodeModulesDirs
    : Array.isArray(dr?.npmNodeModulesDirs)
      ? dr.npmNodeModulesDirs
      : null;

  const artifactDirs = Array.isArray(opts?.artifactDirs)
    ? opts.artifactDirs
    : Array.isArray(dr?.artifactDirs)
      ? dr.artifactDirs
      : isolateHost
        ? []
        : null;

  let npmRoots = null;
  let npmBinDirs = null;
  if (rawNpmNodeModulesDirs !== null || rawNpmPrefixDirs !== null || isolateHost) {
    npmRoots = [];
    npmBinDirs = [];
    for (const prefix of rawNpmPrefixDirs || []) {
      if (typeof prefix !== 'string' || !prefix.trim()) continue;
      const p = prefix.trim();
      if (IS_WIN) {
        npmRoots.push(path.join(p, 'node_modules'));
        npmBinDirs.push(p);
      } else {
        npmRoots.push(path.join(p, 'lib', 'node_modules'));
        npmBinDirs.push(path.join(p, 'bin'));
      }
    }
    for (const nmDir of rawNpmNodeModulesDirs || []) {
      if (typeof nmDir !== 'string' || !nmDir.trim()) continue;
      const d = nmDir.trim();
      npmRoots.push(d);
      const norm = d.replace(/\\/g, '/').replace(/\/+$/, '');
      if (IS_WIN) {
        npmBinDirs.push(path.dirname(d));
      } else if (norm.endsWith('/lib/node_modules')) {
        npmBinDirs.push(path.resolve(d, '..', '..', 'bin'));
      } else {
        npmBinDirs.push(path.dirname(d));
      }
    }
  }

  return {
    isolateHost,
    pathDirs,
    knownBinDirs,
    npmRoots,
    npmBinDirs,
    artifactDirs,
  };
}

function resolveRealPathLower(filePath) {
  if (!filePath) return '';
  try {
    const real = fs.realpathSync(filePath);
    return IS_WIN ? real.toLowerCase() : real;
  } catch {
    return normalizeDir(filePath);
  }
}

function listNvmBinDirs() {
  const root = path.join(HOME, '.nvm', 'versions', 'node');
  try {
    if (!fs.existsSync(root)) return [];
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((ver) => path.join(root, ver, 'bin'));
  } catch {
    return [];
  }
}

/**
 * Standard install locations checked first for off-PATH & orphaned harness detection (Windows + Linux/WSL/macOS).
 */
export function getKnownInstallDirs(harness = null, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  const home = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : HOME;
  const joinPath = isWin ? path.win32.join : path.posix.join;

  const candidates = isWin
    ? [
        joinPath(home, '.local', 'bin'),
        joinPath(LOCAL_APPDATA, 'agy', 'bin'),
        joinPath(LOCAL_APPDATA, 'hermes', 'bin'),
        joinPath(LOCAL_APPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'),
        joinPath(home, '.pi', 'agent', 'bin'),
        joinPath(home, '.grok', 'bin'),
        joinPath(LOCAL_APPDATA, 'opencode2', 'node_modules', '.bin'),
        joinPath(home, '.herdr', 'packages', 'standalone', 'current'),
        joinPath(LOCAL_APPDATA, 'Programs', 'Herdr', 'bin'),
        joinPath(APPDATA, 'npm'),
        joinPath(home, '.bun', 'bin'),
        joinPath(home, '.cargo', 'bin'),
        joinPath(home, 'scoop', 'shims'),
        joinPath(LOCAL_APPDATA, 'Microsoft', 'WinGet', 'Links'),
        joinPath(PROGRAM_FILES, 'cursor', 'resources', 'app', 'bin'),
        joinPath(LOCAL_APPDATA, 'Programs', 'cursor', 'resources', 'app', 'bin'),
        joinPath(LOCAL_APPDATA, 'Programs', 'Windsurf', 'bin'),
        joinPath(LOCAL_APPDATA, 'Programs', 'Microsoft VS Code', 'bin', 'copilot-shim'),
        joinPath(LOCAL_APPDATA, 'Programs', 'Goose', 'bin'),
      ]
    : [
        joinPath(home, '.local', 'bin'),
        joinPath(home, '.opencode', 'bin'),
        joinPath(home, '.npm-global', 'bin'),
        joinPath(home, '.bun', 'bin'),
        joinPath(home, '.cargo', 'bin'),
        joinPath(home, '.volta', 'bin'),
        joinPath(home, '.local', 'share', 'mise', 'shims'),
        joinPath(home, '.asdf', 'shims'),
        joinPath(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
        joinPath(home, '.nvm', 'current', 'bin'),
        ...(!opts.platform && !opts.homeDir ? listNvmBinDirs() : []),
        ...(!opts.platform ? [path.dirname(process.execPath)] : []),
        joinPath(home, '.pi', 'agent', 'bin'),
        joinPath(home, '.grok', 'bin'),
        joinPath(home, '.herdr', 'packages', 'standalone', 'current'),
        joinPath(home, '.hermes', 'bin'),
        ...(isMac
          ? [
              '/Applications/Cursor.app/Contents/Resources/app/bin',
              '/Applications/Visual Studio Code.app/Contents/Resources/app/bin',
              '/Applications/Windsurf.app/Contents/Resources/app/bin',
              '/Applications/Antigravity.app/Contents/Resources/app/bin',
            ]
          : []),
        '/usr/local/bin',
        '/usr/bin',
        '/home/linuxbrew/.linuxbrew/bin',
        '/opt/homebrew/bin',
        '/snap/bin',
      ];

  const all = [...candidates, ...(harness?.knownDirs || [])];
  const out = [];
  const seen = new Set();
  for (const dir of all) {
    if (!dir || (!opts.platform && isWindowsMountInWsl(dir))) continue;
    const norm = opts.platform
      ? (isWin ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '') || '/')
      : normalizeDir(dir);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(dir);
  }
  return out;
}

/**
 * Resolve the platform-appropriate install command for a catalog harness.
 */
export function resolveInstallAction(harness, opts = {}) {
  if (!harness) return null;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  if (isWin) return harness.defaultInstall || null;

  if (isMac && harness.installMac) {
    return harness.installMac;
  }
  if (harness.wslInstall) {
    return {
      label: harness.wslInstall,
      cmd: 'bash',
      args: ['-lc', harness.wslInstall],
    };
  }
  if (harness.npmPackages?.[0]) {
    const pkg = harness.npmPackages[0];
    return {
      label: `npm install -g ${pkg}@latest`,
      cmd: 'npm',
      args: ['install', '-g', `${pkg}@latest`],
    };
  }
  if (harness.defaultInstall?.cmd && harness.defaultInstall.cmd !== 'pwsh' && harness.defaultInstall.cmd !== 'winget') {
    return harness.defaultInstall;
  }
  const platformLabel =
    typeof opts.platform === 'string'
      ? isMac
        ? 'macOS'
        : platform === 'linux'
          ? 'Linux'
          : platform
      : getPlatformLabel();
  return { label: `Manual install on ${platformLabel}`, cmd: null, args: [] };
}

/**
 * Run a short probe command with timeout and capture stdout + stderr.
 * Kills the entire process tree on timeout so lingering child processes cannot hang the CLI.
 */
export function execCapture(cmd, args = [], opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 4500;
  const encoding = opts.encoding || 'utf8';
  const signal = opts.signal || null;
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: -1, stdout: '', stderr: '', timedOut: false, aborted: true, error: 'aborted' });
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;
    let timer = null;
    let onAbort = null;

    const finish = (code, timedOut = false, error = null, aborted = false) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
        onAbort = null;
      }
      const outBuf = Buffer.concat(outChunks);
      const errBuf = Buffer.concat(errChunks);
      const stdout = encoding === 'utf16le'
        ? (outBuf.includes(0) ? outBuf.toString('utf16le') : outBuf.toString('utf8'))
        : outBuf.toString('utf8');
      const stderr = errBuf.toString('utf8');
      resolve({ code, stdout, stderr, timedOut, ...(aborted ? { aborted: true } : {}), error });
    };

    try {
      const child = spawn(cmd, args, {
        windowsHide: true,
        shell: false,
        detached: !IS_WIN,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: opts.cwd,
        env: opts.env || process.env,
        windowsVerbatimArguments: Boolean(opts.windowsVerbatimArguments),
      });

      const killTree = () => {
        try {
          if (IS_WIN && child.pid) {
            const taskkillExe = resolveWindowsTaskkillExe();
            if (taskkillExe) {
              const tk = spawn(taskkillExe, ['/PID', String(child.pid), '/T', '/F'], {
                windowsHide: true,
                stdio: 'ignore',
              });
              tk.on('error', () => {
                try { child.kill(); } catch {}
              });
            } else {
              try { child.kill(); } catch {}
            }
          } else if (child.pid) {
            try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
          }
        } catch {
          try { child.kill(); } catch {}
        }
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
      };

      if (signal) {
        onAbort = () => {
          killTree();
          finish(-1, false, 'aborted', true);
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        killTree();
        finish(-1, true, 'timeout');
      }, timeoutMs);

      child.stdout?.on('data', (d) => {
        if (outLen < 65536) {
          outChunks.push(d);
          outLen += d.length;
        }
      });
      child.stderr?.on('data', (d) => {
        if (errLen < 65536) {
          errChunks.push(d);
          errLen += d.length;
        }
      });
      child.on('error', (err) => {
        finish(-1, false, err.message);
      });
      child.on('close', (code) => {
        finish(code ?? 0, false, null);
      });
    } catch (err) {
      finish(-1, false, err.message);
    }
  });
}

/**
 * Extract a clean semver-ish string (e.g., 2.1.337, 0.174.0-beta.1) from version output.
 */
export function parseVersionString(text) {
  if (!text) return null;
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '');
  const m = clean.match(/\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return m ? m[1] : null;
}

/**
 * Walk PATH directories in order and find ALL executable hits for a command name.
 * Deduplicates same-directory shim triplets (.exe/.cmd/.ps1) into one entry per directory.
 */
function findAllOnPath(commandName, pathDirs = null) {
  const dirs = pathDirs || getPathDirInfo().dirs;
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  const hits = [];
  const seenDirs = new Set();

  for (const dir of dirs) {
    if (isWindowsMountInWsl(dir)) continue;
    const normDir = normalizeDir(dir);
    if (!normDir || seenDirs.has(normDir)) continue;

    for (const ext of exts) {
      const candidate = path.join(dir, commandName + ext);
      if (isExecutableFile(candidate)) {
        seenDirs.add(normDir);
        hits.push({
          command: commandName,
          path: candidate,
          dir,
          ext: ext.toLowerCase(),
          offPath: false,
        });
        break;
      }
    }
  }
  return hits;
}

function computeGlobalNpmBinDir(rootDir) {
  if (IS_WIN) return path.dirname(rootDir);
  const norm = rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (norm.endsWith('/lib/node_modules')) {
    return path.resolve(rootDir, '..', '..', 'bin');
  }
  return path.dirname(rootDir);
}

function computeGlobalNpmPrefix(rootDir) {
  if (IS_WIN) return path.dirname(rootDir);
  const norm = rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (norm.endsWith('/lib/node_modules')) {
    return path.resolve(rootDir, '..', '..');
  }
  return null;
}

function addGlobalNpmRecord(map, pkgName, record) {
  let list = map.get(pkgName);
  if (!list) {
    list = [];
    map.set(pkgName, list);
  }
  const realDir = resolveRealPathLower(record.dir);
  if (list.some((existing) => resolveRealPathLower(existing.dir) === realDir)) return;
  list.push(record);
}

function findGlobalNpmRecord(globalNpm, pkgName, matchTarget = null) {
  const list = globalNpm.get(pkgName);
  if (!Array.isArray(list) || list.length === 0) return null;
  if (matchTarget) {
    const normTarget = normalizeDir(matchTarget);
    const realTarget = resolveRealPathLower(matchTarget);
    const matchesExact = (candidate) => {
      const normCand = normalizeDir(candidate);
      if (normTarget && normCand && normCand === normTarget) return true;
      const realCand = resolveRealPathLower(candidate);
      return Boolean(realTarget && realCand && realCand === realTarget);
    };
    const matchesPrefix = (candidate) => {
      const normCand = normalizeDir(candidate);
      if (normTarget && normCand && normTarget.startsWith(`${normCand}${path.sep}`)) return true;
      const realCand = resolveRealPathLower(candidate);
      return Boolean(realTarget && realCand && realTarget.startsWith(`${realCand}${path.sep}`));
    };
    if (normTarget || realTarget) {
      const byExact = list.find((rec) => matchesExact(rec.dir) || matchesExact(rec.binDir));
      if (byExact) return byExact;
      const byPrefix = list.find((rec) => matchesPrefix(rec.dir) || matchesPrefix(rec.binDir));
      if (byPrefix) return byPrefix;
      return null;
    }
  }
  return list[0];
}

/**
 * Fast read of global npm packages directly from global node_modules roots (Windows + Linux/WSL/macOS).
 * Preserves distinct records across multiple npm prefixes so shims and duplicates resolve to their exact prefix.
 */
function readGlobalNpmPackages(rootsOverride = null) {
  const map = new Map();
  const roots = Array.isArray(rootsOverride)
    ? rootsOverride
    : IS_WIN
      ? [path.join(APPDATA, 'npm', 'node_modules')]
      : [
          path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules'),
          path.join(HOME, '.npm-global', 'lib', 'node_modules'),
          '/usr/local/lib/node_modules',
          '/usr/lib/node_modules',
        ];

  const seenRoots = new Set();
  for (const root of roots) {
    const normRoot = normalizeDir(root);
    if (!normRoot || seenRoots.has(normRoot)) continue;
    seenRoots.add(normRoot);
    const rootBinDir = computeGlobalNpmBinDir(root);
    const rootNpmPrefix = computeGlobalNpmPrefix(root);
    try {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        if (entry.name.startsWith('@')) {
          const scopeDir = path.join(root, entry.name);
          try {
            for (const sub of fs.readdirSync(scopeDir, { withFileTypes: true })) {
              const pkgName = `${entry.name}/${sub.name}`;
              const pkgPath = path.join(scopeDir, sub.name, 'package.json');
              if (fs.existsSync(pkgPath)) {
                try {
                  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
                  addGlobalNpmRecord(map, pkgName, {
                    name: pkg.name || pkgName,
                    version: pkg.version || null,
                    dir: path.join(scopeDir, sub.name),
                    binDir: rootBinDir,
                    npmPrefix: rootNpmPrefix,
                  });
                } catch {}
              }
            }
          } catch {}
        } else {
          const pkgPath = path.join(root, entry.name, 'package.json');
          if (fs.existsSync(pkgPath)) {
            try {
              const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
              addGlobalNpmRecord(map, entry.name, {
                name: pkg.name || entry.name,
                version: pkg.version || null,
                dir: path.join(root, entry.name),
                binDir: rootBinDir,
                npmPrefix: rootNpmPrefix,
              });
            } catch {}
          }
        }
      }
    } catch {}
  }
  return map;
}

/**
 * Classify how a binary path was installed and detect its real package/version metadata.
 */
function classifyInstall(hit, harness, globalNpm, npmBinDirs = null) {
  const p = hit.path;
  const lower = p.toLowerCase();

  // Check VS Code copilot shim
  if (lower.includes('copilot-shim')) {
    return {
      source: 'VS Code shim',
      npmPackage: null,
      packageDir: null,
      localVersion: null,
    };
  }

  // Check global npm bin (Windows %APPDATA%\npm, or Linux/macOS symlink into node_modules)
  if (IS_WIN) {
    const rawWinNpmBins = Array.isArray(npmBinDirs) ? npmBinDirs : [path.join(APPDATA, 'npm')];
    const winNpmBinKeys = new Set();
    for (const d of rawWinNpmBins) {
      const norm = normalizeDir(d);
      if (norm) winNpmBinKeys.add(norm);
      const real = resolveRealPathLower(d);
      if (real) winNpmBinKeys.add(real);
    }
    const hitDirNorm = normalizeDir(hit.dir);
    const hitDirReal = resolveRealPathLower(hit.dir);
    const isWinNpmDir = [...winNpmBinKeys].some(
      (npmBin) =>
        (hitDirNorm && (hitDirNorm === npmBin || hitDirNorm.startsWith(`${npmBin}\\`))) ||
        (hitDirReal && (hitDirReal === npmBin || hitDirReal.startsWith(`${npmBin}\\`)))
    );
    if (isWinNpmDir) {
      let pkgName = null;
      try {
        const cmdFile = path.join(hit.dir, `${hit.command}.cmd`);
        if (fs.existsSync(cmdFile)) {
          const txt = fs.readFileSync(cmdFile, 'utf8');
          const m = txt.match(/node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/i);
          if (m) pkgName = m[1].replace(/\\/g, '/');
        }
      } catch {}
      let info = pkgName ? findGlobalNpmRecord(globalNpm, pkgName, hit.dir) : null;
      if (!pkgName) {
        // Match ONLY a catalog package present in this exact npm prefix (never borrow from another prefix)
        for (const candidate of harness.npmPackages || []) {
          const matched = findGlobalNpmRecord(globalNpm, candidate, hit.dir);
          if (matched) {
            pkgName = candidate;
            info = matched;
            break;
          }
        }
      }
      return {
        source: pkgName ? `npm (${pkgName})` : 'npm global',
        npmPackage: pkgName,
        npmPrefix: hit.dir,
        packageDir: info?.dir || null,
        localVersion: info?.version || null,
      };
    }
  } else {
    let realTarget = p;
    try { realTarget = fs.realpathSync(p); } catch {}
    const unixNm = realTarget.match(/\/node_modules\/((?:@[^/]+\/)?[^/]+)(?:\/|$)/);
    if (unixNm && !p.includes('/node_modules/.bin/')) {
      const pkgName = unixNm[1];
      const idx = realTarget.indexOf(`/node_modules/${pkgName}`);
      const resolvedPkgDir = idx >= 0 ? realTarget.slice(0, idx) + `/node_modules/${pkgName}` : null;
      const info = findGlobalNpmRecord(globalNpm, pkgName, resolvedPkgDir || hit.dir);
      let localVersion = info?.version || null;
      let pkgDir = info?.dir || resolvedPkgDir;
      if (!localVersion && pkgDir) {
        try {
          const pj = path.join(pkgDir, 'package.json');
          if (fs.existsSync(pj)) localVersion = JSON.parse(fs.readFileSync(pj, 'utf8')).version || null;
        } catch {}
      }
      // Compute exact npm prefix (parent of lib/node_modules or parent of bin)
      let npmPrefix = null;
      if (pkgDir) {
        const libIdx = pkgDir.lastIndexOf('/lib/node_modules/');
        if (libIdx > 0) npmPrefix = pkgDir.slice(0, libIdx);
      }
      return {
        source: `npm (${pkgName})`,
        npmPackage: pkgName,
        npmPrefix,
        packageDir: pkgDir,
        localVersion,
      };
    }
  }

  // Check local node_modules/.bin (e.g., AppData\Local\opencode2\node_modules\.bin or a project's .bin)
  const nmMatch = p.match(/^(.+?)[\\/]node_modules[\\/]\.bin[\\/]/i);
  if (nmMatch) {
    const projectRoot = nmMatch[1];
    let pkgName = null;
    let localVersion = null;
    let totalDeps = 0;
    try {
      // Try resolving the shim's actual target package first
      if (IS_WIN) {
        const cmdFile = path.join(hit.dir, `${hit.command}.cmd`);
        if (fs.existsSync(cmdFile)) {
          const txt = fs.readFileSync(cmdFile, 'utf8');
          const m = txt.match(/node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/i);
          if (m) pkgName = m[1].replace(/\\/g, '/');
        }
      }
      const rootPkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
      const deps = { ...rootPkg.dependencies, ...rootPkg.devDependencies };
      totalDeps = Object.keys(deps).length;
      if (!pkgName) {
        for (const candidate of harness.npmPackages || []) {
          if (deps[candidate]) {
            pkgName = candidate;
            break;
          }
        }
      }
      if (pkgName) {
        const depPkgPath = path.join(projectRoot, 'node_modules', ...pkgName.split('/'), 'package.json');
        if (fs.existsSync(depPkgPath)) {
          localVersion = JSON.parse(fs.readFileSync(depPkgPath, 'utf8')).version || null;
        }
      }
    } catch {}
    // Only treat as a dedicated wrapper dir if under LocalAppData, has no .git, and has <= 2 deps
    const normRoot = normalizeDir(projectRoot);
    const normLocal = normalizeDir(LOCAL_APPDATA);
    const verifiedWrapper =
      IS_WIN &&
      normRoot.startsWith(normLocal + '\\') &&
      !fs.existsSync(path.join(projectRoot, '.git')) &&
      totalDeps > 0 &&
      totalDeps <= 2;
    return {
      source: pkgName ? `local npm (${pkgName})` : 'local npm',
      npmPackage: pkgName,
      packageDir: projectRoot,
      verifiedWrapper,
      localVersion,
    };
  }

  // Check managed Pi launcher (~/.pi/agent/bin/pi.cmd)
  if (harness.id === 'pi' && lower.includes(path.join('.pi', 'agent', 'bin').toLowerCase())) {
    let pkgName = '@earendil-works/pi-coding-agent';
    let localVersion = null;
    try {
      const launcher = path.join(hit.dir, 'pi-launcher.js');
      if (fs.existsSync(launcher)) {
        const txt = fs.readFileSync(launcher, 'utf8');
        const m = txt.match(/packageName\s*=\s*["']([^"']+)["']/);
        if (m) pkgName = m[1];
      }
      const verFile = path.join(path.dirname(hit.dir), 'install', 'current-version');
      if (fs.existsSync(verFile)) {
        localVersion = fs.readFileSync(verFile, 'utf8').trim();
      }
    } catch {}
    return {
      source: `managed (${pkgName})`,
      npmPackage: pkgName,
      packageDir: path.dirname(hit.dir),
      localVersion,
    };
  }

  // Check bun global
  if (lower.includes(path.join('.bun', 'bin').toLowerCase())) {
    return { source: 'bun global', npmPackage: harness.npmPackages?.[0] || null, packageDir: null, localVersion: null };
  }

  // Check uv tool
  if (lower.includes(path.join('uv', 'tools').toLowerCase()) || lower.includes(path.join('.local', 'bin').toLowerCase()) && harness.pypiPackage) {
    return { source: 'uv tool', npmPackage: null, packageDir: null, localVersion: null };
  }

  // Check cargo / homebrew / native standalone installers
  if (lower.includes(path.join('.cargo', 'bin').toLowerCase())) {
    return { source: 'cargo', npmPackage: null, packageDir: null, localVersion: null };
  }
  if (!IS_WIN && (lower.includes('/linuxbrew/') || lower.includes('/opt/homebrew/'))) {
    return { source: 'homebrew', npmPackage: null, packageDir: null, localVersion: null };
  }
  if (lower.includes(path.join('.grok', 'bin').toLowerCase())) {
    return { source: 'native (~/.grok/bin)', npmPackage: null, packageDir: null, localVersion: null };
  }
  if (lower.includes(path.join('.opencode', 'bin').toLowerCase())) {
    return { source: 'native (~/.opencode/bin)', npmPackage: null, packageDir: null, localVersion: null };
  }
  if (lower.includes(path.join('.local', 'bin').toLowerCase())) {
    return { source: 'native (~/.local/bin)', npmPackage: null, packageDir: null, localVersion: null };
  }
  if (!IS_WIN && lower.includes('.app/contents/resources/app/bin')) {
    return { source: 'app bundle (.app)', npmPackage: null, packageDir: null, localVersion: null };
  }
  if (IS_WIN && (lower.includes(path.join('appdata', 'local', 'programs').toLowerCase()) || lower.includes('program files'))) {
    return { source: 'native installer', npmPackage: null, packageDir: null, localVersion: null };
  }
  if (IS_WIN && lower.includes(path.join('appdata', 'local').toLowerCase())) {
    return { source: 'native (LocalAppData)', npmPackage: null, packageDir: null, localVersion: null };
  }
  if (!IS_WIN && (p.startsWith('/usr/local/bin/') || p.startsWith('/usr/bin/'))) {
    return { source: `system (${path.dirname(p)})`, npmPackage: null, packageDir: null, localVersion: null };
  }

  return { source: 'binary on PATH', npmPackage: null, packageDir: null, localVersion: null };
}

/**
 * Determine the best update command for an installed harness based on how it was installed.
 */
export function resolveUpdateAction(item) {
  const { id, source, npmPackage, packageDir, health } = item;

  if (health === 'needs-repair' && id === 'hermes') {
    return {
      label: 'hermes pm repair',
      cmd: 'hermes',
      args: ['pm', 'repair'],
      cwd: undefined,
      isRepair: true,
    };
  }

  if (id === 'claude') {
    if (source.startsWith('npm')) {
      return { label: 'npm install -g @anthropic-ai/claude-code@latest', cmd: 'npm', args: ['install', '-g', '@anthropic-ai/claude-code@latest'] };
    }
    return { label: 'claude update', cmd: 'claude', args: ['update'] };
  }

  if (id === 'codex') {
    if (source.startsWith('npm')) {
      return { label: 'npm install -g @openai/codex@latest', cmd: 'npm', args: ['install', '-g', '@openai/codex@latest'] };
    }
    return { label: 'codex update', cmd: 'codex', args: ['update'] };
  }

  if (id === 'opencode') {
    if (source.startsWith('local npm') && packageDir && npmPackage) {
      return {
        label: `npm install ${npmPackage}@latest (in ${path.basename(packageDir)})`,
        cmd: 'npm',
        args: ['install', `${npmPackage}@latest`],
        cwd: packageDir,
      };
    }
    if (source.startsWith('npm') && npmPackage) {
      return {
        label: `npm install -g ${npmPackage}@latest`,
        cmd: 'npm',
        args: ['install', '-g', `${npmPackage}@latest`],
      };
    }
    const opencodeCmd =
      item.inPath === false && typeof item.activePath === 'string' && path.isAbsolute(item.activePath)
        ? item.activePath
        : 'opencode';
    const isOpencodeV1 = /^v?1(?:\.|$)/i.test(String(item.installedVersion || '').trim());
    if (isOpencodeV1) {
      return { label: 'opencode upgrade --major', cmd: opencodeCmd, args: ['upgrade', '--major'] };
    }
    return { label: 'opencode upgrade', cmd: opencodeCmd, args: ['upgrade'] };
  }

  if (id === 'hermes') {
    return { label: 'hermes update', cmd: 'hermes', args: ['update'] };
  }

  if (id === 'pi') {
    if (source.startsWith('managed')) {
      return { label: 'pi update', cmd: 'pi', args: ['update'] };
    }
    const pkg = npmPackage || '@earendil-works/pi-coding-agent';
    return { label: `npm install -g ${pkg}@latest`, cmd: 'npm', args: ['install', '-g', `${pkg}@latest`] };
  }

  if (id === 'agy') {
    return { label: 'Auto-updates via Antigravity', cmd: null, args: [] };
  }

  if (id === 'cursor') {
    return { label: 'Auto-updates via Cursor app', cmd: null, args: [] };
  }

  if (id === 'goose') {
    return { label: 'goose update', cmd: 'goose', args: ['update'] };
  }

  if (id === 'aider') {
    return { label: 'uv tool upgrade aider-chat', cmd: 'uv', args: ['tool', 'upgrade', 'aider-chat'] };
  }

  if (id === 'herdr') {
    return { label: 'herdr update', cmd: 'herdr', args: ['update'] };
  }

  if (id === 'grok') {
    if (source.startsWith('npm')) {
      return { label: 'npm install -g @xai-official/grok@latest', cmd: 'npm', args: ['install', '-g', '@xai-official/grok@latest'] };
    }
    return { label: 'grok update', cmd: 'grok', args: ['update'] };
  }

  if (npmPackage) {
    return { label: `npm install -g ${npmPackage}@latest`, cmd: 'npm', args: ['install', '-g', `${npmPackage}@latest`] };
  }

  return { label: 'Manual update required', cmd: null, args: [] };
}

const HERMES_REPAIR_RE = /pm repair|retry limit reached|completing source-update dependencies/i;
const HERMES_VERSION_RE = /\bhermes(?:\s+agent)?\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/im;

function parseHermesPartialVersion(text) {
  if (!text) return null;
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '');
  const m = clean.match(HERMES_VERSION_RE);
  return m ? m[1] : null;
}

/**
 * Classify `hermes --version` probe output without falsely flagging slow healthy installs as broken.
 */
export function classifyHermesProbeResult(
  res,
  { hasLockFile = false, fallbackVer = null, rootCause = null, lockPath = null } = {}
) {
  const stdout = res?.stdout || '';
  const stderr = res?.stderr || '';
  const combined = `${stdout}\n${stderr}`.trim();
  const staleLockPath = hasLockFile && lockPath ? lockPath : null;
  const hasRepairError = HERMES_REPAIR_RE.test(combined);
  const partialVer = parseHermesPartialVersion(stdout);
  const parsedVer = res?.code === 0 && !res?.timedOut ? parseVersionString(combined) : null;

  if (hasRepairError) {
    return {
      version: fallbackVer || 'unknown',
      health: 'needs-repair',
      healthNote: 'Environment needs repair — run `hermes pm repair`',
      healthDetail: rootCause ?? null,
      staleLockPath,
    };
  }

  if (parsedVer) {
    return {
      version: parsedVer,
      health: 'ok',
      healthNote: null,
      staleLockPath: null,
    };
  }

  if (res?.timedOut && partialVer) {
    return {
      version: partialVer,
      health: 'ok',
      healthNote: null,
      staleLockPath: null,
    };
  }

  if (res?.timedOut && hasLockFile) {
    return {
      version: fallbackVer || 'unknown',
      health: 'needs-repair',
      healthNote: 'Environment needs repair — run `hermes pm repair`',
      healthDetail: rootCause ?? null,
      staleLockPath,
    };
  }

  return null;
}

function sameBinaryPath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ta = a.trim();
  const tb = b.trim();
  if (!ta || !tb) return false;
  const na = path.normalize(ta);
  const nb = path.normalize(tb);
  return IS_WIN ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * Read the file metadata signature (activePath, mtimeMs, sizeBytes) for a binary file.
 */
export function getBinaryFileSignature(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    if (!Number.isFinite(st.mtimeMs) || !Number.isFinite(st.size)) return null;
    return {
      activePath: filePath,
      mtimeMs: Math.trunc(st.mtimeMs),
      sizeBytes: Math.trunc(st.size),
    };
  } catch {
    return null;
  }
}

/**
 * Pure fallback helper: when a live `--version` probe returns missing/'unknown'/'timeout'
 * (and is not `needs-repair` or `shim-only`), reuse the cached installed version if
 * the binary on disk has an unchanged path, mtimeMs, and sizeBytes.
 * Never replaces a real parsed/local version and never erases non-timeout live failure diagnostics.
 */
export function applyCachedProbeFallback(probe, cachedEntry, currentSig) {
  if (!probe || typeof probe !== 'object') return probe;
  if (!cachedEntry || typeof cachedEntry !== 'object') return probe;
  if (!currentSig || typeof currentSig !== 'object') return probe;

  const rawVer = typeof probe.version === 'string' ? probe.version.trim() : '';
  const normalizedVer = rawVer.toLowerCase();
  const needsVersionFallback = !rawVer || normalizedVer === 'unknown' || normalizedVer === 'timeout';
  if (!needsVersionFallback) return probe;
  if (probe.health === 'needs-repair' || probe.health === 'shim-only') return probe;

  const cachedVer = typeof cachedEntry.installedVersion === 'string' ? cachedEntry.installedVersion.trim() : '';
  if (!cachedVer || cachedVer.toLowerCase() === 'unknown' || cachedVer.toLowerCase() === 'timeout') {
    return probe;
  }

  if (!sameBinaryPath(currentSig.activePath, cachedEntry.activePath)) return probe;
  if (
    typeof currentSig.mtimeMs !== 'number' ||
    !Number.isFinite(currentSig.mtimeMs) ||
    typeof cachedEntry.mtimeMs !== 'number' ||
    !Number.isFinite(cachedEntry.mtimeMs) ||
    Math.trunc(currentSig.mtimeMs) !== Math.trunc(cachedEntry.mtimeMs)
  ) {
    return probe;
  }
  if (
    typeof currentSig.sizeBytes !== 'number' ||
    !Number.isFinite(currentSig.sizeBytes) ||
    typeof cachedEntry.sizeBytes !== 'number' ||
    !Number.isFinite(cachedEntry.sizeBytes) ||
    Math.trunc(currentSig.sizeBytes) !== Math.trunc(cachedEntry.sizeBytes)
  ) {
    return probe;
  }

  const isPureTimeout = probe.timedOut === true;
  return {
    ...probe,
    version: cachedVer,
    health: isPureTimeout ? 'ok' : (probe.health ?? 'ok'),
    healthNote: isPureTimeout ? null : (probe.healthNote ?? null),
    fromVersionCache: true,
    cachedCheckedAt: cachedEntry.checkedAt ?? null,
  };
}

/**
 * Run the harness binary to get its live version and detect shims or broken installs.
 */
async function probeBinaryVersion(hit, harness, meta, signal = null) {
  if (signal?.aborted) {
    return { version: 'unknown', health: 'ok', healthNote: null, timedOut: false, aborted: true };
  }
  const isWinBatch = IS_WIN && (hit.ext === '.cmd' || hit.ext === '.bat');
  const nodeShimScript = isWinBatch ? resolveWindowsNpmNodeShim(hit.path) : null;
  const useCmdBatch = isWinBatch && !nodeShimScript;

  let runCmd;
  let runArgs;
  if (!IS_WIN) {
    runCmd = hit.path;
    runArgs = ['--version'];
  } else if (hit.ext === '.ps1') {
    const resolvedPwsh = resolveWindowsCommand('pwsh');
    if (resolvedPwsh.blockedCwdShadow || !resolvedPwsh.path) {
      return {
        version: meta.localVersion || 'unknown',
        health: 'warn',
        healthNote: 'Refused to launch pwsh from current working directory',
        timedOut: false,
      };
    }
    runCmd = resolvedPwsh.path;
    runArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', hit.path, '--version'];
  } else if (nodeShimScript) {
    runCmd = process.execPath;
    runArgs = [nodeShimScript, '--version'];
  } else if (useCmdBatch) {
    const cmdExePath = resolveWindowsCmdExe();
    if (!cmdExePath) {
      return {
        version: meta.localVersion || 'unknown',
        health: 'warn',
        healthNote: 'Could not locate a trusted Windows cmd.exe interpreter',
        timedOut: false,
      };
    }
    runCmd = cmdExePath;
    try {
      runArgs = buildSafeCmdBatchArgs(hit.path, ['--version']);
    } catch (err) {
      return {
        version: meta.localVersion || 'unknown',
        health: 'warn',
        healthNote: err.message,
        timedOut: false,
      };
    }
  } else {
    runCmd = hit.path;
    runArgs = ['--version'];
  }

  const res = await execCapture(runCmd, runArgs, {
    timeoutMs: harness.id === 'hermes' ? 9000 : 4500,
    windowsVerbatimArguments: useCmdBatch,
    signal,
  });
  if (signal?.aborted || res?.aborted) {
    return { version: 'unknown', health: 'ok', healthNote: null, timedOut: false, aborted: true };
  }
  const timedOut = Boolean(res?.timedOut);
  const combined = `${res.stdout}\n${res.stderr}`.trim();

  // Detect VS Code copilot shim when Copilot CLI isn't actually installed
  if (harness.id === 'copilot' && /not found/i.test(combined)) {
    return {
      version: null,
      health: 'shim-only',
      healthNote: 'VS Code shim only — Copilot CLI is not installed yet',
      timedOut,
    };
  }

  // Classify Hermes probe output (preserve healthy version if slow/stale-locked, flag genuine repair errors)
  if (harness.id === 'hermes') {
    const hermesHome = IS_WIN ? path.join(LOCAL_APPDATA, 'hermes') : path.join(HOME, '.hermes');
    const hermesLockFile = path.join(hermesHome, '.hermes-update-in-progress.lock');
    const hasLockFile = fs.existsSync(hermesLockFile);
    const partialVer = parseHermesPartialVersion(res.stdout);
    const needsRepairMeta =
      HERMES_REPAIR_RE.test(combined) || (res.timedOut && hasLockFile && !partialVer);

    let fallbackVer = meta.localVersion;
    let rootCause = null;
    if (needsRepairMeta) {
      try {
        const stampPath = path.join(hermesHome, 'desktop-build-stamp.json');
        if (fs.existsSync(stampPath)) {
          const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
          fallbackVer = stamp.version || fallbackVer;
        }
      } catch {}

      // Inspect hermes update.log for root-cause diagnostic hint
      try {
        const logPath = path.join(hermesHome, 'logs', 'update.log');
        if (fs.existsSync(logPath)) {
          const tail = fs.readFileSync(logPath, 'utf8').slice(-4000);
          const errLine = tail
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => /ObjectNotFound|non-zero exit status|did not finish|Error:/i.test(l));
          if (errLine) rootCause = errLine.slice(0, 140);
        }
      } catch {}
    }

    const hermesResult = classifyHermesProbeResult(res, {
      hasLockFile,
      fallbackVer,
      rootCause,
      lockPath: hermesLockFile,
    });
    if (hermesResult) return { ...hermesResult, timedOut };
  }

  // Only trust a version parsed from stdout/stderr when the binary exited cleanly (exit code 0).
  // Rejects stack traces from crashed tools (e.g. `Node.js v22.1.0`) being misreported as a healthy harness version.
  const parsed = res.code === 0 && !res.timedOut ? parseVersionString(combined) : null;
  if (parsed) {
    return { version: parsed, health: 'ok', healthNote: null, timedOut };
  }

  if (meta.localVersion) {
    return {
      version: meta.localVersion,
      health: res.code !== 0 && /EPERM|error/i.test(combined) ? 'warn' : 'ok',
      healthNote: res.code !== 0 ? combined.split(/\r?\n/)[0]?.slice(0, 90) : null,
      timedOut,
    };
  }

  if (timedOut) {
    return { version: 'timeout', health: 'warn', healthNote: '--version timed out', timedOut: true };
  }

  return {
    version: 'unknown',
    health: res.code === 0 ? 'ok' : 'warn',
    healthNote: combined ? combined.split(/\r?\n/)[0]?.slice(0, 90) : null,
    timedOut,
  };
}

/**
 * Recursively compute directory or file size in bytes (bounded depth for speed).
 */
function getSizeBytes(targetPath, maxDepth = 4) {
  try {
    const st = fs.lstatSync(targetPath);
    if (!st.isDirectory()) return st.size;
    if (maxDepth <= 0) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      total += getSizeBytes(path.join(targetPath, entry.name), maxDepth - 1);
    }
    return total;
  } catch {
    return 0;
  }
}

/**
 * Scan known harness install directories for leftover .old / .old.* / .broken-* artifacts.
 */
export function scanLeftoverArtifacts(opts = {}) {
  const artifacts = [];
  const checkDirs = Array.isArray(opts?.checkDirs)
    ? opts.checkDirs
    : IS_WIN
      ? [
          path.join(HOME, '.local', 'bin'),
          path.join(LOCAL_APPDATA, 'agy', 'bin'),
          path.join(LOCAL_APPDATA, 'hermes'),
          path.join(LOCAL_APPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'),
        ]
      : [
          path.join(HOME, '.local', 'bin'),
          path.join(HOME, '.hermes'),
          path.join(HOME, '.local', 'share', 'hermes'),
        ];

  // Restrict shared-directory backup/broken-dir cleanup strictly to built-in catalog harnesses
  // (plus custom harnesses that explicitly declare `cleanupPrefixes`) so an arbitrary custom
  // harness launcher command (e.g. `node`, `java`, `dotnet`) can never delete unrelated backups.
  const cfg = loadConfig();
  const customCleanup = Array.isArray(cfg.customHarnesses)
    ? cfg.customHarnesses.flatMap((h) => (Array.isArray(h?.cleanupPrefixes) ? h.cleanupPrefixes : []))
    : [];
  const normalizePrefix = (s) => (IS_WIN ? s.toLowerCase() : s);
  const knownPrefixes = new Set(
    [
      ...HARNESS_CATALOG.flatMap((h) => [h.id, ...(h.commands || [])]),
      ...customCleanup,
    ]
      .map((s) => normalizePrefix(String(s || '').trim()))
      .filter(Boolean)
  );
  const knownPrivateDirs = new Set(
    (IS_WIN
      ? [
          path.join(LOCAL_APPDATA, 'agy', 'bin'),
          path.join(LOCAL_APPDATA, 'hermes'),
          path.join(LOCAL_APPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'),
        ]
      : [
          path.join(HOME, '.hermes'),
          path.join(HOME, '.local', 'share', 'hermes'),
        ]
    )
      .map((d) => normalizeDir(d))
      .filter(Boolean)
  );
  const isHarnessOwnedArtifact = (name, dir) => {
    // Only exact known harness-private directories bypass the filename prefix allowlist
    if (knownPrivateDirs.has(normalizeDir(dir))) {
      return true;
    }
    const base = normalizePrefix(
      name
        .replace(/\.broken-[0-9-]+$/i, '')
        .replace(/(?:\.\d+)?\.old(?:\.[0-9.]+)?$/i, '')
        .replace(/\.exe(?:\.old\..*)?$/i, '')
    );
    return knownPrefixes.has(base);
  };

  for (const dir of checkDirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const name = entry.name;
        const isOldBinary = /\.old(\.[0-9.]+)?$/i.test(name) || /\.exe\.old\./i.test(name);
        const isBrokenDir = /\.broken-[0-9-]+$/i.test(name);
        if ((isOldBinary || isBrokenDir) && isHarnessOwnedArtifact(name, dir)) {
          const fullPath = path.join(dir, name);
          artifacts.push({
            path: fullPath,
            name,
            type: isBrokenDir ? 'broken-dir' : 'old-binary',
            isDirectory: entry.isDirectory(),
            sizeBytes: getSizeBytes(fullPath),
          });
        }
      }
    } catch {}
  }

  return artifacts.sort((a, b) => b.sizeBytes - a.sizeBytes);
}

/**
 * Build a safe removal action for a duplicate (or swappable primary) install.
 */
export function buildRemoveAction(meta, hitPath) {
  if (meta?.source === 'app bundle (.app)' || (typeof hitPath === 'string' && /\.app[\\/]contents[\\/]/i.test(hitPath))) {
    // Never delete files inside a signed macOS .app bundle during duplicate cleanup.
    return null;
  }
  if (meta.source?.startsWith('npm (') && meta.npmPackage) {
    const prefixArg = meta.npmPrefix ? ` --prefix ${meta.npmPrefix}` : '';
    return {
      type: 'npm-global',
      pkg: meta.npmPackage,
      prefix: meta.npmPrefix || null,
      label: `npm uninstall -g${prefixArg} ${meta.npmPackage}`,
    };
  }
  if (meta.source?.startsWith('local npm') && meta.packageDir) {
    if (meta.verifiedWrapper) {
      return {
        type: 'local-npm-dir',
        dir: meta.packageDir,
        pkg: meta.npmPackage || null,
        verifiedWrapper: true,
        binDir: path.join(meta.packageDir, 'node_modules', '.bin'),
        label: `Remove wrapper ${meta.packageDir} and clean User PATH entry`,
      };
    }
    if (meta.npmPackage) {
      return {
        type: 'npm-local',
        dir: meta.packageDir,
        pkg: meta.npmPackage,
        label: `npm uninstall ${meta.npmPackage} (in ${path.basename(meta.packageDir)})`,
      };
    }
    return null;
  }
  if (hitPath && fs.existsSync(hitPath)) {
    return {
      type: 'file',
      filePath: hitPath,
      label: `Delete ${hitPath}`,
    };
  }
  return null;
}

/**
 * Check known standard harness install locations FIRST and tag whether each hit is on PATH or off PATH.
 */
function findKnownLocationInstalls(commandName, harness, pathDirSet, knownDirsOverride = null) {
  const knownDirs = Array.isArray(knownDirsOverride) ? knownDirsOverride : getKnownInstallDirs(harness);
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  const hits = [];
  const seen = new Set();

  for (const dir of knownDirs) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    const norm = normalizeDir(dir);
    if (!norm || seen.has(norm)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, commandName + ext);
      if (isExecutableFile(candidate)) {
        seen.add(norm);
        hits.push({
          command: commandName,
          path: candidate,
          dir,
          ext: ext.toLowerCase(),
          offPath: !pathDirSet.has(norm),
          fromKnownDir: true,
        });
        break;
      }
    }
  }
  return hits;
}

function detectScriptInterpreterInfo(item, opts = {}) {
  const targetPath = typeof item?.activePath === 'string' && item.activePath.trim() ? item.activePath : null;
  if (targetPath) {
    const shebang = inspectShebangRuntime(targetPath, opts);
    if (shebang?.kind) {
      return {
        kind: shebang.kind,
        explicitPath: Boolean(shebang.explicitPath),
        runtimePath: shebang.runtimePath || null,
        runtimeArch: shebang.runtimeArch || null,
        inspected: Boolean(shebang.inspected),
      };
    }
  }
  const src = String(item?.source || '');
  if (src === 'bun global') {
    return { kind: 'bun', explicitPath: false, runtimePath: null, runtimeArch: null, inspected: false };
  }
  if (
    src.startsWith('npm') ||
    src.startsWith('local npm') ||
    src.startsWith('managed') ||
    (targetPath && /\.(cmd|bat|ps1)$/i.test(targetPath))
  ) {
    return { kind: 'node', explicitPath: false, runtimePath: null, runtimeArch: null, inspected: false };
  }
  return { kind: null, explicitPath: false, runtimePath: null, runtimeArch: null, inspected: false };
}

const SAFE_NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;
const VALID_NPM_CPUS = new Set([
  'arm64',
  'x64',
  'ia32',
  'arm',
  'ppc64',
  's390x',
  'riscv64',
  'loong64',
  'mips',
  'mipsel',
]);

function mapHostArchToNpmCpu(host) {
  if (typeof host !== 'string') return null;
  const lower = host.trim().toLowerCase();
  const mapped = lower === 'x86' ? 'ia32' : lower;
  return VALID_NPM_CPUS.has(mapped) ? mapped : null;
}

const SINGLE_SEMVER_COMP_RE =
  /^(?:>=?|<=?|=|\^|~)?(?:\d+|[*xX])(?:\.(?:\d+|[*xX])){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DIST_TAG_RE = /^[a-z][a-z0-9._-]{0,31}$/i;
const TARBALL_EXT_RE = /\.(?:tgz|tar\.gz|tar)$/i;
const SAFE_SEMVER_VER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function isSafeRegistryDepSpec(rawSpec) {
  if (typeof rawSpec !== 'string') return false;
  const trimmed = rawSpec.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (/[/:\\#]/.test(trimmed) || TARBALL_EXT_RE.test(trimmed)) return false;
  if (DIST_TAG_RE.test(trimmed)) return true;
  const branches = trimmed.split('||');
  if (branches.length > 8) return false;
  for (const branch of branches) {
    const tokens = branch.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0 || tokens.length > 8) return false;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === '-') {
        if (i === 0 || i === tokens.length - 1) return false;
        continue;
      }
      if (!SINGLE_SEMVER_COMP_RE.test(tok)) return false;
    }
  }
  return true;
}

function normalizeSafeNpmDir(rawDir, isWin) {
  if (typeof rawDir !== 'string' || !rawDir) return null;
  // Reject control chars, leading '-', leading/trailing whitespace (trimmed by npm), and '${' (expanded by npm).
  if (/[\x00-\x1f\x7f]/.test(rawDir) || rawDir.startsWith('-') || rawDir !== rawDir.trim() || rawDir.includes('${')) {
    return null;
  }
  if (isWin) {
    // Reject UNC paths (cmd.exe rejects UNC cwd and synchronous SMB probes stall) and literal '%'
    // which cmd.exe batch fallback cannot preserve verbatim.
    if (rawDir.includes('%')) return null;
    return /^[A-Za-z]:[\\/]/.test(rawDir) ? rawDir : null;
  }
  return rawDir.startsWith('/') && !rawDir.startsWith('//') ? rawDir : null;
}

function formatShellArgForLabel(arg, isWin) {
  if (!/[\s"'`$\\;&|<>()?*[\]{}]/.test(arg)) return arg;
  if (isWin) {
    return `'${arg.replace(/'/g, "''")}'`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function readJsonManifestSingleFd(manifestPath) {
  let fd = null;
  try {
    const flags = (fs.constants.O_RDONLY || 0) | (fs.constants.O_NONBLOCK || 0);
    fd = fs.openSync(manifestPath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > 512 * 1024) return { exists: true, json: null };
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { exists: true, json: JSON.parse(buf.subarray(0, offset).toString('utf8')) };
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { exists: false, json: null };
    }
    return { exists: true, json: null };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function verifyInstalledNpmPackageIdentity(item, pkg, isLocal) {
  if (Array.isArray(item?.npmPackages) && item.npmPackages.length > 0 && !item.npmPackages.includes(pkg)) {
    return { ok: false, version: null };
  }
  if (typeof item?.packageDir !== 'string' || !item.packageDir) {
    return { ok: !isLocal, version: null };
  }

  const pkgDirOnDisk = isLocal ? path.join(item.packageDir, 'node_modules', ...pkg.split('/')) : item.packageDir;

  // Do not overwrite `npm link`ed package directories (symlinks/junctions) for either global or local installs.
  try {
    if (fs.lstatSync(pkgDirOnDisk).isSymbolicLink()) return { ok: false, version: null };
  } catch {
    return { ok: false, version: null };
  }

  if (isLocal) {
    // Require a readable project manifest declaring a registry semver/range/tag for this package.
    const rootManifest = readJsonManifestSingleFd(path.join(item.packageDir, 'package.json'));
    if (!rootManifest.exists || !rootManifest.json || typeof rootManifest.json !== 'object') {
      return { ok: false, version: null };
    }
    const deps = {
      ...rootManifest.json.dependencies,
      ...rootManifest.json.devDependencies,
      ...rootManifest.json.optionalDependencies,
    };
    if (!isSafeRegistryDepSpec(deps[pkg])) {
      return { ok: false, version: null };
    }
  }

  // Require a readable installed package manifest whose `name` matches `pkg` (prevents alias hijacks).
  const manifest = readJsonManifestSingleFd(path.join(pkgDirOnDisk, 'package.json'));
  if (!manifest.exists || !manifest.json || typeof manifest.json !== 'object') {
    return { ok: false, version: null };
  }
  const manifestName = typeof manifest.json.name === 'string' ? manifest.json.name.trim() : null;
  if (manifestName !== pkg) {
    return { ok: false, version: null };
  }
  const rawVer = typeof manifest.json.version === 'string' ? manifest.json.version.trim() : '';
  const verifiedVersion = SAFE_SEMVER_VER_RE.test(rawVer) ? rawVer : null;
  return { ok: true, version: verifiedVersion };
}

function isItemHomebrewCellarOwned(item, isWin, opts = {}) {
  if (isWin) return false;
  const realpathSyncFn = typeof opts?.realpathSync === 'function' ? opts.realpathSync : fs.realpathSync;
  for (const cand of [item?.activePath, item?.packageDir, item?.npmPrefix]) {
    if (typeof cand !== 'string' || !cand) continue;
    if (isHomebrewCellarPath(cand, false)) return true;
    try {
      const real = realpathSyncFn(cand);
      if (isHomebrewCellarPath(real, false)) return true;
    } catch {}
  }
  return false;
}

function buildNpmFixArchAction(item, host, isWin, opts = {}, note = null) {
  const isLocalNpm = Boolean(item?.source?.startsWith('local npm'));
  const isGlobalNpm = !isLocalNpm && Boolean(item?.source?.startsWith('npm'));
  if (isItemHomebrewCellarOwned(item, isWin, opts)) {
    return { matched: true, rejected: true, action: null };
  }
  if (!isLocalNpm && !isGlobalNpm) {
    return { matched: false, rejected: false, action: null };
  }

  const npmCpu = mapHostArchToNpmCpu(host);
  const pkg = typeof item?.npmPackage === 'string' ? item.npmPackage.trim() : '';
  if (!npmCpu || !pkg || !SAFE_NPM_PKG_RE.test(pkg)) {
    return { matched: true, rejected: true, action: null };
  }

  if (isLocalNpm) {
    // Validate packageDir BEFORE any manifest I/O (rejects UNC paths immediately without SMB stalls).
    const safePackageDir = normalizeSafeNpmDir(item.packageDir, isWin);
    if (!safePackageDir) return { matched: true, rejected: true, action: null };
    const identity = verifyInstalledNpmPackageIdentity(item, pkg, true);
    if (!identity.ok || !identity.version) {
      return { matched: true, rejected: true, action: null };
    }
    return {
      matched: true,
      rejected: false,
      action: {
        available: true,
        label: `npm install --no-save --cpu=${npmCpu} ${pkg}@${identity.version}`,
        cmd: 'npm',
        args: ['install', '--no-save', `--cpu=${npmCpu}`, `${pkg}@${identity.version}`],
        cwd: safePackageDir,
        ...(note ? { note } : {}),
      },
    };
  }

  // When packageDir is known for a global npm hit (e.g. a symlink into a project's node_modules
  // outside lib/node_modules) without a verified owning npmPrefix, withhold global reinstall.
  if (item.packageDir && !item.npmPrefix) {
    return { matched: true, rejected: true, action: null };
  }

  let prefix = null;
  if (item.npmPrefix !== undefined && item.npmPrefix !== null && item.npmPrefix !== '') {
    prefix = normalizeSafeNpmDir(item.npmPrefix, isWin);
    if (!prefix) return { matched: true, rejected: true, action: null };
  }
  if (item.packageDir && !normalizeSafeNpmDir(item.packageDir, isWin)) {
    return { matched: true, rejected: true, action: null };
  }
  const identity = verifyInstalledNpmPackageIdentity(item, pkg, false);
  if (!identity.ok) {
    return { matched: true, rejected: true, action: null };
  }

  const prefixArgs = prefix ? ['--prefix', prefix] : [];
  const prefixLabel = prefix ? ` --prefix ${formatShellArgForLabel(prefix, isWin)}` : '';
  return {
    matched: true,
    rejected: false,
    action: {
      available: true,
      label: `npm install -g${prefixLabel} --cpu=${npmCpu} ${pkg}@latest`,
      cmd: 'npm',
      args: ['install', '-g', ...prefixArgs, `--cpu=${npmCpu}`, `${pkg}@latest`],
      ...(note ? { note } : {}),
    },
  };
}

/**
 * Classify a script-based runtime architecture (`js/*` or `py/*`) by inspecting the script's
 * interpreter shebang/source and checking whether the runtime architecture was directly confirmed.
 */
export function classifyScriptRuntimeArch(item, archEval, opts = {}) {
  const rawArch = String(archEval?.arch || '');
  const archLower = rawArch.toLowerCase();
  const isJs = archLower.startsWith('js/');
  const isPy = archLower.startsWith('py/');
  if (!isJs && !isPy) return null;

  const rawRtArch = rawArch.slice(3);
  const rtArch = archLower.slice(3) || 'emulated';
  const interp = detectScriptInterpreterInfo(item, opts);
  const runtimeLabel = isPy
    ? 'Python'
    : interp.kind === 'bun'
      ? 'Bun'
      : interp.kind === 'deno'
        ? 'Deno'
        : interp.kind === 'node'
          ? 'Node.js'
          : 'JavaScript';
  const confirmedInspected = Boolean(
    interp.inspected && interp.runtimeArch && interp.runtimeArch.toLowerCase() === rtArch
  );
  const src = String(item?.source || '');
  const isManagedNodePkg =
    src.startsWith('npm') || src.startsWith('local npm') || src.startsWith('managed');
  const isManagedPureJsNode = isJs && interp.kind === 'node' && isManagedNodePkg && !interp.explicitPath;

  return {
    family: isJs ? 'js' : 'py',
    rawRtArch,
    rtArch,
    interp,
    runtimeLabel,
    confirmedInspected,
    isManagedNodePkg,
    isManagedPureJsNode,
  };
}

function isX64OnlyOnArm64Platform(harness, hostArch, platform = process.platform) {
  if (harness?.arm64NativeStatus !== 'x64-only' || hostArch !== 'arm64') return false;
  const platforms = Array.isArray(harness.arm64NotePlatforms) ? harness.arm64NotePlatforms : null;
  return !platforms || platforms.includes(platform);
}

/**
 * Build the human-readable architecture mismatch note for a scanned harness item.
 */
export function buildArchNote(harness, archEval, scriptRt = undefined, opts = {}) {
  if (!archEval?.mismatch) return null;
  const hostArch = archEval.hostArch;
  const platform = opts?.platform || process.platform;
  if (archEval.status === 'incompatible') {
    return `Installed binary is ${archEval.arch}, which is incompatible with this ${hostArch} host`;
  }
  if (isX64OnlyOnArm64Platform(harness, hostArch, platform) && harness.arm64Note) {
    return harness.arm64Note;
  }
  const rt = scriptRt !== undefined ? scriptRt : classifyScriptRuntimeArch(harness, archEval, opts);
  if (rt?.family === 'js') {
    const rtArchLabel = rt.rawRtArch || rt.rtArch;
    if (rt.confirmedInspected) {
      return `${rt.runtimeLabel} script runs on ${rtArchLabel} ${rt.runtimeLabel}${rt.interp.runtimePath ? ` (${rt.interp.runtimePath})` : ''} under emulation on a ${hostArch} host`;
    }
    if (rt.isManagedPureJsNode) {
      return `Pure-JS CLI runs on ${rtArchLabel} Node.js under emulation on a ${hostArch} host`;
    }
    return `Script runtime arch (${rtArchLabel}) was inferred from hm's Node.js process on a ${hostArch} host; verify interpreter arch`;
  }
  if (rt?.family === 'py') {
    const rtArchLabel = rt.rawRtArch || rt.rtArch;
    if (rt.confirmedInspected) {
      return `Python script runs on ${rtArchLabel} Python${rt.interp.runtimePath ? ` (${rt.interp.runtimePath})` : ''} under emulation on a ${hostArch} host`;
    }
    return `Python runtime arch (${rtArchLabel}) was inferred from hm's Node.js process on a ${hostArch} host; verify interpreter arch`;
  }
  return `Installed binary is ${archEval.arch} on a ${hostArch} host (running emulated)`;
}

function buildFixArchActionWithScriptRt(item, archEval, opts = {}, precomputedScriptRt = undefined) {
  if (!archEval?.mismatch) return null;

  const host = archEval.hostArch;
  const archLower = String(archEval.arch || '').toLowerCase();
  const platform = opts?.platform || process.platform;
  const isWin = platform === 'win32';
  const isX64OnlyHere = Array.isArray(item?.arm64NotePlatforms)
    ? isX64OnlyOnArm64Platform(item, host, platform)
    : isWin && host === 'arm64' && item?.arm64NativeStatus === 'x64-only';

  if (archEval.status === 'incompatible') {
    // Restore native reinstall for npm-installed binaries where --cpu=<host> can fetch the right build.
    // Never claim emulation/Rosetta, never offer --cpu for script runtimes (js/*, py/*), and keep null for non-npm sources.
    if (archLower.startsWith('js/') || archLower.startsWith('py/')) return null;
    if (isX64OnlyHere) return null;
    return buildNpmFixArchAction(
      item,
      host,
      isWin,
      opts,
      `Installed ${archEval.arch} binary is incompatible with ${host}; reinstall the native ${host} build via npm.`
    ).action;
  }

  const scriptRt =
    precomputedScriptRt !== undefined ? precomputedScriptRt : classifyScriptRuntimeArch(item, archEval, opts);
  if (scriptRt?.family === 'js') {
    const { rtArch, interp, runtimeLabel, confirmedInspected, isManagedPureJsNode } = scriptRt;
    if (confirmedInspected) {
      return {
        available: false,
        cmd: null,
        args: [],
        label: `Switch to native ${host} ${runtimeLabel} runtime`,
        note: `${runtimeLabel} script runs on ${rtArch} ${runtimeLabel}${interp.runtimePath ? ` (${interp.runtimePath})` : ''} under emulation on ${host}; reinstalling the package does not change runtime architecture. Install or switch to native ${host} ${runtimeLabel} instead.`,
      };
    }
    if (isManagedPureJsNode) {
      return {
        available: false,
        cmd: null,
        args: [],
        label: `Switch to native ${host} Node.js runtime`,
        note: `Pure-JS CLI runs on ${rtArch} Node.js under emulation on ${host}; reinstalling the npm package does not change Node.js architecture. Install or switch to native ${host} Node.js instead.`,
      };
    }
    return {
      available: false,
      cmd: null,
      args: [],
      label: `Verify native ${host} ${runtimeLabel} runtime`,
      note: `${runtimeLabel} script runtime architecture (${rtArch}) was inferred from hm's Node.js process on ${host}; verify that the script's ${runtimeLabel} executable is a native ${host} build (reinstalling the package does not change runtime architecture).`,
    };
  }

  if (scriptRt?.family === 'py') {
    const { rtArch, interp, confirmedInspected } = scriptRt;
    if (confirmedInspected) {
      return {
        available: false,
        cmd: null,
        args: [],
        label: `Switch to native ${host} Python runtime`,
        note: `Python script runs on ${rtArch} Python${interp.runtimePath ? ` (${interp.runtimePath})` : ''} under emulation on ${host}; reinstalling the package does not change interpreter architecture. Install or switch to native ${host} Python instead.`,
      };
    }
    return {
      available: false,
      cmd: null,
      args: [],
      label: `Verify native ${host} Python runtime`,
      note: `Python script runtime architecture (${rtArch}) was inferred from hm's Node.js process on ${host}; verify that the script's Python interpreter is a native ${host} build (reinstalling the package does not change interpreter architecture).`,
    };
  }

  if (isX64OnlyHere) {
    return {
      available: false,
      isCheckOnly: true,
      note: item.arm64Note || 'No native Windows ARM64 release is published upstream yet (running via Prism emulation).',
      label: 'No native ARM64 build available yet',
      cmd: null,
      args: [],
    };
  }

  const npmFixRes = buildNpmFixArchAction(item, host, isWin, opts);
  if (npmFixRes.action) return npmFixRes.action;
  if (npmFixRes.rejected) {
    return {
      available: false,
      note: `Reinstall the native ${host} build manually for this installation.`,
      label: `Manual ${host} reinstall required`,
      cmd: null,
      args: [],
    };
  }

  const inst = resolveInstallAction(item, opts);
  if (inst?.cmd) {
    return {
      available: true,
      label: `Reinstall native ${host}: ${inst.label}`,
      cmd: inst.cmd,
      args: inst.args || [],
    };
  }

  return {
    available: false,
    note: `Reinstall the native ${host} build from ${item.homepage || item.vendor}.`,
    label: `Manual ${host} reinstall required`,
    cmd: null,
    args: [],
  };
}

export function buildFixArchAction(item, archEval, opts = {}) {
  return buildFixArchActionWithScriptRt(item, archEval, opts, undefined);
}

/**
 * Resolve final harness health & healthNote considering PATH visibility.
 * Only replaces healthNote with the off-PATH hint when the binary itself probed healthy (`ok`);
 * never clobbers `needs-repair` or `shim-only` diagnostics.
 */
export function resolveHealthWithPath(probe, primaryInPath, primaryDir) {
  const offPathHealthy = !primaryInPath && probe?.health === 'ok';
  return {
    health: offPathHealthy ? 'not-in-path' : probe?.health,
    healthNote: offPathHealthy
      ? `Installed on disk, but ${primaryDir} is missing from PATH`
      : probe?.healthNote,
  };
}

/**
 * Scan the host for all cataloged harnesses, duplicates, off-PATH installs, architecture mismatches, and leftover artifacts.
 */
export async function scanHostHarnesses(opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) {
    return { harnesses: [], artifacts: [] };
  }
  const cacheDir = opts?.cacheDir ?? null;
  const useCachedInstalledOnly = Boolean(opts?.useCachedInstalledOnly);
  const skipCacheWrite = Boolean(opts?.skipCacheWrite);
  const cacheOpts = cacheDir ? { cacheDir } : {};

  const cfg = loadConfig();
  const catalog = getEffectiveCatalog(cfg.customHarnesses);
  const ignoredSet = new Set(
    (Array.isArray(cfg.ignoredHarnesses) ? cfg.ignoredHarnesses : [])
      .filter((s) => typeof s === 'string')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const discovery = resolveDiscoveryRoots(opts);
  const globalNpm = readGlobalNpmPackages(discovery.npmRoots);
  const { dirs: pathDirs, dirSet: pathDirSet } = getPathDirInfo(discovery.pathDirs);
  const hostArch = getHostArch();
  const versionCache = readVersionCache(cacheOpts);

  const results = await Promise.all(
    catalog.map(async (harness) => {
      // 1. Check known install locations FIRST so off-PATH binaries and orphaned copies are always found
      const knownHits = [];
      for (const cmd of harness.commands) {
        for (const hit of findKnownLocationInstalls(cmd, harness, pathDirSet, discovery.knownBinDirs)) {
          knownHits.push(hit);
        }
      }

      // 2. Walk PATH in resolution order so the active shell binary always comes first when on PATH
      const pathHits = [];
      for (const cmd of harness.commands) {
        for (const hit of findAllOnPath(cmd, pathDirs)) {
          pathHits.push(hit);
        }
      }

      // 3. Merge: PATH hits first (exact shell priority), followed by off-PATH known-location hits
      // Deduplicate by both normalized dir+cmd AND resolved realpath so junctions/symlinks (e.g. Herdr) aren't double-counted
      const allHits = [];
      const seenHitDirs = new Set();
      const seenRealPaths = new Set();
      for (const hit of pathHits) {
        const key = `${normalizeDir(hit.dir)}::${hit.command.toLowerCase()}`;
        const real = resolveRealPathLower(hit.path);
        if (seenHitDirs.has(key) || (real && seenRealPaths.has(real))) continue;
        seenHitDirs.add(key);
        if (real) seenRealPaths.add(real);
        allHits.push(hit);
      }
      for (const hit of knownHits) {
        const key = `${normalizeDir(hit.dir)}::${hit.command.toLowerCase()}`;
        const real = resolveRealPathLower(hit.path);
        if (seenHitDirs.has(key) || (real && seenRealPaths.has(real))) continue;
        seenHitDirs.add(key);
        if (real) seenRealPaths.add(real);
        allHits.push(hit);
      }

      // Also record global npm packages belonging to this harness across all prefixes even if shadowed
      const npmInstalls = [];
      for (const pkg of harness.npmPackages || []) {
        const entries = globalNpm.get(pkg);
        if (Array.isArray(entries)) {
          for (const entry of entries) {
            npmInstalls.push(entry);
          }
        }
      }

      const defaultInstallAction = resolveInstallAction(harness);
      if (allHits.length === 0 && npmInstalls.length === 0) {
        return {
          ...harness,
          defaultInstall: defaultInstallAction,
          installed: false,
          inPath: false,
          activePath: null,
          activeCommand: null,
          installedVersion: null,
          binaryMtimeMs: null,
          binarySizeBytes: null,
          fromVersionCache: false,
          source: null,
          npmPackage: harness.npmPackages?.[0] || null,
          packageDir: null,
          health: 'not-installed',
          healthNote: null,
          duplicates: [],
          npmInstalls: [],
          updateAction: null,
          removeAction: null,
          addToPathAction: null,
        };
      }

      const fallbackNpmDir =
        npmInstalls[0]?.binDir ||
        discovery.npmBinDirs?.[0] ||
        (IS_WIN ? path.join(APPDATA, 'npm') : path.dirname(process.execPath));
      const primaryHit = allHits[0] || {
        command: harness.commands[0],
        path: npmInstalls[0].dir,
        dir: fallbackNpmDir,
        ext: '',
        offPath: !pathDirSet.has(normalizeDir(fallbackNpmDir)),
      };
      const primaryInPath = !primaryHit.offPath;

      const meta = classifyInstall(primaryHit, harness, globalNpm, discovery.npmBinDirs);
      const binarySig = allHits.length > 0 ? getBinaryFileSignature(primaryHit.path) : null;
      const cachedEntry = binarySig ? getCachedInstalledVersion(harness.id, binarySig, versionCache) : null;

      let probe;
      if (allHits.length > 0) {
        if (useCachedInstalledOnly) {
          if (meta.source === 'VS Code shim') {
            probe = {
              version: null,
              health: 'shim-only',
              healthNote: 'VS Code shim detected (standalone CLI not installed)',
              timedOut: false,
              fromVersionCache: false,
              needsLiveProbe: true,
            };
          } else if (meta.localVersion) {
            probe = {
              version: meta.localVersion,
              health: 'ok',
              healthNote: null,
              timedOut: false,
              fromVersionCache: false,
            };
          } else if (cachedEntry) {
            probe = {
              version: cachedEntry.installedVersion,
              health: 'ok',
              healthNote: null,
              timedOut: false,
              fromVersionCache: true,
              cachedCheckedAt: cachedEntry.checkedAt ?? null,
            };
          } else {
            probe = {
              version: 'unknown',
              health: 'ok',
              healthNote: null,
              timedOut: false,
              fromVersionCache: false,
              needsLiveProbe: true,
            };
          }
        } else if (signal?.aborted) {
          return null;
        } else {
          const liveProbe = await probeBinaryVersion(primaryHit, harness, meta, signal);
          if (signal?.aborted) return null;
          probe = applyCachedProbeFallback(liveProbe, cachedEntry, binarySig);
        }
      } else {
        probe = {
          version: npmInstalls[0].version || 'unknown',
          health: 'ok',
          healthNote: null,
          timedOut: false,
          fromVersionCache: false,
        };
      }

      // Build duplicate list (deduplicate multi-bin aliases inside the exact same install folder
      // and canonical physical package directories so aliased/symlinked prefixes never double-count)
      const duplicates = [];
      const seenInstallKeys = new Set([
        `${normalizeDir(primaryHit.dir)}::${(meta.npmPackage || '').toLowerCase()}`,
      ]);
      const seenPackageRealDirs = new Set();
      if (meta.packageDir) {
        const realPrimaryPkg = resolveRealPathLower(meta.packageDir);
        if (realPrimaryPkg) seenPackageRealDirs.add(realPrimaryPkg);
      }

      for (const hit of allHits.slice(1)) {
        const dupMeta = classifyInstall(hit, harness, globalNpm, discovery.npmBinDirs);
        // Never treat VS Code's built-in copilot shim as a removable duplicate when a real CLI is installed
        if (dupMeta.source === 'VS Code shim') continue;
        const installKey = `${normalizeDir(hit.dir)}::${(dupMeta.npmPackage || '').toLowerCase()}`;
        const realDupPkg = dupMeta.packageDir ? resolveRealPathLower(dupMeta.packageDir) : '';
        if (seenInstallKeys.has(installKey) || (realDupPkg && seenPackageRealDirs.has(realDupPkg))) continue;
        seenInstallKeys.add(installKey);
        if (realDupPkg) seenPackageRealDirs.add(realDupPkg);
        const sizeTarget = dupMeta.packageDir || hit.path;
        duplicates.push({
          command: hit.command,
          path: hit.path,
          source: dupMeta.source,
          npmPackage: dupMeta.npmPackage,
          packageDir: dupMeta.packageDir,
          version: dupMeta.localVersion,
          offPath: Boolean(hit.offPath),
          sizeBytes: useCachedInstalledOnly ? 0 : getSizeBytes(sizeTarget, 5),
          reason: hit.offPath
            ? 'installed off PATH (orphaned)'
            : hit.command === primaryHit.command
              ? 'shadowed on PATH'
              : 'extra install on PATH',
          removeAction: buildRemoveAction(dupMeta, hit.path),
        });
      }

      // Check for extra global npm packages not already represented
      for (const np of npmInstalls) {
        const npmBinLower = normalizeDir(
          np.binDir ||
            discovery.npmBinDirs?.[0] ||
            (IS_WIN ? path.join(APPDATA, 'npm') : path.dirname(process.execPath))
        );
        const key = `${npmBinLower}::${np.name.toLowerCase()}`;
        const realNpDir = resolveRealPathLower(np.dir);
        if (seenInstallKeys.has(key) || (realNpDir && seenPackageRealDirs.has(realNpDir))) continue;
        seenInstallKeys.add(key);
        if (realNpDir) seenPackageRealDirs.add(realNpDir);
        const dupMeta = {
          source: `npm (${np.name})`,
          npmPackage: np.name,
          npmPrefix: np.npmPrefix || null,
          packageDir: np.dir,
          localVersion: np.version,
        };
        duplicates.push({
          command: np.name,
          path: np.dir,
          source: dupMeta.source,
          npmPackage: np.name,
          packageDir: np.dir,
          version: np.version,
          offPath: !pathDirSet.has(npmBinLower),
          sizeBytes: useCachedInstalledOnly ? 0 : getSizeBytes(np.dir, 5),
          reason: 'duplicate global npm package',
          // Carry exact prefix into removal action; withhold removal if prefix cannot be determined safely
          removeAction: dupMeta.npmPrefix ? buildRemoveAction(dupMeta, np.dir) : null,
        });
      }

      // If it's ONLY a VS Code shim and not installed, treat as not installed (but record shim note)
      const isShimOnly = probe.health === 'shim-only' && duplicates.length === 0;

      // Dynamic latestSource override if we detected a specific npm package (e.g. opencode-ai vs @opencode/cli or pi)
      let latestSource = harness.latestSource;
      if (meta.npmPackage) {
        latestSource = { type: 'npm', pkg: meta.npmPackage };
      }

      const rawArch = detectHarnessArch(primaryHit, meta, { pathDirs });
      const archEval = evaluateArchMatch(rawArch, hostArch);

      const pinnedVersion = cfg.pinnedVersions?.[harness.id] || null;
      const ignored = ignoredSet.has(String(harness.id ?? '').trim().toLowerCase());
      const overrideCmd = cfg.updateOverrides?.[harness.id] || null;

      const resolvedHealth = resolveHealthWithPath(probe, primaryInPath, primaryHit.dir);

      const scriptRt =
        archEval.mismatch && archEval.status !== 'incompatible'
          ? classifyScriptRuntimeArch({ activePath: primaryHit.path, source: meta.source }, archEval, { pathDirs })
          : null;

      const item = {
        ...harness,
        defaultInstall: defaultInstallAction,
        installed: !isShimOnly,
        ignored,
        pinnedVersion,
        inPath: primaryInPath,
        shimOnly: isShimOnly,
        activePath: primaryHit.path,
        activeDir: primaryHit.dir,
        activeCommand: primaryHit.command,
        installedVersion: probe.version,
        binaryMtimeMs: binarySig?.mtimeMs ?? null,
        binarySizeBytes: binarySig?.sizeBytes ?? null,
        fromVersionCache: Boolean(probe.fromVersionCache),
        ...(probe.needsLiveProbe ? { needsLiveProbe: true } : {}),
        ...(probe.cachedCheckedAt ? { cachedCheckedAt: probe.cachedCheckedAt } : {}),
        source: meta.source,
        npmPackage: meta.npmPackage,
        npmPrefix: meta.npmPrefix || null,
        packageDir: meta.packageDir,
        arch: archEval.arch,
        hostArch: archEval.hostArch,
        archStatus: archEval.status,
        archMismatch: archEval.mismatch,
        archLabel: archEval.label,
        archNote: buildArchNote(harness, archEval, scriptRt),
        sizeBytes: useCachedInstalledOnly ? 0 : getSizeBytes(meta.packageDir || primaryHit.path, 5),
        latestSource,
        health: resolvedHealth.health,
        healthNote: resolvedHealth.healthNote,
        healthDetail: probe.healthDetail || null,
        staleLockPath: probe.staleLockPath || null,
        duplicates,
        npmInstalls,
        removeAction: buildRemoveAction(meta, primaryHit.path),
        addToPathAction: !primaryInPath
          ? { dir: primaryHit.dir, label: `Add ${primaryHit.dir} to User PATH` }
          : null,
        repairAction: harness.repairAction || (probe.health === 'needs-repair' ? resolveUpdateAction({ id: harness.id, health: 'needs-repair' }) : null),
        doctorAction: harness.doctorAction || null,
      };
      item.updateAction = overrideCmd
        ? {
            label: overrideCmd,
            cmd: IS_WIN ? 'pwsh' : 'bash',
            args: IS_WIN ? ['-NoProfile', '-Command', overrideCmd] : ['-lc', overrideCmd],
          }
        : resolveUpdateAction(item);
      item.fixArchAction = buildFixArchActionWithScriptRt(item, archEval, { pathDirs }, scriptRt);
      return item;
    })
  );

  const harnesses = signal?.aborted ? [] : results.filter(Boolean);

  if (!useCachedInstalledOnly && !skipCacheWrite && !signal?.aborted) {
    recordInstalledVersionCache(harnesses, cacheOpts);
  }

  const artifacts =
    useCachedInstalledOnly || signal?.aborted
      ? []
      : scanLeftoverArtifacts(
          discovery.artifactDirs !== null ? { checkDirs: discovery.artifactDirs } : {}
        );
  return { harnesses, artifacts };
}

/**
 * Fast frame-1 startup scan: purely cache/metadata-only (never spawns `--version` probes),
 * reuses verified cached installed versions, marks cache misses with `needsLiveProbe: true`,
 * and hydrates cached `latestVersion` / `updateStatus` from `version-cache.json`.
 */
export async function scanHostHarnessesFast(opts = {}) {
  const result = await scanHostHarnesses({
    ...opts,
    useCachedInstalledOnly: true,
    skipCacheWrite: true,
  });
  hydrateHarnessesFromVersionCache(result.harnesses, opts?.cacheDir ? { cacheDir: opts.cacheDir } : {});
  return result;
}
