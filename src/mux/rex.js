// rex multiplexer adapter (Issue #294, Issue #1077)
// Matches real `rex` 1.0.2+ CLI syntax (`rex run`, `rex new`, `rex ls --json`,
// `rex block ls -s <session> --json`, `rex api call -s <session> block.method`,
// `rex focus [-s <session>] <id>`, `rex capture [-s <session>] --unwrap --block <id>`),
// disables `--autostart` on all read-only/control probes, uses bounded tail capture,
// and strictly redacts peek output.

import { redactSensitiveOutput } from '../redaction.js';
import { parseRexProgramStatusOutput } from './agent-status.js';
import {
  buildSafeMuxPath,
  resolveMuxBinary,
  runMuxCommand,
  runMuxCommandTail,
  safeJsonParse,
  validateCommandArgv,
  validateLinesCount,
  validatePaneId,
  validateSafeCwd,
} from './detect.js';

const ALLOWED_PANE_ENV_KEYS = new Set(['HM_TROUBLESHOOT_SESSION_ACTIVE', 'HM_TROUBLESHOOT_SESSION_DIR', 'HM_CACHE_DIR']);
const DEFAULT_REX_SCAN_CONCURRENCY = 4;
const MAX_REX_SCAN_CONCURRENCY = 16;
const DEFAULT_REX_SCAN_TOTAL_TIMEOUT_MS = 5000;
const DEFAULT_REX_CMD_TIMEOUT_MS = 2000;
const DEFAULT_REX_STATUS_TIMEOUT_MS = 1500;
const REX_TERMINAL_CREATOR = 'com.superlogical.terminal';
const GENERIC_RUNTIME_NAMES = new Set([
  'node',
  'node.exe',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'bun',
  'bun.exe',
  'deno',
  'deno.exe',
]);

function collectSafePaneEnvEntries(paneEnv) {
  if (!paneEnv || typeof paneEnv !== 'object') return [];
  /** @type {Array<[string, string]>} */
  const out = [];
  for (const [k, v] of Object.entries(paneEnv)) {
    if (!ALLOWED_PANE_ENV_KEYS.has(k) || typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed || /[\0\r\n]/.test(trimmed)) continue;
    out.push([k, trimmed]);
  }
  return out;
}

/**
 * Build validated rex argv for launching a command in a split block, new window, or new session.
 * Every mode uses `--shell=none`, so Rex starts the command directly and no shell startup file
 * can put checkout-local shims back on `PATH`; the checkout-filtered `PATH` goes in with `--env`.
 * - `split`:   `rex run --split=right --shell=none --json [--block <caller>] [--env PATH=...] [--cwd <dir>] -- <cmd...>`
 * - `window`:  `rex run --shell=none --json [--env PATH=...] [--cwd <dir>] -- <cmd...>` (creates a new window by default)
 * - `session`: `rex new --shell=none --json [--env PATH=...] [--cwd <dir>] -- <cmd...>` (creates a new session)
 *
 * @param {{
 *   cmd: string,
 *   args?: readonly string[],
 *   cwd?: string | null,
 *   mode?: 'split' | 'window' | 'session',
 *   safePath?: string | null,
 *   paneEnv?: Record<string, string> | null,
 *   anchorBlock?: string | null,
 *   direction?: 'right' | 'down',
 * }} params
 * @returns {string[]}
 */
export function buildRexLaunchArgs(params) {
  const { cmd, args } = validateCommandArgv(params.cmd, params.args || []);
  const cwd = validateSafeCwd(params.cwd);
  const mode = params.mode || 'split';
  const safePath =
    typeof params.safePath === 'string' && params.safePath.trim() && !/[\0\r\n]/.test(params.safePath)
      ? params.safePath.trim()
      : null;

  let argv;
  if (mode === 'split') {
    argv = ['run', params.direction === 'down' ? '--split=below' : '--split=right', '--shell=none', '--json'];
    // Anchor the split to the pane that asked for it, not to whichever block has focus now
    const anchorBlock = normalizeRexBlockId(params.anchorBlock);
    if (anchorBlock) argv.push('--block', anchorBlock);
  } else if (mode === 'window') {
    // `rex run` places the new block in a new window by default (whereas `--window` selects an existing window)
    argv = ['run', '--shell=none', '--json'];
  } else if (mode === 'session') {
    // `rex new` creates a new session with one window and terminal block
    argv = ['new', '--shell=none', '--json'];
  } else {
    throw new Error(`Unsupported rex launch mode "${mode}".`);
  }

  if (safePath) {
    argv.push('--env', `PATH=${safePath}`);
  }
  for (const [k, v] of collectSafePaneEnvEntries(params.paneEnv)) {
    argv.push('--env', `${k}=${v}`);
  }
  if (cwd) {
    argv.push('--cwd', cwd);
  }
  argv.push('--', cmd, ...args);
  return argv;
}

