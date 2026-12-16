// Unified terminal multiplexer adapter facade (Issue #294)
// Supports tmux, rex, herdr, and optional Windows Terminal (wt) launch fallback.
// Guarantees `shell: false`, strict arg validation, WT `;` escaping, and mandatory redaction on peek.

import path from 'node:path';
import { HARNESS_CATALOG } from '../catalog.js';
import { redactSensitiveOutput } from '../redaction.js';
import {
  LIVE_PANE_BACKENDS,
  SPLIT_HANDOFF_BACKENDS,
  collectExcludedCheckoutDirs,
  detectActiveMux,
  shouldUseSplitHandoff,
  isPathInsideExcludedCheckout,
  resolveMuxBinary,
  buildSafeMuxPath,
  runMuxCommand,
  validateCommandArgv,
  validatePaneId,
  validateSafeCwd,
} from './detect.js';
import {
  buildTmuxLaunchArgs,
  escapeTmuxArg,
  escapeTmuxCwd,
  focusTmuxPane,
  launchTmux,
  listTmuxPanes,
  openTmuxSplit,
  peekTmuxPane,
} from './tmux.js';
import {
  buildRexLaunchArgs,
  focusRexPane,
  launchRex,
  listRexPanes,
  openRexSplit,
  peekRexPane,
} from './rex.js';
import {
  buildHerdrLaunchPlanArgs,
  focusHerdrPane,
  launchHerdr,
  listHerdrPanes,
  openHerdrSplit,
  peekHerdrPane,
} from './herdr.js';
import {
  AGENT_APP_HARNESS_ALIASES,
  AGENT_STATUS_ORDER,
  countBlockedMuxPanes,
  findFirstBlockedMuxPaneIndex,
  formatAgentStatusPlainLabel,
  formatCliAgentStatusBadge,
  formatTuiAgentStatusBadge,
  normalizeAgentStatus,
  normalizeHerdrAgentStatus,
  parseRexProgramStatusOutput,
  pickMoreUrgentAgentStatus,
  resolvePreservedMuxPaneIndex,
  sortMuxPanesByUrgency,
} from './agent-status.js';

export {
  detectActiveMux,
  shouldUseSplitHandoff,
  resolveMuxBinary,
  buildSafeMuxPath,
  collectExcludedCheckoutDirs,
  isPathInsideExcludedCheckout,
  validatePaneId,
  validateCommandArgv,
  validateSafeCwd,
};
export { buildTmuxLaunchArgs, escapeTmuxArg, escapeTmuxCwd, buildRexLaunchArgs, buildHerdrLaunchPlanArgs };
export {
  AGENT_STATUS_ORDER,
  countBlockedMuxPanes,
  findFirstBlockedMuxPaneIndex,
  formatAgentStatusPlainLabel,
  formatCliAgentStatusBadge,
  formatTuiAgentStatusBadge,
  normalizeAgentStatus,
  normalizeHerdrAgentStatus,
  parseRexProgramStatusOutput,
  pickMoreUrgentAgentStatus,
  resolvePreservedMuxPaneIndex,
  sortMuxPanesByUrgency,
};

/**
 * Encode a value for Windows Terminal (`wt.exe`) CLI parsing, where `;` separates
 * chained terminal actions even after `--`. Escapes literal `;` as `\;`, and rejects
 * values containing `\;` (backslash immediately preceding `;`) that cannot be
 * represented unambiguously across Windows Terminal parser versions.
 *
 * @param {string} raw
 * @returns {string}
 */
export function escapeWindowsTerminalArg(raw) {
  const str = String(raw ?? '');
  if (str.includes('\\;')) {
    throw new Error('Windows Terminal cannot safely pass an argument containing literal "\\;".');
  }
  // Windows Terminal treats only `\;` as an escape; other backslashes are literal (path
  // separators) and must not be doubled. `\;` input is rejected above, so this is unambiguous.
  return str.split(';').join('\\;');
}

/**
 * Build Windows Terminal (`wt`) fallback launch args (`split-pane` / `new-tab`),
 * escaping Windows Terminal `;` action separators in `cwd`, `cmd`, and `args`.
 *
 * @param {{ cmd: string, args?: readonly string[], cwd?: string | null, mode?: 'split' | 'window' | 'session' }} params
 * @returns {string[]}
 */
