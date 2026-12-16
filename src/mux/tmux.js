// tmux multiplexer adapter (Issue #294)
// Strictly `shell: false`, validated pane IDs, multi-arg direct-exec (no tmux shell parsing),
// tmux `;` separator escaping, cross-session client switching, and bounded redacted peek.

import { redactSensitiveOutput } from '../redaction.js';
import {
  buildSafeMuxPath,
  redactThenDropLeadingLine,
  resolveMuxBinary,
  runMuxCommand,
  validateCommandArgv,
  validateLinesCount,
  validatePaneId,
  validateSafeCwd,
  validateSafeLabel,
} from './detect.js';

const TMUX_LIST_FORMAT =
  '#{pane_id}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_pid}\t#{pane_active}\t#{pane_current_command}\t#{pane_current_path}\t#{pane_title}';

/**
 * Escape a forwarded argv token for tmux's CLI command parser.
 * In tmux argv parsing (`cmd_parse_from_arguments`), ANY token that ends in `;` ends the
 * current tmux command (the `;` is stripped), and a token that ends in `\;` has that one
 * backslash removed to give a literal `;`. One `\` inserted before the final `;` therefore
 * keeps the exact literal argument (`value;` -> `value\;`, `value\;` -> `value\\;`).
 *
 * @param {string} arg
 * @returns {string}
 */
export function escapeTmuxArg(arg) {
  const str = String(arg ?? '');
  return str.endsWith(';') ? `${str.slice(0, -1)}\\;` : str;
}

/**
 * Encode a working directory for tmux `-c <start-directory>`, which tmux expands as a format.
 * Every `#` becomes `##` so `#{...}`, `#(...)` and `#X` aliases stay literal and never start
 * format or shell-job expansion. `#[` is rejected: tmux keeps `##[` as a style sequence, so
 * no `##` encoding gives that directory back.
 *
 * @param {string} cwd
 * @returns {string}
 */
