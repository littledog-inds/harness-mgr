// rex multiplexer adapter (Issue #294)
// Matches real `rex` CLI syntax (`rex run`, `rex new`, `rex block ls --all --json`,
// `rex focus <id>`, `rex capture --unwrap --block <id>`), disables `--autostart` on read-only probes,
// uses bounded tail capture, and strictly redacts peek output.

import { redactSensitiveOutput } from '../redaction.js';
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
 * Parse `rex block ls --all --json` output into normalized MuxPane records.
 *
 * @param {string} stdout
 */
function parseRexPanesOutput(stdout) {
  const parsed = safeJsonParse(stdout);
  if (!parsed) return [];
  const rawItems = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.blocks)
      ? parsed.blocks
      : Array.isArray(parsed.panes)
        ? parsed.panes
        : Array.isArray(parsed.items)
          ? parsed.items
          : [];

  const panes = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const rawId = item.id ?? item.block_id ?? item.blockId ?? item.pane_id ?? item.paneId;
    const paneId = rawId !== undefined && rawId !== null ? String(rawId).trim() : '';
    if (!paneId || paneId.startsWith('-')) continue;

    const session =
      (typeof item.session_label === 'string' && item.session_label.trim()) ||
      (typeof item.session === 'string' && item.session.trim()) ||
      (typeof item.session_name === 'string' && item.session_name.trim()) ||
      (typeof item.sessionName === 'string' && item.sessionName.trim()) ||
      (typeof item.session_id === 'string' && item.session_id.trim()) ||
      null;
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
      item.process ??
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

    panes.push({
      backend: /** @type {'rex'} */ ('rex'),
      paneId,
      session,
      window: windowVal,
      title,
      command,
      cwd,
      pid,
      active,
      label,
    });
  }
  return panes;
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
 * List live terminal blocks in rex (`rex --autostart=false block ls --all --json`).
 *
 * @param {Record<string, any>} [opts]
 */
export async function listRexPanes(opts = {}) {
  const binary = opts.binary || resolveMuxBinary('rex', opts);
  if (!binary) {
    return { ok: false, backend: /** @type {'rex'} */ ('rex'), panes: [], error: 'rex binary not found' };
  }
  const res = await runMuxCommand(binary, ['--autostart=false', 'block', 'ls', '--all', '--json'], opts);
  if (!res.ok) {
    return {
      ok: false,
      backend: /** @type {'rex'} */ ('rex'),
      panes: [],
      error: res.error || res.stderr.trim() || 'rex block ls --all --json failed',
    };
  }
  return {
    ok: true,
    backend: /** @type {'rex'} */ ('rex'),
    panes: parseRexPanesOutput(res.stdout),
    error: null,
  };
}

/**
 * Focus/jump to a specific rex block (`rex --autostart=false focus <id>`).
 *
 * @param {string} paneId
 * @param {Record<string, any>} [opts]
 */
export async function focusRexPane(paneId, opts = {}) {
  const safeId = validatePaneId(paneId);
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
  const focusArgs = ['--autostart=false', 'focus', safeId];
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
 * Capture trailing scrollback from a rex block (`rex --autostart=false capture --unwrap --block <id>`)
 * using a bounded rolling tail capture, then strictly redact secrets and home paths. `--unwrap`
 * joins soft-wrapped rows so a wrapped credential stays on one logical line, and the tail capture
 * discards the incomplete first logical line when it drops earlier bytes.
 *
 * @param {string} paneId
 * @param {Record<string, any>} [opts]
 */
export async function peekRexPane(paneId, opts = {}) {
  const safeId = validatePaneId(paneId);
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

  const captureArgs = ['--autostart=false', 'capture', '--unwrap', '--block', safeId];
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