/**
 * Return a validated Rex block ID (for example from `REX_BLOCK`), or `null` when the value is
 * empty or is not a safe pane ID.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeRexBlockId(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return validatePaneId(raw.trim());
  } catch {
    return null;
  }
}

/**
 * Parse `rex --autostart=false ls --json` output into validated `{ sessionId, label }` records.
 * Returns `null` when stdout is not valid JSON or does not contain a recognizable session list.
 *
 * @param {string} stdout
 * @returns {Array<{ sessionId: string, label: string | null }> | null}
 */
export function parseRexSessionsOutput(stdout) {
  const parsed = safeJsonParse(stdout);
  if (!parsed || typeof parsed !== 'object') return null;
  const rawItems = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.sessions)
      ? parsed.sessions
      : Array.isArray(parsed.items)
        ? parsed.items
        : null;
  if (!rawItems) return null;

  /** @type {Array<{ sessionId: string, label: string | null }>} */
  const sessions = [];
  const seen = new Set();
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const rawId = item.session_id ?? item.sessionId ?? item.id ?? item.session;
    const sessionId = normalizeRexBlockId(rawId !== undefined && rawId !== null ? String(rawId) : null);
    if (!sessionId || seen.has(sessionId)) continue;
    seen.add(sessionId);
    const label =
      (typeof item.label === 'string' && item.label.trim()) ||
      (typeof item.name === 'string' && item.name.trim()) ||
      (typeof item.session_label === 'string' && item.session_label.trim()) ||
      (typeof item.session_name === 'string' && item.session_name.trim()) ||
      null;
    sessions.push({ sessionId, label });
  }
  return sessions;
}

/**
 * Return true when a block entry from `rex block ls` is a terminal block.
 * Non-terminal blocks (for example `com.superlogical.fs` or plugin blocks) are excluded.
 *
 * @param {Record<string, any>} item
 * @returns {boolean}
 */
function isRexTerminalBlock(item) {
  const creatorName =
    (typeof item.creator_name === 'string' && item.creator_name.trim()) ||
    (typeof item.creatorName === 'string' && item.creatorName.trim()) ||
    '';
  const flavor = typeof item.flavor === 'string' ? item.flavor.trim() : '';
  if (!creatorName && !flavor) return true;
  return (
    creatorName === REX_TERMINAL_CREATOR ||
    flavor === REX_TERMINAL_CREATOR ||
    flavor.startsWith(`${REX_TERMINAL_CREATOR}.`)
  );
}

/**
 * Parse `rex --autostart=false block ls -s <session_id> --json` output into terminal block descriptors.
 * Returns `null` when stdout is not valid JSON or lacks a recognizable block list.
 *
 * @param {string} stdout
 * @param {{ sessionId: string, label: string | null }} sessionInfo
 */
