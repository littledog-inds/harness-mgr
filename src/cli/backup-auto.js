// CLI `hm backup auto` subcommand and non-blocking CLI periodic auto-backup cooldown check (#647).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { c, cErr, isCiEnv } from '../ansi.js';
import { isPidAlive } from '../fs-safe.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { getCacheDir } from '../platform.js';
import { isQuietMode } from './plain.js';
import { cleanSingleLine } from './shared.js';

const HM_BIN_PATH = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const DETACHED_SETTLE_MS = 50;
const DETACHED_LOCK_RETRY_MAX = 8;
const DETACHED_LOCK_RETRY_MS = 150;

function workerGuardDir(opts = {}, env = process.env) {
  const envOverride = typeof env?.HM_CACHE_DIR === 'string' ? env.HM_CACHE_DIR.trim() : '';
  const baseDir = envOverride
    ? path.resolve(envOverride)
    : typeof opts?.cacheDir === 'string' && opts.cacheDir.trim()
      ? path.resolve(opts.cacheDir.trim())
      : getCacheDir();
  return path.join(baseDir, 'locks');
}

function workerGuardPath(storeKey, guardDir) {
  const digest = crypto.createHash('sha256').update(String(storeKey || 'default')).digest('hex').slice(0, 16);
  return path.join(guardDir, `hm-auto-worker-${digest}.lock`);
}

function isValidWorkerGuardPath(candidate, guardDir = workerGuardDir()) {
  if (typeof candidate !== 'string' || !candidate) return false;
  const resolved = path.resolve(candidate);
  const expectedDir = path.resolve(guardDir);
  return path.dirname(resolved) === expectedDir && /^hm-auto-worker-[0-9a-f]{16}\.lock$/.test(path.basename(resolved));
}

const FRESH_GUARD_GRACE_MS = 5_000;

function readWorkerGuardSingleFd(guardFile) {
  let fd = null;
  try {
    // O_NONBLOCK prevents hanging if an attacker or stale state left a FIFO at the guard path.
    fd = fs.openSync(guardFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 4096) return { status: 'invalid' };
    const buf = Buffer.allocUnsafe(Math.max(0, st.size));
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    const text = buf.subarray(0, off).toString('utf8').trim();
    if (!text) {
      // A freshly created empty file means a sibling CLI command is between openSync and writeSync.
      return Date.now() - st.mtimeMs < FRESH_GUARD_GRACE_MS ? { status: 'fresh-busy', mtimeMs: st.mtimeMs } : { status: 'invalid' };
    }
    const info = JSON.parse(text);
    const pid = Number(info?.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      return Date.now() - st.mtimeMs < FRESH_GUARD_GRACE_MS ? { status: 'fresh-busy', mtimeMs: st.mtimeMs } : { status: 'invalid' };
    }
    return { status: 'ok', pid, createdAt: Number(info?.createdAt) || st.mtimeMs, mtimeMs: st.mtimeMs };
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'missing' };
    if (err?.code === 'ENXIO' || err?.code === 'ELOOP' || err?.code === 'EAGAIN') return { status: 'special' };
    return { status: 'invalid' };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore close error */ }
    }
  }
}

