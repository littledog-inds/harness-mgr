// herdr 0.9.5+ multiplexer adapter (Issue #294)
// Matches real Herdr CLI layout & JSON envelope schemas:
//   - split:   `herdr pane split --direction right [--cwd <dir>]` -> `.result.pane.pane_id` -> `herdr pane run <pane_id> -- '<one shell-encoded command>'`
//   - window:  `herdr tab create [--cwd <dir>]` -> `.result.root_pane.pane_id` -> `herdr pane run <pane_id> -- '<one shell-encoded command>'`
//   - session: `herdr workspace create [--cwd <dir>]` -> `.result.root_pane.pane_id` -> `herdr pane run <pane_id> -- '<one shell-encoded command>'`
//   - list:    `herdr api snapshot` (`.result.snapshot`) -> `herdr pane list` -> `herdr agent list` -> `herdr pane process-info`
//   - focus:   `herdr agent focus <id>`
//   - peek:    `herdr pane read --source recent-unwrapped --lines <N> <id>` + mandatory redaction

import { redactSensitiveOutput } from '../redaction.js';
import { normalizeHerdrAgentStatus, pickMoreUrgentAgentStatus } from './agent-status.js';
import {
  buildSafeMuxPath,
  redactThenDropLeadingLine,
  resolveMuxBinary,
  runMuxCommand,
  safeJsonParse,
  validateCommandArgv,
  validateLinesCount,
  validatePaneId,
  validateSafeCwd,
} from './detect.js';

const HERDR_UNSAFE_SHELL_TEXT_RE = /[\0-\x1f\x7f\\]/;
const HERDR_PLAIN_WINDOWS_TOKEN_RE = /^[A-Za-z0-9_@+=:,./\\-]+$/;
const ALLOWED_PANE_ENV_KEYS = new Set(['HM_TROUBLESHOOT_SESSION_ACTIVE', 'HM_TROUBLESHOOT_SESSION_DIR', 'HM_CACHE_DIR']);

/**
 * Quote one word for a POSIX-style pane shell (sh, bash, zsh, fish). A backslash or a control
 * character is refused: fish reads `\` inside single quotes, and a newline submits early.
 *
 * @param {string} word
 * @returns {string}
 */