function parseRexBlocksOutput(stdout, sessionInfo) {
  const parsed = safeJsonParse(stdout);
  if (!parsed || typeof parsed !== 'object') return null;
  const rawItems = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.blocks)
      ? parsed.blocks
      : Array.isArray(parsed.panes)
        ? parsed.panes
        : Array.isArray(parsed.items)
          ? parsed.items
          : null;
  if (!rawItems) return null;

  const blocks = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    if (!isRexTerminalBlock(item)) continue;
    const rawId = item.block_id ?? item.blockId ?? item.id ?? item.pane_id ?? item.paneId;
    const paneId = normalizeRexBlockId(rawId !== undefined && rawId !== null ? String(rawId) : null);
    if (!paneId) continue;

    const session =
      sessionInfo.label ||
      (typeof item.session_label === 'string' && item.session_label.trim()) ||
      (typeof item.session === 'string' && item.session.trim()) ||
      (typeof item.session_name === 'string' && item.session_name.trim()) ||
      (typeof item.sessionName === 'string' && item.sessionName.trim()) ||
      sessionInfo.sessionId;
    const rawWindow = item.window_label ?? item.window ?? item.window_id ?? item.windowId;
    const windowVal =
      rawWindow !== undefined && rawWindow !== null && String(rawWindow).trim()
        ? String(rawWindow).trim()
        : null;
    const title =
      (typeof item.label === 'string' && item.label.trim()) ||
      (typeof item.title === 'string' && item.title.trim()) ||
      (typeof item.name === 'string' && item.name.trim()) ||
      null;
    const rawCmd =
      item.foreground_command ??
      item.command ??
      item.cmd ??
      (typeof item.process === 'string' ? item.process : null) ??
      (Array.isArray(item.argv) && item.argv.length > 0 ? item.argv[0] : null);
    const command = typeof rawCmd === 'string' && rawCmd.trim() ? rawCmd.trim() : null;
    const cwd =
      (typeof item.cwd === 'string' && item.cwd.trim()) ||
      (typeof item.working_dir === 'string' && item.working_dir.trim()) ||
      (typeof item.dir === 'string' && item.dir.trim()) ||
      null;
    const rawPid = item.foreground_pid ?? item.child_pid ?? item.pid ?? item.process_pid ?? item.processPid;
    const pidNum = Number(rawPid);
    const pid = Number.isInteger(pidNum) && pidNum > 0 ? pidNum : null;
    const active = Boolean(item.focused ?? item.active);
    const displayTarget = title && title !== paneId ? `${title} (${paneId})` : paneId;
    const label = session ? `${session}:${displayTarget}` : displayTarget;

    blocks.push({
      sessionId: sessionInfo.sessionId,
      needsProcessProbe: pid === null || command === null,
      pane: {
        backend: /** @type {'rex'} */ ('rex'),
        paneId,
        session,
        sessionId: sessionInfo.sessionId,
        window: windowVal,
        title,
        command,
        cwd,
        pid,
        active,
        label,
        agentStatus: /** @type {import('./agent-status.js').MuxAgentStatus | null} */ (null),
      },
    });
  }
  return blocks;
}

/**
 * Extract `{ pid, command, cwd }` from a Rex terminal process descriptor (`foreground` or `child`).
 *
 * @param {any} rec
 * @returns {{ pid: number | null, command: string | null, cwd: string | null }}
 */
function extractRexProcessFields(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    return { pid: null, command: null, cwd: null };
  }
  const rawPid = rec.pid ?? rec.foreground_pid ?? rec.child_pid ?? rec.process_pid ?? rec.processPid;
  const pidNum = Number(rawPid);
  const pid = Number.isInteger(pidNum) && pidNum > 0 ? pidNum : null;

  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : null;
  const argv0 = typeof rec.argv0 === 'string' && rec.argv0.trim() ? rec.argv0.trim() : null;
  const preferArgv0 =
    name && argv0 && !/\s/.test(argv0) && GENERIC_RUNTIME_NAMES.has(name.toLowerCase()) ? argv0 : null;
  const rawCmd =
    preferArgv0 ??
    rec.foreground_command ??
    rec.command ??
    rec.cmd ??
    name ??
    argv0 ??
    rec.exe ??
    rec.path ??
    (Array.isArray(rec.argv) && rec.argv.length > 0 ? rec.argv[0] : null) ??
    (Array.isArray(rec.cmdline) && rec.cmdline.length > 0 ? rec.cmdline[0] : null);
  const command = typeof rawCmd === 'string' && rawCmd.trim() ? rawCmd.trim() : null;

  const rawCwd = rec.cwd ?? rec.working_dir ?? rec.dir ?? rec.pwd;
  const cwd = typeof rawCwd === 'string' && rawCwd.trim() ? rawCwd.trim() : null;

  return { pid, command, cwd };
}

/**
 * Parse `rex api call -s <session> block.method '{"block_id":"<id>","method":"process"}'` output.
 * Prefers `foreground` process details and falls back to `child` and top-level fields.
 *
 * @param {string} stdout
 * @returns {{ pid: number | null, command: string | null, cwd: string | null } | null}
 */
