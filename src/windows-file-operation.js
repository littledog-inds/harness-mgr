import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveAuthoritativeWindowsSystemRoot } from './platform.js';

/**
 * @feature subprocess
 * @boundary Runs a fixed file operation with system PowerShell in its install directory. File names travel as environment data.
 */
export function runWindowsFileOperation(script, files) {
  const root = resolveAuthoritativeWindowsSystemRoot();
  if (!root) throw new Error('Cannot establish the Windows system root.');
  const dir = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0');
  return spawnSync(path.win32.join(dir, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference = 'Stop'; " + script], {
    env: { SystemRoot: root, ...files }, cwd: dir, windowsHide: true,
    timeout: 15000, maxBuffer: 4096, encoding: 'utf8',
  });
}