function tryAcquireLocalWorkerGuard(storeKey, guardDir) {
  try {
    fs.mkdirSync(guardDir, { recursive: true, mode: 0o700 });
    const dirStat = fs.lstatSync(guardDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { acquired: false, guardFile: null, reason: 'guard-unavailable' };
    }
  } catch {
    return { acquired: false, guardFile: null, reason: 'guard-unavailable' };
  }
  const guardFile = workerGuardPath(storeKey, guardDir);
  const reclaimFile = `${guardFile}.reclaim`;
  const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + '\n';
  const createGuardExclusive = () => {
    const fd = fs.openSync(guardFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    try {
      fs.writeSync(fd, payload);
    } finally {
      fs.closeSync(fd);
    }
  };
  try {
    createGuardExclusive();
    return { acquired: true, guardFile };
  } catch (err) {
    if (err?.code !== 'EEXIST') return { acquired: false, guardFile: null, reason: 'guard-unavailable' };
  }
  // Never block on FIFOs/symlinks, never clobber a fresh sibling mid-write, and never expire a live owner by age alone.
  const initialGuard = readWorkerGuardSingleFd(guardFile);
  if (initialGuard.status === 'fresh-busy') return { acquired: false, guardFile };
  if (initialGuard.status === 'ok' && isPidAlive(initialGuard.pid)) return { acquired: false, guardFile };
  if (initialGuard.status === 'special') return { acquired: false, guardFile: null };

  // Serialize stale-guard reclamation with an exclusive reclaim lock and recheck ownership before removing.
  try {
    const rfd = fs.openSync(reclaimFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    try {
      fs.writeSync(rfd, payload);
    } finally {
      fs.closeSync(rfd);
    }
  } catch (err) {
    if (err?.code === 'EEXIST') {
      // Clear a dead reclaim lock left by a crashed process only after verifying its owner PID is gone.
      const rInfo = readWorkerGuardSingleFd(reclaimFile);
      const rStale = rInfo.status === 'invalid' || (rInfo.status === 'ok' && !isPidAlive(rInfo.pid));
      if (!rStale) return { acquired: false, guardFile };
      try { fs.unlinkSync(reclaimFile); } catch { return { acquired: false, guardFile }; }
      try {
        const rfd = fs.openSync(reclaimFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        try { fs.writeSync(rfd, payload); } finally { fs.closeSync(rfd); }
      } catch {
        return { acquired: false, guardFile };
      }
    } else {
      return { acquired: false, guardFile };
    }
  }
  try {
    const rechecked = readWorkerGuardSingleFd(guardFile);
    if (rechecked.status === 'fresh-busy' || rechecked.status === 'special') return { acquired: false, guardFile };
    if (rechecked.status === 'ok' && isPidAlive(rechecked.pid)) return { acquired: false, guardFile };
    if (rechecked.status !== 'missing') {
      try { fs.unlinkSync(guardFile); } catch { /* ignore if vanished */ }
    }
    try {
      createGuardExclusive();
      return { acquired: true, guardFile };
    } catch {
      return { acquired: false, guardFile };
    }
  } finally {
    try { fs.unlinkSync(reclaimFile); } catch { /* ignore cleanup error */ }
  }
}

function updateWorkerGuardPid(guardFile, childPid, guardDir) {
  if (!isValidWorkerGuardPath(guardFile, guardDir) || !Number.isInteger(childPid) || childPid <= 0) return;
  const tmpFile = `${guardFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    // Publish PID handoff atomically via exclusive temp file + rename so concurrent readers never see an empty truncated file.
    fd = fs.openSync(tmpFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    fs.writeSync(fd, JSON.stringify({ pid: childPid, createdAt: Date.now() }) + '\n');
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpFile, guardFile);
  } catch {
    try { fs.unlinkSync(tmpFile); } catch { /* ignore temp cleanup */ }
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore close error */ }
    }
  }
}

function releaseLocalWorkerGuard(guardFile) {
  if (!isValidWorkerGuardPath(guardFile)) return;
  const guard = readWorkerGuardSingleFd(guardFile);
  if (guard.status === 'ok' && guard.pid !== process.pid && isPidAlive(guard.pid)) return;
  if (guard.status === 'fresh-busy' || guard.status === 'special') return;
  try {
    fs.unlinkSync(guardFile);
  } catch {
    // Guard already removed or inaccessible.
  }
}

const AUTO_USAGE = 'hm backup auto [--force|-f] [--json]';
const AUTO_EXAMPLES = ['hm backup auto', 'hm backup auto --force', 'hm backup auto --json'];

const DEFAULT_CLI_AUTO_BACKUP_BUDGET_MS = 1500;
const MAX_CLI_AUTO_BACKUP_BUDGET_MS = 10_000;

/** Commands that should never trigger the background CLI periodic auto-backup check. */
export const CLI_AUTO_BACKUP_SKIP_COMMANDS = new Set([
  'backup',
  'undo',
  'dotfiles',
  'config',
  'completion',
  'remote',
  'errors',
  'log',
  'bug-report',
  'troubleshoot-report',
  'statusline',
  'shell',
  'workspace',
  'help',
  'version',
  'setup',
  'skills',
  'mcp',
  'lsp',
  'rules',
  'hooks',
  'usage',
  'sbom',
  'repro',
  'telemetry',
]);

/**
 * Explicit CLI entry point `hm backup auto [--force|-f] [--json]` (#647).
 * Honors `autoBackupEnabled` and `autoBackupIntervalHours` (or bypasses cooldown with `--force`),
 * never blocks waiting for a held store lock, and records activity when a snapshot is created.
 *
 * @param {any} ctx
 * @param {{ failUsage: Function, reportError: Function }} helpers
 */
export async function runBackupAutoCommand(ctx, { failUsage, reportError }) {
  const { flags, positional } = ctx;
  if (positional.length > 1) {
    failUsage(ctx, 'Unexpected positional argument(s) for `hm backup auto`.', {
      usage: AUTO_USAGE,
      examples: AUTO_EXAMPLES,
    });
    return;
  }
  const force = flags.has('--force') || flags.has('-f');
  const jsonMode = flags.has('--json');
  const quiet = isQuietMode(ctx);

  const guardFile = typeof process.env.HM_AUTO_WORKER_GUARD === 'string' && process.env.HM_AUTO_WORKER_GUARD ? process.env.HM_AUTO_WORKER_GUARD : null;
  let res;
  try {
    const { runAutoBackup } = await import('../auto-backup.js');
    const runAutoFn = typeof ctx.runAutoBackupFn === 'function' ? ctx.runAutoBackupFn : runAutoBackup;
    const isDetachedWorker = quiet && !jsonMode && process.env.HM_NO_AUTO_BACKUP === '1';
    const retryMax = Number.isFinite(ctx.lockRetryMax) ? Math.max(0, Math.floor(ctx.lockRetryMax)) : isDetachedWorker ? DETACHED_LOCK_RETRY_MAX : 0;
    const retryDelayMs = Number.isFinite(ctx.lockRetryMs) ? Math.max(1, Math.floor(ctx.lockRetryMs)) : DETACHED_LOCK_RETRY_MS;
    res = await runAutoFn({ force, signal: ctx.signal });
    for (let attempt = 0; attempt < retryMax && res.status === 'locked' && !ctx.signal?.aborted; attempt += 1) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          ctx.signal?.removeEventListener?.('abort', onAbort);
          resolve(undefined);
        };
        const onAbort = () => {
          clearTimeout(t);
          finish();
        };
        // Keep the retry timer referenced so a detached worker with ignored stdio stays alive until retry or abort.
        const t = setTimeout(finish, retryDelayMs);
        if (ctx.signal) {
          if (ctx.signal.aborted) {
            onAbort();
          } else {
            ctx.signal.addEventListener('abort', onAbort, { once: true });
          }
        }
      });
      if (ctx.signal?.aborted) {
        res = { status: 'aborted' };
        break;
      }
      res = await runAutoFn({ force, signal: ctx.signal });
    }
  } finally {
    if (guardFile) releaseLocalWorkerGuard(guardFile);
  }
  if (res.status === 'error') {
    reportError(ctx, { ok: false, code: 'EBACKUP', error: res.error || 'Automatic backup failed' }, 1);
    return;
  }
  if (res.status === 'created' && res.snapshotId) {
    ctx.activity?.set?.({ targets: [res.snapshotId], backupId: res.snapshotId });
  } else {
    ctx.activity?.skip?.();
  }
  if (jsonMode) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ok: true, ...res }, null, 2));
    return;
  }
  if (res.warning) {
    console.error(cErr.yellow(`Warning: ${cleanSingleLine(res.warning)}`));
  }
  if (quiet) return;

  switch (res.status) {
    case 'created':
      console.log(
        `${c.green('Created automatic backup snapshot')} ${c.bold(c.cyan(res.snapshotId))} ` +
          `(${res.newBlobCount ?? 0} new blob(s)).`
      );
      break;
    case 'unchanged':
      console.log(c.gray('Automatic backup skipped: no watched files changed since last snapshot.'));
      break;
    case 'cooldown':
      console.log(c.gray('Automatic backup skipped: within cooldown window (pass `--force` to run now).'));
      break;
    case 'disabled':
      console.log(c.yellow('Automatic backups are disabled. Run `hm config auto-backup on` to enable.'));
      break;
    case 'locked':
      console.log(c.gray('Automatic backup skipped: backup store is currently locked by another process.'));
      break;
    case 'aborted':
      console.log(c.gray('Automatic backup cancelled.'));
      break;
    default:
      console.log(c.gray(`Automatic backup status: ${cleanSingleLine(res.status)}.`));
      break;
  }
}

/**
 * Determine whether a CLI invocation is eligible for the non-blocking periodic auto-backup check.
 *
 * @param {any} ctx
 * @param {any} startup
 * @param {any} initialConfig
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function isEligibleForCliAutoBackup(ctx, startup, initialConfig, env = process.env) {
  if (!startup || startup.willLaunchTui) return false;
  if (
    startup.isReadOnlyInvocation ||
    startup.isMetaHelpOrVersion ||
    startup.isProjectDoctorFastPath ||
    startup.isMcpServerReadOnly ||
    startup.shouldSkipConfigLoad ||
    startup.isPureVersionFastPath
  ) {
    return false;
  }
  if (env?.HM_NO_AUTO_BACKUP === '1' || isCiEnv(env)) return false;
  // A detached worker can outlive a node:test sandbox. Worker tests omit this marker.
  if (env?.NODE_TEST_CONTEXT) return false;
  if (ctx?.flags?.has?.('--ci')) return false;
  if (startup.resolvedCmdName && CLI_AUTO_BACKUP_SKIP_COMMANDS.has(startup.resolvedCmdName)) return false;
  // `hm sessions --usage` / `hm sessions --days` route to read-only token usage reports.
  if (startup.resolvedCmdName === 'sessions' && (ctx?.flags?.has?.('--usage') || ctx?.flags?.has?.('--days'))) {
    return false;
  }
  // `hm doctor --bug-report` / `hm doctor --audit-fixes` are read-only report/preview routes.
  if (startup.resolvedCmdName === 'doctor' && (ctx?.flags?.has?.('--bug-report') || ctx?.flags?.has?.('--audit-fixes'))) {
    return false;
  }
  // `hm update --json` / `hm self-update --json` / `hm update-node --json` without `--apply` are read-only previews.
  if (
    (startup.resolvedCmdName === 'update' || startup.resolvedCmdName === 'self-update' || startup.resolvedCmdName === 'update-node') &&
    ctx?.flags?.has?.('--json') &&
    !ctx?.flags?.has?.('--apply')
  ) {
    return false;
  }
  if (initialConfig?.autoBackupEnabled === false) return false;
  return true;
}

/**
 * Spawn a detached `hm backup auto --quiet` worker so large workspaces that exceed the foreground
 * exit budget still complete discovery, hashing, and snapshot creation without stalling CLI exit.
 *
 * @param {Record<string, any>} opts
 * @param {Record<string, string | undefined>} env
 * @returns {boolean}
 * @feature backup-store
 * @boundary Spawns detached `hm backup auto --quiet` with shell: false, stdio: ignore, and HM_NO_AUTO_BACKUP=1 when foreground auto-backup discovery exceeds the CLI exit budget.
 */
export function spawnDetachedAutoBackup(opts = {}, env = process.env) {
  let guardFile = null;
  try {
    // Key the worker guard by BOTH resolved store and resolved profile roots so relative HM_BACKUP_DIR paths
    // across different working directories and different profiles sharing one store never collide or starve each other.
    const normGuardPart = (raw) => (typeof raw === 'string' && raw.trim() ? path.resolve(raw.trim()) : '');
    const storePart = normGuardPart((typeof opts.backupDir === 'string' && opts.backupDir) || env?.HM_BACKUP_DIR || '');
    const configPart = normGuardPart((typeof opts.configDir === 'string' && opts.configDir) || env?.HM_CONFIG_DIR || '');
    const homePart = normGuardPart((typeof opts.homeDir === 'string' && opts.homeDir) || env?.HOME || env?.USERPROFILE || '');
    const xdgPart = normGuardPart((typeof opts.xdgConfigHome === 'string' && opts.xdgConfigHome) || env?.XDG_CONFIG_HOME || '');
    const appDataPart = normGuardPart((typeof opts.appData === 'string' && opts.appData) || env?.APPDATA || '');
    const localAppDataPart = normGuardPart((typeof opts.localAppData === 'string' && opts.localAppData) || env?.LOCALAPPDATA || '');
    const codexPart = normGuardPart((typeof opts.codexHome === 'string' && opts.codexHome) || env?.CODEX_HOME || '');
    const docsPart = normGuardPart((typeof opts.documentsDir === 'string' && opts.documentsDir) || '');
    const oneDrivePart = normGuardPart((typeof opts.oneDriveDir === 'string' && opts.oneDriveDir) || env?.OneDrive || '');
    const storeKey = [storePart, configPart, homePart, xdgPart, appDataPart, localAppDataPart, codexPart, docsPart, oneDrivePart].join('\0');
    const guardDir = workerGuardDir(opts, env);
    const guard = tryAcquireLocalWorkerGuard(storeKey, guardDir);
    if (!guard.acquired) return guard.reason !== 'guard-unavailable';
    guardFile = guard.guardFile;
    /** @type {Record<string, string | undefined>} */
    const childEnv = {
      ...env,
      HM_NO_AUTO_BACKUP: '1',
      HM_NO_TELEMETRY: '1',
      ...(guardFile ? { HM_AUTO_WORKER_GUARD: guardFile } : {}),
    };
    const PATH_ENV_RE = /^(?:HM_BACKUP_DIR|HM_CONFIG_DIR|HM_CACHE_DIR|HOME|USERPROFILE|XDG_CONFIG_HOME|XDG_CACHE_HOME|XDG_DATA_HOME|APPDATA|LOCALAPPDATA|CODEX_HOME|ONEDRIVE)$/i;
    for (const key of Object.keys(childEnv)) {
      if (!PATH_ENV_RE.test(key)) continue;
      const raw = typeof childEnv[key] === 'string' ? childEnv[key].trim() : '';
      if (raw && !path.isAbsolute(raw) && !raw.startsWith('\\\\') && !raw.startsWith('//')) {
        childEnv[key] = path.resolve(raw);
      }
    }
    if (typeof opts.cacheDir === 'string' && opts.cacheDir.trim() && !env?.HM_CACHE_DIR) {
      childEnv.HM_CACHE_DIR = path.resolve(opts.cacheDir.trim());
    }
    if (typeof opts.configDir === 'string' && opts.configDir.trim()) {
      childEnv.HM_CONFIG_DIR = path.resolve(opts.configDir.trim());
    }
    if (typeof opts.backupDir === 'string' && opts.backupDir.trim()) {
      childEnv.HM_BACKUP_DIR = path.resolve(opts.backupDir.trim());
    }
    if (typeof opts.homeDir === 'string' && opts.homeDir.trim()) {
      const resolvedHome = path.resolve(opts.homeDir.trim());
      childEnv.HOME = resolvedHome;
      childEnv.USERPROFILE = resolvedHome;
    }
    const child = spawn(process.execPath, [HM_BIN_PATH, 'backup', 'auto', '--quiet'], {
      cwd: path.dirname(HM_BIN_PATH),
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: true,
      env: childEnv,
    });
    if (child.pid) updateWorkerGuardPid(guardFile, child.pid, guardDir);
    child.on('error', () => {
      // Best-effort background worker: never propagate spawn errors to CLI exit.
      if (guardFile) {
        try { fs.unlinkSync(guardFile); } catch { /* ignore cleanup error */ }
      }
    });
    child.unref?.();
    return true;
  } catch {
    if (guardFile) {
      try { fs.unlinkSync(guardFile); } catch { /* ignore cleanup error */ }
    }
    return false;
  }
}

/**
 * Non-blocking periodic auto-backup cooldown check for CLI-only users (#647).
 * Performs an O(1) read-only cooldown check first; only when cooldown has elapsed does it
 * run `runAutoBackup()` within a bounded timeout budget. If discovery exceeds the exit budget,
 * it cancels the in-process scan cleanly and hands off to a detached `hm backup auto --quiet`
 * worker so progress is never discarded across repeated commands.
 * Never throws and never writes to stdout or stderr.
 *
 * @param {any} ctx
 * @param {any} startup
 * @param {any} initialConfig
 * @param {Record<string, any>} [opts]
 * @returns {Promise<{ status: string, snapshotId?: string }>}
 */
/**
 * Non-blocking async cooldown check against `<storeDir>/auto-state.json` so a hung network mount on
 * `HM_BACKUP_DIR` cannot block foreground CLI exit past the timeout budget.
 */
async function checkAutoBackupDueAsync(opts, initialConfig, signal) {
  const [{ computeCompatibleBackupScopes, getBackupStoreDir }, { isRemoteOrWslUncPath }] = await Promise.all([
    import('../backup.js'),
    import('../ecosystem/shared.js'),
  ]);
  const storeDir = getBackupStoreDir(opts);
  if (isRemoteOrWslUncPath(storeDir)) return { due: false, reason: 'error' };
  const intervalHours = Number(initialConfig?.autoBackupIntervalHours) || 24;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const statePath = path.join(storeDir, 'auto-state.json');
  let fh = null;
  try {
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    fh = await fs.promises.open(statePath, openFlags);
    if (signal?.aborted) return { due: false, reason: 'aborted' };
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 0 || st.size > 2 * 1024 * 1024) {
      return { due: true, reason: 'due' };
    }
    const buf = Buffer.allocUnsafe(st.size);
    let off = 0;
    while (off < buf.length) {
      if (signal?.aborted) return { due: false, reason: 'aborted' };
      const { bytesRead } = await fh.read(buf, off, buf.length - off, off);
      if (bytesRead <= 0) break;
      off += bytesRead;
    }
    const scopes = JSON.parse(buf.subarray(0, off).toString('utf8') || '{}')?.scopes || {};
    let state = null;
    for (const k of computeCompatibleBackupScopes(opts)) {
      if (scopes[k]) { state = scopes[k]; break; }
    }
    const last = Number(state?.lastSnapshotAt) || 0;
    const inCooldown = last > 0 && nowMs >= last && nowMs - last < intervalHours * 3_600_000;
    return inCooldown ? { due: false, reason: 'cooldown' } : { due: true, reason: 'due' };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') return { due: false, reason: 'aborted' };
    // Missing or unreadable state file means no cooldown recorded -> due.
    return { due: true, reason: 'due' };
  } finally {
    if (fh) {
      await fh.close().catch(() => {
        // Best-effort close of read-only state handle.
      });
    }
  }
}

export async function maybeRunCliAutoBackup(ctx, startup, initialConfig, opts = {}) {
  try {
    const env = opts.env || process.env;
    if (ctx?.signal?.aborted) return { status: 'aborted' };
    if (!isEligibleForCliAutoBackup(ctx, startup, initialConfig, env)) {
      return { status: 'skipped' };
    }
    const configuredStore = typeof opts.backupDir === 'string' && opts.backupDir ? opts.backupDir : env?.HM_BACKUP_DIR || '';
    if (configuredStore) {
      const { isRemoteOrWslUncPath } = await import('../ecosystem/shared.js');
      if (isRemoteOrWslUncPath(configuredStore)) {
        return { status: 'skipped' };
      }
    }
    // Real CLI commands hand off immediately to the detached worker so a stalled mount on `HM_BACKUP_DIR`
    // can never keep a foreground libuv filesystem call alive after `main()` returns.
    const hasInProcessHook = typeof opts.runAutoBackupFn === 'function' || typeof opts.checkDueAsync === 'function';
    if (!hasInProcessHook && opts.allowDetached !== false) {
      const spawnFn = typeof opts.spawnWorker === 'function' ? opts.spawnWorker : spawnDetachedAutoBackup;
      const scheduled = spawnFn(opts, env);
      const finalRes = scheduled ? { status: 'scheduled' } : { status: 'error' };
      ctx?.debugLog?.('auto-backup', finalRes);
      return finalRes;
    }
    const { runAutoBackup } = await import('../auto-backup.js');
    if (ctx?.signal?.aborted) return { status: 'aborted' };
    const rawBudget = opts.budgetMs;
    const budgetMs =
      Number.isFinite(rawBudget) && rawBudget > 0
        ? Math.min(MAX_CLI_AUTO_BACKUP_BUDGET_MS, Math.floor(rawBudget))
        : DEFAULT_CLI_AUTO_BACKUP_BUDGET_MS;
    const ac = new AbortController();
    let timer = null;
    let timedOut = false;
    let cliAborted = false;
    const onCliAbort = () => {
      cliAborted = true;
      ac.abort();
    };
    if (ctx?.signal) {
      if (ctx.signal.aborted) {
        return { status: 'aborted' };
      }
      ctx.signal.addEventListener('abort', onCliAbort, { once: true });
    }
    const timeoutPromise = new Promise((resolve) => {
      // Keep the deadline timer referenced until `finally` clears it so an unsettled in-process check never exits early.
      timer = setTimeout(() => {
        if (!cliAborted && !ctx?.signal?.aborted) timedOut = true;
        ac.abort();
        resolve({ status: 'aborted' });
      }, budgetMs);
    });
    const runFn = typeof opts.runAutoBackupFn === 'function' ? opts.runAutoBackupFn : runAutoBackup;
    const dueCheckFn = typeof opts.checkDueAsync === 'function' ? opts.checkDueAsync : checkAutoBackupDueAsync;
    const runPromise = Promise.resolve().then(async () => {
      const due = await dueCheckFn(opts, initialConfig, ac.signal);
      if (!due.due) return { status: due.reason };
      if (ac.signal.aborted) return { status: 'aborted' };
      return runFn({ ...opts, signal: ac.signal });
    });
    try {
      const result = await Promise.race([runPromise, timeoutPromise]);
      if (cliAborted || ctx?.signal?.aborted) {
        return { status: 'aborted' };
      }
      if (timedOut && opts.allowDetached !== false) {
        // Give the aborted foreground pass a brief tick to release any held store lock before handing off.
        let settleTimer = null;
        await Promise.race([
          runPromise.catch(() => null),
          new Promise((resolve) => {
            settleTimer = setTimeout(resolve, DETACHED_SETTLE_MS);
          }),
        ]);
        if (settleTimer !== null) clearTimeout(settleTimer);
        if (cliAborted || ctx?.signal?.aborted) return { status: 'aborted' };
        const spawnFn = typeof opts.spawnWorker === 'function' ? opts.spawnWorker : spawnDetachedAutoBackup;
        const scheduled = spawnFn(opts, env);
        const finalRes = scheduled ? { status: 'scheduled' } : result;
        ctx?.debugLog?.('auto-backup', finalRes);
        return finalRes;
      }
      ctx?.debugLog?.('auto-backup', result);
      return result;
    } finally {
      if (timer !== null) clearTimeout(timer);
      ctx?.signal?.removeEventListener?.('abort', onCliAbort);
    }
  } catch {
    return { status: 'error' };
  }
}