function parseRexProcessOutput(stdout) {
  const parsed = safeJsonParse(stdout);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const root =
    parsed.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)
      ? parsed.result
      : parsed;
  const fg = extractRexProcessFields(root.foreground);
  const child = extractRexProcessFields(root.child);
  const flat = extractRexProcessFields(root);
  const hasFg = fg.pid !== null || fg.command !== null;
  const primary = hasFg ? fg : child.pid !== null || child.command !== null ? child : flat;
  const secondary = hasFg ? child : flat;
  // Keep pid and command from the same process descriptor so foreground command never pairs with a parent shell PID.
  return {
    pid: primary.pid,
    command: primary.command,
    cwd: primary.cwd ?? secondary.cwd ?? flat.cwd ?? null,
  };
}

/**
 * Create a bounded time + abort budget shared across all subprocess calls in a `listRexPanes` scan.
 *
 * @param {Record<string, any>} opts
 */
function createScanBudget(opts) {
  const callerSignal = opts.signal || null;
  const perCmdTimeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.trunc(opts.timeoutMs)
      : DEFAULT_REX_CMD_TIMEOUT_MS;
  const totalTimeoutMs =
    Number.isFinite(opts.totalTimeoutMs) && opts.totalTimeoutMs > 0
      ? Math.trunc(opts.totalTimeoutMs)
      : Math.max(DEFAULT_REX_SCAN_TOTAL_TIMEOUT_MS, perCmdTimeoutMs);

  const deadline = Date.now() + totalTimeoutMs;
  const ctrl = new AbortController();
  let timedOut = false;
  /** @type {() => void} */
  let resolveStopped = () => {};
  const stoppedPromise = new Promise((resolve) => {
    resolveStopped = () => resolve(undefined);
  });

  const markStopped = () => {
    if (!ctrl.signal.aborted) ctrl.abort();
    resolveStopped();
  };

  const onCallerAbort = () => {
    markStopped();
  };

  if (callerSignal?.aborted) {
    markStopped();
  } else if (callerSignal) {
    callerSignal.addEventListener?.('abort', onCallerAbort, { once: true });
  }

  const timer = callerSignal?.aborted
    ? null
    : setTimeout(() => {
        timedOut = true;
        markStopped();
      }, totalTimeoutMs);
  if (timer && typeof timer.unref === 'function') timer.unref();

  return {
    stoppedPromise,
    isCallerAborted: () => Boolean(callerSignal?.aborted),
    isTimedOut: () => timedOut || Date.now() >= deadline,
    isStopped: () => Boolean(callerSignal?.aborted) || timedOut || Date.now() >= deadline,
    cmdOpts: () => {
      const rem = deadline - Date.now();
      return {
        ...opts,
        signal: ctrl.signal,
        timeoutMs: Math.max(1, Math.min(perCmdTimeoutMs, rem > 0 ? rem : 1)),
      };
    },
    dispose: () => {
      if (timer !== null) clearTimeout(timer);
      if (callerSignal) {
        try {
          callerSignal.removeEventListener?.('abort', onCallerAbort);
        } catch {
          // ignore cleanup failures on custom AbortSignal stubs
        }
      }
    },
  };
}

/**
 * Run one Rex probe command under the shared scan budget, racing against abort/deadline so
 * even stub runners or slow probes cannot outlive the total scan timeout or caller abort.
 *
 * @param {string} binary
 * @param {readonly string[]} args
 * @param {ReturnType<typeof createScanBudget>} budget
 */
function runBoundedRexCommand(binary, args, budget) {
  const makeStoppedResult = () => ({
    ok: false,
    code: -1,
    stdout: '',
    stderr: '',
    timedOut: budget.isTimedOut() && !budget.isCallerAborted(),
    aborted: budget.isCallerAborted(),
    error: budget.isCallerAborted() ? 'aborted' : 'timeout',
  });

  if (budget.isStopped()) {
    return Promise.resolve(makeStoppedResult());
  }
  return Promise.race([
    runMuxCommand(binary, args, budget.cmdOpts()),
    budget.stoppedPromise.then(makeStoppedResult),
  ]);
}

/**
 * Best-effort `program_status` probe for one Rex terminal block.
 * Failure, invalid output, or per-call timeout returns `null` and never hides the pane.
 *
 * @param {string} binary
 * @param {string} sessionId
 * @param {string} blockId
 * @param {ReturnType<typeof createScanBudget>} budget
 * @param {number} statusTimeoutMs
 * @returns {Promise<import('./agent-status.js').MuxAgentStatus | null>}
 */
