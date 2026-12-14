import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { resolveWindowsTaskkillExe } from '../updater.js';
import { captureSubprocess } from '../subprocess.js';
import { getReadNonBlockFlags, evaluateArchMatch } from '../arch.js';

export const HOME = os.homedir();
export const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
export const PROGRAM_FILES = process.env.ProgramFiles || 'C:\\Program Files';
export const PLACEHOLDER_VERSION_RE = /^0+(?:\.0+)*$/;

const MAX_CAPTURE_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_CAPTURE_STDERR_BYTES = 65536;

export function sanitizeVersion(raw) {
  if (!raw) return null;
  // Strip ANSI escape sequences and ASCII/C1 control chars so untrusted bundle metadata cannot corrupt terminal output
  const sanitized = String(raw)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .trim();
  return sanitized ? sanitized.replace(/^v(?=\d)/i, '').slice(0, 64) : null;
}

export function cleanVersion(raw) {
  const ver = sanitizeVersion(raw);
  return ver && !PLACEHOLDER_VERSION_RE.test(ver) ? ver : null;
}

export function readDesktopStampVersion(stampPath, fsOps = fs) {
  if (!stampPath) return null;
  try {
    if (!fsOps.existsSync(stampPath)) return null;
    const stamp = JSON.parse(fsOps.readFileSync(stampPath, 'utf8'));
    const ver = cleanVersion(stamp?.version);
    if (ver) return ver;
    const date = stamp?.builtAt ? sanitizeVersion(String(stamp.builtAt).slice(0, 10)) : null;
    if (date) return `built ${date}`;
    const commit = cleanVersion(stamp?.commit);
    return commit ? `commit ${commit.slice(0, 8)}` : null;
  } catch { /* ignore unreadable or malformed local build stamp */ return null; }
}

export function buildStampDesktopApp(entry, stampPath, hostArch, fsOps) {
  const builtVer = readDesktopStampVersion(stampPath, fsOps) || 'built';
  const archEval = evaluateArchMatch(hostArch, hostArch);
  return {
    ...entry,
    installed: true,
    version: builtVer,
    source: 'Local build',
    installPath: path.dirname(stampPath),
    arch: archEval.arch,
    hostArch: archEval.hostArch,
    archStatus: archEval.status,
    archMismatch: false,
    archLabel: archEval.label,
    archNote: null,
    arm64Note: null,
    launchAction: entry.launchCmd
      ? { type: 'cmd', cmd: entry.launchCmd.cmd, args: entry.launchCmd.args, label: entry.launchCmd.label }
      : null,
  };
}

/**
 * Pure-Node fallback version reader for Electron/VS Code-based apps (no PowerShell needed).
 */
export function readElectronFallbackVersion(exePath, fsOps = fs) {
  const dir = path.dirname(exePath);
  const candidates = [
    path.join(dir, 'resources', 'app', 'package.json'),
    path.join(dir, 'version'),
  ];
  for (const file of candidates) {
    try {
      if (!fsOps.existsSync(file)) continue;
      if (file.endsWith('.json')) {
        const pkg = JSON.parse(fsOps.readFileSync(file, 'utf8'));
        const ver = cleanVersion(pkg?.version);
        if (ver) return ver;
      } else {
        const txt = fsOps.readFileSync(file, 'utf8').trim().split(/\r?\n/)[0];
        const ver = txt && /\d+\.\d+/.test(txt) ? cleanVersion(txt) : null;
        if (ver) return ver;
      }
    } catch { /* ignore unreadable or malformed Electron fallback version file */ }
  }
  return null;
}

/**
 * Build an explanatory architecture note for a desktop app when `archEval.mismatch` is true
 * and the catalog entry defines `arm64Note` / `arm64NativeStatus` / `archNote`.
 */
