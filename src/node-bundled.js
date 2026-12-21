// Also loaded before CLI dispatch on unsupported Node versions. Keep this graph free of new syntax.
import fs from 'node:fs';
import path from 'node:path';
import { MIN_NODE_MAJOR, supportsNode } from './app-version.js';
import { hostProbesAllowed, listMachineProgramFilesRoots, stripExtendedWinDrivePrefix } from './node-win-paths.js';
import { getEnvCaseInsensitive } from './win-system-exe.js';

/**
 * True when the resolved Node.js binary belongs to Hermes Agent's bundled runtime on Windows
 * (`%LOCALAPPDATA%\hermes\node\node.exe`, `%USERPROFILE%\.hermes\node\...`, `%HERMES_HOME%\node\...`)
 * or POSIX (`~/.local/share/hermes/node/bin/node`, `$XDG_DATA_HOME/hermes/node/bin/node`,
 * `~/.hermes/node/bin/node`, `$HERMES_HOME/node/bin/node`).
 */
export function isHermesBundledNode({ target, isWin, envGet, inHome, xdgData, winLocal, norm }) {
  const clean = (/** @type {string} */ rawPath) => {
    if (!rawPath) return '';
    const n = norm(rawPath);
    if (!n) return '';
    return path.posix.normalize(n).replace(/\/+$/, '');
  };
  const cleanTarget = clean(target);
  if (!cleanTarget) return false;
  const isSafeAbsRoot = (/** @type {string} */ root) =>
    Boolean(root) && (isWin ? /^[a-z]:\/.+/.test(root) : root.startsWith('/') && root.length > 1);
  if (!isSafeAbsRoot(cleanTarget)) return false;
  const targetUnder = (/** @type {string} */ root, /** @type {string} */ suffix) => {
    const r = clean(root);
    return isSafeAbsRoot(r) && cleanTarget.startsWith(`${r}/${suffix}/`);
  };
  if (targetUnder(envGet('HERMES_HOME'), 'node')) return true;
  if (isWin) {
    if (targetUnder(winLocal, 'hermes/node') || targetUnder(inHome('.hermes'), 'node')) return true;
    return /\/appdata\/local\/hermes\/node\//.test(cleanTarget) || /\/\.hermes\/node\//.test(cleanTarget);
  }
  if (
    targetUnder(xdgData, 'hermes/node') ||
    targetUnder(inHome('.local/share/hermes'), 'node') ||
    targetUnder(inHome('.hermes'), 'node')
  ) {
    return true;
  }
  return /\/\.local\/share\/hermes\/node\//.test(cleanTarget) || /\/\.hermes\/node\//.test(cleanTarget);
}

