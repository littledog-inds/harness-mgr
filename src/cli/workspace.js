// `hm workspace <list|up>` (Issue #301): open a declarative pane layout in rex, tmux, or herdr.
// hm only creates the panes through the mux adapters; it does not supervise what runs in them.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asciiVerbatim, c } from '../ansi.js';
import { getEffectiveCatalog } from '../catalog.js';
import { loadConfigReadOnly } from '../config.js';
import { isExecutableFile } from '../fs-safe.js';
import {
  collectExcludedCheckoutDirs,
  detectActiveMux,
  isPathInsideExcludedCheckout,
  launchInMux,
  validatePaneId,
} from '../mux/index.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../platform.js';
import {
  PANE_COMMANDS,
  WorkspaceConfigError,
  listWorkspaceLayouts,
  loadRepoWorkspaceConfig,
  resolveWorkspaceLayout,
} from '../workspace-layout.js';
import { formatArgvPreview, preflightHarnessBinary, validateLaunchCwd } from './launch.js';
import {
  CliError,
  canPromptInteractively,
  cleanSingleLine,
  findCommandSpec,
  isDryRun,
  promptConfirm,
  sanitizeCliErrorText,
  throwIfAborted,
} from './shared.js';

const HM_BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const LAYOUT_BACKENDS = new Set(['rex', 'tmux', 'herdr']);
const SPLIT_DIRECTIONS = { right: 'right', bottom: 'down' };
// Stands in for the main pane ID, which only exists after the first adapter call
const MAIN_PANE_PLACEHOLDER = '__hm_main_pane__';

function usageError(message) {
  const spec = findCommandSpec('workspace');
  return new CliError(message, { exitCode: 2, code: 'INVALID_ARGUMENT', usage: spec?.usage, hint: "Run 'hm workspace --help' for details." });
}

function withConfigErrors(fn) {
  try {
    return fn();
  } catch (err) {
    if (!(err instanceof WorkspaceConfigError)) throw err;
    throw new CliError(err.message, {
      exitCode: 2,
      code: 'INVALID_WORKSPACE_CONFIG',
      hint: "See 'Workspace layouts' in docs/cli-reference.md for the schema.",
    });
  }
}

/** Data (a path, a command line) on one line, kept character for character under `--ascii`. */
function literal(text) {
  return asciiVerbatim(cleanSingleLine(text));
}

/** `cmd.exe` under the kernel-reported system root; `SystemRoot` in the environment is not trusted. */
function windowsSystemShell(systemRootFs) {
  const fsOps = systemRootFs || fs;
  const root = resolveAuthoritativeWindowsSystemRoot(systemRootFs ? { fs: systemRootFs } : {});
  const shell = root ? `${root}\\System32\\cmd.exe` : null;
  let found = false;
  try {
    found = Boolean(shell && fsOps.statSync(shell).isFile());
  } catch { /* missing or unreadable cmd.exe is reported as CliError below */ }
  if (!found) {
    throw new CliError('Cannot verify the Windows system shell, so the `shell` pane cannot start.', {
      exitCode: 1,
      code: 'SHELL_NOT_FOUND',
    });
  }
  return shell;
}

/** The user's shell, never one that lives inside the checkout. */
function trustedShell(env, platform, cwd, processCwd, systemRootFs) {
  if (platform === 'win32') return windowsSystemShell(systemRootFs);
  const shell = env.SHELL;
  const excluded = collectExcludedCheckoutDirs({ env, platform, cwd, processCwd }, fs, false);
  // A pane with a missing shell closes at once, after tmux already reported success
  return shell && path.posix.isAbsolute(shell) && isExecutableFile(shell) && !isPathInsideExcludedCheckout(shell, excluded, fs, false)
    ? shell
    : '/bin/sh';
}

/** Turn each pane into a concrete `[cmd, ...args]`; a missing harness fails before any pane exists. */
async function resolvePaneCommands(panes, { catalog, env, platform, cwd, processCwd, signal, config, deps }) {
  const preflightFn = deps.preflightHarnessBinary || preflightHarnessBinary;
  const out = [];
  for (const pane of panes) {
    throwIfAborted(signal);
    let argv;
    if (pane.kind === 'command') {
      argv =
        pane.id === 'hm'
          ? [process.execPath, HM_BIN]
          : pane.id === 'test-watch'
            ? [process.execPath, '--test', '--watch']
            : [trustedShell(env, platform, cwd, processCwd, deps.systemRootFs)];
    } else {
      // Exact ID only: another entry can list this ID as a command alias
      const entry = catalog.find((h) => h.id === pane.id);
      const found = entry ? await preflightFn(entry, { env, platform, cwd, processCwd, signal, config }) : null;
      if (!found?.ok || !found.launchCmd) {
        throw new CliError(found?.reason || `Harness "${pane.id}" is not available.`, {
          exitCode: 1,
          code: 'HARNESS_NOT_INSTALLED',
          hint: `Run 'hm install ${pane.id}' or 'hm doctor ${pane.id}', or use another layout.`,
        });
      }
      argv = [found.launchCmd, ...(found.launchPrefixArgs || [])];
    }
    out.push({ position: pane.position, kind: pane.kind, id: pane.id, argv });
  }
  return out;
}

