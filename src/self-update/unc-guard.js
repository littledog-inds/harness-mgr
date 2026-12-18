import fs from 'node:fs';
import path from 'node:path';

/** Root of a Windows UNC or device path (`\\\\server\\share\\`), lower-cased; `null` for a drive or relative path. */
export function windowsUncRootKey(p) {
  if (typeof p !== 'string' || !/^[\\/]{2}/.test(p)) return null;
  return path.win32.parse(path.win32.resolve(p)).root.replace(/[\\/]+$/, '').toLowerCase();
}

/** True for a path that Windows path rules apply to: any path on Windows, a drive path, or a backslash UNC path. */
export function looksLikeWindowsPath(p) {
  return typeof p === 'string' && (process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\'));
}

/**
 * Reports whether resolving `startPath` would leave for a UNC share other than the one `homePath` is on.
 * `realpath`, `stat` or `open` of such a path makes Windows start an SMB connection and send the user's
 * credentials to the named host, so every filesystem lookup on a path taken from npm output, a launcher
 * file or a link target runs this check first.
 *
 * The path is walked one component at a time from its root with `lstat` and `readlink` only. A component is
 * looked up only after all of its parents were found to be real directories (or were replaced by their link
 * target), so a symlink or junction in a parent directory is seen before anything follows it. At most 40
 * links are followed; a longer chain or an unreadable link counts as foreign.
 */
export function windowsPathReachesForeignUnc(startPath, homePath, fsOps = fs) {
  if (typeof startPath !== 'string' || !startPath) return true;
  const homeRoot = windowsUncRootKey(homePath);
  const isForeign = (p) => {
    const root = windowsUncRootKey(p);
    return root !== null && root !== homeRoot;
  };
  const split = (p) => {
    const abs = path.win32.resolve(p);
    const root = path.win32.parse(abs).root;
    return { root, parts: abs.slice(root.length).split(/[\\/]+/).filter(Boolean) };
  };
  if (isForeign(startPath)) return true;
  let { root: cur, parts } = split(startPath);
  if (isForeign(cur)) return true;
  let hops = 0;
  while (parts.length > 0) {
    cur = path.win32.join(cur, /** @type {string} */ (parts.shift()));
    let st = null;
    try {
      st = fsOps.lstatSync(cur);
    } catch {
      return false; // missing or unreadable local component: nothing beyond it can be followed
    }
    if (!st.isSymbolicLink()) continue;
    if (++hops > 40) return true;
    let target = null;
    try {
      target = fsOps.readlinkSync(cur);
    } catch {
      return true;
    }
    if (typeof target !== 'string' || !target || isForeign(target)) return true;
    const next = split(path.win32.resolve(path.win32.dirname(cur), target));
    if (isForeign(next.root)) return true;
    cur = next.root;
    parts = [...next.parts, ...parts];
  }
  return false;
}

const UNC_GUARDED_FS = Symbol('hm.uncGuardedFs');
// [method, indexes of the arguments that name a path the call looks up]
/** @type {Array<[string, number[]]>} */
const UNC_GUARDED_FS_METHODS = [
  ['lstatSync', [0]],
  ['statSync', [0]],
  ['realpathSync', [0]],
  ['readlinkSync', [0]],
  ['openSync', [0]],
  ['readFileSync', [0]],
  ['writeFileSync', [0]],
  ['accessSync', [0]],
  ['existsSync', [0]],
  ['readdirSync', [0]],
  ['chmodSync', [0]],
  ['unlinkSync', [0]],
  ['rmdirSync', [0]],
  ['rmSync', [0]],
  ['mkdirSync', [0]],
  ['mkdtempSync', [0]],
  ['renameSync', [0, 1]],
  ['linkSync', [0, 1]],
  ['copyFileSync', [0, 1]],
  ['symlinkSync', [1]],
];

// Calls that act on the final directory entry and do not follow it when it is a link.
const UNC_GUARDED_FS_NOFOLLOW = new Set([
  'lstatSync',
  'readlinkSync',
  'unlinkSync',
  'rmdirSync',
  'rmSync',
  'renameSync',
  'linkSync',
  'symlinkSync',
  'mkdirSync',
  'mkdtempSync',
]);

/**
 * Wraps `fsOps` so that no lookup can leave for a UNC share other than the one `homePath` is on. Each
 * path-taking call first runs `windowsPathReachesForeignUnc` (which reads link targets without following
 * them) and fails with `EACCES` when the path leads to a foreign share; `existsSync` answers `false`.
 * The collision code works on paths from npm output, launcher files and link targets, and it resolves them
 * in many places: the guard sits under all of them, so a new call site cannot reintroduce the SMB lookup.
 * Paths that Windows rules do not apply to pass straight through.
 */
export function guardFsAgainstForeignUnc(fsOps, homePath) {
  if (!fsOps || fsOps[UNC_GUARDED_FS]) return fsOps;
  const guarded = { ...fsOps, [UNC_GUARDED_FS]: true };
  for (const [name, pathArgs] of UNC_GUARDED_FS_METHODS) {
    const original = fsOps[name];
    if (typeof original !== 'function') continue;
    guarded[name] = (...args) => {
      for (const idx of pathArgs) {
        const arg = args[idx];
        if (typeof arg !== 'string' || !looksLikeWindowsPath(arg)) continue;
        // A call that acts on the directory entry itself is checked up to the parent: the entry may be a
        // link to a foreign share, and reading or removing that link does not contact the share.
        const lookedUp = UNC_GUARDED_FS_NOFOLLOW.has(name) ? path.win32.dirname(path.win32.resolve(arg)) : arg;
        if (windowsPathReachesForeignUnc(lookedUp, homePath, fsOps)) {
          if (name === 'existsSync') return false;
          throw Object.assign(new Error(`EACCES: refusing to access a path that leads to a foreign network share: ${arg}`), {
            code: 'EACCES',
          });
        }
      }
      return original.apply(fsOps, args);
    };
  }
  return guarded;
}

export function sameFileIdentity(a, b, fsOps = fs) {
  try {
    const sa = fsOps.statSync(a, { bigint: true });
    const sb = fsOps.statSync(b, { bigint: true });
    return sa.dev === sb.dev && sa.ino === sb.ino && BigInt(sa.ino) !== 0n;
  } catch {
    return false;
  }
}

export function sameDirStrict(a, b, pathMod, isWinCompare, fsOps = fs) {
  const trimSep = (p) => (isWinCompare ? p.replace(/[\\/]+$/, '') : p.replace(/\/+$/, ''));
  const na = trimSep(pathMod.resolve(a));
  const nb = trimSep(pathMod.resolve(b));
  const eq = (x, y) => (isWinCompare ? x.toLowerCase() === y.toLowerCase() : x === y);
  let ra = null;
  let rb = null;
  // An unresolvable side fails closed below: one resolved side means "not the same"; neither gives a
  // lexical match with no physical directory, and callers then refuse cleanup.
  try {
    ra = fsOps.realpathSync(a);
  } catch {
    // Handled by the ra/rb checks below.
  }
  try {
    rb = fsOps.realpathSync(b);
  } catch {
    // Handled by the ra/rb checks below.
  }
  if (ra && rb) {
    const ta = trimSep(ra);
    const tb = trimSep(rb);
    if (ta === tb) return { same: true, physicalDir: ra };
    // `realpath` keeps the caller's spelling on case-insensitive volumes (macOS APFS, Windows), and Windows
    // directories can also be case-sensitive (`Tools` and `tools` as siblings). Spelling cannot settle either
    // case: two different strings are the same directory only when they resolve to one filesystem object.
    if (sameFileIdentity(ra, rb, fsOps)) {
      return { same: true, physicalDir: ra };
    }
    return { same: false, physicalDir: null };
  }
  if (ra || rb) {
    return { same: false, physicalDir: null };
  }
  // Neither directory resolves on disk: lexical match only, with no physical parent to act on.
  return { same: eq(na, nb), physicalDir: null };
}

/**
 * True when `candidatePath` is a Windows UNC or device path (`\\server\share\...`, `\\?\...`) that does not
 * lie lexically inside the active npm prefix. Callers must not touch such a path on disk: a `realpath` or
 * `lstat` of an attacker-named share starts an SMB connection and sends the user's credentials to that host.
 */
export function isForeignWindowsUncPath(candidatePath, npmGlobalRoot, platform) {
  if (typeof candidatePath !== 'string' || !/^[\\/]{2}/.test(candidatePath)) return false;
  const rootIsString = typeof npmGlobalRoot === 'string' && npmGlobalRoot.trim().length > 0;
  const usesWinPaths = platform === 'win32' || (rootIsString && /^[A-Za-z]:[\\/]/.test(npmGlobalRoot));
  if (!usesWinPaths) return false;
  if (!rootIsString) return true;
  const fold = (p) => path.win32.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  // On Windows `npm root -g` is `<prefix>\node_modules`, so the prefix is its parent.
  const prefixKey = fold(path.win32.dirname(path.win32.resolve(npmGlobalRoot)));
  return !fold(candidatePath).startsWith(`${prefixKey}\\`);
}

export function hasDotOrParentSegment(rawPath, usesWinPaths) {
  const parts = String(rawPath).split(usesWinPaths ? /[\\/]+/ : /\/+/);
  return parts.some((seg) => seg === '..' || seg === '.');
}