async function probeRexProgramStatus(binary, sessionId, blockId, budget, statusTimeoutMs) {
  if (budget.isStopped()) return null;
  const baseOpts = budget.cmdOpts();
  if (baseOpts.signal?.aborted) return null;
  const effectiveMs = Math.max(1, Math.min(baseOpts.timeoutMs, statusTimeoutMs));
  const callCtrl = new AbortController();
  const onBudgetAbort = () => {
    if (!callCtrl.signal.aborted) callCtrl.abort();
  };
  baseOpts.signal?.addEventListener?.('abort', onBudgetAbort, { once: true });
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      if (!callCtrl.signal.aborted) callCtrl.abort();
      resolve({ ok: false, stdout: '', timedOut: true });
    }, effectiveMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  const payload = JSON.stringify({ block_id: blockId, method: 'program_status' });
  try {
    const cmdPromise = Promise.resolve()
      .then(() =>
        runMuxCommand(
          binary,
          ['--autostart=false', 'api', 'call', '-s', sessionId, 'block.method', payload],
          { ...baseOpts, signal: callCtrl.signal, timeoutMs: effectiveMs }
        )
      )
      .catch(() => ({ ok: false, stdout: '' }));
    const res = await Promise.race([
      cmdPromise,
      budget.stoppedPromise.then(() => ({ ok: false, stdout: '', aborted: true })),
      timeoutPromise,
    ]);
    if (!res || !res.ok || budget.isCallerAborted()) return null;
    return parseRexProgramStatusOutput(res.stdout);
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
    try {
      baseOpts.signal?.removeEventListener?.('abort', onBudgetAbort);
    } catch {
      // ignore cleanup failures on custom AbortSignal stubs
    }
  }
}

/**
 * Run async work over `items` with at most `limit` concurrent workers, stopping early if
 * `shouldStop()` becomes true while preserving input ordering.
 *
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} limit
 * @param {() => boolean} shouldStop
 * @param {(item: T, index: number) => Promise<R>} workerFn
 * @returns {Promise<Array<R | undefined>>}
 */
async function mapWithConcurrency(items, limit, shouldStop, workerFn) {
  /** @type {Array<R | undefined>} */
  const results = Array.from({ length: items.length });
  if (items.length === 0) return results;
  const maxWorkers = Math.max(1, Math.min(Math.trunc(limit) || 1, items.length));
  let nextIdx = 0;

  async function worker() {
    while (!shouldStop()) {
      const idx = nextIdx;
      if (idx >= items.length) return;
      nextIdx += 1;
      results[idx] = await workerFn(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: maxWorkers }, () => worker()));
  return results;
}

/**
 * Resolve the validated `-s <session>` argument for Rex block-scoped commands (`focus`, `capture`).
 * Uses explicit `opts.sessionId` when supplied, or the full `block:<uuid>` ID itself (Rex 1.0.2+
 * resolves a full block ID to its owning session anywhere `-s` is accepted), and omits `-s` for
 * legacy bare block IDs without a session.
 *
 * @param {string} safeBlockId
 * @param {Record<string, any>} opts
 * @returns {string | null}
 */
function resolveRexTargetSessionArg(safeBlockId, opts) {
  if (opts.sessionId !== undefined && opts.sessionId !== null && String(opts.sessionId).trim() !== '') {
    return validatePaneId(opts.sessionId);
  }
  return safeBlockId.startsWith('block:') ? safeBlockId : null;
}

/**
 * Read the created block ID from `rex run --json` / `rex new --json` output.
 * Rex 1.0.1 documents `block_ids[0]` for `run` and `initial_windows[0].block_ids[0]` for `new`;
 * `block_id` / `id` style keys stay as a fallback.
 *
 * @param {any} parsed
 * @returns {string | null}
 */
function extractRexCreatedBlockId(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const firstWindow = Array.isArray(parsed.initial_windows) ? parsed.initial_windows[0] : null;
  const candidates = [
    Array.isArray(parsed.block_ids) ? parsed.block_ids[0] : null,
    Array.isArray(firstWindow?.block_ids) ? firstWindow.block_ids[0] : null,
    parsed.block_id,
    parsed.blockId,
    parsed.id,
    parsed.pane_id,
    parsed.paneId,
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const id = String(raw).trim();
    if (id && !id.startsWith('-')) return id;
  }
  return null;
}

/**
 * Launch a command in rex (`split`, `window`, or `session`).
 *
 * @param {string} cmd
 * @param {readonly string[]} [args]
 * @param {Record<string, any>} [opts]
 */
