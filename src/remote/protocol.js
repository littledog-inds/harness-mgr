// Shared remote-control protocol, auth helpers, key/mouse encoders, and session discovery (#335)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { getCacheDir, IS_WIN } from '../platform.js';
import { writeFileAtomic, lstatSafe, isPathInsideDir, isPidAlive as isProcessAlive } from '../fs-safe.js';

import { assertWindowsOwnerChain, resolveTrustedSystem32Exe } from './win-security.js';

export { isProcessAlive };

const hardenedWinDirs = new Set();

/**
 * Restrict a Windows session directory to the current user, after checking that no other user owns it
 * or any directory above it (#526). Both programs come from the kernel-reported system root.
 */
function enforceWindowsPrivateDirAcl(dirPath, winOps = {}) {
  const resolved = path.resolve(dirPath);
  if (!winOps.spawnSync && hardenedWinDirs.has(resolved.toLowerCase())) return;
  const run = winOps.spawnSync || spawnSync;
  const { selfSid } = assertWindowsOwnerChain(resolved, { realpath: fs.realpathSync.native, ...winOps });
  const icaclsExe = resolveTrustedSystem32Exe('icacls.exe', winOps);
  // Clear any preexisting explicit ACEs first (/reset), then strip inheritance and grant full control ONLY to current user SID
  const resetRes = run(icaclsExe, [resolved, '/reset'], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 5000,
  });
  if (resetRes.error || resetRes.status !== 0) {
    throw new Error(
      `Failed to reset Windows ACL on remote session directory "${resolved}": ${(resetRes.stderr || resetRes.stdout || resetRes.error?.message || '').trim()}`
    );
  }
  const res = run(icaclsExe, [resolved, '/inheritance:r', '/grant:r', `*${selfSid}:(OI)(CI)F`], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 5000,
  });
  if (res.error || res.status !== 0) {
    throw new Error(
      `Failed to set current-user-only Windows ACL on remote session directory "${resolved}": ${(res.stderr || res.stdout || res.error?.message || '').trim()}`
    );
  }
  hardenedWinDirs.add(resolved.toLowerCase());
}

export const REMOTE_PROTOCOL_VERSION = 1;
export const MAX_REMOTE_PAYLOAD_BYTES = 64 * 1024;
export const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 10_000;
export const MAX_REMOTE_WAIT_TIMEOUT_MS = 30_000;
export const AUTH_RATE_LIMIT_MAX_FAILS = 10;
export const AUTH_RATE_LIMIT_WINDOW_MS = 60_000;

export function getRemoteSessionDir(opts = {}) {
  if (typeof opts.sessionDir === 'string' && opts.sessionDir.trim()) {
    return path.resolve(opts.sessionDir.trim());
  }
  const baseCache =
    typeof opts.cacheDir === 'string' && opts.cacheDir.trim()
      ? path.resolve(opts.cacheDir.trim())
      : process.env.HM_CACHE_DIR && process.env.HM_CACHE_DIR.trim()
        ? path.resolve(process.env.HM_CACHE_DIR.trim())
        : getCacheDir();
  return path.join(baseCache, 'remote');
}

/**
 * Create a directory only the current user can use. On Windows `winOps` ({ spawnSync,
 * resolveSystemRoot, realpath }) replaces the real ACL programs, so tests can run that branch anywhere.
 */
export function ensurePrivateDir(dirPath, fsOps = fs, isWin = IS_WIN, winOps = null) {
  fsOps.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (isWin) {
    if (fsOps === fs || winOps) {
      enforceWindowsPrivateDirAcl(dirPath, winOps || {});
    }
    return;
  }
  if (typeof fsOps.chmodSync === 'function') {
    fsOps.chmodSync(dirPath, 0o700);
  }
}

export function createSessionToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashTokenDigest(token) {
  return crypto.createHash('sha256').update(String(token ?? ''), 'utf8').digest();
}

/**
 * Constant-time token verification using SHA-256 digests so token length never leaks via timing.
 *
 * @feature remote-control
 * @boundary Performs constant-time SHA-256 bearer token verification via crypto.timingSafeEqual so token length and bytes never leak via timing.
 */
export function verifyTokenConstantTime(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = hashTokenDigest(provided);
  const b = hashTokenDigest(expected);
  return crypto.timingSafeEqual(a, b);
}

const currentUid = () => (typeof process.getuid === 'function' ? process.getuid() : null);
const shortDirPrefix = () => `hm-r-${currentUid() ?? 'u'}-`;

