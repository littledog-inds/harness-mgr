// A retry only reaps staged files for this destination, OS user and PID namespace.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import childProcess, { spawnSync } from 'node:child_process';
import { acquireWriterLock, OWNER_SCOPE } from './file-lock.js';
import { resolveAuthoritativeWindowsSystemRoot } from './win-system-root.js';

export function writeTargetLockPath(destPath) {
  // Linux realpath can preserve the supplied spelling on case-insensitive mounts. One
  // final check/rename lock per directory covers case, Unicode and short-name aliases,
  // including clients that access the same volume through different operating systems.
  return path.join(path.dirname(destPath), '.hm-write-directory.lock');
}

export function lockWriteTarget(destPath, opts = {}) {
  const entry = fs.lstatSync(destPath, { throwIfNoEntry: false });
  if (!entry?.isFile()) throw Object.assign(new Error('Target is no longer a regular file.'), { code: 'ECONFLICT' });
  const release = acquireWriterLock(writeTargetLockPath(destPath), { ...opts, requireDeadOwner: true });
  if (!release) throw Object.assign(new Error('Another writer is committing this file. Retry the operation.'), { code: 'ECONFLICT' });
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
      } catch {}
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
      } catch {}
    }
  } catch {}
}