// Require an app-specific layout. A bare /opt/node or arbitrary project directory is ambiguous.
export function isEmbeddedNode(target, isWin) {
  return (isWin ? /^[a-z]:\//.test(target) : /^\/(?!\/)/.test(target)) && !target.split('/').includes('..') &&
    /\/(?:[^/]+\.app\/Contents\/(?:Resources|Frameworks|MacOS)|[^/]+\/(?:embedded|bundled|resources|runtime))(?:\/node(?:js)?)?(?:\/bin)?\/node(?:\.exe)?$/.test(target);
}

function installAdvice(platform, owner, warning) {
  const install = platform === 'win32'
    ? 'Run `winget install -e --id OpenJS.NodeJS.LTS`. Machine PATH normally precedes User PATH, so open a new terminal to use the standalone node.'
    : platform === 'darwin'
      ? 'Use the official LTS installer or `fnm install --lts`. For Homebrew use `brew install node@' + MIN_NODE_MAJOR + '` and put its bin directory first on PATH. Unversioned `brew install node` can select Current.'
      : 'Use a distribution LTS package or run `fnm install --lts` and `fnm use lts-latest`.';
  return 'Node.js is bundled by ' + owner + '. Changing it in place can break that app. ' +
    'hm found no standalone Node.js in the locations it checked. Install standalone Node.js LTS alongside the app. ' +
    install + (warning ? ' ' + warning : '') +
    ' Check `node -v` and make sure `npm prefix -g` points to the standalone prefix. Reinstall harness-mgr with `npm install -g harness-mgr@latest`.';
}

const VERSION_DIR = /^(?:node-)?v?\d{1,3}\.\d{1,9}\.\d{1,9}(?:_\d{1,3}|-(?:win|linux|darwin)-(?:x64|arm64|x86))?$/;

// Only probe canonical local paths. Recheck identity on the descriptor before reading any bytes.
function localFiles(io, key) {
  function stat(file) {
    try {
      const st = io.lstatSync(file);
      if (!st.isSymbolicLink() && key(io.realpathSync.native(file)) === key(file)) return st;
    } catch {
      // Missing and inaccessible installs are not candidates.
    }
    return null;
  }

  function read(file, tail = false) {
    const st = stat(file);
    const limit = tail ? 512 * 1024 : 32768;
    if (!st?.isFile() || !st.size || (!tail && st.size > limit)) return null;
    try {
      const fd = io.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const current = io.fstatSync(fd);
        if (!current.isFile() || st.dev !== current.dev || st.ino !== current.ino || st.size !== current.size) return null;
        const buf = Buffer.alloc(Math.min(limit, st.size));
        return io.readSync(fd, buf, 0, buf.length, st.size - buf.length) === buf.length ? buf : null;
      } finally {
        io.closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  function versions(root) {
    const names = [];
    if (!stat(root)?.isDirectory()) return names;
    try {
      const dir = io.opendirSync(root);
      try {
        for (let i = 0; i < 64; i++) {
          const entry = dir.readSync();
          if (!entry) break;
          if (entry.isDirectory() && VERSION_DIR.test(entry.name)) {
            names.push(entry.name);
          }
        }
      } finally {
        dir.closeSync();
      }
    } catch {
      // Best effort if a directory disappears during enumeration.
    }
    return names;
  }
  function exists(file) {
    try {
      const st = io.lstatSync(file);
      return st.isFile() || st.isSymbolicLink();
    } catch {
      return false;
    }
  }
  function matchesActiveDir(dir, active) {
    if (key(dir) === key(active)) return true;
    try {
      return key(io.realpathSync.native(dir)) === key(active);
    } catch {
      return false;
    }
  }
  return { stat, read, versions, exists, matchesActiveDir };
}

// Windows MSI installs need not include headers. Read the FileVersion string in the
// executable's UTF-16 version resource near EOF. Never launch a discovered binary.
function windowsVersion(buf) {
  if (!buf) return null;
  const offset = buf.indexOf(Buffer.from('VS_VERSION_INFO\0', 'utf16le'));
  if (offset < 0) return null;
  const resource = buf.toString('utf16le', offset, offset + 8192);
  if (!resource.includes('Node.js')) return null;
  return /FileVersion\0{1,2}(\d{1,3}\.\d{1,9}\.\d{1,9})(?:\.0)?\0/.exec(resource)?.[1];
}

function headerVersion(buf) {
  const text = buf.toString('utf8');
  if (!/^#define NODE_VERSION_IS_LTS[ \t]+1\b/m.test(text) || /^#define NODE_VERSION_IS_RELEASE[ \t]+0\b/m.test(text)) return null;
  const major = /^#define NODE_MAJOR_VERSION[ \t]+(\d{1,3})\b/m.exec(text)?.[1];
  const minor = /^#define NODE_MINOR_VERSION[ \t]+(\d{1,9})\b/m.exec(text)?.[1];
  const patch = /^#define NODE_PATCH_VERSION[ \t]+(\d{1,9})\b/m.exec(text)?.[1];
  return major && minor && patch ? [major, minor, patch].join('.') : null;
}

function pinsSiblingNode(text) {
  // npm uses either a direct call or SET "_prog=..." followed by "%_prog%".
  const lines = text.split(/\r?\n/).map(line => line.trim().toLowerCase());
  const sibling = /^(?:@?call[ \t]+|@)?"?%(?:~dp0|dp0%)\\?node\.exe"?(?:[ \t]|$)/;
  return lines.some(line => sibling.test(line)) ||
    (lines.some(line => /^@?set[ \t]+"?_prog=%(?:~dp0|dp0%)\\?node\.exe"?$/.test(line)) &&
      lines.some(line => /(?:^|[ &])"?%_prog%"?[ \t]/.test(line) && !/^(?:@?rem\b|::)/.test(line)));
}

function pinnedShim(dirs, active, io, isWin) {
  const p = isWin ? path.win32 : path.posix;
  const name = isWin ? 'hm.cmd' : 'hm';
  const shim = p.join(active, name);
  const bytes = io.read(shim);
  const text = bytes?.toString('utf8') || '';
  const pins = isWin ? pinsSiblingNode(text) : /^[ \t]*exec[ \t]+"?\$basedir\/node"?(?:[ \t]|$)/m.test(text);
  // A POSIX npm symlink is normal. An unreadable Windows shim leaves its runtime unknown.
  const unreadable = isWin && !bytes && io.exists(shim);
  if (!pins && !unreadable) return null;
  for (const dir of dirs) {
    if (!dir) return unreadable ? 'unreadable' : 'unknown'; // Unsafe or truncated PATH, so we cannot determine precedence.
    if (isWin && ['hm.com', 'hm.exe', 'hm.bat'].some(file => io.exists(p.join(dir, file)))) return null;
    if (io.matchesActiveDir(dir, active)) {
      if (unreadable) return 'unreadable';
      return isWin ? 'hm.cmd pins %~dp0\\node.exe.' : 'hm pins $basedir/node.';
    }
    if (io.exists(p.join(dir, name))) return null;
  }
  // An absolute invocation may still run this shim even when its directory is off PATH.
  return unreadable ? 'unreadable' : 'unknown';
}

/**
 * One read-only probe for startup and Doctor. Prefer an existing supported LTS to a new install.
 * @param {{platform?: string, execPath?: string, env?: Record<string,string|undefined>, homedir?: string|null,
 *   localAppDataDir?: string|null, fsOps?: typeof fs, realpathSync?: ((path:string) => string)|null, activeMajor?: number, downlevel?: boolean}} [opts]
 */
export function inspectBundledNode(opts = {}) {
  const { platform = process.platform, env = process.env, execPath = process.execPath, fsOps = fs } = opts;
  if (!hostProbesAllowed(env) || (fsOps === fs && (!hostProbesAllowed() || platform !== process.platform || execPath !== process.execPath))) return null;
  const isWin = platform === 'win32';
  const p = isWin ? path.win32 : path.posix;
  const key = (/** @type {string} */ file) => isWin ? stripExtendedWinDrivePrefix(file).toLowerCase() : file;
  const get = (/** @type {string} */ name) => String(isWin ? getEnvCaseInsensitive(env, name) : env[name] || '').trim();
  const local = (/** @type {string} */ dir) => {
    if (!dir || dir.length > 2048 || /[\p{Cc}\p{Cf}`]/u.test(dir) || dir.split(/[\\/]/).includes('..')) return '';
    if (/(?:gh[pousr]_|github_pat_|sk-|npm_)[a-z0-9_-]{12}|(?:token|password|secret)=/i.test(dir)) return '';
    if (isWin ? !/^[a-z]:[\\/]/i.test(dir) || dir.slice(2).includes(':') : !/^\/(?!\/)/.test(dir)) return '';
    const normalized = p.normalize(dir);
    if (!isWin && /^\/mnt\/[a-z](?:\/|$)/i.test(normalized)) return '';
    return p.dirname(normalized) === normalized ? '' : normalized.replace(/[\\/]$/, '');
  };
  const sub = (root, ...parts) => local(root) ? p.join(root, ...parts) : '';
  const home = local(opts.homedir ?? get(isWin ? 'USERPROFILE' : 'HOME'));
  const inHome = rel => sub(home, rel);
  const winLocal = opts.localAppDataDir || get('LOCALAPPDATA') || inHome('AppData/Local');
  const xdgData = get('XDG_DATA_HOME') || inHome('.local/share');
  const norm = file => key(file).replace(/\\/g, '/');
  // Check the raw process path above, then resolve it here for both sync and async callers.
  const localFile = file => local(isWin ? stripExtendedWinDrivePrefix(file) : file);
  let target = localFile(execPath);
  if (!target) return null;
  try {
    const resolve = fsOps === fs ? fs.realpathSync.native : opts.realpathSync ?? fsOps.realpathSync.native;
    target = localFile(resolve(target));
  } catch {
    // Keep the literal path if the running binary has moved.
  }
  if (!target) return null;
  function bundleOwner(file) {
    if (isHermesBundledNode({ target: file, isWin, envGet: get, inHome, xdgData, winLocal, norm })) return 'Hermes Agent';
    return isEmbeddedNode(norm(file), isWin) ? 'another app' : null;
  }
  const owner = bundleOwner(target);
  if (!owner) return null;
  const downlevel = opts.downlevel !== false;

  const io = localFiles(fsOps, key);
  const active = p.dirname(target);
  const entries = get('PATH').split(p.delimiter, 49);
  const dirs = entries.slice(0, 48).filter(dir => !isWin || dir !== '').map(dir => local(dir.replace(/^"|"$/g, '')));
  if (entries.length > 48) dirs.push(''); // Preserve uncertainty without probing beyond the cap.
  const pinned = downlevel ? pinnedShim(dirs, active, io, isWin) : null;
  const candidates = new Map();
  // Prefer explicit install roots over arbitrary PATH entries.
  function add(dir, version = '', sibling = false) {
    if (dir && key(dir) !== key(active) && !candidates.has(key(dir))) candidates.set(key(dir), { dir, version, sibling });
  }
  function scan(root, suffix = '', sibling = false) {
    if (!local(root)) return;
    for (const name of io.versions(root)) {
      const version = name.replace(/^(?:node-)?v?/, '').split(/[-_]/)[0];
      if (!sibling || supportsNode(version)) add(p.join(root, name, suffix, isWin ? '' : 'bin'), version, sibling);
    }
  }
  const prefix = p.basename(active) === 'bin' ? p.dirname(active) : active;
  const tools = sub(p.dirname(prefix), 'tools');
  if (downlevel) scan(tools, '', true);
  // PATH can also reach older app tools that the supported-LTS scan skips.
  function bundledCandidate(file) {
    if (bundleOwner(file)) return true;
    const dir = p.dirname(file);
    if (!tools || (!isWin && p.basename(dir) !== 'bin')) return false;
    const versionDir = isWin ? dir : p.dirname(dir);
    return key(p.dirname(versionDir)) === key(tools) && VERSION_DIR.test(p.basename(versionDir));
  }
  if (isWin) {
    for (const root of listMachineProgramFilesRoots(env)) add(sub(root, 'nodejs'));
    for (const root of [get('SCOOP'), inHome('scoop'), get('SCOOP_GLOBAL'), sub(get('ProgramData') || 'C:\\ProgramData', 'scoop')]) {
      for (const app of ['nodejs', 'nodejs-lts']) {
        add(sub(root, 'apps', app, 'current'));
        scan(sub(root, 'apps', app));
      }
    }
    add(local(get('NVM_SYMLINK')));
    add(sub(winLocal, 'Programs/nodejs'));
  } else {
    add('/usr/local/bin');
    add('/usr/bin');
    add('/bin');
    add('/snap/bin');
    add('/opt/local/bin');
    add(inHome('.local/bin'));
    scan(sub(get('ASDF_DATA_DIR') || inHome('.asdf'), 'installs/nodejs'));
    const brew = platform === 'darwin' ? ['/opt/homebrew', '/usr/local'] : ['/home/linuxbrew/.linuxbrew'];
    for (const root of [get('HOMEBREW_PREFIX'), ...brew]) {
      add(sub(root, 'bin'));
      for (const formula of ['node', 'node@' + MIN_NODE_MAJOR, 'node@24', 'node@22']) {
        add(sub(root, 'opt', formula, 'bin'));
        scan(sub(root, 'Cellar', formula));
      }
    }
  }
  const data = isWin ? winLocal : xdgData;
  const roaming = get('APPDATA') || inHome('AppData/Roaming');
  scan(sub(get('FNM_DIR') || sub(isWin ? roaming : data, 'fnm'), 'node-versions'), 'installation');
  if (platform === 'darwin') scan(inHome('Library/Application Support/fnm/node-versions'), 'installation');
  scan(sub(inHome('.fnm'), 'node-versions'), 'installation');
  scan(sub(get('VOLTA_HOME') || (isWin ? sub(data, 'Volta') : inHome('.volta')), 'tools/image/node'));
  scan(sub(get('MISE_DATA_DIR') || sub(data, 'mise'), 'installs/node'));
  scan(isWin ? get('NVM_HOME') || sub(roaming, 'nvm') : sub(get('NVM_DIR') || inHome('.nvm'), 'versions/node'));
  for (const dir of dirs) add(dir);

  function executable(st) {
    return st?.isFile() && st.size > 0 && (isWin || (st.mode & 0o111) !== 0);
  }
  let found = '';
  let windowsReads = 0;
  let standalone = false;
  for (const { dir, version: hint, sibling } of candidates.values()) {
    const exe = p.join(dir, isWin ? 'node.exe' : 'node');
    const st = io.stat(exe);
    const bundled = sibling || bundledCandidate(exe);
    if (!st) {
      // A linked installation can disprove absence, but never read metadata through it.
      if (!bundled && io.exists(exe)) {
        try {
          const resolved = localFile(fsOps.realpathSync.native(exe));
          if (resolved && !bundledCandidate(resolved) && executable(io.stat(resolved))) standalone = true;
        } catch {
          // Broken link.
        }
      }
      continue;
    }
    if (!executable(st)) continue;
    if (!bundled) standalone = true;
    if (!downlevel) {
      if (standalone) return null;
      continue;
    }
    const root = !isWin && p.basename(dir) === 'bin' ? p.dirname(dir) : dir;
    const header = io.read(p.join(root, 'include/node/node_version.h'));
    // A header overrides a versioned directory, even if it rules out this install.
    const resource = !header && isWin && windowsReads++ < 12 ? windowsVersion(io.read(exe, true)) : null;
    const version = header ? headerVersion(header) : resource || hint;
    if (!version || !supportsNode(version)) continue;
    const major = Number(version.split('.')[0]);
    if (major !== MIN_NODE_MAJOR && major !== opts.activeMajor && !header) continue;
    found = ' Found Node.js v' + version + ' at ' + display(exe) + '.';
    break;
  }
  function display(file) {
    if (home && key(file).startsWith(key(home) + p.sep)) return (isWin ? '%USERPROFILE%' : '~') + file.slice(home.length);
    return file.replace(/^([a-z]:\\Users\\|\/(?:Users|home)\/)[^\\/]+/i, '$1<user>');
  }
  const warning = !pinned ? '' : pinned === 'unknown' || pinned === 'unreadable'
    ? 'Doctor could not determine how the active shim starts hm. If it pins the bundled Node.js, reordering PATH alone will not switch the runtime.'
    : pinned + ' Reordering PATH alone will not switch the Node.js runtime that runs hm.';
  if (!found && !standalone) return { bundledOnly: true, advice: installAdvice(platform, owner, warning) };
  if (!found && (!pinned || pinned === 'unreadable')) return null;
  const summary = 'Node.js is bundled by ' + owner + ' at ' + display(target) + '.' + found;
  const advice = !pinned ? summary + ' Put the supported Node.js directory first on PATH.'
    : summary + ' ' + warning +
      ' 1. Put Node ' + MIN_NODE_MAJOR + ' LTS first on PATH (install it if needed).' +
      ' 2. Reinstall harness-mgr into that prefix. Check `npm prefix -g` points there before running `npm install -g harness-mgr`.';
  return { bundledOnly: false, advice };
}
