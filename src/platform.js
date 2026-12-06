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

function getClipboardCandidates(opts = {}) {
  if (Array.isArray(opts.candidates)) return opts.candidates;
  if (IS_WIN) return [['clip.exe', []]];
  if (IS_WSL) {
    return [
      ['clip.exe', []],
      ['wl-copy', []],
      ['xclip', ['-selection', 'clipboard']],
      ['xsel', ['--clipboard', '--input']],
    ];
  }
  if (IS_MAC) return [['pbcopy', []]];
  return [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ];
}

/**
 * Copy text to the system clipboard across Windows, WSL, Linux (Wayland/X11), and macOS.
 * Waits synchronously for exit status/errors (with a short timeout) so missing or failing
 * Linux/WSL clipboard backends fall through cleanly to the next candidate.
 */
export function copyToClipboard(text, opts = {}) {
  if (!text) return false;
  const candidates = getClipboardCandidates(opts);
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

function tryCopyCandidateAsync(spawnFn, cmd, args, payload, timeoutMs, abortSignal = null) {
  return new Promise((resolve) => {
    if (abortSignal?.aborted) {
      resolve(false);
      return;
    }

    let child;
    try {
      child = spawnFn(cmd, args, {
        shell: false,
        windowsHide: true,
        // Ignore stdout/stderr so clipboard-holder forks (wl-copy, xclip) do not keep pipes open
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    } catch {
      resolve(false);
      return;
    }

    if (!child) {
      resolve(false);
      return;
    }

    let settled = false;
    let cancelled = false;
    let timer = null;

    const killChild = () => {
      try {
        child.stdin?.destroy?.();
      } catch {}
      try {
        child.kill?.('SIGKILL');
      } catch {
        try {
          child.kill?.();
        } catch {}
      }
    };

    const onAbort = () => {
      cancelled = true;
      killChild();
      finish(false);
    };

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal) {
        try {
          abortSignal.removeEventListener?.('abort', onAbort);
        } catch {}
      }
      resolve(Boolean(ok));
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener?.('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      cancelled = true;
      killChild();
      finish(false);
    }, timeoutMs);

    child.on?.('error', () => finish(false));
    child.on?.('close', (code, closeSignal) => finish(!cancelled && !abortSignal?.aborted && code === 0 && !closeSignal));

    if (child.stdin) {
      child.stdin.on?.('error', () => {});
      try {
        child.stdin.end?.(payload);
      } catch {}
    }
  });
}

/**
 * Asynchronously copy text to the system clipboard without blocking the event loop.
 * Enforces a per-candidate timeout and optional AbortSignal, kills stalled clipboard children
 * cleanly, ignores stdin EPIPE errors, and falls through to the next candidate on failure or timeout.
 */
export async function copyToClipboardAsync(text, opts = {}) {
  const signal = opts.signal || null;
  if (!text || signal?.aborted) return false;
  const candidates = getClipboardCandidates(opts);
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 2000;
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const payload = String(text);

  for (const [cmd, args] of candidates) {
    if (signal?.aborted) return false;
    const ok = await tryCopyCandidateAsync(spawnFn, cmd, args, payload, timeoutMs, signal);
    if (ok) return true;
    if (signal?.aborted) return false;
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