function describePane(pane) {
  const note = pane.kind === 'command' ? ` — ${PANE_COMMANDS[pane.id]}` : '';
  return `  ${c.gray(`${pane.position}:`.padEnd(8))} ${pane.kind} ${c.bold(pane.id)}${note}\n           ${literal(formatArgvPreview(pane.argv))}`;
}

/** One adapter call for a pane: `main` opens a new window/tab, the others split off it. */
function openPane(pane, anchorPane, launchFn, opts) {
  const [cmd, ...args] = pane.argv;
  const isMain = pane.position === 'main';
  return launchFn(cmd, args, {
    ...opts,
    mode: isMain ? 'window' : 'split',
    printPaneId: true,
    ...(isMain ? {} : { direction: SPLIT_DIRECTIONS[pane.position], anchorPane, anchorBlock: anchorPane }),
  });
}

function adapterRejection(err) {
  return new CliError(`The multiplexer adapter refused this layout: ${sanitizeCliErrorText(err?.message || String(err))}`, {
    exitCode: 1,
    code: 'LAUNCH_FAILED',
  });
}

/**
 * @feature subprocess
 * @boundary Repo-defined layouts need explicit confirmation (prompt or `--yes`) before any pane runs; panes start only through the shell-free mux adapters.
 * @param {any} ctx
 * @param {Record<string, any> | null} [deps]
 */