export async function launchRex(cmd, args = [], opts = {}) {
  const binary = opts.binary || resolveMuxBinary('rex', opts) || 'rex';
  const mode = opts.mode || 'split';
  const env = opts.env || process.env;
  const muxArgs = buildRexLaunchArgs({
    cmd,
    args,
    cwd: opts.cwd ?? null,
    mode,
    safePath: typeof opts.safePath === 'string' ? opts.safePath : buildSafeMuxPath(opts),
    paneEnv: opts.paneEnv ?? null,
    anchorBlock: typeof opts.anchorBlock === 'string' ? opts.anchorBlock : (env?.REX_BLOCK ?? null),
    direction: opts.direction,
  });
  const argv = [binary, ...muxArgs];

  if (opts.dryRun) {
    return {
      ok: true,
      backend: /** @type {'rex'} */ ('rex'),
      mode,
      dryRun: true,
      argv,
      steps: [argv],
      paneId: null,
      error: null,
    };
  }

  const res = await runMuxCommand(binary, muxArgs, opts);
  const createdId = extractRexCreatedBlockId(safeJsonParse(res.stdout));

  return {
    ok: res.ok,
    backend: /** @type {'rex'} */ ('rex'),
    mode,
    dryRun: false,
    argv,
    steps: [argv],
    paneId: createdId,
    error: res.ok ? null : (res.error || res.stderr.trim() || `rex ${mode} failed`),
  };
}

/**
 * Open a right-side split handoff in rex (`rex run --split=right --shell=none --json -- <cmd...>`).
 *
 * @param {string} cmd
 * @param {readonly string[]} [args]
 * @param {Record<string, any>} [opts]
 */
export function openRexSplit(cmd, args = [], opts = {}) {
  return launchRex(cmd, args, { ...opts, mode: 'split' });
}

/**
 * List live terminal blocks in Rex 1.0.2+:
 *   1. `rex --autostart=false ls --json`
 *   2. Per session: `rex --autostart=false block ls -s <session_id> --json`
 *   3. Per terminal block: `rex --autostart=false api call -s <session_id> block.method '{"block_id":"<id>","method":"process"}'`
 * Keeps the session label from step 1, bounds concurrency and total time, honors `opts.signal`,
 * never starts a Rex server, and keeps panes that succeeded if another session or block fails.
 *
 * @param {Record<string, any>} [opts]
 */
