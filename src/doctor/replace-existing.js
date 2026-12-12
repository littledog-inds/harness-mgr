// Keep the displaced directory entry until it matches the preview. Node's
// rename overwrites that entry, so use the OS replacement primitive directly.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveAuthoritativeWindowsSystemRoot } from '../platform.js';

const exchange = `
import ctypes, os, sys
lib = ctypes.CDLL(None, use_errno=True)
a, b = map(os.fsencode, sys.argv[1:])
if sys.platform == 'darwin':
    result = lib.renamex_np(a, b, 2)  # RENAME_SWAP
else:
    result = lib.renameat2(-100, a, -100, b, 2)  # AT_FDCWD, RENAME_EXCHANGE
sys.exit(1 if result else 0)
`;

// Return the private path that now holds the displaced entry.
function replaceKeepingOriginal(source, target, backup) {
  let result;
  if (process.platform === 'win32') {
    const systemRoot = resolveAuthoritativeWindowsSystemRoot();
    if (!systemRoot) throw new Error('System PowerShell is unavailable for safe replacement.');
    const exe = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    result = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference = 'Stop'; [IO.File]::Replace($env:HM_NEW, $env:HM_TARGET, $env:HM_OLD)"], {
      env: { SystemRoot: systemRoot, HM_NEW: source, HM_TARGET: target, HM_OLD: backup },
      cwd: path.dirname(exe), windowsHide: true, timeout: 10000,
    });
  } else {
    const candidates = process.platform === 'darwin'
      ? ['/Library/Developer/CommandLineTools/usr/bin/python3', '/Applications/Xcode.app/Contents/Developer/usr/bin/python3',
        '/opt/homebrew/bin/python3', '/usr/local/bin/python3']
      : ['/usr/bin/python3', '/bin/python3', '/run/current-system/sw/bin/python3'];
    const python = candidates.find((candidate) => fs.existsSync(candidate));
    if (!python) throw new Error('System Python 3 is unavailable for safe replacement.');
    result = spawnSync(python, ['-I', '-S', '-c', exchange, source, target], {
      cwd: '/', env: {}, timeout: 10000,
    });
  }
  if (result.status !== 0) throw new Error('The filesystem or system tool refused atomic file replacement.');
  return process.platform === 'win32' ? backup : source;
}

/**
 * @feature config-writes
 * @boundary Uses a system tool for atomic replacement and retains the displaced file until its identity and contents match the preview.
 */
export function replaceExisting(temp, target, matchesPreview, matchesNew) {
  const dir = fs.mkdtempSync(path.join(path.dirname(target), '.hm-restore-'));
  const staged = path.join(dir, 'staged');
  const original = path.join(dir, 'original');
  let linked = false;
  let failure;
  try {
    fs.linkSync(temp, staged);
    linked = true;
    const displaced = replaceKeepingOriginal(staged, target, original);
    if (!matchesPreview(displaced)) {
      // A later save takes precedence. Keep any other version we encounter in
      // the private directory, including one arriving during the rollback.
      if (matchesNew(target)) {
        const later = replaceKeepingOriginal(displaced, target, path.join(dir, 'later'));
        if (matchesNew(later)) fs.unlinkSync(later);
      }
      throw new Error('The file changed during publication. Run Doctor again.');
    }
    fs.unlinkSync(displaced);
  } catch (err) {
    failure = err;
    // A failed OS call may already have moved a file. Only discard our own
    // staged bytes. Preserve all other entries for manual recovery.
    if (linked && fs.existsSync(staged) && matchesNew(staged)) fs.unlinkSync(staged);
  }
  try { fs.rmdirSync(dir); } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`Replacement stopped. Check ${path.basename(dir)} beside the file for retained entries.`);
  }
  if (failure) throw failure;
}
