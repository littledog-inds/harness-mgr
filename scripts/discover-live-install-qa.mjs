#!/usr/bin/env node
// Live cross-OS Discovery install QA harness (#1185).
//
// Exercises every Discovery catalog item applicable to the current OS inside isolated per-item
// sandboxes, running real `hm install <id>` + post-install verification (`hm status --json`,
// `hm discover --json`, and category-specific postconditions) across harnesses, utilities, MCPs,
// skills, LSPs, and explicitly classified headless-safe validation for GUI/manual/system-PM items.
// Also aggregates shard reports to file/update deduplicated GitHub bug or improvement issues.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { buildSafeCmdBatchArgs, resolveWindowsCmdExe, resolveWindowsPowerShellExe } from '../src/updater.js';
import { writeFileAtomic } from '../src/fs-safe.js';
import { IS_WSL } from '../src/platform.js';
import { isConfinedToSandbox } from '../src/sandbox-probes.js';
import {
  DEFAULT_TIMEOUT_MS,
  MAX_CAPTURE_BYTES,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  VALID_CATEGORY_FILTERS,
  buildFailureFingerprint,
  buildSandboxEnv,
  buildSandboxLayout,
  categoryToDiscoverCliArg,
  classifyExecutionMode,
  classifyFailure,
  collectAllCatalogIds,
  filterAndShardCatalog,
  loadDiscoverCatalogForPlatform,
  parseShardSpec,
  renderMarkdownReport,
  scrubSandboxText,
  summarizeRunResults,
  verifyNonHeadlessValidation,
  verifyPostInstallResult,
} from './lib/discover-live-core.mjs';
import {
  DEFAULT_MAX_ISSUES,
  DEFAULT_REPO,
  HARD_MAX_ISSUES,
  fileDiscoverIssues,
  loadReportsFromDir,
} from './lib/discover-live-issues.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';
/** @param {string} file @param {string[]} args @param {Record<string,string>} env @param {string} platform */
export function executableInvocation(file, args, env, platform) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    const cmd = resolveWindowsCmdExe({ env });
    if (!cmd || [file, ...args].some((a) => /[%!"\r\n]/.test(a))) throw new Error('Unsafe Windows batch path');
    return { command: cmd, args: buildSafeCmdBatchArgs(file, args), windowsVerbatimArguments: true };
  }
  if (platform === 'win32' && /\.ps1$/i.test(file)) {
    const ps = resolveWindowsPowerShellExe({ env });
    if (!ps) throw new Error('No trusted PowerShell');
    return { command: ps, args: ['-NoProfile', '-NonInteractive', '-File', file, ...args] };
  }
  return { command: file, args };
}

export { MAX_CAPTURE_BYTES };
const LOOKUP_TIMEOUT_MS = 30_000;
const STATUS_TIMEOUT_MS = 60_000;

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;

export const USAGE = `Usage: node scripts/discover-live-install-qa.mjs [options]

Exercise Discovery catalog items applicable to the current OS inside isolated per-item sandboxes,
verifying real \`hm install\` + post-install detection and validating non-headless items.

Options:
  --category <name>         Filter category: ${VALID_CATEGORY_FILTERS.join('|')} (default: all)
  --only <id[,id...]>       Restrict to specific catalog item ID(s) (repeatable)
  --shard <k/n>             Run shard k of n (1-indexed round-robin, e.g. 1/4)
  --timeout-ms <ms>         Per-item command timeout (${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}, default: ${DEFAULT_TIMEOUT_MS})
  --out <dir>               Output directory for report.json + summary.md (mode 0600)
  --summary <file>          Append Markdown summary to file (e.g. GITHUB_STEP_SUMMARY)
  --dry-run                 Run dry-run plan validation without live mutating installs or issue writes
  --platform-label <label>  Runner platform label for reports/issues (default: current OS)
  --root <dir>              Parent directory for per-item sandboxes (default: OS temp dir)
  --keep                    Keep per-item sandboxes on disk for debugging
  --file-issues-from <dir>  Aggregate JSON reports from <dir> and file/update deduplicated GitHub issues
  --repo <owner/name>       GitHub repo for --file-issues-from (default: ${DEFAULT_REPO})
  --max-issues <n>          Max new issues per run (0-${HARD_MAX_ISSUES}, default: ${DEFAULT_MAX_ISSUES})
  --milestone <name>        Optional milestone for newly created GitHub issues
  -h, --help                Show this help
`;

/** @type {Map<ReturnType<typeof spawn>, { pids: Set<number>, pgids: Set<number> }>} */
const liveChildren = new Map();

/**
 * Parse and validate CLI arguments strictly.
 *
 * @param {string[]} argv
 */
export function parseDiscoverLiveArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      category: { type: 'string' },
      only: { type: 'string', multiple: true },
      shard: { type: 'string' },
      'timeout-ms': { type: 'string' },
      out: { type: 'string' },
      summary: { type: 'string' },
      'dry-run': { type: 'boolean' },
      'platform-label': { type: 'string' },
      root: { type: 'string' },
      keep: { type: 'boolean' },
      'file-issues-from': { type: 'string' },
      repo: { type: 'string' },
      'max-issues': { type: 'string' },
      milestone: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (positionals.length > 0) {
    throw new Error(`Unexpected positional arguments: ${positionals.join(' ')}`);
  }
  if (values.help) {
    return {
      help: true,
      category: 'all',
      only: [],
      shard: null,
      shardRaw: null,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      out: null,
      summary: null,
      dryRun: false,
      platformLabel: process.platform,
      root: null,
      keep: false,
      fileIssuesFrom: null,
      repo: DEFAULT_REPO,
      maxIssues: DEFAULT_MAX_ISSUES,
      milestone: null,
    };
  }

  const category = String(values.category || 'all').trim().toLowerCase();
  if (!VALID_CATEGORY_FILTERS.includes(category)) {
    throw new Error(`Invalid --category "${category}". Valid values: ${VALID_CATEGORY_FILTERS.join(', ')}.`);
  }

  const only = (values.only || [])
    .flatMap((v) => String(v).split(','))
    .map((v) => v.trim())
    .filter(Boolean);
  if (values.only !== undefined && only.length === 0) {
    throw new Error('--only must include at least one non-empty item ID');
  }

  const shard = values.shard !== undefined ? parseShardSpec(values.shard) : null;
  const shardRaw = shard ? `${shard.index}/${shard.total}` : null;

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (values['timeout-ms'] !== undefined) {
    const n = Number(String(values['timeout-ms']).trim());
    if (!Number.isInteger(n) || n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS) {
      throw new Error(`--timeout-ms must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
    }
    timeoutMs = n;
  }

  let maxIssues = DEFAULT_MAX_ISSUES;
  if (values['max-issues'] !== undefined) {
    const n = Number(String(values['max-issues']).trim());
    if (!Number.isInteger(n) || n < 0 || n > HARD_MAX_ISSUES) {
      throw new Error(`--max-issues must be an integer between 0 and ${HARD_MAX_ISSUES}`);
    }
    maxIssues = n;
  }

  const nonEmptyOrNull = (val, flag) => {
    if (val === undefined) return null;
    const s = String(val).trim();
    if (!s) throw new Error(`${flag} must be non-empty`);
    return s;
  };

  return {
    help: false,
    category,
    only,
    shard,
    shardRaw,
    timeoutMs,
    out: nonEmptyOrNull(values.out, '--out'),
    summary: nonEmptyOrNull(values.summary, '--summary'),
    dryRun: Boolean(values['dry-run']),
    platformLabel: nonEmptyOrNull(values['platform-label'], '--platform-label') || process.platform,
    root: nonEmptyOrNull(values.root, '--root'),
    keep: Boolean(values.keep),
    fileIssuesFrom: nonEmptyOrNull(values['file-issues-from'], '--file-issues-from'),
    repo: nonEmptyOrNull(values.repo, '--repo') || DEFAULT_REPO,
    maxIssues,
    milestone: nonEmptyOrNull(values.milestone, '--milestone'),
  };
}

/**
 * Read current hm version from package.json.
 * @returns {string}
 */
function readHmVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    return typeof pkg?.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

const TERM_GRACE_MS = 2_500;
const KILL_SETTLE_POLL_MS = 50;
const KILL_SETTLE_MAX_MS = 1_500;
const CLOSE_AFTER_EXIT_MS = 300;

/**
 * Snapshot all POSIX descendant PIDs and their process-group IDs for `rootPid` in one `ps` call
 * so detached descendants remain tracked even after `rootPid` exits and they are reparented.
 *
 * @param {number} rootPid
 * @returns {{ ok: boolean, pids: Set<number>, pgids: Set<number> }}
 */
export function snapshotPosixProcessTree(rootPid) {
  /** @type {Set<number>} */
  const pids = new Set();
  /** @type {Set<number>} */
  const pgids = new Set();
  if (IS_WIN || !Number.isInteger(rootPid) || rootPid <= 0) return { ok: true, pids, pgids };
  let out = '';
  try {
    out = execFileSync('ps', ['-eo', 'pid=,ppid=,pgid='], {
      shell: false,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return { ok: false, pids, pgids };
  }
  /** @type {Map<number, Array<{ pid: number, pgid: number }>>} */
  const childrenByPpid = new Map();
  let ownPgid = -1;
  let sawOwnPid = false;
  for (const rawLine of String(out || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(rawLine);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const pgid = Number(m[3]);
    if (pid === process.pid) {
      sawOwnPid = true;
      ownPgid = pgid;
    }
    const list = childrenByPpid.get(ppid);
    if (list) list.push({ pid, pgid });
    else childrenByPpid.set(ppid, [{ pid, pgid }]);
  }
  if (!sawOwnPid) return { ok: false, pids, pgids };
  const queue = [rootPid];
  const visited = new Set([rootPid]);
  while (queue.length > 0) {
    const cur = /** @type {number} */ (queue.shift());
    for (const ent of childrenByPpid.get(cur) || []) {
      if (ent.pid === process.pid || visited.has(ent.pid)) continue;
      visited.add(ent.pid);
      pids.add(ent.pid);
      if (ent.pgid > 0 && ent.pgid !== ownPgid) pgids.add(ent.pgid);
      queue.push(ent.pid);
    }
  }
  return { ok: true, pids, pgids };
}

/**
 * Probe whether POSIX process-tree snapshotting (`ps -eo pid=,ppid=,pgid=`) is available so live
 * runs never start when detached installer cleanup would be blind.
 *
 * @returns {{ ok: boolean, reason: string | null }}
 */
export function probePosixProcessSnapshot() {
  if (IS_WIN) return { ok: true, reason: null };
  const snap = snapshotPosixProcessTree(process.pid);
  if (!snap.ok) {
    return { ok: false, reason: 'POSIX process snapshot (`ps -eo pid=,ppid=,pgid=`) is unavailable or denied' };
  }
  return { ok: true, reason: null };
}

/**
 * Send `signal` to every tracked POSIX process group and PID.
 * @param {{ pids: Set<number>, pgids: Set<number> }} tree
 * @param {'SIGTERM' | 'SIGKILL'} signal
 */
function signalPosixTree(tree, signal) {
  for (const pgid of tree.pgids) {
    try {
      process.kill(-pgid, signal);
    } catch {
      // Group already exited or inaccessible.
    }
  }
  for (const pid of tree.pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited.
    }
  }
}

/**
 * Check whether any tracked PID or tracked process group is still alive on POSIX.
 * Checking `-pgid` catches replacement workers spawned inside a detached process group after the
 * original tracked PID exits.
 *
 * @param {{ pids: Set<number>, pgids: Set<number> }} tree
 * @returns {boolean}
 */
export function anyPosixTreeAlive(tree) {
  for (const pgid of tree.pgids) {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (err) {
      const code = /** @type {{ code?: string }} */ (err)?.code;
      if (code === 'EPERM') return true;
    }
  }
  for (const pid of tree.pids) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      const code = /** @type {{ code?: string }} */ (err)?.code;
      if (code === 'EPERM') return true;
    }
  }
  return false;
}

/**
 * Wait until all tracked POSIX descendants and process groups exit (up to `graceMs`), then
 * force-kill any survivors and wait briefly for them to disappear so sandbox cleanup never races
 * live installers.
 *
 * @param {{ pids: Set<number>, pgids: Set<number> }} tree
 * @param {number} graceMs
 * @returns {Promise<void>}
 */
async function ensurePosixTreeTerminated(tree, graceMs) {
  if (IS_WIN || (tree.pids.size === 0 && tree.pgids.size === 0)) return;
  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline && anyPosixTreeAlive(tree)) {
    await new Promise((r) => setTimeout(r, KILL_SETTLE_POLL_MS));
  }
  if (anyPosixTreeAlive(tree)) {
    signalPosixTree(tree, 'SIGKILL');
    const killDeadline = Date.now() + KILL_SETTLE_MAX_MS;
    while (Date.now() < killDeadline && anyPosixTreeAlive(tree)) {
      await new Promise((r) => setTimeout(r, KILL_SETTLE_POLL_MS));
    }
  }
}

/** @param {ReturnType<typeof spawn>} child */
function killWindowsChild(child) {
  if (child.exitCode !== null || child.signalCode !== null || child.killed) return;
  try {
    child.kill();
  } catch {
    // The target can exit between taskkill and the direct fallback.
  }
}

/**
 * Terminate a child process and its descendants cleanly on timeout or interrupt.
 * On POSIX, `SIGTERM` is sent first when `graceful` is true so `hm`'s signal handler can cancel
 * detached installer process groups before escalation to `SIGKILL`.
 *
 * @param {ReturnType<typeof spawn> | null | undefined} child
 * @param {{ graceful?: boolean, tracked?: { pids: Set<number>, pgids: Set<number> } | null }} [opts]
 */
function killProcessTree(child, { graceful = false, tracked = null } = {}) {
  const sig = graceful ? 'SIGTERM' : 'SIGKILL';
  if (!child?.pid) {
    if (!IS_WIN && tracked) signalPosixTree(tracked, sig);
    return;
  }
  if (IS_WIN) {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
      timeout: TERM_GRACE_MS,
    }).once('error', () => killWindowsChild(child)).once('exit', (code) => {
      if (code !== 0) killWindowsChild(child);
    });
    return;
  }
  const fresh = snapshotPosixProcessTree(child.pid);
  if (tracked) {
    for (const p of fresh.pids) tracked.pids.add(p);
    for (const g of fresh.pgids) tracked.pgids.add(g);
    signalPosixTree(tracked, sig);
  } else {
    signalPosixTree(fresh, sig);
  }
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      // Ignore if child already exited.
    }
  }
}

/**
 * Execute a subprocess with `shell: false`, bounded capture, and timeout cleanup.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ env: Record<string, string | undefined>, cwd: string, timeoutMs: number, termGraceMs?: number, windowsVerbatimArguments?: boolean, signal?: AbortSignal }} opts
 * @returns {Promise<{ code: number, stdout: string, stderr: string, timedOut: boolean, json: any }>}
 */
export function runSubprocess(command, args, { env, cwd, timeoutMs, termGraceMs = TERM_GRACE_MS, windowsVerbatimArguments = false, signal }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let termSentAt = 0;
    let settled = false;
    /** @type {{ pids: Set<number>, pgids: Set<number> }} */
    const trackedDescendants = { pids: new Set(), pgids: new Set() };
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let graceTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let exitCloseTimer = null;
    /** @type {ReturnType<typeof spawn> | null} */
    let child = null;
    let cleanupStarted = false;
    let stopping = false;
    const abort = () => stop(false);

    const finish = (code, extraErr = '') => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (exitCloseTimer) clearTimeout(exitCloseTimer);
      if (child) liveChildren.delete(child);
      if (extraErr) stderr += extraErr;
      let parsed = null;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        // Non-JSON output is valid for non-JSON commands; caller inspects `json`.
      }
      resolve({ code: typeof code === 'number' ? code : -1, stdout, stderr, timedOut, json: parsed });
    };

    const finalizeAfterExit = (code) => {
      if (cleanupStarted || settled) return;
      cleanupStarted = true;
      if (exitCloseTimer) {
        clearTimeout(exitCloseTimer);
        exitCloseTimer = null;
      }
      if (stopping && !IS_WIN) {
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
        const remainingGrace = Math.max(0, termGraceMs - (Date.now() - termSentAt));
        ensurePosixTreeTerminated(trackedDescendants, remainingGrace).then(
          () => {
            child?.stdout?.destroy();
            child?.stderr?.destroy();
            finish(code);
          },
          () => {
            child?.stdout?.destroy();
            child?.stderr?.destroy();
            finish(code);
          }
        );
        return;
      }
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      finish(code);
    };

    try {
      if (signal?.aborted) return finish(-1);
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments,
        detached: !IS_WIN,
      });
    } catch (err) {
      finish(-1, String(/** @type {Error} */ (err)?.message || err));
      return;
    }

    liveChildren.set(child, trackedDescendants);
    child.stdout?.setEncoding('utf8').on('data', (chunk) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.slice(0, MAX_CAPTURE_BYTES - stdout.length);
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk) => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.slice(0, MAX_CAPTURE_BYTES - stderr.length);
    });
    child.stdin?.end();

    function stop(timeout) {
      if (settled || cleanupStarted || stopping) return;
      stopping = true;
      timedOut = timeout;
      if (timer) clearTimeout(timer);
      if (IS_WIN) {
        killProcessTree(child, { graceful: false });
        // Keep a direct fallback until the child exits, even if taskkill reports success.
        graceTimer = setTimeout(() => killWindowsChild(child), termGraceMs);
        return;
      }
      // Snapshot descendant PIDs/PGIDs before SIGTERM so reparented detached installers stay tracked.
      killProcessTree(child, { graceful: true, tracked: trackedDescendants });
      // The synchronous process snapshot can take longer than the grace period.
      termSentAt = Date.now();
      graceTimer = setTimeout(() => {
        killProcessTree(child, { graceful: false, tracked: trackedDescendants });
      }, termGraceMs);
    }
    timer = setTimeout(() => stop(true), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });

    child.once('error', (err) => finish(-1, String(err?.message || err)));
    child.once('exit', (code) => {
      if (settled || cleanupStarted) return;
      // Bound wait if a detached descendant inherited stdio pipes and prevents `close`.
      exitCloseTimer = setTimeout(() => {
        finalizeAfterExit(code);
      }, CLOSE_AFTER_EXIT_MS);
    });
    child.once('close', (code) => finalizeAfterExit(code));
  });
}

/**
 * Locate an executable on the host PATH without spawning a shell.
 *
 * @param {string} name
 * @param {{ hostEnv?: Record<string, string | undefined>, platform?: string, exeOnly?: boolean }} [opts]
 * @returns {string | null}
 */
export function findHostExecutable(name, { hostEnv = process.env, platform = process.platform, exeOnly = false } = {}) {
  const isWin = platform === 'win32';
  const delimiter = isWin ? ';' : ':';
  const rawPath = isWin ? hostEnv.PATH || hostEnv.Path || '' : hostEnv.PATH || '';
  const dirs = String(rawPath)
    .split(delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter((d) => (isWin ? path.win32.isAbsolute(d) : path.posix.isAbsolute(d)));
  if (isWin && name.toLowerCase() === 'pwsh') {
    const pf = hostEnv.ProgramFiles || 'C:\\Program Files';
    const pf86 = hostEnv['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    dirs.push(path.win32.join(pf, 'PowerShell', '7'), path.win32.join(pf86, 'PowerShell', '7'));
  }
  const exts = isWin ? (exeOnly ? ['.exe'] : ['.exe', '.cmd', '.bat']) : [''];
  const pathJoin = isWin ? path.win32.join : path.join;
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = pathJoin(dir, name + ext);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Missing or non-executable candidate; keep scanning PATH.
      }
    }
  }
  return null;
}

/**
 * Resolve the actual host binary for a bridged toolchain. For Rust (`cargo` / `rustc`), resolves
 * the real sysroot executable via `rustup which <tool>` using the host environment before the
 * sandbox's empty `RUSTUP_HOME` takes effect, and rejects unresolved rustup proxies that cannot
 * run independently inside the isolated sandbox.
 *
 * @param {string} toolName
 * @param {{
 *   hostEnv?: Record<string, string | undefined>,
 *   platform?: string,
 *   findExec?: typeof findHostExecutable,
 *   rustupWhich?: (rustupBin: string, tool: string, hostEnv: Record<string, string | undefined>) => string | null,
 *   verifyStandalone?: (candidate: string, platform: string) => boolean,
 * }} [opts]
 * @returns {string | null}
 */
export function resolveHostToolchainExecutable(
  toolName,
  {
    hostEnv = process.env,
    platform = process.platform,
    findExec = findHostExecutable,
    rustupWhich = defaultRustupWhich,
    verifyStandalone = defaultVerifyStandaloneRustBinary,
  } = {}
) {
  if (toolName === 'cargo' || toolName === 'rustc') {
    const rustupBin = findExec('rustup', { hostEnv, platform });
    if (rustupBin) {
      const real = rustupWhich(rustupBin, toolName, hostEnv);
      if (real) return real;
    }
    const fallback = findExec(toolName, { hostEnv, platform });
    if (!fallback) return null;
    return verifyStandalone(fallback, platform) ? fallback : null;
  }
  return findExec(toolName, { hostEnv, platform });
}

/**
 * Verify that a candidate `cargo`/`rustc` binary works independently with an empty `RUSTUP_HOME`
 * (rejecting rustup proxy shims that require a populated host `RUSTUP_HOME`).
 *
 * @param {string} candidate
 * @param {string} platform
 * @returns {boolean}
 */
function defaultVerifyStandaloneRustBinary(candidate, platform) {
  const isWin = platform === 'win32';
  const emptyDir = path.join(os.tmpdir(), `hm-no-rustup-${process.pid}`);
  const dir = isWin ? path.win32.dirname(candidate) : path.dirname(candidate);
  /** @type {Record<string, string>} */
  const probeEnv = {
    PATH: dir,
    RUSTUP_HOME: emptyDir,
    CARGO_HOME: emptyDir,
  };
  if (isWin && process.env.SystemRoot) probeEnv.SystemRoot = process.env.SystemRoot;
  try {
    execFileSync(candidate, ['--version'], {
      env: probeEnv,
      shell: false,
      timeout: 3000,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} rustupBin
 * @param {string} toolName
 * @param {Record<string, string | undefined>} hostEnv
 * @returns {string | null}
 */
function defaultRustupWhich(rustupBin, toolName, hostEnv) {
  try {
    const out = execFileSync(rustupBin, ['which', toolName], {
      env: hostEnv,
      shell: false,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const resolved = String(out || '').trim();
    if (!resolved || /[\r\n\0]/.test(resolved)) return null;
    if (fs.statSync(resolved).isFile()) return resolved;
  } catch {
    // Host rustup may not have a default toolchain configured; fall back to PATH lookup.
  }
  return null;
}

/**
 * Write a tiny exec-delegating wrapper inside `<sandbox>/toolchains-bin` so confined probes
 * (`HM_SANDBOX_ROOT` + `HM_SANDBOX_PROBES=1`) recognize the runner's build toolchains without
 * exposing host-installed Discovery items.
 *
 * @param {string} binDir
 * @param {string} toolName
 * @param {string} hostExecutable
 * @param {string} [platform]
 */
function writeToolchainWrapper(binDir, toolName, hostExecutable, platform = process.platform) {
  if (/[\r\n\0]/.test(hostExecutable)) return;
  if (platform === 'win32') {
    if (/["&|<>^%]/.test(hostExecutable)) return;
    const wrapperPath = path.join(binDir, `${toolName}.cmd`);
    writeFileAtomic(wrapperPath, `@echo off\r\n"${hostExecutable}" %*\r\n`, { mode: 0o700 });
    return;
  }
  const escaped = hostExecutable.replace(/'/g, "'\\''");
  const wrapperPath = path.join(binDir, toolName);
  writeFileAtomic(wrapperPath, `#!/bin/sh\nexec '${escaped}' "$@"\n`, { mode: 0o700 });
  fs.chmodSync(wrapperPath, 0o700);
}

/**
 * Determine which host build toolchains should be bridged into a per-item sandbox.
 * Never bridges a toolchain when the item under test IS that toolchain utility itself.
 *
 * @param {any} item
 * @param {ReturnType<typeof classifyExecutionMode>} modeInfo
 * @returns {string[]}
 */
export function neededToolchainsForItem(item, modeInfo) {
  const id = String(item?.id || '').toLowerCase();
  const cmd = modeInfo.installCmd;
  /** @type {Set<string>} */
  const tools = new Set();
  if (cmd === 'uv' && id !== 'util-uv') tools.add('uv');
  if (cmd === 'cargo' && id !== 'util-rustup') {
    tools.add('cargo');
    tools.add('rustc');
  }
  if (cmd === 'go' && id !== 'util-go') tools.add('go');
  if (cmd === 'pwsh') tools.add('pwsh');
  if (cmd === 'npx' || cmd === 'bash' || cmd === 'sh' || cmd === 'pwsh') {
    if (id !== 'util-git') tools.add('git');
  }
  if ((cmd === 'bash' || cmd === 'sh') && id !== 'util-curl') {
    tools.add('curl');
  }
  return [...tools];
}

/**
 * Create an isolated per-item sandbox on disk with seeded minimal harness configs (`~/.claude.json`,
 * `~/.claude/skills`, `~/.config/opencode/opencode.json`) so MCP, skill, and LSP postconditions can
 * be verified end-to-end without touching the host.
 *
 * @param {{
 *   item: any,
 *   modeInfo: ReturnType<typeof classifyExecutionMode>,
 *   rootParent?: string | null,
 *   platform?: string,
 *   hostEnv?: Record<string, string | undefined>,
 *   confineProbes?: boolean,
 *   resolveToolchain?: typeof resolveHostToolchainExecutable,
 * }} opts
 */
export function createItemSandbox({
  item,
  modeInfo,
  rootParent = null,
  platform = process.platform,
  hostEnv = process.env,
  confineProbes = true,
  resolveToolchain = resolveHostToolchainExecutable,
}) {
  const parent = rootParent ? path.resolve(rootParent) : os.tmpdir();
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const rawRoot = fs.mkdtempSync(path.join(parent, 'hm-disc-qa-'));
  const root = fs.realpathSync.native(rawRoot);
  const layout = buildSandboxLayout(root, { platform });

  const dirsToCreate = [
    layout.home,
    layout.work,
    layout.tmp,
    layout.hmConfig,
    layout.hmCache,
    layout.hmBackups,
    layout.toolchainsBin,
    layout.npmPrefix,
    layout.npmBin,
    layout.npmModules,
    layout.npmCache,
    path.dirname(layout.npmGlobalConfig),
    layout.uvToolDir,
    layout.uvToolBinDir,
    layout.uvCacheDir,
    layout.cargoHome,
    layout.cargoBin,
    layout.cargoTargetDir,
    layout.rustupHome,
    layout.goPath,
    layout.goBin,
    layout.goCache,
    layout.goModCache,
    layout.xdgConfig,
    layout.xdgCache,
    layout.xdgData,
    layout.xdgState,
    layout.localBin,
    layout.opencodeBin,
    layout.appData,
    layout.localAppData,
    layout.claudeSkillsDir,
    layout.agentsSkillsDir,
    path.dirname(layout.opencodeConfig),
  ];
  for (const dir of dirsToCreate) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  writeFileAtomic(
    path.join(layout.hmConfig, 'config.json'),
    `${JSON.stringify({ detectDesktopApps: false, telemetry: false }, null, 2)}\n`,
    { mode: 0o600 }
  );
  writeFileAtomic(layout.npmrc, '', { mode: 0o600 });
  writeFileAtomic(layout.claudeConfig, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`, { mode: 0o600 });
  writeFileAtomic(
    layout.opencodeConfig,
    `${JSON.stringify({ $schema: 'https://opencode.ai/config.json' }, null, 2)}\n`,
    { mode: 0o600 }
  );

  /** @type {string[]} */
  const extraPathDirs = [];
  /** @type {string | null} */
  let resolvedRustc = null;
  for (const tool of neededToolchainsForItem(item, modeInfo)) {
    const found = resolveToolchain(tool, { hostEnv, platform });
    if (!found) continue;
    if (tool === 'pwsh' && platform === 'win32') {
      // PowerShell 7 (`pwsh.exe`) must be directly discoverable on PATH for `spawn('pwsh', ..., { shell: false })`.
      extraPathDirs.push(path.win32.dirname(found));
      continue;
    }
    if (tool === 'rustc') resolvedRustc = found;
    writeToolchainWrapper(layout.toolchainsBin, tool, found, platform);
  }

  const env = buildSandboxEnv(layout, { platform, hostEnv, extraPathDirs, confineProbes });
  if (resolvedRustc) {
    env.RUSTC = resolvedRustc;
  }
  return { root, layout, env };
}

/**
 * Make read-only directories/files inside `root` writable on POSIX (e.g. Go module caches) so
 * removal succeeds for non-root users.
 * @param {string} dirPath
 */
function chmodWritableTree(dirPath) {
  if (IS_WIN) return;
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    return;
  }
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) chmodWritableTree(full);
    else {
      try {
        fs.chmodSync(full, 0o600);
      } catch {
        // Best-effort chmod on read-only cache file.
      }
    }
  }
}

/**
 * Remove a sandbox directory with retry for transient Windows file locks or read-only POSIX caches.
 * Reports persistent cleanup failures via `onError` instead of silently ignoring them.
 *
 * @param {string} root
 * @param {{ onError?: (msg: string) => void }} [opts]
 * @returns {Promise<boolean>}
 */
export async function removeSandbox(root, { onError = (msg) => process.stderr.write(`${msg}\n`) } = {}) {
  const retryable = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM', 'EACCES']);
  /** @type {unknown} */
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
      return true;
    } catch (err) {
      lastErr = err;
      const code = String(/** @type {{ code?: string }} */ (err)?.code || '');
      if (code === 'EACCES' || code === 'EPERM') {
        chmodWritableTree(root);
      }
      if (!retryable.has(code) || attempt === 5) break;
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
    }
  }
  if (lastErr) {
    const msg = String(/** @type {Error} */ (lastErr)?.message || lastErr);
    onError(`[discover-qa] warning: failed to remove sandbox ${path.basename(root)}: ${msg}`);
  }
  return false;
}

/**
 * Validate a non-headless package-manager reference (`brew`, `winget`, `flatpak`, `rustup`) using
 * read-only lookup commands or public JSON manifest APIs when the local PM binary is absent.
 *
 * @param {ReturnType<typeof classifyExecutionMode>['lookupSpec']} lookupSpec
 * @param {{
 *   hostEnv?: Record<string, string | undefined>,
 *   platform?: string,
 *   cwd: string,
 *   timeoutMs?: number,
 *   runCmd?: typeof runSubprocess,
 *   findExec?: typeof findHostExecutable,
 *   fetchImpl?: typeof fetch,
 * }} opts
 * @returns {Promise<{ attempted: boolean, ok: boolean, method: string, detail: string, missingTool: boolean, timedOut: boolean }>}
 */
export async function runPackageManagerLookup(
  lookupSpec,
  {
    hostEnv = process.env,
    platform = process.platform,
    cwd,
    timeoutMs = LOOKUP_TIMEOUT_MS,
    runCmd = runSubprocess,
    findExec = findHostExecutable,
    fetchImpl = globalThis.fetch,
  }
) {
  if (!lookupSpec || lookupSpec.manager === 'none' || !lookupSpec.packageId) {
    return { attempted: false, ok: true, method: 'none', detail: 'no package lookup spec', missingTool: false, timedOut: false };
  }

  const hostBin = lookupSpec.cmd ? findExec(lookupSpec.cmd, { hostEnv, platform }) : null;
  if (hostBin) {
    /** @type {Record<string, string | undefined>} */
    const lookupEnv = { ...hostEnv };
    for (const secretKey of ['GH_TOKEN', 'GITHUB_TOKEN', 'NPM_TOKEN', 'TYPESAFE_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) {
      delete lookupEnv[secretKey];
    }
    const res = await runCmd(hostBin, lookupSpec.args, {
      env: lookupEnv,
      cwd,
      timeoutMs,
    });
    const method = `${lookupSpec.cmd} ${lookupSpec.args.join(' ')}`;
    if (!res.timedOut && res.code === 0) {
      if (lookupSpec.kind === 'rustup-component') {
        const hasComp = res.stdout.includes(lookupSpec.packageId);
        return {
          attempted: true,
          ok: hasComp,
          method,
          detail: hasComp
            ? `rustup component ${lookupSpec.packageId} available`
            : `rustup component ${lookupSpec.packageId} not found in component list`,
          missingTool: false,
          timedOut: false,
        };
      }
      return { attempted: true, ok: true, method, detail: `${lookupSpec.manager} lookup succeeded`, missingTool: false, timedOut: false };
    }
    const tail = `${res.stderr}\n${res.stdout}`.trim().split(/\r?\n/).slice(-4).join(' | ').slice(0, 400);
    return {
      attempted: true,
      ok: false,
      method,
      detail: `${method} failed (exit ${res.code}${res.timedOut ? ', timeout' : ''}): ${tail}`,
      missingTool: false,
      timedOut: Boolean(res.timedOut),
    };
  }

  // Fallback to public JSON API for brew/flathub when the local PM binary isn't installed on the CI runner.
  if (lookupSpec.fallbackUrl && typeof fetchImpl === 'function') {
    const method = `GET ${lookupSpec.fallbackUrl}`;
    try {
      const resp = await fetchImpl(lookupSpec.fallbackUrl, {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': 'hm-discover-live-qa' },
        signal: AbortSignal.timeout(Math.min(timeoutMs, LOOKUP_TIMEOUT_MS)),
      });
      if (resp.ok) {
        return { attempted: true, ok: true, method, detail: `HTTP ${resp.status}`, missingTool: false, timedOut: false };
      }
      return {
        attempted: true,
        ok: false,
        method,
        detail: `${method} returned HTTP ${resp.status} for ${lookupSpec.packageId}`,
        missingTool: false,
        timedOut: false,
      };
    } catch (err) {
      const errName = /** @type {{ name?: string }} */ (err)?.name;
      const isTimeout = errName === 'TimeoutError' || errName === 'AbortError';
      return {
        attempted: true,
        ok: false,
        method,
        detail: `${method} error: ${String(/** @type {Error} */ (err)?.message || err)}`,
        missingTool: false,
        timedOut: isTimeout,
      };
    }
  }

  return {
    attempted: true,
    ok: false,
    method: `${lookupSpec.cmd || lookupSpec.manager} lookup`,
    detail: `${lookupSpec.cmd || lookupSpec.manager} is not installed or not on PATH for lookup of ${lookupSpec.packageId}`,
    missingTool: true,
    timedOut: false,
  };
}

/**
 * Without a host uv bridge, hm can spend the entire install timeout building uv from source.
 * Use the upgrade QA wheel pin in a private directory outside the item detection paths.
 * @param {ReturnType<typeof createItemSandbox>} sb
 * @param {{ platform: string, hostEnv: Record<string, string | undefined>, timeoutMs: number,
 *   runCmd?: typeof runSubprocess, findExec?: typeof findHostExecutable }} opts
 * @returns {Promise<string | null>} A safe prerequisite error, or null when uv is available.
 */
export async function prepareSandboxUv(sb, { platform, hostEnv, timeoutMs, runCmd = runSubprocess, findExec = findHostExecutable }) {
  if (findHostExecutable('uv', { platform, hostEnv: { PATH: sb.layout.toolchainsBin } })) return null;
  const win = platform === 'win32';
  // Direct spawn cannot launch a Windows batch shim. Keep searching for python.exe.
  const python = findExec(win ? 'python' : 'python3', { platform, hostEnv, exeOnly: true });
  if (!python) return 'Missing prerequisite: install uv or Python 3 with pip for live QA';

  const target = path.join(sb.root, 'uv-bootstrap');
  const res = await runCmd(python, [
    '-I', '-m', 'pip', '--isolated', '--disable-pip-version-check', '--no-input', '--no-cache-dir',
    'install', '--target', target, '--require-hashes', '--only-binary=:all:', '--no-deps',
    '-r', path.join(REPO_ROOT, '.github', 'tools', 'requirements-uv.txt'),
  ], {
    env: { ...sb.env, PIP_CONFIG_FILE: win ? 'nul' : '/dev/null' },
    cwd: sb.layout.work,
    timeoutMs: Math.min(timeoutMs, STATUS_TIMEOUT_MS),
  });
  // Do not forward pip diagnostics, which may contain index credentials.
  if (res.timedOut) return 'Missing prerequisite: sandbox uv setup timed out';
  if (res.code !== 0) return `Missing prerequisite: sandbox uv setup failed (pip exit ${res.code})`;
  for (const subdir of win ? ['Scripts', 'bin'] : ['bin']) {
    const dir = path.join(target, subdir);
    const exe = path.join(dir, win ? 'uv.exe' : 'uv');
    if (!isConfinedToSandbox(exe, sb.root, sb.root)) continue;
    try {
      if (!fs.lstatSync(exe).isFile()) continue;
      if (!win) fs.accessSync(exe, fs.constants.X_OK);
    } catch {
      continue; // pip may use a different scripts directory.
    }
    sb.env.PATH = dir + (win ? ';' : ':') + sb.env.PATH;
    return null;
  }
  return 'Missing prerequisite: pip did not install a usable sandbox uv executable';
}

/**
 * Exercise a single Discovery item inside a brand-new isolated sandbox and return its structured
 * item result record.
 *
 * @param {any} item
 * @param {{
 *   platform: string,
 *   isWsl?: boolean,
 *   platformLabel: string,
 *   timeoutMs: number,
 *   dryRun: boolean,
 *   rootParent: string | null,
 *   keep: boolean,
 *   hostEnv: Record<string, string | undefined>,
 *   secrets: string[],
 *   stderr?: (s: string) => void,
 *   runCmd?: typeof runSubprocess,
 *   findExec?: typeof findHostExecutable,
 *   fetchImpl?: typeof fetch,
 * }} opts
 */
export async function exerciseCatalogItem(item, opts) {
  const startedAt = Date.now();
  const category = item.qaCategory;
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : opts.platform === process.platform ? IS_WSL : false;
  const modeInfo = classifyExecutionMode(item, opts.platform, { isWsl });
  const runCmd = opts.runCmd || runSubprocess;
  const sb = createItemSandbox({
    item,
    modeInfo,
    rootParent: opts.rootParent,
    platform: opts.platform,
    hostEnv: opts.hostEnv,
    confineProbes: true,
  });

  const scrub = (text) => scrubSandboxText(text, { sandboxRoot: sb.root, secrets: opts.secrets, max: 1600 });
  const runHm = (args, timeoutMs = opts.timeoutMs) =>
    runCmd(process.execPath, [HM_BIN, ...args], { env: sb.env, cwd: sb.layout.work, timeoutMs });

  try {
    if (opts.dryRun) {
      const dryRes = await runHm(['install', item.id, '--dry-run', '--json'], Math.min(opts.timeoutMs, STATUS_TIMEOUT_MS));
      const dryCheck = verifyNonHeadlessValidation({
        item,
        modeInfo,
        dryRunRes: dryRes,
        platform: opts.platform,
        isWsl,
      });
      if (dryCheck.ok) {
        return {
          id: item.id,
          name: item.name,
          category,
          executionMode: modeInfo.mode,
          nonHeadlessReason: modeInfo.mode === 'non-headless-validation' ? modeInfo.reason : null,
          installMethod: modeInfo.installMethod,
          status: 'dry-run',
          durationMs: Date.now() - startedAt,
          detectedVersion: null,
          checks: dryCheck.checks,
          note: `dry-run ok (${modeInfo.mode})`,
          failure: null,
        };
      }
      const classified = classifyFailure({
        item,
        modeInfo,
        installRes: dryRes,
        verifyRes: dryCheck,
        platform: opts.platform,
      });
      const detail = scrub(classified.detail);
      const fp = buildFailureFingerprint({
        itemId: item.id,
        category,
        failureClass: classified.failureClass,
        installMethod: classified.installMethod,
        detail,
        platform: opts.platformLabel,
      });
      return {
        id: item.id,
        name: item.name,
        category,
        executionMode: modeInfo.mode,
        nonHeadlessReason: modeInfo.mode === 'non-headless-validation' ? modeInfo.reason : null,
        installMethod: modeInfo.installMethod,
        status: 'failed',
        durationMs: Date.now() - startedAt,
        detectedVersion: null,
        checks: dryCheck.checks,
        note: scrub(classified.summary),
        failure: { ...classified, summary: scrub(classified.summary), detail, ...fp },
      };
    }

    if (modeInfo.mode === 'non-headless-validation') {
      const dryRes = await runHm(['install', item.id, '--dry-run', '--json'], Math.min(opts.timeoutMs, STATUS_TIMEOUT_MS));
      const lookupRes =
        modeInfo.reason === 'manual-download-only'
          ? null
          : await runPackageManagerLookup(modeInfo.lookupSpec, {
              hostEnv: opts.hostEnv,
              platform: opts.platform,
              cwd: sb.layout.work,
              timeoutMs: Math.min(opts.timeoutMs, LOOKUP_TIMEOUT_MS),
              runCmd,
              findExec: opts.findExec || findHostExecutable,
              fetchImpl: opts.fetchImpl || globalThis.fetch,
            });
      let manualRes = null;
      if (modeInfo.reason === 'manual-download-only' && category === 'apps') {
        const res = await runHm(['install', item.id, '--json', '--no-input'], Math.min(opts.timeoutMs, STATUS_TIMEOUT_MS));
        const contractOk = Boolean(res.json && (res.json.manualInstall === true || res.json.alreadyInstalled === true));
        manualRes = {
          attempted: true,
          ok: contractOk,
          detail: contractOk ? 'manual install contract verified' : `unexpected manual install output (exit ${res.code})`,
        };
      }
      const val = verifyNonHeadlessValidation({
        item,
        modeInfo,
        dryRunRes: dryRes,
        lookupRes,
        manualRes,
        platform: opts.platform,
        isWsl,
      });
      if (val.ok) {
        return {
          id: item.id,
          name: item.name,
          category,
          executionMode: modeInfo.mode,
          nonHeadlessReason: modeInfo.reason,
          installMethod: modeInfo.installMethod,
          status: 'validated-non-headless',
          durationMs: Date.now() - startedAt,
          detectedVersion: null,
          checks: val.checks,
          note: lookupRes?.attempted ? `${modeInfo.reason}: ${lookupRes.detail}` : modeInfo.reason,
          failure: null,
        };
      }
      const classified = classifyFailure({
        item,
        modeInfo,
        installRes: dryRes,
        verifyRes: val,
        lookupRes,
        platform: opts.platform,
      });
      const detail = scrub(classified.detail);
      const fp = buildFailureFingerprint({
        itemId: item.id,
        category,
        failureClass: classified.failureClass,
        installMethod: classified.installMethod,
        detail,
        platform: opts.platformLabel,
      });
      return {
        id: item.id,
        name: item.name,
        category,
        executionMode: modeInfo.mode,
        nonHeadlessReason: modeInfo.reason,
        installMethod: modeInfo.installMethod,
        status: 'failed',
        durationMs: Date.now() - startedAt,
        detectedVersion: null,
        checks: val.checks,
        note: scrub(classified.summary),
        failure: { ...classified, summary: scrub(classified.summary), detail, ...fp },
      };
    }

    // Real live headless install inside the isolated per-item sandbox.
    const setupError = neededToolchainsForItem(item, modeInfo).includes('uv') ? await prepareSandboxUv(sb, opts) : null;
    const installRes = setupError ? null : await runHm(['install', item.id, '--yes', '--json'], opts.timeoutMs);
    /** @type {{ code: number, stdout: string, stderr: string, timedOut: boolean, json: any } | null} */
    let statusRes = null;
    /** @type {{ code: number, stdout: string, stderr: string, timedOut: boolean, json: any } | null} */
    let discoverRes = null;
    if (installRes && !installRes.timedOut && installRes.code === 0 && installRes.json?.ok === true) {
      [statusRes, discoverRes] = await Promise.all([
        runHm(['status', '--json', '--no-desktop'], Math.min(opts.timeoutMs, STATUS_TIMEOUT_MS)),
        runHm(
          ['discover', categoryToDiscoverCliArg(category), '--json', '--limit', 'all'],
          Math.min(opts.timeoutMs, STATUS_TIMEOUT_MS)
        ),
      ]);
    }

    const verified = setupError ? {
      ok: false, errors: [setupError], detectedVersion: null, postconditions: {},
    } : verifyPostInstallResult({
      item,
      installRes,
      statusRes,
      discoverRes,
      sandboxLayout: sb.layout,
      platform: opts.platform,
    });
    if (verified.ok) {
      return {
        id: item.id,
        name: item.name,
        category,
        executionMode: modeInfo.mode,
        nonHeadlessReason: null,
        installMethod: modeInfo.installMethod,
        status: 'passed',
        durationMs: Date.now() - startedAt,
        detectedVersion: verified.detectedVersion,
        checks: verified.postconditions,
        note: verified.detectedVersion ? `installed v${verified.detectedVersion}` : 'installed & verified',
        failure: null,
      };
    }

    const classified = classifyFailure({
      item,
      modeInfo,
      installRes,
      statusRes,
      discoverRes,
      verifyRes: verified,
      platform: opts.platform,
    });
    const detail = scrub(classified.detail);
    const fp = buildFailureFingerprint({
      itemId: item.id,
      category,
      failureClass: classified.failureClass,
      installMethod: classified.installMethod,
      detail,
      platform: opts.platformLabel,
    });
    return {
      id: item.id,
      name: item.name,
      category,
      executionMode: modeInfo.mode,
      nonHeadlessReason: null,
      installMethod: modeInfo.installMethod,
      status: 'failed',
      durationMs: Date.now() - startedAt,
      detectedVersion: verified.detectedVersion,
      checks: verified.postconditions,
      note: scrub(classified.summary),
      failure: { ...classified, summary: scrub(classified.summary), detail, ...fp },
    };
  } finally {
    if (!opts.keep) {
      await removeSandbox(sb.root, {
        onError: (msg) => (opts.stderr ? opts.stderr(`${msg}\n`) : process.stderr.write(`${msg}\n`)),
      });
    }
  }
}

/**
 * Append Markdown summary safely without following symlinks at the target file.
 * @param {string} summaryPath
 * @param {string} markdown
 */
function appendSummaryFile(summaryPath, markdown) {
  const abs = path.resolve(summaryPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | noFollow;
  const fd = fs.openSync(abs, flags, 0o600);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('summary destination is not a regular file');
    if (!noFollow && fs.lstatSync(abs).isSymbolicLink()) {
      throw new Error('summary destination is a symlink');
    }
    fs.writeSync(fd, markdown, null, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Kill every live subprocess AND its saved tracked descendant PIDs/PGIDs (used on SIGINT/SIGTERM
 * so reparented detached installers are still terminated even during timeout grace cleanup).
 */
export function terminateAllLiveChildren() {
  for (const [child, tracked] of liveChildren.entries()) {
    killProcessTree(child, { graceful: false, tracked });
  }
}

/**
 * CLI entrypoint.
 *
 * @param {string[]} [argv]
 * @param {{
 *   platform?: string,
 *   isWsl?: boolean,
 *   arch?: string,
 *   env?: Record<string, string | undefined>,
 *   stdout?: (s: string) => void,
 *   stderr?: (s: string) => void,
 *   runCmd?: typeof runSubprocess,
 *   findExec?: typeof findHostExecutable,
 *   fetchImpl?: typeof fetch,
 *   gh?: typeof import('./lib/bug-filer.mjs').runGh,
 *   probeProcessSnapshot?: typeof probePosixProcessSnapshot,
 *   registry?: any,
 *   harnesses?: any[],
 * }} [deps]
 * @returns {Promise<number>}
 */
export async function main(
  argv = process.argv.slice(2),
  {
    platform = process.platform,
    isWsl = undefined,
    arch = process.arch,
    env = process.env,
    stdout = (s) => process.stdout.write(s),
    stderr = (s) => process.stderr.write(s),
    runCmd = runSubprocess,
    findExec = findHostExecutable,
    fetchImpl = globalThis.fetch,
    gh = undefined,
    probeProcessSnapshot = probePosixProcessSnapshot,
    registry = undefined,
    harnesses = undefined,
  } = {}
) {
  let opts;
  try {
    opts = parseDiscoverLiveArgs(argv);
  } catch (err) {
    stderr(`discover-live-install-qa: ${/** @type {Error} */ (err).message}\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (opts.help) {
    stdout(USAGE);
    return EXIT_OK;
  }

  const secrets = [env.GH_TOKEN, env.GITHUB_TOKEN, env.NPM_TOKEN, env.TYPESAFE_API_KEY].filter(
    (s) => typeof s === 'string' && s.length >= 4
  );

  // Mode 1: Aggregate reports from shards and file/update deduplicated GitHub issues.
  if (opts.fileIssuesFrom) {
    const loaded = loadReportsFromDir(opts.fileIssuesFrom);
    const issueReport = await fileDiscoverIssues(loaded.failures, {
      repo: opts.repo,
      dryRun: opts.dryRun,
      maxIssues: opts.maxIssues,
      milestone: opts.milestone,
      secrets,
      ...(gh ? { gh } : {}),
      log: (line) => stdout(`[discover-qa:issues] ${line}\n`),
    });
    const outPayload = {
      schemaVersion: 1,
      reportsLoaded: loaded.reports.length,
      failuresLoaded: loaded.failures.length,
      skippedFiles: loaded.skippedFiles,
      ...issueReport,
    };
    if (opts.out) {
      const outDir = path.resolve(opts.out);
      fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
      writeFileAtomic(path.join(outDir, 'filed-issues.json'), `${JSON.stringify(outPayload, null, 2)}\n`, {
        mode: 0o600,
      });
    }
    const mdLines = [
      '## Discovery Live Install QA — Issue Tracking',
      '',
      `- Reports loaded: **${loaded.reports.length}** (${loaded.failures.length} failure record(s))`,
      `- Created: **${issueReport.created.length}** · Commented: **${issueReport.commented.length}** · Failed: **${issueReport.failed.length}** · Skipped (deduped/capped): **${issueReport.skipped.length}**${opts.dryRun ? ' (dry-run)' : ''}`,
      '',
    ];
    if (opts.summary) appendSummaryFile(opts.summary, `${mdLines.join('\n')}\n`);
    stdout(`${mdLines.join('\n')}\n`);
    return issueReport.failed.length > 0 ? EXIT_FAIL : EXIT_OK;
  }

  // Mode 2: Execute isolated per-item Discovery install QA for this OS.
  const startedIso = new Date().toISOString();
  const startedMs = Date.now();
  const effectiveIsWsl = typeof isWsl === 'boolean' ? isWsl : platform === process.platform ? IS_WSL : false;
  const allCatalogIds = collectAllCatalogIds({
    ...(registry ? { registry } : {}),
    ...(harnesses ? { harnesses } : {}),
  });
  const platformCatalog = loadDiscoverCatalogForPlatform({
    platform,
    isWsl: effectiveIsWsl,
    ...(registry ? { registry } : {}),
    ...(harnesses ? { harnesses } : {}),
  });
  const { items, unknownIds, inapplicableIds } = filterAndShardCatalog(platformCatalog, {
    category: opts.category,
    only: opts.only,
    shard: opts.shard,
    allCatalogIds,
  });

  if (unknownIds.length > 0) {
    stderr(`discover-live-install-qa: unknown catalog ID(s): ${unknownIds.join(', ')}\n`);
    return EXIT_USAGE;
  }
  if (inapplicableIds.length > 0) {
    stdout(
      `[discover-qa] skipping ${inapplicableIds.length} item(s) not declared for ${platform}: ${inapplicableIds.join(', ')}\n`
    );
  }

  // On POSIX live runs, verify process-tree snapshotting works before spawning installers so
  // detached child process groups can always be cleaned up reliably on timeout/interrupt.
  const hasLiveInstall =
    !opts.dryRun && items.some((it) => classifyExecutionMode(it, platform, { isWsl: effectiveIsWsl }).mode === 'live-install');
  if (hasLiveInstall && platform !== 'win32' && runCmd === runSubprocess) {
    const snapProbe = probeProcessSnapshot();
    if (!snapProbe.ok) {
      stderr(
        `discover-live-install-qa: refusing live install run because reliable detached-process cleanup is unavailable (${snapProbe.reason || 'ps snapshot failed'})\n`
      );
      return EXIT_FAIL;
    }
  }

  let interrupted = false;
  const onSignal = () => {
    if (interrupted) {
      terminateAllLiveChildren();
      process.exit(130);
    }
    interrupted = true;
    terminateAllLiveChildren();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  /** @type {any[]} */
  const itemResults = [];
  try {
    stdout(
      `[discover-qa] running ${items.length} item(s) on ${opts.platformLabel} (category=${opts.category}${opts.shardRaw ? `, shard=${opts.shardRaw}` : ''}${opts.dryRun ? ', dry-run' : ''})\n`
    );
    for (const item of items) {
      if (interrupted) break;
      const res = await exerciseCatalogItem(item, {
        platform,
        isWsl: effectiveIsWsl,
        platformLabel: opts.platformLabel,
        timeoutMs: opts.timeoutMs,
        dryRun: opts.dryRun,
        rootParent: opts.root,
        keep: opts.keep,
        hostEnv: env,
        secrets,
        stderr,
        runCmd,
        findExec,
        fetchImpl,
      });
      if (interrupted) break;
      itemResults.push(res);
      const badge =
        res.status === 'passed'
          ? 'PASS'
          : res.status === 'validated-non-headless'
            ? 'VAL '
            : res.status === 'dry-run'
              ? 'DRY '
              : 'FAIL';
      stdout(
        `${badge} [${res.category}] ${res.id} (${Math.round(res.durationMs / 1000)}s)${res.note ? ` — ${res.note}` : ''}\n`
      );
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  if (interrupted) {
    return 130;
  }

  const report = summarizeRunResults(itemResults, {
    platform,
    arch,
    platformLabel: opts.platformLabel,
    nodeVersion: process.version,
    hmVersion: readHmVersion(),
    category: opts.category,
    shard: opts.shardRaw,
    dryRun: opts.dryRun,
    startedAt: startedIso,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
  });
  const markdown = renderMarkdownReport(report);

  if (opts.out) {
    const outDir = path.resolve(opts.out);
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    writeFileAtomic(path.join(outDir, 'summary.md'), markdown, { mode: 0o600 });
  }
  if (opts.summary) {
    appendSummaryFile(opts.summary, `${markdown}\n`);
  }

  stdout(
    `\nSummary: ${report.counts.passed} live passed, ${report.counts.validatedNonHeadless} non-headless validated, ${report.counts.dryRunPlanned} dry-run, ${report.counts.failed} failed (of ${report.counts.total})\n`
  );
  return report.ok ? EXIT_OK : EXIT_FAIL;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`discover-live-install-qa crashed: ${err?.stack || err}\n`);
      process.exitCode = EXIT_FAIL;
    }
  );
}
