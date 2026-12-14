import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from '../platform.js';
import { sanitizeNpmPkgName } from '../package-names.js';
import {
  APPDATA,
  HOME,
  isDriveRootOnly,
  normalizeDir,
  normalizeSafeAbsoluteRootDir,
  normalizeSlashPath,
  resolveRealPathLower,
} from './paths.js';

const SINGLE_SEMVER_COMP_RE =
  /^(?:>=?|<=?|=|\^|~)?(?:\d+|[*xX])(?:\.(?:\d+|[*xX])){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DIST_TAG_RE = /^[a-z][a-z0-9._-]{0,31}$/i;
const TARBALL_EXT_RE = /\.(?:tgz|tar\.gz|tar)$/i;
const SAFE_SEMVER_VER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function computeGlobalNpmBinDir(rootDir) {
  if (IS_WIN) return path.dirname(rootDir);
  const norm = rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (norm.endsWith('/lib/node_modules')) {
    return path.resolve(rootDir, '..', '..', 'bin');
  }
  return path.dirname(rootDir);
}

export function computeGlobalNpmPrefix(rootDir) {
  if (IS_WIN) return path.dirname(rootDir);
  const norm = rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (norm.endsWith('/lib/node_modules')) {
    return path.resolve(rootDir, '..', '..');
  }
  return null;
}

export function addGlobalNpmRecord(map, pkgName, record) {
  let list = map.get(pkgName);
  if (!list) {
    list = [];
    map.set(pkgName, list);
  }
  const realDir = resolveRealPathLower(record.dir);
  if (list.some((existing) => resolveRealPathLower(existing.dir) === realDir)) return;
  list.push(record);
}

export function findGlobalNpmRecord(globalNpm, pkgName, matchTarget = null) {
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
export function readGlobalNpmPackages(rootsOverride = null) {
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
                } catch {
                  // Malformed or unreadable package.json in a third-party package is ignored.
                }
              }
            }
          } catch {
            // Unreadable scope directory is skipped during best-effort global npm discovery.
          }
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
            } catch {
              // Malformed or unreadable package.json in a third-party package is ignored.
            }
          }
        }
      }
    } catch {
      // Unreadable global node_modules root is skipped during best-effort discovery.
    }
  }
  return map;
}

export function extractNpmPkgFromShimText(text, preferredPackages = null) {
  if (typeof text !== 'string' || !text) return null;
  const preferred = Array.isArray(preferredPackages) ? new Set(preferredPackages) : null;
  const matches = [];
  for (const m of text.matchAll(/node_modules[\\/]((?:@[^\\/\s"':;]+[\\/])?[^\\/\s"':;]+)/gi)) {
    const raw = m[1].replace(/\\/g, '/');
    if (raw.startsWith('.')) continue; // skip .pnpm, .bin, .store, etc.
    const clean = sanitizeNpmPkgName(raw);
    if (clean) matches.push(clean);
  }
  if (matches.length === 0) return null;
  if (preferred) {
    // Prefer the last match belonging to the harness's known npm packages (invocation lines sit after NODE_PATH)
    for (let i = matches.length - 1; i >= 0; i--) {
      if (preferred.has(matches[i])) return matches[i];
    }
  }
  return matches[matches.length - 1];
}

export function extractExplicitWinNpmPrefixFromShimText(text, pkgName) {
  if (typeof text !== 'string' || !text || !pkgName) return null;
  const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\//g, '[\\\\/]');
  const re = new RegExp(`([A-Za-z]:[\\\\/][^"'\\r\\n\\t;]*?)[\\\\/]node_modules[\\\\/]${escaped}(?:[\\\\/"'\\s]|$)`, 'ig');
  let last = null;
  for (const m of text.matchAll(re)) {
    const norm = normalizeSafeAbsoluteRootDir(m[1], true);
    if (norm) last = norm;
  }
  return last;
}

export function resolvePnpmStoreLinkDir(depDir, projectRoot, pkgName, fsOps, isWin) {
  if (!depDir || !projectRoot || !pkgName || typeof fsOps?.realpathSync !== 'function') return null;
  let realDepDir = null;
  try {
    realDepDir = fsOps.realpathSync(depDir);
  } catch {
    return null;
  }
  if (typeof realDepDir !== 'string' || !realDepDir) return null;

  let realProjectRoot = projectRoot;
  try {
    const resolvedProj = fsOps.realpathSync(projectRoot);
    if (typeof resolvedProj === 'string' && resolvedProj) realProjectRoot = resolvedProj;
  } catch {
    // Fall back to the unresolved projectRoot when realpath fails on a fixture or transient path.
  }

  const realDepNorm = normalizeSlashPath(realDepDir, isWin);
  const realProjNorm = normalizeSlashPath(realProjectRoot, isWin);
  const rawProjNorm = normalizeSlashPath(projectRoot, isWin);
  const pkgNorm = isWin ? pkgName.toLowerCase() : pkgName;

  // pnpm default virtual store layout: <storeParent>/node_modules/.pnpm/<pkg-entry>/node_modules/<pkgName>
  const expectedTail = `/node_modules/${pkgNorm}`;
  if (!realDepNorm.endsWith(expectedTail)) return null;
  const beforePkgNm = realDepNorm.slice(0, -expectedTail.length);
  const pnpmMarker = '/node_modules/.pnpm/';
  const pnpmIdx = beforePkgNm.lastIndexOf(pnpmMarker);
  if (pnpmIdx < 0) return null;
  const storeEntry = beforePkgNm.slice(pnpmIdx + pnpmMarker.length);
  if (!storeEntry || storeEntry.includes('/') || storeEntry === '.' || storeEntry === '..') return null;
  const storeParent = beforePkgNm.slice(0, pnpmIdx);
  if (!storeParent || isDriveRootOnly(storeParent)) return null;

  const isSameOrAncestor = (parent, child) =>
    Boolean(parent && child && (child === parent || child.startsWith(`${parent}/`)));
  if (!isSameOrAncestor(storeParent, realProjNorm) && !isSameOrAncestor(storeParent, rawProjNorm)) {
    return null;
  }
  return realDepDir;
}

export function isSafeRegistryDepSpec(rawSpec) {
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

export function normalizeSafeNpmDir(rawDir, isWin) {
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

export function formatShellArgForLabel(arg, isWin) {
  if (!/[\s"'`$\\;&|<>()?*[\]{}]/.test(arg)) return arg;
  if (isWin) {
    return `'${arg.replace(/'/g, "''")}'`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function readJsonManifestSingleFd(manifestPath) {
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
      try { fs.closeSync(fd); } catch { /* Best-effort fd close after manifest read. */ }
    }
  }
}

export function verifyInstalledNpmPackageIdentity(item, pkg, isLocal) {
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