/** A `/tmp/hm-r-<uid>-XXXXXX` directory that is a real directory, owned by us, and private. */
function isOwnShortSocketDir(dirPath, fsOps = fs) {
  const resolved = path.resolve(dirPath);
  const base = path.basename(resolved);
  if (path.dirname(resolved) !== path.resolve('/tmp') || !base.startsWith(shortDirPrefix())) return false;
  const st = lstatSafe(resolved, fsOps);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  return (currentUid() === null || st.uid === currentUid()) && (st.mode & 0o077) === 0;
}

/** Fresh unpredictable directory for sockets whose normal path is too long: nobody can pre-create it. */
function createShortSocketDir() {
  const dir = fs.mkdtempSync(path.join('/tmp', shortDirPrefix()));
  if (!isOwnShortSocketDir(dir)) {
    throw new Error(`Refusing to use socket directory "${dir}": not a private directory owned by this user.`);
  }
  return dir;
}

/** Remove a fallback socket directory once empty; any other path is left alone. */
export function removeShortSocketDir(dirPath) {
  if (IS_WIN || !isOwnShortSocketDir(dirPath)) return;
  try {
    fs.rmdirSync(dirPath);
  } catch {}
}

export function buildIpcEndpoint(sessionDir, pid = process.pid, nonce = crypto.randomBytes(4).toString('hex'), isWin = IS_WIN) {
  const safePid = Number.isInteger(pid) && pid > 0 ? pid : process.pid;
  const safeNonce = String(nonce || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || '0';
  if (isWin) {
    return `\\\\.\\pipe\\hm-remote-${safePid}-${safeNonce}`;
  }
  const sockName = `hm-${safePid}-${safeNonce}.sock`;
  const candidate = path.join(sessionDir, sockName);
  // macOS sockaddr_un.sun_path limit is 104 bytes (103 + NUL); fall back to short private /tmp dir if needed,
  // or when the client would refuse to connect because another user could modify the path.
  if (Buffer.byteLength(candidate, 'utf8') > 96 || (fs.existsSync(sessionDir) && !isUnreplaceableSocketDir(sessionDir))) {
    return path.join(createShortSocketDir(), sockName);
  }
  return candidate;
}

export function getSessionDescriptorPath(sessionDir, pid = process.pid) {
  const safePid = Number.isInteger(pid) && pid > 0 ? pid : process.pid;
  return path.join(sessionDir, `session-${safePid}.json`);
}

/**
 * @feature remote-control
 * @feature config-writes
 * @boundary Writes local remote session descriptor files atomically with mode 0600 inside a private 0700/ACL-protected session directory.
 */
export function writeSessionDescriptor(sessionDir, descriptor, opts = {}) {
  const fsOps = opts.fsOps || fs;
  ensurePrivateDir(sessionDir, fsOps, opts.isWin ?? IS_WIN);
  const filePath = getSessionDescriptorPath(sessionDir, descriptor.pid);
  writeFileAtomic(filePath, JSON.stringify(descriptor, null, 2) + '\n', {
    mode: 0o600,
    tmpPrefix: '.hm-remote-session',
    fsOps,
    platform: opts.platform,
  });
  return filePath;
}

export function removeSessionFileQuietly(filePath, fsOps = fs) {
  if (!filePath || typeof filePath !== 'string') return;
  try {
    fsOps.unlinkSync(filePath);
  } catch {}
}

function parseSessionDescriptor(text, filePath) {
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
    return { ...parsed, sessionFile: filePath };
  } catch {
    return null;
  }
}

export function readSessionDescriptor(filePath, fsOps = fs) {
  let fd = null;
  try {
    const openFlags = (fs.constants.O_RDONLY || 0) | (fs.constants.O_NONBLOCK || 0);
    fd = fsOps.openSync(filePath, openFlags);
    const st = fsOps.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_REMOTE_PAYLOAD_BYTES) return null;
    const buf = Buffer.allocUnsafe(st.size);
    const bytesRead = fsOps.readSync(fd, buf, 0, st.size, 0);
    return parseSessionDescriptor(buf.subarray(0, bytesRead).toString('utf8'), filePath);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fsOps.closeSync(fd);
      } catch {}
    }
  }
}