export async function listRexPanes(opts = {}) {
  if (opts.signal?.aborted) {
    return { ok: false, backend: /** @type {'rex'} */ ('rex'), panes: [], error: 'aborted' };
  }
  const binary = opts.binary || resolveMuxBinary('rex', opts);
  if (!binary) {
    return { ok: false, backend: /** @type {'rex'} */ ('rex'), panes: [], error: 'rex binary not found' };
  }

  const concurrency =
    Number.isFinite(opts.concurrency) && opts.concurrency > 0
      ? Math.max(1, Math.min(Math.trunc(opts.concurrency), MAX_REX_SCAN_CONCURRENCY))
      : DEFAULT_REX_SCAN_CONCURRENCY;
  const budget = createScanBudget(opts);

  try {
    const lsRes = await runBoundedRexCommand(binary, ['--autostart=false', 'ls', '--json'], budget);
    if (budget.isCallerAborted()) {
      return { ok: false, backend: /** @type {'rex'} */ ('rex'), panes: [], error: 'aborted' };
    }
    if (!lsRes.ok) {
      return {
        ok: false,
        backend: /** @type {'rex'} */ ('rex'),
        panes: [],
        error: lsRes.error || lsRes.stderr.trim() || 'rex ls --json failed',
      };
    }

    const sessions = parseRexSessionsOutput(lsRes.stdout);
    if (sessions === null) {
      return {
        ok: false,
        backend: /** @type {'rex'} */ ('rex'),
        panes: [],
        error: 'invalid rex ls --json output',
      };
    }
    if (sessions.length === 0) {
      return { ok: true, backend: /** @type {'rex'} */ ('rex'), panes: [], error: null };
    }

    const sessionResults = await mapWithConcurrency(
      sessions,
      concurrency,
      () => budget.isStopped(),
      async (sessionInfo) => {
        const res = await runBoundedRexCommand(
          binary,
          ['--autostart=false', 'block', 'ls', '-s', sessionInfo.sessionId, '--json'],
          budget
        );
        if (!res.ok) {
          return {
            ok: false,
            error: res.error || res.stderr.trim() || 'rex block ls failed',
            blocks: /** @type {ReturnType<typeof parseRexBlocksOutput>} */ ([]),
          };
        }
        const blocks = parseRexBlocksOutput(res.stdout, sessionInfo);
        if (blocks === null) {
          return {
            ok: false,
            error: 'invalid rex block ls --json output',
            blocks: /** @type {ReturnType<typeof parseRexBlocksOutput>} */ ([]),
          };
        }
        return { ok: true, error: null, blocks };
      }
    );

    if (budget.isCallerAborted()) {
      return { ok: false, backend: /** @type {'rex'} */ ('rex'), panes: [], error: 'aborted' };
    }

    /** @type {NonNullable<ReturnType<typeof parseRexBlocksOutput>>} */
    const terminalBlocks = [];
    let succeededSessions = 0;
    /** @type {string | null} */
    let firstSessionError = null;
    for (const entry of sessionResults) {
      if (!entry) continue;
      if (entry.ok) {
        succeededSessions += 1;
        if (Array.isArray(entry.blocks)) {
          terminalBlocks.push(...entry.blocks);
        }
      } else if (!firstSessionError && entry.error) {
        firstSessionError = entry.error;
      }
    }

    if (succeededSessions === 0) {
      return {
        ok: false,
        backend: /** @type {'rex'} */ ('rex'),
        panes: [],
        error: firstSessionError || (budget.isTimedOut() ? 'timeout' : 'rex block ls failed'),
      };
    }
    if (terminalBlocks.length === 0) {
      return { ok: true, backend: /** @type {'rex'} */ ('rex'), panes: [], error: null };
    }

    // Phase 1: run required `process` probes first so a slow optional `program_status` call
    // can never starve another block's process discovery (even at concurrency 1).
    const statusTimeoutMs =
      Number.isFinite(opts.statusTimeoutMs) && opts.statusTimeoutMs > 0
        ? Math.trunc(opts.statusTimeoutMs)
        : Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
          ? Math.min(Math.trunc(opts.timeoutMs), DEFAULT_REX_STATUS_TIMEOUT_MS)
          : DEFAULT_REX_STATUS_TIMEOUT_MS;
    /** @type {Array<typeof terminalBlocks[number]['pane'] | null>} */
    const resolvedPanes = terminalBlocks.map((entry) => (entry.needsProcessProbe ? null : entry.pane));
    const probeIndices = [];
    for (let i = 0; i < terminalBlocks.length; i += 1) {
      if (terminalBlocks[i].needsProcessProbe) probeIndices.push(i);
    }

    await mapWithConcurrency(
      probeIndices,
      concurrency,
      () => budget.isStopped(),
      async (blockIdx) => {
        const entry = terminalBlocks[blockIdx];
        const payload = JSON.stringify({ block_id: entry.pane.paneId, method: 'process' });
        const procRes = await runBoundedRexCommand(
          binary,
          ['--autostart=false', 'api', 'call', '-s', entry.sessionId, 'block.method', payload],
          budget
        );
        if (!procRes.ok) {
          return;
        }
        const proc = parseRexProcessOutput(procRes.stdout);
        if (!proc) {
          return;
        }
        resolvedPanes[blockIdx] = {
          ...entry.pane,
          pid: proc.pid ?? entry.pane.pid,
          command: proc.command ?? entry.pane.command,
          cwd: proc.cwd ?? entry.pane.cwd,
          agentStatus: null,
        };
      }
    );

    if (budget.isCallerAborted()) {
      return { ok: false, backend: /** @type {'rex'} */ ('rex'), panes: [], error: 'aborted' };
    }

    // Phase 2: best-effort `program_status` probes using remaining budget; failure or timeout
    // leaves `agentStatus: null` and never hides any resolved pane.
    const statusIndices = [];
    for (let i = 0; i < resolvedPanes.length; i += 1) {
      if (resolvedPanes[i]) statusIndices.push(i);
    }
    if (statusIndices.length > 0 && !budget.isStopped()) {
      await mapWithConcurrency(
        statusIndices,
        concurrency,
        () => budget.isStopped(),
        async (blockIdx) => {
          const entry = terminalBlocks[blockIdx];
          const pane = resolvedPanes[blockIdx];
          if (!pane || budget.isStopped()) return;
          const agentStatus = await probeRexProgramStatus(
            binary,
            entry.sessionId,
            entry.pane.paneId,
            budget,
            statusTimeoutMs
          );
          if (agentStatus) {
            resolvedPanes[blockIdx] = { ...pane, agentStatus };
          }
        }
      );
    }

    if (budget.isCallerAborted()) {
      return { ok: false, backend: /** @type {'rex'} */ ('rex'), panes: [], error: 'aborted' };
    }

    const panes = resolvedPanes.filter((pane) => Boolean(pane));
    return {
      ok: true,
      backend: /** @type {'rex'} */ ('rex'),
      panes,
      error: null,
    };
  } finally {
    budget.dispose();
  }
}

