// Native no-replace rename for filesystems that cannot publish a sibling temp with link(2).
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveAuthoritativeWindowsSystemRoot } from './win-system-root.js';

const LINK_UNAVAILABLE = new Set(['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EINVAL', 'UNKNOWN']);

export function isHardLinkUnavailable(code) {
  return LINK_UNAVAILABLE.has(code);
}

// AT_FDCWD = -100; RENAME_NOREPLACE = 1. A libc or filesystem without the flag must refuse.
const LINUX_RENAME = `import ctypes, errno, os, sys
fn = getattr(ctypes.CDLL(None, use_errno=True), 'renameat2', None)
if fn is None:
    print('ENOTSUP')
else:
    rc = fn(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 1)
    print('OK' if rc == 0 else errno.errorcode.get(ctypes.get_errno(), 'EIO'))
`;

// The system Ruby supplies Fiddle without Xcode or a developer-tools installation prompt.
// RENAME_EXCL = 4; use libSystem directly so no utility can fall back to a plain rename.
const DARWIN_RENAME = `fn = Fiddle::Function.new(Fiddle::Handle::DEFAULT['renamex_np'],
  [Fiddle::TYPE_VOIDP, Fiddle::TYPE_VOIDP, Fiddle::TYPE_INT], Fiddle::TYPE_INT)
rc = fn.call(ARGV[0], ARGV[1], 4)
puts(rc == 0 ? 'OK' : SystemCallError.new('', Fiddle.last_error).class.name.split('::').last)
`;

// Two-argument File.Move refuses existing names. Both paths must sit on the same volume.
const WINDOWS_RENAME = `$ErrorActionPreference = 'Stop'
try {
  [IO.File]::Move($env:HM_STAGE_PATH, $env:HM_PUBLISH_PATH)
  [Console]::Write('OK')
} catch {
  $code = $_.Exception.GetBaseException().HResult -band 65535
  switch ($code) {
    2 { [Console]::Write('ENOENT') }
    3 { [Console]::Write('ENOENT') }
    5 { [Console]::Write('EACCES') }
    32 { [Console]::Write('EBUSY') }
    33 { [Console]::Write('EBUSY') }
    80 { [Console]::Write('EEXIST') }
    183 { [Console]::Write('EEXIST') }
    default { [Console]::Write('EIO') }
  }
}`;

function publishError(code) {
  const message = code === 'ENOTSUP'
    ? 'This system or filesystem does not support atomic creation without replacement.'
    : `Cannot atomically create the destination (${code}).`;
  return Object.assign(new Error(message), { code });
}

function nativeMoveCommand(tmpPath, destPath, { allowChildDir = false } = {}) {
  const source = path.resolve(tmpPath);
  const dest = path.resolve(destPath);
  const sourceDir = path.dirname(source);
  const destDir = path.dirname(dest);
  const sameDir = sourceDir === destDir;
  const directChildDir = allowChildDir && !sameDir && path.dirname(sourceDir) === destDir;
  if (source === dest || dest === sourceDir || (!sameDir && !directChildDir)) throw publishError('EINVAL');
  if (directChildDir) {
    const srcDirStat = fs.lstatSync(sourceDir, { bigint: true, throwIfNoEntry: false });
    const destDirStat = fs.statSync(destDir, { bigint: true, throwIfNoEntry: false });
    if (!srcDirStat || !destDirStat || !srcDirStat.isDirectory() || srcDirStat.isSymbolicLink()) {
      throw publishError('EINVAL');
    }
    if (srcDirStat.dev !== destDirStat.dev) throw publishError('EXDEV');
  }

  let command;
  let args;
  let cwd = '/';
  // Do not inherit loader hooks, Ruby/Python module search paths, profiles, or checkout CWD.
  let env = {};
  if (process.platform === 'linux') {
    command = '/usr/bin/python3';
    args = ['-I', '-S', '-c', LINUX_RENAME, source, dest];
  } else if (process.platform === 'darwin') {
    command = '/usr/bin/ruby';
    args = ['--disable=gems', '-rfiddle', '-e', DARWIN_RENAME, '--', source, dest];
  } else if (process.platform === 'win32') {
    // The kernel object names the actual installation, including installations outside C:\Windows.
    // Never resolve the executable through PATH, SystemRoot, or the current directory.
    const root = resolveAuthoritativeWindowsSystemRoot();
    if (!root) throw publishError('ENOTSUP');
    cwd = path.join(root, 'System32');
    const powerShellDir = path.join(cwd, 'WindowsPowerShell', 'v1.0');
    command = path.join(powerShellDir, 'powershell.exe');
    env = { SystemRoot: root, windir: root, PSModulePath: path.join(powerShellDir, 'Modules'),
      HM_STAGE_PATH: source, HM_PUBLISH_PATH: dest };
    args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_RENAME, 'utf16le').toString('base64')];
  } else {
    throw publishError('ENOTSUP');
  }

  return { command, args, dest, options: {
    cwd, env, encoding: /** @type {const} */ ('utf8'), shell: false, windowsHide: true,
    // Windows PowerShell + CLR cold-start can exceed 15s under concurrent CI / Defender load.
    timeout: process.platform === 'win32' ? 45_000 : 15_000, maxBuffer: 4096,
  } };
}

function checkNativeMove(result, dest) {
  const answer = String(result.stdout || '').trim();
  if (result.status === 0 && answer === 'OK') return;
  // On Windows, an existing directory or reparse point can yield ACCESS_DENIED rather than EXISTS.
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw publishError('EEXIST');
  if (result.error) throw publishError(result.error.code === 'ENOENT' ? 'ENOTSUP' : result.error.code || 'EIO');
  if (result.status !== 0 || ['EINVAL', 'ENOSYS', 'EOPNOTSUPP'].includes(answer)) throw publishError('ENOTSUP');
  throw publishError(/^E[A-Z0-9]+$/.test(answer) ? answer : 'ENOTSUP');
}

/**
 * Publish an already-written file without replacing any existing entry. A successful move
 * consumes the source name. Never fall back to copying bytes or to an overwrite-capable rename.
 * By default both paths must be siblings; `allowChildDir` permits moving from a direct child
 * staging directory on the same volume back to its parent.
 * @param {string} tmpPath
 * @param {string} destPath
 * @param {{ allowChildDir?: boolean }} [opts]
 * @feature config-writes
 * @feature subprocess
 * @boundary Uses a bounded system helper and a native no-replace move to publish a complete sibling or child-staged temp on filesystems without hard links.
 */
export function publishNoReplace(tmpPath, destPath, opts = {}) {
  const { command, args, options, dest } = nativeMoveCommand(tmpPath, destPath, opts);
  checkNativeMove(childProcess.spawnSync(command, args, options), dest);
}

// A native move consumes the stage; a successful link leaves it for the caller to unlink.
/**
 * @feature subprocess
 * @boundary Uses an asynchronous native no-replace move when the volume cannot publish a hard link.
 */
export async function linkOrMoveNoReplaceAsync(tmpPath, destPath) {
  try {
    await fs.promises.link(tmpPath, destPath);
    return;
  } catch (err) {
    if (!isHardLinkUnavailable(err?.code)) throw err;
  }
  const { command, args, options, dest } = nativeMoveCommand(tmpPath, destPath);
  const result = await new Promise(resolve => {
    childProcess.execFile(command, args, options, (error, stdout) => {
      resolve({ stdout, status: error ? error.code : 0, error: typeof error?.code === 'string' ? error : null });
    });
  });
  checkNativeMove(result, dest);
}