export function buildWindowsTerminalLaunchArgs(params) {
  const { cmd, args } = validateCommandArgv(params.cmd, params.args || []);
  const cwd = validateSafeCwd(params.cwd);
  const mode = params.mode || 'split';
  // `-w 0` targets the current window; `-w -1` always opens a new window (`session` mode)
  const argv = ['-w', mode === 'session' ? '-1' : '0', mode === 'split' ? 'split-pane' : 'new-tab'];
  if (cwd) argv.push('-d', escapeWindowsTerminalArg(cwd));
  argv.push('--', escapeWindowsTerminalArg(cmd), ...args.map(escapeWindowsTerminalArg));
  return argv;
}

/**
 * Launch a command in Windows Terminal fallback (`wt`).
 *
 * @param {string} cmd
 * @param {readonly string[]} [args]
 * @param {Record<string, any>} [opts]
 */
async function launchWindowsTerminal(cmd, args = [], opts = {}) {
  const binary = opts.binary || resolveMuxBinary('wt', opts) || 'wt';
  const mode = opts.mode || 'split';
  const muxArgs = buildWindowsTerminalLaunchArgs({ cmd, args, cwd: opts.cwd ?? null, mode });
  const argv = [binary, ...muxArgs];
  if (opts.dryRun) {
    return {
      ok: true,
      backend: /** @type {'wt'} */ ('wt'),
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
    backend: /** @type {'wt'} */ ('wt'),
    mode,
    dryRun: false,
    argv,
    steps: [argv],
    paneId: null,
    error: res.ok ? null : (res.error || res.stderr.trim() || 'wt launch failed'),
  };
}

/**
 * Launch a command into the active/detected multiplexer (or specified backend).
 *
 * @param {string} cmd
 * @param {readonly string[]} [args]
 * @param {{
 *   mode?: 'split' | 'window' | 'session',
 *   cwd?: string | null,
 *   title?: string | null,
 *   sessionName?: string | null,
 *   dryRun?: boolean,
 *   backend?: 'tmux' | 'rex' | 'herdr' | 'wt' | null,
 *   mux?: Awaited<ReturnType<typeof detectActiveMux>> | null,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   fs?: any,
 *   signal?: AbortSignal | null,
 *   timeoutMs?: number,
 *   runner?: (cmd: string, args: readonly string[], runOpts: Record<string, any>) => any,
 *   resolveBinary?: (name: string, opts?: Record<string, any>) => string | null,
 *   binaries?: Record<string, string | null>,
 * }} [opts]
 */
export async function launchInMux(cmd, args = [], opts = {}) {
  const validated = validateCommandArgv(cmd, args);
  const safeCwd = validateSafeCwd(opts.cwd);
  const mode = opts.mode || 'split';

  const mux = opts.mux || (opts.backend ? null : await detectActiveMux(opts));
  const backend = opts.backend || (mux?.active ? mux.backend : null);
  const binary =
    (mux && mux.backend === backend && mux.binary) ||
    (backend ? resolveMuxBinary(backend, opts) : null);

  if (!backend) {
    const directArgv = [validated.cmd, ...validated.args];
    return {
      ok: false,
      fallback: true,
      backend: null,
      mode,
      dryRun: Boolean(opts.dryRun),
      argv: directArgv,
      steps: [directArgv],
      paneId: null,
      error: 'No active multiplexer detected.',
    };
  }

  const callOpts = { ...opts, cwd: safeCwd, mode, binary };
  if (backend === 'tmux') return launchTmux(validated.cmd, validated.args, callOpts);
  if (backend === 'rex') return launchRex(validated.cmd, validated.args, callOpts);
  if (backend === 'herdr') return launchHerdr(validated.cmd, validated.args, callOpts);
  if (backend === 'wt') return launchWindowsTerminal(validated.cmd, validated.args, callOpts);

  throw new Error(`Unsupported multiplexer backend "${backend}".`);
}

/**
 * Open a side-by-side right split handoff for Ask Agent when inside an active
 * `rex`, `tmux`, or `herdr` session. Returns `{ ok: false, fallback: true }`
 * when no split-capable mux is active so callers fall back cleanly to full-screen handoff.
 *
 * @param {string} cmd
 * @param {readonly string[]} [args]
 * @param {Record<string, any>} [opts]
 */
export async function openSplitHandoff(cmd, args = [], opts = {}) {
  const validated = validateCommandArgv(cmd, args);
  const safeCwd = validateSafeCwd(opts.cwd);
  const mux = opts.mux || (await detectActiveMux({ ...opts, includeFallback: false }));

  if (!mux?.active || !mux.backend || !SPLIT_HANDOFF_BACKENDS.has(mux.backend)) {
    return {
      ok: false,
      supported: false,
      fallback: true,
      backend: null,
      mode: 'split',
      dryRun: Boolean(opts.dryRun),
      argv: [validated.cmd, ...validated.args],
      steps: [[validated.cmd, ...validated.args]],
      paneId: null,
      reason: 'No active rex, tmux, or herdr session detected — falling back to full-screen handoff.',
      error: null,
    };
  }

  const callOpts = { ...opts, cwd: safeCwd, binary: mux.binary || undefined };
  let res;
  if (mux.backend === 'rex') {
    res = await openRexSplit(validated.cmd, validated.args, callOpts);
  } else if (mux.backend === 'tmux') {
    res = await openTmuxSplit(validated.cmd, validated.args, callOpts);
  } else {
    res = await openHerdrSplit(validated.cmd, validated.args, callOpts);
  }

  return {
    ...res,
    supported: true,
    fallback: !res.ok,
    reason: res.ok ? `Opened right split in ${mux.backend}` : (res.error || `${mux.backend} split failed`),
  };
}

/**
 * List live panes across detected split-capable multiplexers (`tmux`, `rex`, `herdr`).
 *
 * @param {Record<string, any>} [opts]
 */
export async function listLiveMuxPanes(opts = {}) {
  if (opts.signal?.aborted) {
    return { ok: false, backend: null, backends: [], panes: [], error: 'aborted' };
  }
  const mux = opts.mux || (await detectActiveMux({ ...opts, includeFallback: false }));
  if (opts.signal?.aborted) {
    return { ok: false, backend: null, backends: [], panes: [], error: 'aborted' };
  }

  const activeBackends = Array.isArray(mux?.detected)
    ? mux.detected.filter((d) => d.active && LIVE_PANE_BACKENDS.has(d.backend))
    : mux?.active && mux.backend && LIVE_PANE_BACKENDS.has(mux.backend)
      ? [{ backend: mux.backend, binary: mux.binary }]
      : [];

  if (activeBackends.length === 0) {
    return { ok: true, backend: null, backends: [], panes: [], error: null };
  }

  const results = await Promise.all(
    activeBackends.map((entry) => {
      const callOpts = { ...opts, binary: entry.binary || undefined };
      if (entry.backend === 'tmux') return listTmuxPanes(callOpts);
      if (entry.backend === 'rex') return listRexPanes(callOpts);
      return listHerdrPanes(callOpts);
    })
  );

  const panes = [];
  const backends = [];
  for (const res of results) {
    if (res.ok) {
      backends.push(res.backend);
      panes.push(...res.panes);
    }
  }

  return {
    ok: backends.length > 0,
    backend: mux.backend && LIVE_PANE_BACKENDS.has(mux.backend) ? mux.backend : (backends[0] || null),
    backends,
    panes,
    error: backends.length > 0 ? null : (results.find((r) => r.error)?.error || null),
  };
}

/**
 * Focus/jump to a live mux pane by backend and pane ID.
 *
 * @param {'tmux' | 'rex' | 'herdr'} backend
 * @param {string} paneId
 * @param {Record<string, any>} [opts]
 */
export async function focusMuxPane(backend, paneId, opts = {}) {
  const safeId = validatePaneId(paneId);
  if (backend === 'tmux') return focusTmuxPane(safeId, opts);
  if (backend === 'rex') return focusRexPane(safeId, opts);
  if (backend === 'herdr') return focusHerdrPane(safeId, opts);
  throw new Error(`Unsupported multiplexer backend "${backend}" for focus.`);
}

/**
 * Capture recent lines from a live mux pane with mandatory secret and path redaction.
 *
 * @param {'tmux' | 'rex' | 'herdr'} backend
 * @param {string} paneId
 * @param {Record<string, any>} [opts]
 */
export async function peekMuxPane(backend, paneId, opts = {}) {
  const safeId = validatePaneId(paneId);
  let res;
  if (backend === 'tmux') res = await peekTmuxPane(safeId, opts);
  else if (backend === 'rex') res = await peekRexPane(safeId, opts);
  else if (backend === 'herdr') res = await peekHerdrPane(safeId, opts);
  else throw new Error(`Unsupported multiplexer backend "${backend}" for peek.`);

  // Defense-in-depth: guarantee output is ALWAYS passed through src/redaction.js
  return {
    ...res,
    text: res.text ? redactSensitiveOutput(res.text, { homeDir: opts.homeDir }) : '',
    redacted: true,
  };
}

/**
 * Normalize a command/process basename for secondary matching when a pane hosts a running harness.
 *
 * @param {string | null | undefined} raw
 * @returns {string}
 */
function normalizeCommandKey(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const firstTok = raw.trim().split(/\s+/)[0];
  const base = path.win32.basename(firstTok).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

/**
 * Join running harness PIDs from `scanRunningProcesses()` with live multiplexer panes.
 * Prefers exact PID matches, preserves the actual process executable name for `cmdPs` row indexing
 * (separately from the catalog display name), and falls back to command-name matching only for
 * harnesses confirmed running in `procInfo`.
 *
 * @param {any} procInfo
 * @param {readonly any[]} panes
 * @param {{ harnesses?: readonly any[] }} [opts]
 */
export function joinProcessesWithMuxPanes(procInfo, panes, opts = {}) {
  const paneList = Array.isArray(panes) ? panes : [];
  /** @type {Array<any>} */
  const matchedPanes = [];
  /** @type {Map<string, Array<any>>} */
  const panesByHarness = new Map();
  /** @type {Map<string, Array<any>>} */
  const panesByProcessName = new Map();

  if (!procInfo || paneList.length === 0) {
    return { matchedPanes, panesByHarness, panesByProcessName };
  }

  const catalog = Array.isArray(opts.harnesses) && opts.harnesses.length > 0 ? opts.harnesses : HARNESS_CATALOG;
  const cmdToHarnessId = new Map();
  const harnessNameById = new Map();
  for (const h of catalog) {
    if (!h || typeof h.id !== 'string') continue;
    harnessNameById.set(h.id, h.name || h.id);
    for (const cName of h.commands || []) {
      const key = normalizeCommandKey(cName);
      if (key) cmdToHarnessId.set(key, h.id);
    }
    const idKey = normalizeCommandKey(h.id);
    if (idKey && !cmdToHarnessId.has(idKey)) cmdToHarnessId.set(idKey, h.id);
  }

  /** @type {Map<number, { harnessId: string | null, processName: string, harnessName: string | null, ramBytes: number }>} */
  const pidIndex = new Map();

  // Index `activeProcesses` FIRST so every PID retains its actual process executable name (e.g. `codex`)
  // instead of being overwritten by the catalog display name (e.g. `OpenAI Codex CLI`).
  for (const proc of Array.isArray(procInfo.activeProcesses) ? procInfo.activeProcesses : []) {
    const procKey = normalizeCommandKey(proc?.name);
    const inferredHarnessId = proc?.harnessId || (procKey ? cmdToHarnessId.get(procKey) || null : null);
    const displayName = inferredHarnessId ? harnessNameById.get(inferredHarnessId) || null : null;
    for (const pid of Array.isArray(proc?.pids) ? proc.pids : []) {
      if (Number.isInteger(pid) && pid > 0 && !pidIndex.has(pid)) {
        pidIndex.set(pid, {
          harnessId: inferredHarnessId,
          processName: proc.name || inferredHarnessId || 'unknown',
          harnessName: displayName,
          ramBytes: proc.ramBytes || 0,
        });
      }
    }
  }

  // Enrich harnessId/ramBytes from `pidsByHarness`, and add any PIDs not present in `activeProcesses`
  if (procInfo.pidsByHarness instanceof Map) {
    for (const [harnessId, pids] of procInfo.pidsByHarness.entries()) {
      const rt = procInfo.byHarness instanceof Map ? procInfo.byHarness.get(harnessId) : null;
      const ramBytes = rt?.ramBytes || 0;
      const displayName = harnessNameById.get(harnessId) || harnessId;
      for (const pid of pids || []) {
        if (!Number.isInteger(pid) || pid <= 0) continue;
        const existing = pidIndex.get(pid);
        if (existing) {
          existing.harnessId = existing.harnessId || harnessId;
          existing.harnessName = existing.harnessName || displayName;
          if (!existing.ramBytes && ramBytes) existing.ramBytes = ramBytes;
        } else {
          pidIndex.set(pid, {
            harnessId,
            processName: harnessId,
            harnessName: displayName,
            ramBytes,
          });
        }
      }
    }
  }

  const runningHarnessIds = new Set();
  if (procInfo.byHarness instanceof Map) {
    for (const [id, info] of procInfo.byHarness.entries()) {
      if (info?.running) runningHarnessIds.add(id);
    }
  }
  const activeProcByKey = new Map();
  for (const proc of Array.isArray(procInfo.activeProcesses) ? procInfo.activeProcesses : []) {
    const k = normalizeCommandKey(proc?.name);
    if (k) activeProcByKey.set(k, proc);
  }

  for (const pane of paneList) {
    if (!pane || typeof pane !== 'object' || !pane.paneId || !pane.backend) continue;
    const agentStatus = pane.backend === 'tmux' ? null : normalizeAgentStatus(pane.agentStatus);
    let match = null;
    let matchType = /** @type {'pid' | 'command'} */ ('pid');

    if (Number.isInteger(pane.pid) && pane.pid > 0 && pidIndex.has(pane.pid)) {
      match = pidIndex.get(pane.pid);
      matchType = 'pid';
    } else {
      const cmdKey = normalizeCommandKey(pane.command);
      const cmdHarnessId = cmdKey ? cmdToHarnessId.get(cmdKey) || null : null;
      const appKey = normalizeCommandKey(agentStatus?.app);
      const appHarnessId = appKey ? AGENT_APP_HARNESS_ALIASES[appKey] || cmdToHarnessId.get(appKey) || null : null;
      const runningHarnessId =
        (cmdHarnessId && runningHarnessIds.has(cmdHarnessId) ? cmdHarnessId : null) ||
        (appHarnessId && runningHarnessIds.has(appHarnessId) ? appHarnessId : null);
      if (runningHarnessId) {
        const rt = procInfo.byHarness instanceof Map ? procInfo.byHarness.get(runningHarnessId) : null;
        const activeProc = (cmdKey && activeProcByKey.get(cmdKey)) || activeProcByKey.get(runningHarnessId) || null;
        match = {
          harnessId: runningHarnessId,
          processName: activeProc?.name || cmdKey || runningHarnessId,
          harnessName: harnessNameById.get(runningHarnessId) || runningHarnessId,
          ramBytes: rt?.ramBytes || activeProc?.ramBytes || 0,
        };
        matchType = 'command';
      } else if (cmdKey && activeProcByKey.has(cmdKey)) {
        const activeProc = activeProcByKey.get(cmdKey);
        match = {
          harnessId: cmdHarnessId || null,
          processName: activeProc.name,
          harnessName: cmdHarnessId ? harnessNameById.get(cmdHarnessId) || null : null,
          ramBytes: activeProc.ramBytes || 0,
        };
        matchType = 'command';
      }
    }

    if (!match) continue;

    const joinedEntry = {
      backend: pane.backend,
      paneId: pane.paneId,
      session: pane.session || null,
      ...(pane.sessionId ? { sessionId: pane.sessionId } : {}),
      window: pane.window || null,
      label: pane.label || pane.paneId,
      displayLabel: `${pane.backend} ${pane.label || pane.paneId}`,
      pid: pane.pid ?? null,
      command: pane.command || null,
      title: pane.title || null,
      cwd: pane.cwd || null,
      active: Boolean(pane.active),
      agentStatus,
      harnessId: match.harnessId,
      processName: match.processName,
      harnessName: match.harnessName || null,
      ramBytes: match.ramBytes,
      matchType,
    };
    matchedPanes.push(joinedEntry);

    if (match.harnessId) {
      const list = panesByHarness.get(match.harnessId) || [];
      list.push(joinedEntry);
      panesByHarness.set(match.harnessId, list);
    }
    const indexedKeys = new Set();
    const pNameKey = normalizeCommandKey(match.processName);
    if (pNameKey) indexedKeys.add(pNameKey);
    const rawNameLower = String(match.processName || '').toLowerCase();
    if (rawNameLower) indexedKeys.add(rawNameLower);
    for (const key of indexedKeys) {
      const list = panesByProcessName.get(key) || [];
      list.push(joinedEntry);
      panesByProcessName.set(key, list);
    }
  }

  const sortedMatchedPanes = sortMuxPanesByUrgency(matchedPanes);
  for (const [k, list] of panesByHarness.entries()) {
    panesByHarness.set(k, sortMuxPanesByUrgency(list));
  }
  for (const [k, list] of panesByProcessName.entries()) {
    panesByProcessName.set(k, sortMuxPanesByUrgency(list));
  }

  return { matchedPanes: sortedMatchedPanes, panesByHarness, panesByProcessName };
}