function quoteHerdrShellWord(word) {
  if (HERDR_UNSAFE_SHELL_TEXT_RE.test(word)) {
    throw new Error('herdr launch refused: the command has a backslash or a control character that the pane shell can read as syntax.');
  }
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the ONE command string that `herdr pane run <pane_id> <command>` submits to the pane
 * shell as text. Separate argv elements give no protection from that second parser, so the
 * complete command is encoded here.
 *
 * POSIX (`safePath` is a string): `PATH='<filtered>' '<cmd>' '<arg>' ...`. The pane has the
 * PATH of the herdr server, so the checkout-filtered PATH goes in as a shell assignment
 * prefix (not `env`, which reads an executable path with `=` as an assignment).
 * Windows (`safePath` is null): the pane shell is unknown (PowerShell or cmd), so only words
 * that need no quoting in either shell are accepted.
 *
 * Fails closed (throws, before any pane exists) when a word cannot be encoded safely or no
 * filtered PATH entry can be passed.
 *
 * @param {string} cmd
 * @param {readonly string[]} args
 * @param {string | null | undefined} safePath
 * @param {Record<string, string> | null | undefined} [paneEnv]
 * @returns {string}
 */
export function buildHerdrPaneCommand(cmd, args, safePath, paneEnv = null) {
  const words = [cmd, ...args];
  if (typeof safePath !== 'string' || !safePath.trim()) {
    if (paneEnv && typeof paneEnv === 'object') {
      for (const [k, v] of Object.entries(paneEnv)) {
        if (ALLOWED_PANE_ENV_KEYS.has(k) && typeof v === 'string' && v.trim()) {
          throw new Error(
            'herdr launch refused: on Windows herdr cannot forward pane environment markers safely; use full-screen handoff.'
          );
        }
      }
    }
    for (const word of words) {
      if (!HERDR_PLAIN_WINDOWS_TOKEN_RE.test(word)) {
        throw new Error('herdr launch refused: on Windows the command can have only plain path characters (no spaces or shell syntax).');
      }
    }
    return words.join(' ');
  }
  const dirs = safePath.split(':').filter((dir) => dir.startsWith('/') && !HERDR_UNSAFE_SHELL_TEXT_RE.test(dir));
  if (dirs.length === 0) {
    throw new Error('herdr launch refused: no PATH entry outside the checkout can be passed to the pane shell.');
  }
  const envPrefixes = [`PATH=${quoteHerdrShellWord(dirs.join(':'))}`];
  if (paneEnv && typeof paneEnv === 'object') {
    for (const [k, v] of Object.entries(paneEnv)) {
      if (!ALLOWED_PANE_ENV_KEYS.has(k) || typeof v !== 'string') continue;
      const trimmed = v.trim();
      if (!trimmed || HERDR_UNSAFE_SHELL_TEXT_RE.test(trimmed)) continue;
      envPrefixes.push(`${k}=${quoteHerdrShellWord(trimmed)}`);
    }
  }
  return [...envPrefixes, ...words.map(quoteHerdrShellWord)].join(' ');
}

/**
 * Build validated herdr argv steps for launching a command in a split pane, new tab (`window`),
 * or new workspace (`session`).
 *
 * @param {{
 *   cmd: string,
 *   args?: readonly string[],
 *   cwd?: string | null,
 *   mode?: 'split' | 'window' | 'session',
 *   paneId?: string | null,
 *   safePath?: string | null,
 *   paneEnv?: Record<string, string> | null,
 *   direction?: 'right' | 'down',
 *   anchorPane?: string | null,
 * }} params
 * @returns {{ primaryArgs: string[], runArgsTemplate: string[] }}
 */
export function buildHerdrLaunchPlanArgs(params) {
  const { cmd, args } = validateCommandArgv(params.cmd, params.args || []);
  const cwd = validateSafeCwd(params.cwd);
  const mode = params.mode || 'split';
  const targetPlaceholder = params.paneId ? validatePaneId(params.paneId) : '<pane-id>';
  const runArgsTemplate = ['pane', 'run', targetPlaceholder, '--', buildHerdrPaneCommand(cmd, args, params.safePath, params.paneEnv)];

  if (mode === 'split') {
    const anchorArgs = params.anchorPane ? ['--pane', validatePaneId(params.anchorPane)] : [];
    const splitArgs = ['pane', 'split', ...anchorArgs, '--direction', params.direction === 'down' ? 'down' : 'right'];
    if (cwd) splitArgs.push('--cwd', cwd);
    return { primaryArgs: splitArgs, runArgsTemplate };
  }

  if (mode === 'window') {
    const tabArgs = ['tab', 'create'];
    if (cwd) tabArgs.push('--cwd', cwd);
    return { primaryArgs: tabArgs, runArgsTemplate };
  }

  if (mode === 'session') {
    const wsArgs = ['workspace', 'create'];
    if (cwd) wsArgs.push('--cwd', cwd);
    return { primaryArgs: wsArgs, runArgsTemplate };
  }

  throw new Error(`Unsupported herdr launch mode "${mode}".`);
}

/**
 * Extract the created pane ID strictly from Herdr 0.9.5 creation responses:
 * - `pane split`:        `result.pane.pane_id` (or `pane.pane_id`)
 * - `tab create`:        `result.root_pane.pane_id` (or `root_pane.pane_id`)
 * - `workspace create`:  `result.root_pane.pane_id` (or `root_pane.pane_id`)
 * Never uses the outer API request `id` field!
 *
 * @param {string} stdout
 * @returns {string | null}
 */
function parseCreatedHerdrPaneId(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return null;
  const parsed = safeJsonParse(trimmed);
  if (parsed && typeof parsed === 'object') {
    if (parsed.ok === false) return null;
    const raw =
      parsed.result?.pane?.pane_id ??
      parsed.result?.pane?.paneId ??
      parsed.result?.root_pane?.pane_id ??
      parsed.result?.root_pane?.paneId ??
      parsed.result?.pane_id ??
      parsed.result?.paneId ??
      parsed.pane?.pane_id ??
      parsed.pane?.paneId ??
      parsed.root_pane?.pane_id ??
      parsed.root_pane?.paneId ??
      parsed.pane_id ??
      parsed.paneId ??
      null;
    if (raw !== undefined && raw !== null) {
      try {
        return validatePaneId(String(raw));
      } catch {
        return null;
      }
    }
    return null;
  }

  // Plain-text single-token fallback (only when response is not JSON and looks like a pane handle)
  const firstToken = trimmed.split(/\s+/)[0];
  if (firstToken && /^[A-Za-z0-9_:-]+$/.test(firstToken) && !firstToken.startsWith('-')) {
    try {
      return validatePaneId(firstToken);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Normalize a herdr pane/agent JSON record into a MuxPane entry.
 *
 * @param {any} item
 */
function normalizeHerdrItem(item) {
  if (!item || typeof item !== 'object') return null;
  const rawId = item.pane_id ?? item.paneId ?? item.agent_id ?? item.agentId ?? item.id;
  const paneId = rawId !== undefined && rawId !== null ? String(rawId).trim() : '';
  if (!paneId || paneId.startsWith('-')) return null;

  const session =
    (typeof item.workspace_id === 'string' && item.workspace_id.trim()) ||
    (typeof item.workspace === 'string' && item.workspace.trim()) ||
    (typeof item.session === 'string' && item.session.trim()) ||
    null;
  const rawWin = item.tab_id ?? item.tab ?? item.window;
  const windowVal =
    rawWin !== undefined && rawWin !== null && String(rawWin).trim()
      ? String(rawWin).trim()
      : null;
  const title =
    (typeof item.title === 'string' && item.title.trim()) ||
    (typeof item.label === 'string' && item.label.trim()) ||
    (typeof item.name === 'string' && item.name.trim()) ||
    null;
  const rawCmd =
    item.foreground_command ??
    item.process?.command ??
    item.process?.name ??
    item.command ??
    item.cmd ??
    item.agent_kind ??
    item.kind ??
    item.agent ??
    (typeof item.process === 'string' ? item.process : null);
  const command = typeof rawCmd === 'string' && rawCmd.trim() ? rawCmd.trim() : null;
  const cwd =
    (typeof item.cwd === 'string' && item.cwd.trim()) ||
    (typeof item.working_dir === 'string' && item.working_dir.trim()) ||
    (typeof item.dir === 'string' && item.dir.trim()) ||
    null;
  const rawPid =
    item.foreground_pid ??
    item.process?.pid ??
    item.pid ??
    item.process_pid ??
    item.processPid;
  const pidNum = Number(rawPid);
  const pid = Number.isInteger(pidNum) && pidNum > 0 ? pidNum : null;
  const active = Boolean(item.focused ?? item.active);
  const label = title && title !== paneId ? `${title} (${paneId})` : paneId;
  const agentStatus = normalizeHerdrAgentStatus(item);

  return {
    backend: /** @type {'herdr'} */ ('herdr'),
    paneId,
    session,
    window: windowVal,
    title,
    command,
    cwd,
    pid,
    active,
    label,
    agentStatus,
  };
}

/**
 * Extract pane/agent arrays from a parsed Herdr JSON envelope, distinguishing a recognized
 * Herdr snapshot/list payload (even when empty) from an unrecognized JSON response.
 *
 * @param {any} parsed
 * @returns {{ recognized: boolean, items: any[] }}
 */
function extractHerdrEnvelopeItems(parsed) {
  if (!parsed || typeof parsed !== 'object') return { recognized: false, items: [] };
  if (Array.isArray(parsed)) return { recognized: true, items: parsed };
  if (parsed.ok === false) return { recognized: false, items: [] };

  // Unwrap Herdr 0.9.5 documented envelopes:
  //   - `herdr api snapshot`: `{ ok: true, result: { snapshot: { panes: [...], agents: [...], workspaces: [...] } } }`
  //   - `herdr pane list`:    `{ ok: true, result: { panes: [...] } }`
  //   - `herdr agent list`:   `{ ok: true, result: { agents: [...] } }`
  const containers = [
    parsed.result?.snapshot,
    parsed.snapshot,
    parsed.result,
    parsed,
  ].filter((obj) => obj && typeof obj === 'object' && !Array.isArray(obj));

  let recognized = false;
  const items = [];

  for (const box of containers) {
    let foundHere = false;
    if (Array.isArray(box.panes)) {
      items.push(...box.panes);
      foundHere = true;
    }
    if (Array.isArray(box.agents)) {
      items.push(...box.agents);
      foundHere = true;
    }
    if (Array.isArray(box.workspaces)) {
      // Snapshot may nest panes inside workspaces -> tabs -> panes
      for (const ws of box.workspaces) {
        if (Array.isArray(ws?.panes)) items.push(...ws.panes);
        if (Array.isArray(ws?.tabs)) {
          for (const tab of ws.tabs) {
            if (Array.isArray(tab?.panes)) items.push(...tab.panes);
          }
        }
      }
      foundHere = true;
    }
    if (box.pane && typeof box.pane === 'object' && (box.pane.pane_id || box.pane.paneId)) {
      items.push(box.pane);
      foundHere = true;
    }
    if (foundHere) {
      recognized = true;
      break;
    }
  }

  return { recognized, items };
}

/**
 * Parse output from `herdr api snapshot`, `herdr pane list`, `herdr agent list`,
 * or `herdr pane process-info`, reporting whether the payload was recognized.
 *
 * @param {string} stdout
 */
function parseHerdrSnapshotResult(stdout) {
  const parsed = safeJsonParse(stdout);
  if (parsed) {
    const { recognized, items } = extractHerdrEnvelopeItems(parsed);
    if (!recognized) {
      return { recognized: false, panes: [] };
    }
    const byId = new Map();
    for (const item of items) {
      const norm = normalizeHerdrItem(item);
      if (!norm) continue;
      const prev = byId.get(norm.paneId);
      if (!prev) {
        byId.set(norm.paneId, norm);
      } else {
        // Merge complementary pane + agent records sharing the same paneId
        byId.set(norm.paneId, {
          ...prev,
          pid: prev.pid ?? norm.pid,
          command: prev.command || norm.command,
          title: prev.title || norm.title,
          cwd: prev.cwd || norm.cwd,
          session: prev.session || norm.session,
          window: prev.window || norm.window,
          active: prev.active || norm.active,
          agentStatus: pickMoreUrgentAgentStatus(prev.agentStatus, norm.agentStatus),
        });
      }
    }
    return { recognized: true, panes: [...byId.values()] };
  }

  // Fallback for tab/space-separated plain output (`<pane_id>\t<pid>\t<cmd>`)
  if (typeof stdout !== 'string' || !stdout.trim()) return { recognized: false, panes: [] };
  const out = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^(?:ID|PANE|AGENT)\b/i.test(line)) continue;
    const cols = line.includes('\t') ? line.split('\t') : line.split(/\s+/);
    if (cols.length < 2) continue;
    const paneId = cols[0].trim();
    if (!paneId || paneId.startsWith('-')) continue;
    const pidNum = Number(cols[1]);
    const pid = Number.isInteger(pidNum) && pidNum > 0 ? pidNum : null;
    const command = cols[2]?.trim() || (!pid ? cols[1].trim() : null);
    out.push({
      backend: /** @type {'herdr'} */ ('herdr'),
      paneId,
      session: null,
      window: null,
      title: null,
      command,
      cwd: null,
      pid,
      active: false,
      label: paneId,
      agentStatus: null,
    });
  }
  return { recognized: out.length > 0, panes: out };
}

/**
 * Launch a command in herdr by creating the requested layout target first
 * (`pane split`, `tab create`, or `workspace create`), validating the returned pane ID,
 * and running the command inside that new pane (`herdr pane run <pane_id> -- <cmd...>`).
 *
 * @param {string} cmd
 * @param {readonly string[]} [args]
 * @param {Record<string, any>} [opts]
 */
export async function launchHerdr(cmd, args = [], opts = {}) {
  const binary = opts.binary || resolveMuxBinary('herdr', opts) || 'herdr';
  const mode = opts.mode || 'split';
  const safePath = typeof opts.safePath === 'string' ? opts.safePath : buildSafeMuxPath(opts);
  const plan = buildHerdrLaunchPlanArgs({
    cmd,
    args,
    cwd: opts.cwd ?? null,
    mode,
    safePath,
    paneEnv: opts.paneEnv ?? null,
    direction: opts.direction,
    anchorPane: opts.anchorPane ?? null,
  });
  const firstStep = [binary, ...plan.primaryArgs];
  const secondStepTemplate = [binary, ...plan.runArgsTemplate];

  if (opts.dryRun) {
    return {
      ok: true,
      backend: /** @type {'herdr'} */ ('herdr'),
      mode,
      dryRun: true,
      argv: firstStep,
      steps: [firstStep, secondStepTemplate],
      paneId: null,
      error: null,
    };
  }

  const createRes = await runMuxCommand(binary, plan.primaryArgs, opts);
  if (!createRes.ok) {
    return {
      ok: false,
      backend: /** @type {'herdr'} */ ('herdr'),
      mode,
      dryRun: false,
      argv: firstStep,
      steps: [firstStep],
      paneId: null,
      error: createRes.error || createRes.stderr.trim() || `herdr ${mode} layout creation failed`,
    };
  }

  const newPaneId = parseCreatedHerdrPaneId(createRes.stdout);
  if (!newPaneId) {
    return {
      ok: false,
      backend: /** @type {'herdr'} */ ('herdr'),
      mode,
      dryRun: false,
      argv: firstStep,
      steps: [firstStep],
      paneId: null,
      error: `herdr ${plan.primaryArgs.slice(0, 2).join(' ')} succeeded without returning a valid pane_id`,
    };
  }

  // Reuse the planned command (including any validated paneEnv markers) instead of rebuilding it.
  const runArgs = ['pane', 'run', newPaneId, '--', plan.runArgsTemplate[4]];
  const runStep = [binary, ...runArgs];
  const runRes = await runMuxCommand(binary, runArgs, opts);
  if (runRes.ok) {
    return {
      ok: true,
      backend: /** @type {'herdr'} */ ('herdr'),
      mode,
      dryRun: false,
      argv: runStep,
      steps: [firstStep, runStep],
      paneId: newPaneId,
      error: null,
    };
  }

  // `pane run` failed: remove ONLY the layout entity this request created, so no empty pane,
  // tab, or workspace stays behind. Cleanup runs without the abort signal so a cancel still cleans up.
  const cleanupArgs = buildHerdrCleanupArgs(mode, createRes.stdout, newPaneId);
  const cleanupStep = [binary, ...cleanupArgs];
  const cleanupRes = await runMuxCommand(binary, cleanupArgs, { ...opts, signal: null });
  const runError = runRes.error || runRes.stderr.trim() || 'herdr pane run failed';
  return {
    ok: false,
    backend: /** @type {'herdr'} */ ('herdr'),
    mode,
    dryRun: false,
    argv: runStep,
    steps: [firstStep, runStep, cleanupStep],
    paneId: null,
    error: cleanupRes.ok
      ? runError
      : `${runError} (cleanup \`herdr ${cleanupArgs.join(' ')}\` also failed: ${cleanupRes.error || cleanupRes.stderr.trim() || 'unknown error'})`,
  };
}

/**
 * Build the `herdr ... close <id>` argv that removes the layout entity one launch created:
 * the new pane for `split`, the new tab (`result.tab.tab_id`) for `window`, and the new
 * workspace (`result.workspace.workspace_id`) for `session`. When the creation response has no
 * valid tab or workspace ID, the created root pane is closed instead.
 *
 * @param {string} mode
 * @param {string} createStdout
 * @param {string} newPaneId
 * @returns {string[]}
 */
export function buildHerdrCleanupArgs(mode, createStdout, newPaneId) {
  const parsed = safeJsonParse(String(createStdout || '').trim());
  const box = parsed && typeof parsed === 'object' ? (parsed.result && typeof parsed.result === 'object' ? parsed.result : parsed) : null;
  const pickId = (...raws) => {
    for (const raw of raws) {
      if (typeof raw !== 'string' && typeof raw !== 'number') continue;
      try {
        return validatePaneId(String(raw));
      } catch { /* invalid pane id candidate; try next */ }
    }
    return null;
  };
  if (mode === 'window') {
    const tabId = pickId(box?.tab?.tab_id, box?.tab?.tabId);
    if (tabId) return ['tab', 'close', tabId];
  } else if (mode === 'session') {
    const workspaceId = pickId(box?.workspace?.workspace_id, box?.workspace?.workspaceId);
    if (workspaceId) return ['workspace', 'close', workspaceId];
  }
  return ['pane', 'close', validatePaneId(newPaneId)];
}

/**
 * Open a right-side split handoff in herdr.
 *
 * @param {string} cmd
 * @param {readonly string[]} [args]
 * @param {Record<string, any>} [opts]
 */
export function openHerdrSplit(cmd, args = [], opts = {}) {
  return launchHerdr(cmd, args, { ...opts, mode: 'split' });
}

/**
 * List live panes/agents in herdr (`herdr api snapshot` -> `herdr pane list` -> `herdr agent list` -> `herdr pane process-info`).
 * Continues to fallback probes when a response is not a recognized Herdr snapshot/list envelope.
 *
 * @param {Record<string, any>} [opts]
 */
export async function listHerdrPanes(opts = {}) {
  const binary = opts.binary || resolveMuxBinary('herdr', opts);
  if (!binary) {
    return { ok: false, backend: /** @type {'herdr'} */ ('herdr'), panes: [], error: 'herdr binary not found' };
  }

  const probes = [
    ['api', 'snapshot'],
    ['pane', 'list'],
    ['agent', 'list'],
    ['pane', 'process-info'],
  ];

  let lastError = 'herdr list panes failed';
  for (const probeArgs of probes) {
    if (opts.signal?.aborted) break;
    const res = await runMuxCommand(binary, probeArgs, opts);
    if (res.ok) {
      const parsed = parseHerdrSnapshotResult(res.stdout);
      if (parsed.recognized) {
        return {
          ok: true,
          backend: /** @type {'herdr'} */ ('herdr'),
          panes: parsed.panes,
          error: null,
        };
      }
      lastError = `herdr ${probeArgs.join(' ')} returned unrecognized response`;
    } else if (res.error || res.stderr) {
      lastError = res.error || res.stderr.trim();
    }
  }

  return {
    ok: false,
    backend: /** @type {'herdr'} */ ('herdr'),
    panes: [],
    error: lastError,
  };
}

/**
 * Focus/jump to a specific herdr agent/pane (`herdr agent focus <id>`).
 *
 * @param {string} paneId
 * @param {Record<string, any>} [opts]
 */
export async function focusHerdrPane(paneId, opts = {}) {
  const safeId = validatePaneId(paneId);
  const binary = opts.binary || resolveMuxBinary('herdr', opts);
  if (!binary) {
    return {
      ok: false,
      backend: /** @type {'herdr'} */ ('herdr'),
      paneId: safeId,
      argv: [],
      error: 'herdr binary not found',
    };
  }

  const agentFocusArgs = ['agent', 'focus', safeId];
  const res = await runMuxCommand(binary, agentFocusArgs, opts);
  return {
    ok: res.ok,
    backend: /** @type {'herdr'} */ ('herdr'),
    paneId: safeId,
    argv: [binary, ...agentFocusArgs],
    error: res.ok ? null : (res.error || res.stderr.trim() || 'herdr agent focus failed'),
  };
}

/**
 * Read output from a herdr pane (`herdr pane read --lines <N> <id>`) and strictly redact secrets and home paths.
 *
 * @param {string} paneId
 * @param {Record<string, any>} [opts]
 */
export async function peekHerdrPane(paneId, opts = {}) {
  const safeId = validatePaneId(paneId);
  const lines = validateLinesCount(opts.lines, 80, 500);
  const binary = opts.binary || resolveMuxBinary('herdr', opts);
  if (!binary) {
    return {
      ok: false,
      backend: /** @type {'herdr'} */ ('herdr'),
      paneId: safeId,
      text: '',
      redacted: true,
      lines,
      argv: [],
      error: 'herdr binary not found',
    };
  }

  // `recent-unwrapped` joins soft-wrapped rows, so a credential that wraps onto the next row
  // stays on one logical line and the redaction sees the key together with the value.
  const readArgs = ['pane', 'read', '--source', 'recent-unwrapped', '--lines', String(lines), safeId];
  const res = await runMuxCommand(binary, readArgs, opts);
  if (!res.ok) {
    return {
      ok: false,
      backend: /** @type {'herdr'} */ ('herdr'),
      paneId: safeId,
      text: '',
      redacted: true,
      lines,
      argv: [binary, ...readArgs],
      error: res.error || res.stderr.trim() || 'herdr pane read failed',
    };
  }

  let rawText = res.stdout;
  const parsed = safeJsonParse(res.stdout);
  if (parsed && typeof parsed === 'object') {
    const unwrapped =
      parsed.result?.text ??
      parsed.result?.output ??
      parsed.result?.content ??
      parsed.text ??
      parsed.output ??
      parsed.content;
    if (typeof unwrapped === 'string') {
      rawText = unwrapped;
    }
  }

  // `--lines <N>` selects rendered rows BEFORE the unwrap, so the first logical line can have
  // lost its prefix: redact fail-closed with that line present (a PEM header there marks the
  // body as a secret), then discard it.
  const redactedFull = redactThenDropLeadingLine(rawText, (input) =>
    redactSensitiveOutput(input, { homeDir: opts.homeDir, truncatedHead: true })
  );
  const splitLines = redactedFull.split('\n');
  if (splitLines.length > 1 && splitLines[splitLines.length - 1] === '') {
    splitLines.pop();
  }
  const text = splitLines.length > lines ? splitLines.slice(-lines).join('\n') : splitLines.join('\n');
  return {
    ok: true,
    backend: /** @type {'herdr'} */ ('herdr'),
    paneId: safeId,
    text,
    redacted: true,
    lines,
    argv: [binary, ...readArgs],
    error: null,
  };
}
