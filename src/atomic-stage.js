// A retry only reaps staged files for this destination, OS user and PID namespace.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import childProcess, { spawnSync } from 'node:child_process';
import { acquireWriterLock, OWNER_SCOPE } from './file-lock.js';
import { resolveAuthoritativeWindowsSystemRoot } from './win-system-root.js';
import { assertNotWindowsReservedPath, assertNotWindowsReservedSegment } from './win-device-names.js';

const WRITE_LOCK = '.hm-write-directory.lock';
// The strict owner protocol also uses these names beside its lock.
const LOCK_SUFFIX = /^(?:\.recover[1-7]?)?(?:\.[1-9]\d*\.(?:[0-9a-f]{16}|guard(?:-[0-9a-f]{16})?)\.ns-[0-9a-f]{12}\.(?:tmp|stale))?$/;
// SMB can expose a custom 8.3 alias even when the client is not Windows.
function mayAliasWriteLock(destPath) {
  const leaf = path.basename(destPath).split(':', 1)[0].replace(/[. ]+$/g, '');
  return /^[^.]{1,8}(?:\.[^.]{1,3})?$/.test(leaf);
}

// Linux UAPI superblock magic for ext2/3/4, tmpfs, ramfs, Btrfs and XFS.
// Network, layered and unknown filesystems must still check actual aliases.
const POSIX_FILESYSTEMS = new Set([0xef53, 0x01021994, 0x858458f6, 0x9123683e, 0x58465342]);
// Darwin registers filesystem type numbers at boot. Its APFS Data volume supplies
// the current type number for every APFS volume, regardless of device number.
const MAC_DATA = '/System/Volumes/Data';
let macDataType;
function knownPosixType(type) {
  return process.platform === 'darwin' ? type === macDataType : POSIX_FILESYSTEMS.has(type);
}

function canCheckVolume(entry) {
  return (process.platform === 'darwin' || process.platform === 'linux') && (!entry || entry.nlink === 1n);
}

function isKnownPosixVolume(file) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return false;
  try {
    if (process.platform === 'darwin') macDataType ??= fs.statfsSync(MAC_DATA).type;
    return knownPosixType(fs.statfsSync(file).type);
  } catch {
    return false;
  }
}

// The child pins the directory as its cwd before checking its device against the inherited stage.
const STAGE_VOLUME = `const fs = require('node:fs');
if (fs.statSync('.', { bigint: true }).dev === fs.fstatSync(3, { bigint: true }).dev) {
  process.stdout.write(String(fs.statfsSync('.').type));
}`;

/**
 * @feature subprocess
 * @boundary Without Linux procfs, checks an inherited stage descriptor using the current Node executable and a fixed script.
 */
function linuxStageWithoutProc(fd, dir) {
  try {
    if (fs.fstatSync(fd, { bigint: true }).dev === fs.statSync('/', { bigint: true }).dev) {
      return knownPosixType(fs.statfsSync('/').type);
    }
    if (!path.isAbsolute(process.execPath)) return false;
    const result = spawnSync(process.execPath, ['--input-type=commonjs', '-e', STAGE_VOLUME], {
      cwd: dir, env: {}, shell: false, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore', fd],
      timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 1024,
    });
    return !result.error && result.status === 0 && POSIX_FILESYSTEMS.has(Number(result.stdout));
  } catch {
    return false;
  }
}

// Look up the open stage without trusting the current spelling of its parent.
// Linux procfs follows the descriptor. Darwin volfs addresses the inode on its volume.
export function stageHasPosixNames(fd, dir) {
  if (process.platform === 'linux') {
    try { return knownPosixType(fs.statfsSync(`/proc/self/fd/${fd}`).type); }
    catch { return linuxStageWithoutProc(fd, dir); }
  }
  if (process.platform !== 'darwin') return false;
  try {
    const { dev, ino } = fs.fstatSync(fd, { bigint: true });
    return isKnownPosixVolume(`/.vol/${dev}/${ino}`);
  } catch {
    return false;
  }
}

function reservedLockError() {
  return Object.assign(new Error('This path is reserved for the atomic write lock.'), { code: 'EINVAL', reason: 'reserved-lock' });
}

function isWriteLockName(part) {
  // Other systems can share this directory. Reserve equivalent case/Unicode forms,
  // DOS trailing dots/spaces, and NTFS alternate stream names on every writer.
  const name = part.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .toUpperCase().toLowerCase().split(':', 1)[0].replace(/[. ]+$/g, '');
  return name.startsWith(WRITE_LOCK) && LOCK_SUFFIX.test(name.slice(WRITE_LOCK.length));
}

export function isWriteLockPath(destPath) {
  return path.resolve(destPath).split(path.sep).some(isWriteLockName);
}