function isVerifiedSessionSocket(sessionDir, pid, rawEndpoint, fsOps = fs) {
  if (typeof rawEndpoint !== 'string' || !rawEndpoint.trim()) return false;
  if (rawEndpoint.startsWith('\\\\.\\pipe\\')) return false;
  const resolved = path.resolve(rawEndpoint);
  const parent = path.dirname(resolved);
  const inSessionDir = parent === path.resolve(sessionDir) && isPathInsideDir(resolved, parent);
  if (!inSessionDir && (IS_WIN || !isOwnShortSocketDir(parent, fsOps))) {
    return false;
  }
  const base = path.basename(resolved);
  const expectedRe = new RegExp(`^hm-${pid}-[A-Za-z0-9]{1,16}\\.sock$`);
  if (!expectedRe.test(base)) return false;
  const st = lstatSafe(resolved, fsOps);
  return Boolean(st && !st.isSymbolicLink() && typeof st.isSocket === 'function' && st.isSocket());
}

/**
 * List active local remote-control sessions, pruning dead/stale descriptor files when `pruneStale !== false`.
 */
export function listLocalSessions(opts = {}) {
  const fsOps = opts.fsOps || fs;
  const sessionDir = getRemoteSessionDir(opts);
  const pruneStale = opts.pruneStale !== false;
  const aliveCheck = typeof opts.isProcessAlive === 'function' ? opts.isProcessAlive : isProcessAlive;

  let entries;
  try {
    entries = fsOps.readdirSync(sessionDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const sessions = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^session-\d+\.json$/.test(entry.name)) continue;
    const full = path.join(sessionDir, entry.name);
    const st = lstatSafe(full, fsOps);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    const desc = readSessionDescriptor(full, fsOps);
    if (!desc) {
      if (pruneStale) removeSessionFileQuietly(full, fsOps);
      continue;
    }
    if (!aliveCheck(desc.pid)) {
      if (pruneStale) {
        removeSessionFileQuietly(full, fsOps);
        if (isVerifiedSessionSocket(sessionDir, desc.pid, desc.ipcEndpoint, fsOps)) {
          removeSessionFileQuietly(path.resolve(desc.ipcEndpoint), fsOps);
          removeShortSocketDir(path.dirname(path.resolve(desc.ipcEndpoint)));
        }
      }
      continue;
    }
    sessions.push(desc);
  }
  sessions.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  return sessions;
}

/**
 * Read a user-supplied `--session` file, rejecting one that someone else could have planted.
 * POSIX: ownership and mode are checked with `fstat` on the very descriptor that is then read, so the
 * path cannot be swapped in between. Windows: the file must sit in the session directory, which hm
 * restricts to the current user, and the file and every directory above it must be owned by the
 * current user or the system (#526).
 *
 * @param {string} filePath
 * @param {{ fsOps?: any, isWin?: boolean, sessionDir?: string, winOps?: object }} [opts]
 * @feature remote-control
 * @boundary Accepts an explicit session descriptor only as the current user's private regular file (POSIX O_NOFOLLOW + fstat) or from the remote session directory with a trusted owner chain (Windows).
 */
export function readTrustedSessionDescriptor(filePath, { fsOps = fs, isWin = IS_WIN, sessionDir, winOps } = {}) {
  const unreadable = () => new Error(`Could not read remote session file "${filePath}".`);
  const link = lstatSafe(filePath, fsOps);
  if (!link) throw unreadable();
  if (link.isSymbolicLink() || !link.isFile()) throw new Error('Remote session file must be a regular file, not a symlink.');
  if (isWin) {
    const fold = (p) => (IS_WIN ? p.toLowerCase() : p);
    const parent = fold(path.dirname(path.resolve(filePath)));
    const allowed = [getRemoteSessionDir({ sessionDir }), ...(sessionDir ? [] : [getRemoteSessionDir()])];
    if (!allowed.some((dir) => fold(path.resolve(dir)) === parent)) {
      throw new Error('Remote session file must be inside the remote session directory.');
    }
    // `isWin` alone only exercises the location rule on other systems; the owner check needs Windows.
    if (IS_WIN || winOps) assertWindowsOwnerChain(filePath, { realpath: fs.realpathSync.native, ...winOps });
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    fd = fsOps.openSync(filePath, flags);
    const st = fsOps.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_REMOTE_PAYLOAD_BYTES) throw unreadable();
    if (!isWin) {
      if (currentUid() !== null && st.uid !== currentUid()) throw new Error('Remote session file is owned by another user.');
      if ((st.mode & 0o077) !== 0) throw new Error('Remote session file must be private (mode 0600).');
    }
    const buf = Buffer.allocUnsafe(st.size);
    const bytesRead = fsOps.readSync(fd, buf, 0, st.size, 0);
    const desc = parseSessionDescriptor(buf.subarray(0, bytesRead).toString('utf8'), filePath);
    if (!desc) throw unreadable();
    return desc;
  } finally {
    if (fd !== null) fsOps.closeSync(fd);
  }
}

