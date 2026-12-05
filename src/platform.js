import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

export const IS_WIN = process.platform === 'win32';
export const IS_LINUX = process.platform === 'linux';
export const IS_MAC = process.platform === 'darwin';

function detectWslEnv() {
  if (!IS_LINUX) return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try {
    if (fs.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop')) return true;
    const rel = fs.readFileSync('/proc/version', 'utf8');
    return /microsoft|wsl/i.test(rel);
  } catch {
    return false;
  }
}

export const IS_WSL = detectWslEnv();
export const WSL_DISTRO = IS_WSL ? (process.env.WSL_DISTRO_NAME || 'WSL') : null;

/**
 * Config directory: %LOCALAPPDATA%\harness-manager on Windows, XDG_CONFIG_HOME on Linux/macOS.
 */
export function getConfigDir() {
  if (IS_WIN) {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'harness-manager');
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'harness-manager');
}

/**
 * Cache directory: %LOCALAPPDATA%\harness-manager on Windows, XDG_CACHE_HOME on Linux/macOS.
 */
export function getCacheDir() {
  if (IS_WIN) {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'harness-manager');
  }
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'harness-manager');
}

export function getPlatformLabel() {
  if (IS_WIN) return 'Windows';
  if (IS_WSL) return `WSL (${WSL_DISTRO})`;
  if (IS_LINUX) return 'Linux';
  if (IS_MAC) return 'macOS';
  return process.platform;
}

/**
 * Normalize a filesystem directory path for deduplication (case-insensitive on Windows, case-sensitive on Linux).
 */
export function normalizeFsPath(p) {
  if (!p) return '';
  const cleaned = String(p).replace(/^"|"$/g, '').trim();
  if (!cleaned) return '';
  let resolved;
  try {
    resolved = path.resolve(cleaned);
  } catch {
    resolved = cleaned;
  }
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved;
  return IS_WIN ? trimmed.toLowerCase() : trimmed;
}

/**
 * Copy text to the system clipboard across Windows, WSL, Linux (Wayland/X11), and macOS.
 * Waits synchronously for exit status/errors (with a short timeout) so missing or failing
 * Linux/WSL clipboard backends fall through cleanly to the next candidate.
 */
export function copyToClipboard(text, opts = {}) {
  if (!text) return false;
  const candidates = Array.isArray(opts.candidates)
    ? opts.candidates
    : IS_WIN
      ? [['clip.exe', []]]
      : IS_WSL
        ? [['clip.exe', []], ['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]]
        : IS_MAC
          ? [['pbcopy', []]]
          : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]];

  const timeout = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 2000;
  const runSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;
  const payload = String(text);

  for (const [cmd, args] of candidates) {
    try {
      const res = runSync(cmd, args, {
        input: payload,
        encoding: 'utf8',
        timeout,
        shell: false,
        windowsHide: true,
        // Ignore stdout/stderr so clipboard-holder forks (wl-copy, xclip) do not keep pipes open
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      if (!res?.error && res?.status === 0) {
        return true;
      }
    } catch {}
  }
  return false;
}

/**
 * Open a URL, file, or folder in the platform's file manager / browser.
 */
export function openExternalTarget(target, selectFile = false) {
  if (!target) return false;
  const isUrl = /^https?:\/\//i.test(target);

  try {
    if (IS_WIN) {
      let args;
      if (isUrl) {
        args = [target];
      } else if (selectFile && fs.existsSync(target) && fs.statSync(target).isFile()) {
        args = ['/select,', target];
      } else {
        const dir = fs.existsSync(target) && fs.statSync(target).isDirectory() ? target : path.dirname(target);
        args = [dir];
      }
      const child = spawn('explorer.exe', args, { detached: true, stdio: 'ignore', windowsHide: false });
      child.unref();
      return true;
    }

    const openTarget = isUrl
      ? target
      : fs.existsSync(target) && fs.statSync(target).isDirectory()
        ? target
        : path.dirname(target);

    const cmd = IS_MAC ? 'open' : IS_WSL && isUrl ? 'wslview' : 'xdg-open';
    const child = spawn(cmd, [openTarget], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