export function assertAtomicDestination(destPath) {
  if (process.platform === 'win32') {
    assertNotWindowsReservedPath(destPath, { enforceCrossPlatform: false });
  } else {
    // On POSIX, check only the target filename as a single segment (without splitting literal
    // backslashes) so host ancestor dirs (`/home/aux`) and filenames like `notes\NUL.txt` stay
    // valid while reserved basenames (`CON.json`, `NUL`) remain blocked cross-platform.
    assertNotWindowsReservedSegment(path.basename(String(destPath || '')));
  }
  if (isWriteLockPath(destPath)) throw reservedLockError();
}

// A spelling that resembles a short name can also be a legitimate user file. Compare the
// filesystem's actual entry, including on mounts where realpath preserves the alias spelling.
export function checkAtomicAlias(destPath) {
  if (!mayAliasWriteLock(destPath)) return 'ordinary';
  const entry = fs.lstatSync(destPath, { bigint: true, throwIfNoEntry: false });
  // The synchronous writer checks the parent volume after mkdir. Preserve initial absence here.
  if (!entry) return 'missing';
  const dir = path.dirname(destPath);
  if (entry.nlink === 1n && isKnownPosixVolume(dir)) return 'ordinary';
  const existing = name => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
  rejectSameEntry(entry, existing(writeTargetLockPath(destPath)));
  if (process.platform === 'win32' && !entry.isSymbolicLink()) {
    assertAtomicDestination(fs.realpathSync.native(destPath));
  } else {
    for (const name of fs.readdirSync(dir)) {
      if (isWriteLockName(name)) rejectSameEntry(entry, existing(path.join(dir, name)));
    }
  }
  return 'exists';
}

function rejectSameEntry(entry, candidate) {
  if (candidate && candidate.dev === entry.dev && candidate.ino === entry.ino) throw reservedLockError();
}

export async function checkAtomicAliasAsync(destPath) {
  if (!mayAliasWriteLock(destPath)) return 'ordinary';
  const existing = async name => {
    try { return await fs.promises.lstat(name, { bigint: true }); }
    catch (err) { if (err?.code === 'ENOENT') return null; throw err; }
  };
  const entry = await existing(destPath);
  const dir = path.dirname(destPath);
  if (canCheckVolume(entry)) {
    try {
      if (process.platform === 'darwin') macDataType ??= (await fs.promises.statfs(MAC_DATA)).type;
      if (knownPosixType((await fs.promises.statfs(dir)).type)) return 'ordinary';
    } catch {} // An unknown filesystem can expose short aliases.
  }
  if (!entry) return 'missing';
  rejectSameEntry(entry, await existing(writeTargetLockPath(destPath)));
  if (process.platform === 'win32' && !entry.isSymbolicLink()) {
    assertAtomicDestination(await fs.promises.realpath(destPath));
  } else {
    for (const name of await fs.promises.readdir(dir)) {
      if (isWriteLockName(name)) rejectSameEntry(entry, await existing(path.join(dir, name)));
    }
  }
  return 'exists';
}

export function writeTargetLockPath(destPath) {
  // Linux realpath can preserve the supplied spelling on case-insensitive mounts. One
  // final check/rename lock per directory covers case, Unicode and short-name aliases,
  // including clients that access the same volume through different operating systems.
  return path.join(path.dirname(destPath), WRITE_LOCK);
}

/** @param {string} destPath @param {{ requireFile?: boolean, isWin?: boolean, waitMs?: number }} [opts] */
export function lockWriteTarget(destPath, { requireFile = true, ...opts } = {}) {
  assertAtomicDestination(destPath);
  const entry = fs.lstatSync(destPath, { throwIfNoEntry: false });
  if (requireFile && !entry?.isFile()) throw Object.assign(new Error('Target is no longer a regular file.'), { code: 'ECONFLICT' });
  const release = acquireWriterLock(writeTargetLockPath(destPath), { ...opts, requireDeadOwner: true });
  if (!release) throw Object.assign(new Error('Another writer is committing this file. Retry the operation.'), { code: 'ECONFLICT', reason: 'lock-busy' });
  return release;
}

function windowsSidCommand(resolveSystemRoot) {
  const root = resolveSystemRoot();
  if (!root) return null;
  const system32 = path.win32.join(root, 'System32');
  return {
    exe: path.win32.join(system32, 'whoami.exe'), args: ['/user', '/fo', 'csv', '/nh'],
    options: { cwd: system32, env: { SystemRoot: root, windir: root }, encoding: /** @type {const} */ ('utf8'),
      shell: false, windowsHide: true, timeout: 3000, maxBuffer: 16 * 1024 },
  };
}