export function escapeTmuxCwd(cwd) {
  const str = String(cwd ?? '');
  if (str.includes('#[')) {
    throw new Error('tmux cannot take a working directory that contains "#[" (tmux reads it as a style sequence).');
  }
  return escapeTmuxArg(str.replace(/#/g, '##'));
}

/**
 * Build direct-exec command arguments for tmux (`argc >= 2`) so tmux NEVER falls back
 * to `/bin/sh -c` single-string parsing when launching a command with zero arguments.
 *
 * @param {string} cmd
 * @param {readonly string[]} args
 * @returns {string[]}
 */
function buildTmuxDirectExecTail(cmd, args) {
  if (args.length > 0) {
    return ['--', escapeTmuxArg(cmd), ...args.map(escapeTmuxArg)];
  }
  // Single-arg tmux commands are passed to `/bin/sh -c`; force multi-arg direct exec (`argc >= 2`).
  if (cmd.includes('=')) {
    // Preserve paths containing `=` without shell interpolation via positional `$1`.
    return ['--', '/bin/sh', '-c', 'exec "$1"', '_', escapeTmuxArg(cmd)];
  }
  // Absolute helper path: a bare `env` would resolve through the pane PATH
  return ['--', '/usr/bin/env', '--', escapeTmuxArg(cmd)];
}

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
 * Build validated tmux argv for launching a command in a split pane, new window, or new session.
 * Always forces multi-argument direct-exec form and escapes literal tmux `;` command separators.
 *
 * @param {{
 *   cmd: string,
 *   args?: readonly string[],
 *   cwd?: string | null,
 *   mode?: 'split' | 'window' | 'session',
 *   title?: string | null,
 *   sessionName?: string | null,
 *   detached?: boolean,
 *   insideTmux?: boolean,
 *   safePath?: string | null,
 *   paneEnv?: Record<string, string> | null,
 *   direction?: 'right' | 'down',
 *   anchorPane?: string | null,
 *   printPaneId?: boolean,
 * }} params
 * @returns {string[]}
 */
export function buildTmuxLaunchArgs(params) {
  const { cmd, args } = validateCommandArgv(params.cmd, params.args || []);
  const cwd = validateSafeCwd(params.cwd);
  const mode = params.mode || 'split';
  const safeWindowTitle = validateSafeLabel(params.title);
  const safeSessionName = validateSafeLabel(params.sessionName);
  const execTail = buildTmuxDirectExecTail(cmd, args);
  // `-e PATH=...` sets the checkout-filtered PATH in the new pane itself (the tmux server
  // environment, not the client environment, is what a pane inherits otherwise).
  const safePath =
    typeof params.safePath === 'string' && params.safePath.trim() && !/[\0\r\n]/.test(params.safePath)
      ? params.safePath.trim()
      : null;
  const envArgs = safePath ? ['-e', escapeTmuxArg(`PATH=${safePath}`)] : [];
  for (const [k, v] of collectSafePaneEnvEntries(params.paneEnv)) {
    envArgs.push('-e', escapeTmuxArg(`${k}=${v}`));
  }

  // `-P -F` makes tmux print the new pane ID so later splits can target it
  const printArgs = params.printPaneId ? ['-P', '-F', '#{pane_id}'] : [];

  if (mode === 'split') {
    const anchorArgs = params.anchorPane ? ['-t', validatePaneId(params.anchorPane)] : [];
    const argv = ['split-window', params.direction === 'down' ? '-v' : '-h', ...anchorArgs, ...printArgs, ...envArgs];
    if (cwd) argv.push('-c', escapeTmuxCwd(cwd));
    argv.push(...execTail);
    return argv;
  }

  if (mode === 'window') {
    const argv = ['new-window', ...printArgs, ...envArgs];
    if (safeWindowTitle) argv.push('-n', safeWindowTitle);
    if (cwd) argv.push('-c', escapeTmuxCwd(cwd));
    argv.push(...execTail);
    return argv;
  }

  if (mode === 'session') {
    const argv = ['new-session'];
    if (params.detached || params.insideTmux) {
      argv.push('-d');
    }
    // Only pass `-s` when a session name was explicitly requested so repeated launches never collide
    if (safeSessionName) argv.push('-s', safeSessionName);
    argv.push(...envArgs);
    if (cwd) argv.push('-c', escapeTmuxCwd(cwd));
    argv.push(...execTail);
    return argv;
  }

  throw new Error(`Unsupported tmux launch mode "${mode}".`);
}

/**
 * Parse `tmux list-panes -a -F <TMUX_LIST_FORMAT>` output into normalized MuxPane records.
 *
 * @param {string} stdout
 */
function parseTmuxPanesOutput(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return [];
  const panes = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const cols = line.split('\t');
    if (cols.length < 5) continue;
    const rawPaneId = cols[0].trim();
    if (!rawPaneId || rawPaneId.startsWith('-')) continue;
    const session = cols[1]?.trim() || null;
    const windowIdx = cols[2]?.trim() || null;
    const paneIdx = cols[3]?.trim() || null;
    const pidNum = Number(cols[4]?.trim());
    const pid = Number.isInteger(pidNum) && pidNum > 0 ? pidNum : null;
    const active = cols[5]?.trim() === '1';
    const command = cols[6]?.trim() || null;
    const cwd = cols[7]?.trim() || null;
    const title = cols[8]?.trim() || null;
    const label =
      session && windowIdx !== null && paneIdx !== null
        ? `${session}:${windowIdx}.${paneIdx}`
        : session
          ? `${session}:${rawPaneId}`
          : rawPaneId;

    panes.push({
      backend: /** @type {'tmux'} */ ('tmux'),
      paneId: rawPaneId,
      session,
      window: windowIdx,
      title,
      command,
      cwd,
      pid,
      active,
      label,
      agentStatus: null,
    });
  }
  return panes;
}

/**
 * Launch a command in tmux (`split`, `window`, or `session`).
 *
 * @param {string} cmd
 * @param {readonly string[]} [args]
 * @param {Record<string, any>} [opts]
 */
export async function launchTmux(cmd, args = [], opts = {}) {
  const binary = opts.binary || resolveMuxBinary('tmux', opts) || 'tmux';
  const mode = opts.mode || 'split';
  const env = opts.env || process.env;
  const insideTmux = Boolean(opts.insideTmux ?? (typeof env?.TMUX === 'string' && env.TMUX.trim()));
  const muxArgs = buildTmuxLaunchArgs({
    cmd,
    args,
    cwd: opts.cwd ?? null,
    mode,
    title: mode === 'window' ? (opts.title ?? null) : null,
    sessionName: opts.sessionName ?? null,
    detached: Boolean(opts.detached),
    insideTmux,
    safePath: typeof opts.safePath === 'string' ? opts.safePath : buildSafeMuxPath(opts),
    paneEnv: opts.paneEnv ?? null,
    direction: opts.direction,
    anchorPane: opts.anchorPane ?? null,
    printPaneId: Boolean(opts.printPaneId),
  });
  const argv = [binary, ...muxArgs];

  if (opts.dryRun) {
    return {
      ok: true,
      backend: /** @type {'tmux'} */ ('tmux'),
      mode,
      dryRun: true,
      argv,
      steps: [argv],
      paneId: null,
      error: null,
    };
  }

  const res = await runMuxCommand(binary, muxArgs, opts);
  return {
    ok: res.ok,
    backend: /** @type {'tmux'} */ ('tmux'),
    mode,
    dryRun: false,
    argv,
    steps: [argv],
    paneId: res.ok && opts.printPaneId ? res.stdout.trim() || null : null,
    error: res.ok ? null : (res.error || res.stderr.trim() || `tmux ${mode} failed`),
  };
}

/**
 * Open a right-side split pane in tmux for side-by-side Ask Agent handoff.
 *
 * @param {string} cmd
 * @param {readonly string[]} [args]
 * @param {Record<string, any>} [opts]
 */
export function openTmuxSplit(cmd, args = [], opts = {}) {
  return launchTmux(cmd, args, { ...opts, mode: 'split' });
}

/**
 * List live tmux panes across all sessions.
 *
 * @param {Record<string, any>} [opts]
 */
export async function listTmuxPanes(opts = {}) {
  const binary = opts.binary || resolveMuxBinary('tmux', opts);
  if (!binary) {
    return { ok: false, backend: /** @type {'tmux'} */ ('tmux'), panes: [], error: 'tmux binary not found' };
  }
  const muxArgs = ['list-panes', '-a', '-F', TMUX_LIST_FORMAT];
  const res = await runMuxCommand(binary, muxArgs, opts);
  if (!res.ok) {
    return {
      ok: false,
      backend: /** @type {'tmux'} */ ('tmux'),
      panes: [],
      error: res.error || res.stderr.trim() || 'tmux list-panes failed',
    };
  }
  return {
    ok: true,
    backend: /** @type {'tmux'} */ ('tmux'),
    panes: parseTmuxPanesOutput(res.stdout),
    error: null,
  };
}

/**
 * Focus/jump to a specific tmux pane, switching the invoking client across sessions
 * and windows so cross-session jumps land on the target pane.
 *
 * @param {string} paneId
 * @param {Record<string, any>} [opts]
 */
export async function focusTmuxPane(paneId, opts = {}) {
  const safeId = validatePaneId(paneId);
  const binary = opts.binary || resolveMuxBinary('tmux', opts);
  if (!binary) {
    return {
      ok: false,
      backend: /** @type {'tmux'} */ ('tmux'),
      paneId: safeId,
      argv: [],
      error: 'tmux binary not found',
    };
  }

  const switchArgs = ['switch-client', '-t', safeId];
  const switchRes = await runMuxCommand(binary, switchArgs, opts);
  if (!switchRes.ok) {
    return {
      ok: false,
      backend: /** @type {'tmux'} */ ('tmux'),
      paneId: safeId,
      argv: [binary, ...switchArgs],
      error: switchRes.error || switchRes.stderr.trim() || 'tmux switch-client failed',
    };
  }

  const windowArgs = ['select-window', '-t', safeId];
  const winRes = await runMuxCommand(binary, windowArgs, opts);
  if (!winRes.ok) {
    return {
      ok: false,
      backend: /** @type {'tmux'} */ ('tmux'),
      paneId: safeId,
      argv: [binary, ...windowArgs],
      error: winRes.error || winRes.stderr.trim() || 'tmux select-window failed',
    };
  }

  const selectArgs = ['select-pane', '-t', safeId];
  const res = await runMuxCommand(binary, selectArgs, opts);
  return {
    ok: res.ok,
    backend: /** @type {'tmux'} */ ('tmux'),
    paneId: safeId,
    argv: [binary, ...selectArgs],
    error: res.ok ? null : (res.error || res.stderr.trim() || 'tmux select-pane failed'),
  };
}

/**
 * Capture recent lines from a tmux pane, strictly redact secrets and home paths,
 * and enforce at most `lines` trailing lines.
 *
 * @param {string} paneId
 * @param {Record<string, any>} [opts]
 */
export async function peekTmuxPane(paneId, opts = {}) {
  const safeId = validatePaneId(paneId);
  const lines = validateLinesCount(opts.lines, 80, 500);
  const binary = opts.binary || resolveMuxBinary('tmux', opts);
  if (!binary) {
    return {
      ok: false,
      backend: /** @type {'tmux'} */ ('tmux'),
      paneId: safeId,
      text: '',
      redacted: true,
      lines,
      argv: [],
      error: 'tmux binary not found',
    };
  }

  // `-J` joins soft-wrapped rows, so a credential that wraps onto the next row stays on one
  // logical line and the redaction sees the key together with the value.
  const captureArgs = ['capture-pane', '-p', '-J', '-t', safeId, '-S', `-${lines}`];
  const res = await runMuxCommand(binary, captureArgs, opts);
  if (!res.ok) {
    return {
      ok: false,
      backend: /** @type {'tmux'} */ ('tmux'),
      paneId: safeId,
      text: '',
      redacted: true,
      lines,
      argv: [binary, ...captureArgs],
      error: res.error || res.stderr.trim() || 'tmux capture-pane failed',
    };
  }

  // `-S -<lines>` can start on a continuation row of a wrapped line, and nothing that tmux reports
  // in a second query (`#{history_size}`) is atomic with the capture. So the head is ALWAYS taken
  // as cut: redact fail-closed (`truncatedHead`), then discard the first logical line.
  // The redactor reads the first line too (a PEM header there marks the body as a secret).
  const redactedFull = redactThenDropLeadingLine(res.stdout, (input) =>
    redactSensitiveOutput(input, { homeDir: opts.homeDir, truncatedHead: true })
  );
  const splitLines = redactedFull.split('\n');
  // Drop a single trailing empty line produced by trailing newline before counting
  if (splitLines.length > 1 && splitLines[splitLines.length - 1] === '') {
    splitLines.pop();
  }
  const text = splitLines.length > lines ? splitLines.slice(-lines).join('\n') : splitLines.join('\n');
  return {
    ok: true,
    backend: /** @type {'tmux'} */ ('tmux'),
    paneId: safeId,
    text,
    redacted: true,
    lines,
    argv: [binary, ...captureArgs],
    error: null,
  };
}