/**
 * No other user can replace any component of `dirPath`: each one, symlinks and their targets included,
 * belongs to us or root, and is not group- or world-writable unless sticky (like `/tmp`). No group is
 * exempt, since membership cannot be established.
 * Components are walked in filesystem order: a symlink is followed before any later `..` applies.
 */
function isTrustedPathChain(dirPath) {
  const uid = currentUid();
  const absolute = path.isAbsolute(dirPath) ? dirPath : `${process.cwd()}/${dirPath}`;
  const pending = absolute.split('/');
  let current = '/';
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift();
    if (!part || part === '.') continue;
    if (part === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    const st = fs.lstatSync(next);
    if (uid !== null && st.uid !== uid && st.uid !== 0) return false;
    if (st.isSymbolicLink()) {
      if (++links > 16) return false;
      const target = fs.readlinkSync(next);
      if (target.startsWith('/')) current = '/';
      pending.unshift(...target.split('/'));
      continue;
    }
    if ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) return false;
    current = next;
  }
  return true;
}

/** The socket's own directory must be ours alone, and nothing above it replaceable by another user. */
function isUnreplaceableSocketDir(dirPath) {
  try {
    const own = fs.statSync(dirPath);
    if ((currentUid() !== null && own.uid !== currentUid()) || (own.mode & 0o022) !== 0) return false;
    return isTrustedPathChain(dirPath);
  } catch {
    return false;
  }
}

export function assertTrustedIpcEndpoint(endpoint, isWin = IS_WIN) {
  if (isWin) {
    if (!String(endpoint).startsWith('\\\\.\\pipe\\')) throw new Error('Remote session endpoint is not a named pipe.');
    return;
  }
  const st = lstatSafe(endpoint);
  if (!st) throw new Error('Could not connect to local hm IPC endpoint: no socket at that path.');
  if (!st.isSocket() || (currentUid() !== null && st.uid !== currentUid())) {
    throw new Error('Remote session endpoint is not a socket owned by this user.');
  }
  if (!isUnreplaceableSocketDir(path.dirname(endpoint))) {
    throw new Error('Remote session socket sits in a directory that another user could modify.');
  }
}

export function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

/**
 * Parse a listen address string (`host:port`, `[ipv6]:port`, `:port`, or `port`).
 */
export function parseListenSpec(raw, { lan = false } = {}) {
  const defaultHost = lan ? '0.0.0.0' : '127.0.0.1';
  if (!raw || typeof raw !== 'string' || !raw.trim()) {
    return { ok: true, host: defaultHost, port: 0, isLan: !isLoopbackHost(defaultHost) };
  }
  const trimmed = raw.trim();
  let host = defaultHost;
  let portStr = '0';

  if (/^\d+$/.test(trimmed)) {
    portStr = trimmed;
  } else if (trimmed.startsWith(':')) {
    portStr = trimmed.slice(1);
  } else if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx <= 1) {
      return { ok: false, error: `Invalid IPv6 listen address "${trimmed}". Use [host]:port.` };
    }
    host = trimmed.slice(1, closeIdx).trim();
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.startsWith(':')) {
      portStr = rest.slice(1);
    } else if (rest === '') {
      portStr = '0';
    } else {
      return { ok: false, error: `Invalid IPv6 listen address "${trimmed}".` };
    }
  } else {
    const lastColon = trimmed.lastIndexOf(':');
    if (lastColon >= 0) {
      host = trimmed.slice(0, lastColon).trim() || defaultHost;
      portStr = trimmed.slice(lastColon + 1).trim();
    } else {
      host = trimmed;
      portStr = '0';
    }
  }

  if (!/^\d+$/.test(portStr)) {
    return { ok: false, error: `Invalid port "${portStr}" in listen address "${trimmed}".` };
  }
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    return { ok: false, error: `Port out of range (0-65535): "${portStr}".` };
  }
  if (!host || /[\s\x00-\x1f\x7f]/.test(host)) {
    return { ok: false, error: `Invalid host "${host}" in listen address.` };
  }
  return { ok: true, host, port, isLan: !isLoopbackHost(host) };
}