export async function cmdWorkspace(ctx, deps = null) {
  const d = deps || {};
  const { flags, positional, signal } = ctx;
  throwIfAborted(signal);
  const isJson = flags.has('--json');
  const dryRun = isDryRun(ctx);
  const assumeYes = flags.has('--yes') || flags.has('-y');
  const env = d.env || process.env;
  const platform = d.platform || process.platform;
  const write = d.writeStdout || ((s) => console.log(s));
  const emit = (payload, lines) => {
    write(isJson ? JSON.stringify(payload, null, 2) : lines.join('\n'));
    return payload;
  };

  const action = String(positional[0] || 'list').toLowerCase();
  if (action !== 'list' && action !== 'up') {
    throw usageError(`Unknown workspace action "${cleanSingleLine(action)}" (use list or up).`);
  }
  const maxArgs = action === 'up' ? 2 : 1;
  if (positional.length > maxArgs) {
    throw usageError(`Unexpected argument "${cleanSingleLine(positional[maxArgs])}".`);
  }

  const processCwd = d.cwd || process.cwd();
  const startDir = validateLaunchCwd(ctx.cliCwd, { cwd: processCwd });
  const config = loadConfigReadOnly();
  const catalog = d.catalog || getEffectiveCatalog(config.customHarnesses);
  const repo = withConfigErrors(() => loadRepoWorkspaceConfig(startDir, { catalog }));

  if (action === 'list') {
    const layouts = listWorkspaceLayouts(repo);
    return emit({ ok: true, configPath: repo.path, default: repo.config?.default ?? null, layouts }, [
      c.bold('Workspace layouts'),
      ...layouts.map(
        (l) =>
          `  ${c.bold(l.name.padEnd(12))} ${c.gray(`[${l.origin}]`)} ${l.panes.map((p) => `${p.position}=${p.id}`).join(' ')}${l.description ? `\n               ${l.description}` : ''}`
      ),
      '',
      repo.path ? `Repo config: ${literal(repo.path)}` : 'No .hm-workspace.json in this repo.',
    ]);
  }

  const layout = withConfigErrors(() => resolveWorkspaceLayout(positional[1] || null, repo));
  // A repo layout starts where its config lives; a built-in one starts where the user asked
  const paneCwd = layout.origin === 'repo' ? repo.root : startDir;
  const panes = await resolvePaneCommands(layout.panes, {
    catalog,
    env,
    platform,
    cwd: paneCwd,
    processCwd,
    signal,
    config,
    deps: d,
  });

  const detect = d.detectActiveMux || detectActiveMux;
  const mux = await detect({ env, platform, cwd: paneCwd, processCwd, signal, includeFallback: false });
  throwIfAborted(signal);
  const backend = mux?.active && mux.inSessionEnv && LAYOUT_BACKENDS.has(mux.backend) ? mux.backend : null;
  if (!backend && !dryRun) {
    throw new CliError('`hm workspace up` needs to run inside a rex, tmux, or herdr session.', {
      exitCode: 1,
      code: 'NO_MULTIPLEXER',
      hint: 'Start a session first, or pass `--dry-run` to preview the layout.',
    });
  }

  const launchFn = d.launchInMux || launchInMux;
  const launchOpts = {
    mux,
    backend,
    cwd: paneCwd,
    processCwd,
    env,
    platform,
    signal,
    runner: d.runner,
    binaries: d.binaries,
    title: layout.name,
  };

  // Plan every pane first, so an adapter that cannot encode one fails before anything opens
  const planned = [];
  for (const pane of panes) {
    if (!backend) {
      planned.push({ ...pane, steps: [pane.argv], paneId: null });
      continue;
    }
    let plan;
    try {
      plan = await openPane(pane, MAIN_PANE_PLACEHOLDER, launchFn, { ...launchOpts, dryRun: true });
    } catch (err) {
      throw adapterRejection(err);
    }
    const steps = plan.steps.map((step) => step.map((tok) => (tok === MAIN_PANE_PLACEHOLDER ? '<main-pane-id>' : tok)));
    planned.push({ ...pane, steps, paneId: null });
  }

  const base = { layout: layout.name, origin: layout.origin, configPath: layout.origin === 'repo' ? repo.path : null, cwd: paneCwd, backend };
  const summary = [
    `  ${c.gray('Layout:')}  ${layout.name} [${layout.origin}]${layout.origin === 'repo' ? ` from ${literal(repo.path)}` : ''}`,
    `  ${c.gray('CWD:')}     ${literal(paneCwd)}`,
    `  ${c.gray('Target:')}  ${backend || 'none (no active multiplexer)'}`,
    ...panes.map(describePane),
  ];

  if (dryRun) {
    return emit({ ok: true, dryRun: true, ...base, panes: planned }, [
      c.bold(c.cyan('Dry Run — Workspace Up')),
      ...summary,
      ...(backend
        ? ['', ...planned.flatMap((p) => p.steps).map((step, i) => `  ${c.gray(`Step ${i + 1}:`)} ${literal(formatArgvPreview(step))}`)]
        : []),
    ]);
  }

  if (layout.origin === 'repo' && !assumeYes) {
    const canPrompt = d.canPrompt || (() => canPromptInteractively(ctx));
    if (isJson || !canPrompt()) {
      throw new CliError(`Layout "${layout.name}" comes from this repository and needs confirmation.`, {
        exitCode: 2,
        code: 'CONFIRMATION_REQUIRED',
        hint: `Preview it with 'hm workspace up ${layout.name} --dry-run', then pass --yes.`,
      });
    }
    write([c.yellow('This layout is defined by the repository. It will start:'), ...summary].join('\n'));
    const confirm = d.confirm || ((q) => promptConfirm(q, { signal }));
    if (!(await confirm('Open these panes? [y/N] '))) {
      write('Cancelled. No panes were opened.');
      return { ok: false, cancelled: true, dryRun: false, ...base, panes: [] };
    }
  }

  const opened = [];
  let mainPaneId = null;
  const stopIfCancelled = (adapterError = null) => {
    if (signal?.aborted && (opened.length || adapterError)) {
      const writeErr = d.writeStderr || ((s) => process.stderr.write(s));
      const open = opened.length ? ` Panes already open: ${opened.join(', ')} (close them in ${backend}).` : '';
      // The adapter error names any pane that its own cleanup could not close
      const detail = adapterError ? ` Last adapter error: ${sanitizeCliErrorText(adapterError)}` : '';
      writeErr(`Cancelled.${open}${detail}\n`);
    }
    throwIfAborted(signal);
  };
  for (const pane of panes) {
    stopIfCancelled();
    let result;
    try {
      result = await openPane(pane, mainPaneId, launchFn, { ...launchOpts, dryRun: false });
    } catch (err) {
      result = { ok: false, error: err?.message || String(err), steps: [], paneId: null };
    }
    let error = result.ok ? null : result.error || 'unknown error';
    if (!error && pane.position === 'main' && panes.length > 1) {
      try {
        mainPaneId = validatePaneId(result.paneId);
      } catch {
        error = `${backend} did not report the new pane ID, so the splits cannot be placed`;
        opened.push(pane.position);
      }
    }
    if (error) {
      stopIfCancelled(error);
      throw new CliError(
        `Could not open the ${pane.position} pane: ${sanitizeCliErrorText(error)}${opened.length ? ` (already open: ${opened.join(', ')})` : ''}`,
        { exitCode: 1, code: 'LAUNCH_FAILED', hint: `Check that ${backend} is running, then close any extra panes and retry.` }
      );
    }
    opened.push(pane.position);
    planned[opened.length - 1] = { ...pane, steps: result.steps, paneId: result.paneId || null };
  }

  stopIfCancelled();

  const payload = { ok: true, dryRun: false, ...base, panes: planned };
  if (!isJson && (flags.has('-q') || flags.has('--quiet'))) return payload;
  return emit(payload, [`${c.green('Opened')} workspace ${c.bold(layout.name)} in ${c.cyan(backend)} (${opened.join(', ')})`]);
}