/**
 * Focus/jump to a specific rex block (`rex --autostart=false focus [-s <session>] <id>`).
 *
 * @param {string} paneId
 * @param {Record<string, any>} [opts]
 */
export async function focusRexPane(paneId, opts = {}) {
  const safeId = validatePaneId(paneId);
  const targetSession = resolveRexTargetSessionArg(safeId, opts);
  const binary = opts.binary || resolveMuxBinary('rex', opts);
  if (!binary) {
    return {
      ok: false,
      backend: /** @type {'rex'} */ ('rex'),
      paneId: safeId,
      argv: [],
      error: 'rex binary not found',
    };
  }
  const focusArgs = targetSession
    ? ['--autostart=false', 'focus', '-s', targetSession, safeId]
    : ['--autostart=false', 'focus', safeId];
  const res = await runMuxCommand(binary, focusArgs, opts);
  return {
    ok: res.ok,
    backend: /** @type {'rex'} */ ('rex'),
    paneId: safeId,
    argv: [binary, ...focusArgs],
    error: res.ok ? null : (res.error || res.stderr.trim() || 'rex focus failed'),
  };
}

/**
 * Capture trailing scrollback from a rex block (`rex --autostart=false capture [-s <session>] --unwrap --block <id>`)
 * using a bounded rolling tail capture, then strictly redact secrets and home paths. `--unwrap`
 * joins soft-wrapped rows so a wrapped credential stays on one logical line, and the tail capture
 * discards the incomplete first logical line when it drops earlier bytes.
 *
 * @param {string} paneId
 * @param {Record<string, any>} [opts]
 */
export async function peekRexPane(paneId, opts = {}) {
  const safeId = validatePaneId(paneId);
  const targetSession = resolveRexTargetSessionArg(safeId, opts);
  const lines = validateLinesCount(opts.lines, 80, 500);
  const binary = opts.binary || resolveMuxBinary('rex', opts);
  if (!binary) {
    return {
      ok: false,
      backend: /** @type {'rex'} */ ('rex'),
      paneId: safeId,
      text: '',
      redacted: true,
      lines,
      argv: [],
      error: 'rex binary not found',
    };
  }

  const captureArgs = targetSession
    ? ['--autostart=false', 'capture', '-s', targetSession, '--unwrap', '--block', safeId]
    : ['--autostart=false', 'capture', '--unwrap', '--block', safeId];
  const res = await runMuxCommandTail(binary, captureArgs, opts);
  if (!res.ok) {
    return {
      ok: false,
      backend: /** @type {'rex'} */ ('rex'),
      paneId: safeId,
      text: '',
      redacted: true,
      lines,
      argv: [binary, ...captureArgs],
      error: res.error || res.stderr.trim() || 'rex capture failed',
    };
  }

  // Redact rolling tail capture (with truncatedHead fail-closed flag) BEFORE slicing trailing lines
  const redactedFull = redactSensitiveOutput(res.stdout, {
    homeDir: opts.homeDir,
    truncatedHead: Boolean(res.truncatedHead),
  });
  const splitLines = redactedFull.split('\n');
  if (splitLines.length > 1 && splitLines[splitLines.length - 1] === '') {
    splitLines.pop();
  }
  const text = splitLines.length > lines ? splitLines.slice(-lines).join('\n') : splitLines.join('\n');
  return {
    ok: true,
    backend: /** @type {'rex'} */ ('rex'),
    paneId: safeId,
    text,
    redacted: true,
    lines,
    argv: [binary, ...captureArgs],
    error: null,
  };
}