export function listLanIpv4Addresses(ifacesOverride = null) {
  const ifaces = ifacesOverride || os.networkInterfaces();
  const addrs = [];
  for (const entries of Object.values(ifaces || {})) {
    for (const entry of entries || []) {
      if (!entry || entry.internal) continue;
      if (entry.family === 'IPv4' || entry.family === 4) {
        if (entry.address && !addrs.includes(entry.address)) {
          addrs.push(entry.address);
        }
      }
    }
  }
  return addrs;
}

const NAMED_KEY_SEQUENCES = Object.freeze({
  enter: '\r',
  return: '\r',
  esc: '\x1b',
  escape: '\x1b',
  tab: '\t',
  'shift+tab': '\x1b[Z',
  backtab: '\x1b[Z',
  space: ' ',
  backspace: '\x7f',
  delete: '\x1b[3~',
  del: '\x1b[3~',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  home: '\x1b[H',
  end: '\x1b[F',
  pageup: '\x1b[5~',
  pgup: '\x1b[5~',
  pagedown: '\x1b[6~',
  pgdn: '\x1b[6~',
  f1: '\x1bOP',
  f2: '\x1bOQ',
  f3: '\x1bOR',
  f4: '\x1bOS',
  f5: '\x1b[15~',
  f6: '\x1b[17~',
  f7: '\x1b[18~',
  f8: '\x1b[19~',
  f9: '\x1b[20~',
  f10: '\x1b[21~',
  f11: '\x1b[23~',
  f12: '\x1b[24~',
});

/**
 * Translate a human-friendly key token (e.g. `down`, `enter`, `ctrl+k`, `ctrl+b`, `shift+tab`, `q`, `?`, `!`)
 * into its ANSI/VT terminal byte sequence.
 */
export function encodeKeySpec(spec) {
  if (typeof spec !== 'string' || spec.length === 0) {
    return null;
  }
  if (spec.length === 1) {
    return spec;
  }
  const lower = spec.trim().toLowerCase();
  if (Object.hasOwn(NAMED_KEY_SEQUENCES, lower)) {
    return NAMED_KEY_SEQUENCES[lower];
  }
  const ctrlMatch = /^(?:ctrl|c)[+-]([a-z])$/.exec(lower);
  if (ctrlMatch) {
    const code = ctrlMatch[1].charCodeAt(0) - 96; // a=1 .. z=26
    return String.fromCharCode(code);
  }
  const altMatch = /^(?:alt|meta|m)[+-](.)$/.exec(lower);
  if (altMatch) {
    return `\x1b${altMatch[1]}`;
  }
  return null;
}

export function encodeBracketedPaste(text) {
  const safe = String(text ?? '').replace(/\x1b\[201~/g, '');
  return `\x1b[200~${safe}\x1b[201~`;
}

export function encodeMouseSgr(action, col, row) {
  const c = Math.max(1, Math.floor(Number(col) || 1));
  const r = Math.max(1, Math.floor(Number(row) || 1));
  const norm = String(action || 'click').trim().toLowerCase();
  if (norm === 'scroll-up' || norm === 'wheel-up') {
    return `\x1b[<64;${c};${r}M`;
  }
  if (norm === 'scroll-down' || norm === 'wheel-down') {
    return `\x1b[<65;${c};${r}M`;
  }
  if (norm === 'right-click') {
    return `\x1b[<2;${c};${r}M\x1b[<2;${c};${r}m`;
  }
  return `\x1b[<0;${c};${r}M\x1b[<0;${c};${r}m`;
}

export const READONLY_ALLOWED_METHODS = Object.freeze(
  new Set(['ping', 'info', 'screen', 'state', 'diagnostics', 'wait', 'record'])
);

export const REMOTE_RESIZE_LIMITS = Object.freeze({ minCols: 40, maxCols: 300, minRows: 12, maxRows: 120 });

/** Strict integer viewport validation shared by `hm remote resize` and the resize RPC. */
export function parseViewportSize(cols, rows) {
  const { minCols, maxCols, minRows, maxRows } = REMOTE_RESIZE_LIMITS;
  const toInt = (v) => (/^\d{1,4}$/.test(String(v ?? '')) ? Number(v) : NaN);
  const c = toInt(cols);
  const r = toInt(rows);
  if (!(c >= minCols && c <= maxCols && r >= minRows && r <= maxRows)) {
    return { ok: false, error: `resize requires integer cols (${minCols}..${maxCols}) and rows (${minRows}..${maxRows}).` };
  }
  return { ok: true, cols: c, rows: r };
}