function parseWindowsSid(stdout) {
  // First field is a localized account name. Only the second (SID) field identifies the account.
  return /^"(?:""|[^"\r\n])*","(S-1-\d+(?:-\d+)+)"$/.exec(stdout.trim())?.[1] ?? null;
}

/**
 * @feature subprocess
 * @boundary Runs whoami.exe from the kernel-reported System32 directory to read the current Windows account SID.
 */
function readWindowsSid({ resolveSystemRoot = resolveAuthoritativeWindowsSystemRoot, run = spawnSync } = {}) {
  try {
    const cmd = windowsSidCommand(resolveSystemRoot);
    if (!cmd) return null;
    const res = run(cmd.exe, cmd.args, cmd.options);
    return res.error || res.status !== 0 ? null : parseWindowsSid(res.stdout);
  } catch {
    return null;
  }
}

let cachedWindowsSid;
let pendingWindowsSid;

/**
 * @feature subprocess
 * @boundary Resolves the Windows account SID asynchronously before staging an async restore.
 */
export async function stagePrefixAsync(destPath, prefix) {
  if (process.platform === 'win32' && cachedWindowsSid === undefined) {
    if (!pendingWindowsSid) pendingWindowsSid = new Promise(resolve => {
      const cmd = windowsSidCommand(resolveAuthoritativeWindowsSystemRoot);
      if (!cmd) return resolve(null);
      childProcess.execFile(cmd.exe, cmd.args, cmd.options, (error, stdout) => resolve(error ? null : parseWindowsSid(stdout)));
    }).catch(() => null);
    cachedWindowsSid = await pendingWindowsSid;
  }
  return stagePrefix(destPath, prefix);
}

export function stagePrefix(destPath, prefix, { platform = process.platform, winIdentity = undefined } = {}) {
  let owner;
  let leaf;
  if (platform === 'win32') {
    if (!winIdentity && cachedWindowsSid === undefined) cachedWindowsSid = readWindowsSid();
    owner = winIdentity ? readWindowsSid(winIdentity) : cachedWindowsSid;
    leaf = path.win32.basename(destPath);
  } else {
    owner = process.getuid?.();
    leaf = path.basename(destPath);
  }
  if (owner == null) return `${prefix}.unscoped`;
  // The parent directory already scopes the scan. Preserve exact spelling on case-sensitive volumes.
  const key = crypto.createHash('sha256').update(leaf).digest('hex');
  const scope = crypto.createHash('sha256').update(`${OWNER_SCOPE}:${owner}:${key}`).digest('hex').slice(0, 32);
  return `${prefix}.${scope}`;
}

// Index only recognized temp names. Multi-file operations share this index for one batch.
function indexStages(entries) {
  const byPrefix = new Map();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.tmp')) continue;
    const match = /^(.+\.[0-9a-f]{32})\.([1-9]\d{0,9})\.\d{1,16}\.[0-9a-f]{12}\.tmp$/.exec(entry.name);
    if (!match) continue;
    let group = byPrefix.get(match[1]);
    if (!group) byPrefix.set(match[1], group = []);
    group.push({ name: entry.name, pid: Number(match[2]) });
  }
  return byPrefix;
}

function writerExited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === 'ESRCH';
  }
}

/**
 * @feature config-writes
 * @boundary Removes sibling temp files for the same destination after their local writer exits.
 */
export function reapAbandonedStages(dir, prefix, fsOps = fs, batch = undefined) {
  if (prefix.endsWith('.unscoped')) return;
  try {
    let index = batch?.get(dir);
    if (!index) {
      index = indexStages(fsOps.readdirSync(dir, { withFileTypes: true }));
      batch?.set(dir, index);
    }
    for (const entry of index.get(prefix) || []) {
      if (!writerExited(entry.pid)) continue;
      const file = path.join(dir, entry.name);
      try {
        if (fsOps.lstatSync(file).isFile()) fsOps.unlinkSync(file);
      } catch {} // Another writer may reap the stage first; a stage left behind is retried next write.
    }
  } catch {
    // A directory can permit replacing a file without granting permission to list its siblings.
  }
}

export async function reapAbandonedStagesAsync(dir, prefix, batch = undefined) {
  if (prefix.endsWith('.unscoped')) return;
  try {
    let index = batch?.get(dir);
    if (!index) {
      index = indexStages(await fs.promises.readdir(dir, { withFileTypes: true }));
      batch?.set(dir, index);
    }
    for (const entry of index.get(prefix) || []) {
      if (!writerExited(entry.pid)) continue;
      const file = path.join(dir, entry.name);
      try {
        if ((await fs.promises.lstat(file)).isFile()) await fs.promises.unlink(file);
      } catch {} // Another writer may reap the stage first; a stage left behind is retried next write.
    }
  } catch {} // A directory can permit replacing a file without granting permission to list its siblings.
}