export function buildDesktopArchNote(entry, archEval, opts = {}) {
  if (!archEval?.mismatch || archEval.status === 'incompatible') return null;
  const platform = opts.platform || null;
  const hostArch = archEval.hostArch;
  const platformAllowsArm64Note =
    !Array.isArray(entry?.arm64NotePlatforms) || !platform || entry.arm64NotePlatforms.includes(platform);

  if (hostArch === 'arm64' && platformAllowsArm64Note) {
    if (typeof entry?.arm64Note === 'string' && entry.arm64Note.trim()) {
      return entry.arm64Note.trim();
    }
    if (entry?.arm64NativeStatus === 'x64-only') {
      return 'No native ARM64 build is published upstream yet (running under emulation).';
    }
  }
  if (typeof entry?.archNote === 'string' && entry.archNote.trim()) {
    return entry.archNote.trim();
  }
  return null;
}

export function createUninstalledDesktopApp(entry, hostArch) {
  return {
    ...entry,
    installed: false,
    version: null,
    source: null,
    installPath: null,
    arch: null,
    hostArch,
    archStatus: 'unknown',
    archMismatch: false,
    archLabel: '—',
    archNote: null,
    arm64Note: null,
    launchAction: null,
  };
}

export function readBoundedFileBuffer(filePath, maxBytes, fsOps = fs) {
  if (typeof fsOps.openSync === 'function' && typeof fsOps.fstatSync === 'function' && typeof fsOps.readSync === 'function') {
    let fd = null;
    try {
      fd = fsOps.openSync(filePath, getReadNonBlockFlags(fsOps));
      const stat = fsOps.fstatSync(fd);
      if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;
      const buf = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < stat.size) {
        const n = fsOps.readSync(fd, buf, offset, stat.size - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      return buf.subarray(0, offset);
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try {
          fsOps.closeSync(fd);
        } catch { /* best-effort fd cleanup */ }
      }
    }
  }
  try {
    const raw = fsOps.readFileSync(filePath);
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
    if (buf.length <= 0 || buf.length > maxBytes) return null;
    return buf;
  } catch {
    return null;
  }
}

export function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

export function createAbortedDesktopResult() {
  return {
    apps: [],
    installed: [],
    appxAvailable: false,
    aborted: true,
  };
}

/**
 * Run a short probe command with timeout, bounded stdout/stderr capture, and AbortSignal cancellation.
 * Always removes abort listeners and clears timers on settlement, and terminates the child process
 * (entire process tree on real spawns) when aborted or timed out.
 */
export function execCaptureAbortable(cmd, args = [], opts = {}) {
  return captureSubprocess(cmd, args, {
    maxStdoutBytes: MAX_CAPTURE_STDOUT_BYTES,
    maxStderrBytes: MAX_CAPTURE_STDERR_BYTES,
    resolveWindowsTaskkillExe,
    ...opts,
  });
}

/**
 * Execute either an injected `execCapture` function or the default `execCaptureAbortable`,
 * ensuring `opts.signal` pre-aborts immediately, propagates to the subprocess/mock, and
 * removes its abort listener on settlement without unhandled rejections.
 */
export async function runExecCapture(execFn, cmd, args = [], opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: -1, signal: null, stdout: '', stderr: '', timedOut: false, aborted: true, error: 'aborted' };
  }
  if (typeof execFn !== 'function') {
    return execCaptureAbortable(cmd, args, opts);
  }
  const callOpts = {
    timeoutMs: opts.timeoutMs,
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(signal ? { signal } : {}),
  };
  let execPromise;
  try {
    execPromise = Promise.resolve(execFn(cmd, args, callOpts));
  } catch (err) {
    if (signal?.aborted) {
      return { code: -1, stdout: '', stderr: '', timedOut: false, aborted: true, error: 'aborted' };
    }
    throw err;
  }
  if (!signal) {
    return execPromise;
  }
  // Prevent unhandled rejection if aborted before an injected execCapture settles
  execPromise.catch(() => {});
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      try {
        signal.removeEventListener?.('abort', onAbort);
      } catch { /* ignore listener teardown failure on custom AbortSignal mocks */ }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code: -1, stdout: '', stderr: '', timedOut: false, aborted: true, error: 'aborted' });
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener?.('abort', onAbort, { once: true });
    execPromise.then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}
