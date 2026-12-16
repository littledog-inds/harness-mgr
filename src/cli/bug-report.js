// Standalone `hm bug-report` CLI subcommand (#274, #336)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { c, cErr, asciiVerbatim } from '../ansi.js';
import { loadConfigReadOnly } from '../config.js';
import { readFileHash, writeFileAtomic, lstatSafe, realpathSafe } from '../fs-safe.js';
import { isOfflineMode } from '../net.js';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';
import { collectDiagnosticBundle, resolveDiagnosticScope } from '../diagnostics.js';
import {
  isBugReportEnabled,
  buildBugReportDraft,
  checkGhCliAvailabilityAsync,
  submitBugReportViaGh,
  openBugReportInBrowser,
} from '../bug-report.js';
import { resolveCatalogUtilityInstallAction } from '../discover.js';
import { resolveStandaloneInstallerCommand } from '../utilities.js';
import { runStreamingCommand } from '../updater.js';
import {
  CliError,
  cleanSingleLine,
  canPromptInteractively,
  promptConfirm,
  streamLineVerbatim,
  writePagedOutput,
  linkUrl,
  createAbortError,
  throwIfAborted,
} from './shared.js';
import { createCliProgress } from './progress.js';
import { detectTroubleshootSessionGuard } from '../troubleshoot-session.js';
import { inspectSingleFileReproForBugReport } from '../repro/bug-report-repro.js';
import { isUncPath } from '../repro/overlay.js';

function resolveCliReproBundle(rawPath, saveTarget = null, opts = {}) {
  if (!rawPath) return null;
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed || trimmed.includes('\0') || isUncPath(trimmed)) {
    throw new CliError('Invalid `--repro-bundle` path (empty, null byte, or UNC path refused).', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass a local `--single-file` bundle from `hm repro capture --single-file --out <file>.hm-repro.json`.',
    });
  }
  if (saveTarget) {
    const absIn = path.resolve(trimmed);
    const realIn = realpathSafe(absIn) || absIn;
    const realOut = realpathSafe(saveTarget) || saveTarget;
    let sameFile = process.platform === 'win32' ? realIn.toLowerCase() === realOut.toLowerCase() : realIn === realOut;
    if (!sameFile) {
      try {
        const stIn = fs.lstatSync(absIn, { bigint: true });
        const stOut = fs.lstatSync(saveTarget, { bigint: true });
        if (stIn.dev === stOut.dev && stIn.ino === stOut.ino) sameFile = true;
      } catch {
        // Save target may not exist yet.
      }
    }
    if (sameFile) {
      throw new CliError('Refused to overwrite `--repro-bundle` input file with `--save`/`--output`.', {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Write the bug report to a different output path so the referenced `.hm-repro.json` bundle stays intact.',
      });
    }
  }
  const res = inspectSingleFileReproForBugReport(trimmed);
  if (res.ok === false) {
    throw new CliError(res.error, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass a valid `--single-file` bundle from `hm repro capture --single-file --out <file>.hm-repro.json`.',
    });
  }
  if (opts.shareEnvironmentId === false && res.containsEnvironmentId) {
    throw new CliError(
      'Refused to reference `--repro-bundle`: bundle contains `environmentId` in config.json while `shareEnvironmentId` is disabled.',
      {
        exitCode: 2,
        code: 'PRIVACY_CONFLICT',
        hint: 'Recapture the bundle while `shareEnvironmentId` is disabled (`hm repro capture --single-file --out <file>.hm-repro.json`) so `environmentId` is omitted.',
      }
    );
  }
  return res.summary;
}

/**
 * @feature config-writes
 * @boundary Validates local output paths for hm bug-report --save, rejecting UNC/WSL paths, directories, and symlinked files or parent directories.
 */
export function resolveSafeSavePath(rawPath, flag = '--save') {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new CliError(`Option \`${flag}\` requires a local output file path.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Example: `hm bug-report --save ./hm-diagnostics.md`.',
    });
  }
  const trimmed = rawPath.trim();
  if (trimmed.includes('\0') || isRemoteOrWslUncPath(trimmed)) {
    throw new CliError(`Invalid \`${flag}\` path "${cleanSingleLine(rawPath)}": remote/UNC/WSL paths are disallowed.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: `Pass a local file path to \`${flag}\`.`,
    });
  }
  const resolved = path.resolve(trimmed);
  const existing = lstatSafe(resolved);
  if (existing?.isSymbolicLink()) {
    throw new CliError(`Refusing to write output to symlink "${cleanSingleLine(rawPath)}".`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass a regular local file path that is not a symlink.',
    });
  }
  if (existing?.isDirectory()) {
    throw new CliError(`Target \`${flag}\` path "${cleanSingleLine(rawPath)}" is a directory.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass a file path such as `./hm-diagnostics.md`.',
    });
  }
  const parentDir = path.dirname(resolved);
  const parentStat = lstatSafe(parentDir);
  if (parentStat?.isSymbolicLink()) {
    throw new CliError(`Refusing to write output inside symlinked directory "${cleanSingleLine(parentDir)}".`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass a file path inside a real local directory.',
    });
  }
  const realParent = realpathSafe(parentDir);
  if (realParent && isRemoteOrWslUncPath(realParent)) {
    throw new CliError(`Refusing to write output to remote/UNC parent directory.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: `Pass a local file path to \`${flag}\`.`,
    });
  }
  return resolved;
}

/**
 * Shared CLI renderer/dispatcher for `hm bug-report` and `hm doctor --bug-report`.
 */
function resolveSafeWorkspaceCwd(rawCwd) {
  if (rawCwd === null || rawCwd === undefined) return process.cwd();
  const trimmed = String(rawCwd).trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new CliError('Invalid `--cwd` directory path.', { exitCode: 2, code: 'INVALID_OPTION' });
  }
  if (/^(?:\\\\|\/\/)/.test(trimmed)) {
    throw new CliError(`Refusing UNC/network path for \`--cwd\`: ${cleanSingleLine(trimmed)}`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
    });
  }
  const resolved = path.resolve(trimmed);
  let st;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw new CliError(`Directory not found for \`--cwd\`: ${cleanSingleLine(trimmed)}`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
    });
  }
  if (!st.isDirectory()) {
    throw new CliError(`Path for \`--cwd\` is not a directory: ${cleanSingleLine(trimmed)}`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
    });
  }
  return resolved;
}

/**
 * Runtime anti-bypass guard (#1026): refuse `--gh` and `--open` inside an active troubleshooting
 * session so agents can never submit issues directly without user review in hm's Preview modal.
 */
function guardTroubleshootSessionDirectSubmit({ openInBrowser, submitViaGh, jsonMode, env, cwd }) {
  if (!openInBrowser && !submitViaGh) return false;
  const guard = detectTroubleshootSessionGuard({ cwd: cwd ?? process.cwd(), env: env ?? process.env });
  if (!guard.blocked) return false;
  const blockedFlag = submitViaGh ? '--gh' : '--open';
  const msg = `Direct bug-report submission (${blockedFlag}) is blocked inside an active hm troubleshooting session.`;
  const hint =
    'Use `hm_session_draft_bug` (MCP) or `hm troubleshoot-report bug --json-stdin` (CLI) so the user reviews the redacted draft in hm\'s Preview modal first.';
  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          blocked: true,
          code: 'TROUBLESHOOT_SESSION_DIRECT_SUBMIT_BLOCKED',
          sessionId: guard.sessionId,
          error: msg,
          hint,
        },
        null,
        2
      )
    );
    process.exitCode = 2;
    return true;
  }
  throw new CliError(msg, {
    exitCode: 2,
    code: 'TROUBLESHOOT_SESSION_DIRECT_SUBMIT_BLOCKED',
    hint,
  });
}

export async function runBugReportCli(ctx, opts = {}) {
  const { flags, signal, noInput, jsonMode } = ctx;
  const openInBrowser = flags.has('--open'), submitViaGh = flags.has('--gh');
  if (guardTroubleshootSessionDirectSubmit({ openInBrowser, submitViaGh, jsonMode, env: opts.env, cwd: opts.sessionCwd })) return;
  const assumeYes = flags.has('--yes') || flags.has('-y'), savePathRaw = ctx.cliSavePath ?? null;
  const titleOverride = ctx.cliTitle ?? opts.titleOverride ?? null, descOverride = ctx.cliDescription ?? opts.descriptionOverride ?? null;
  const contextKind = opts.contextKind || 'general', cliScope = ctx.cliScope ?? null;
  if (cliScope && flags.has('--no-diagnostics')) {
    throw new CliError('Conflicting options `--scope` and `--no-diagnostics` cannot be used together.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Use `--scope focused|full` to choose the detail level, or `--no-diagnostics` to omit it.',
    });
  }
  const includeDiagnostics = opts.includeDiagnostics ?? !flags.has('--no-diagnostics');
  const diagnosticScope = resolveDiagnosticScope({
    diagnosticScope: includeDiagnostics ? cliScope : 'off',
    includeDiagnostics,
    contextKind,
    item: opts.item,
  });

  if (openInBrowser && submitViaGh) {
    throw new CliError('Conflicting options `--open` and `--gh` cannot be used together.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Use either `--open` (browser) or `--gh` (GitHub CLI).',
    });
  }
  if (savePathRaw === '-' && (openInBrowser || submitViaGh)) {
    throw new CliError('Conflicting options: writing the report to stdout (`-`) cannot be combined with `--open` or `--gh`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Pass a file path (e.g. `-o ./report.md`) to save a copy alongside `--open`/`--gh`, or omit `--open`/`--gh` to write to stdout.',
    });
  }

  // Keep read-only previews strictly non-mutating: read existing config without creating config.json.
  const cfg = opts.config || loadConfigReadOnly();
  const enabled = isBugReportEnabled(cfg);
  const saveToStdout = savePathRaw === '-';
  const saveTarget = savePathRaw !== null && !saveToStdout ? resolveSafeSavePath(savePathRaw) : null;
  const reproBundle =
    opts.reproBundle ?? resolveCliReproBundle(ctx.cliReproBundle ?? null, saveTarget, { shareEnvironmentId: cfg.shareEnvironmentId !== false });
  const expectedHash = saveTarget ? readFileHash(saveTarget) : null;
  const validatedCwd = ctx.cliCwd !== null && ctx.cliCwd !== undefined ? resolveSafeWorkspaceCwd(ctx.cliCwd) : process.cwd();

  if ((openInBrowser || submitViaGh) && !enabled) {
    const msg = 'Outbound bug reporting is disabled in configuration (`bugReportEnabled: false`).';
    const hint = "Re-enable with `hm config bug-report on`, or omit `--open`/`--gh` for a local read-only preview (or use `--save <file>`).";
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            disabled: true,
            bugReportEnabled: false,
            error: msg,
            hint,
          },
          null,
          2
        )
      );
      process.exitCode = 1;
      return;
    }
    throw new CliError(msg, { exitCode: 1, code: 'BUG_REPORT_DISABLED', hint });
  }

  let diagnosticsBundle = opts.diagnosticsBundle || null;
  // A focused report with no selected item keeps no inventory, so skip the scans.
  const needsScan = includeDiagnostics && !(diagnosticScope === 'focused' && !opts.item);
  if (needsScan && !diagnosticsBundle) {
    const progress = createCliProgress({
      flags,
      signal,
      configNoColor: cfg.noColor === true,
      reducedMotion: Boolean(cfg.reducedMotion),
      iconMode: ctx.cliIconOverride || undefined,
    });
    progress.start('Collecting redacted diagnostics...');
    try {
      diagnosticsBundle = await collectDiagnosticBundle({
        scan: true,
        config: cfg,
        signal,
        cwd: validatedCwd,
        appVersion: ctx.appVersion,
        harnesses: opts.harnesses,
        artifacts: opts.artifacts,
        ecosystem: opts.ecosystem,
        doctorDiagnostics: opts.doctorDiagnostics,
        wslInfo: opts.wslInfo,
        diagnosticScope,
        contextKind,
        item: opts.item,
      });
      throwIfAborted(signal);
    } finally {
      progress.stop();
    }
  } else if (!diagnosticsBundle) {
    diagnosticsBundle = await collectDiagnosticBundle({
      scan: false,
      config: cfg,
      diagnosticScope,
      contextKind,
      appVersion: ctx.appVersion,
      wslInfo: opts.wslInfo,
    });
  }

  const draft = buildBugReportDraft({
    contextKind,
    titleOverride,
    userDescription: descOverride,
    includeDiagnostics, diagnosticScope, diagnosticsBundle, reproBundle, harnesses: opts.harnesses,
    ecosystem: opts.ecosystem,
    config: cfg,
    doctorDiagnostics: opts.doctorDiagnostics, doctorFixFailures: opts.doctorFixFailures, doctorFixBatchSummary: opts.doctorFixBatchSummary,
    item: opts.item,
    tabId: opts.tabId,
    state: {
      appVersion: diagnosticsBundle?.environment?.appVersion || ctx.appVersion,
      config: cfg,
      wslInfo: opts.wslInfo,
      noticeHistory: opts.noticeHistory || [],
    },
    appVersion: diagnosticsBundle?.environment?.appVersion || ctx.appVersion,
  });

  if (saveTarget || saveToStdout) {
    const payload = jsonMode
      ? JSON.stringify(
          {
            schemaVersion: 1,
            title: draft.title,
            body: draft.body,
            bodyTruncated: draft.bodyTruncated,
            githubUrl: draft.githubUrl,
            urlTruncated: draft.urlTruncated,
            contextKind: draft.contextKind,
            includeDiagnostics: draft.includeDiagnostics,
            diagnosticScope: draft.diagnosticScope,
            bugReportEnabled: enabled,
            ...(reproBundle ? { reproBundle } : {}),
            diagnostics: diagnosticsBundle,
          },
          null,
          2
        ) + '\n'
      : `# ${draft.title}\n\n${draft.body}\n`;
    if (saveToStdout) {
      if (!openInBrowser && !submitViaGh) {
        process.stdout.write(payload);
        return;
      }
    } else if (saveTarget) {
      writeFileAtomic(saveTarget, payload, { mode: 0o600, expectedHash, tmpPrefix: '.hm-bug-report' });
    }
  }

  // Handle explicit `--gh` submission (with TTY confirmation unless `--yes`)
  if (submitViaGh) {
    if (isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) {
      throw new CliError('Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode).', {
        exitCode: 1,
        code: 'OFFLINE_MODE',
        hint: 'Default Markdown preview and `--save <path>` still work offline; disable offline mode to submit via `gh`.',
      });
    }
    const isInteractiveFn =
      typeof opts.canPromptInteractively === 'function'
        ? opts.canPromptInteractively
        : () => canPromptInteractively(ctx);
    const promptConfirmFn =
      typeof opts.promptConfirm === 'function'
        ? opts.promptConfirm
        : (q) =>
            promptConfirm(q, {
              input: ctx?.stdin || process.stdin,
              output: ctx?.stderr || process.stderr,
              signal,
            });
    const checkGhFn =
      typeof opts.checkGhCliAvailabilityAsync === 'function'
        ? opts.checkGhCliAvailabilityAsync
        : checkGhCliAvailabilityAsync;
    const submitGhFn =
      typeof opts.submitBugReportViaGh === 'function'
        ? opts.submitBugReportViaGh
        : submitBugReportViaGh;
    const resolveInstallerFn =
      typeof opts.resolveStandaloneInstallerCommand === 'function'
        ? opts.resolveStandaloneInstallerCommand
        : resolveStandaloneInstallerCommand;
    const runStreamingFn =
      typeof opts.runStreamingCommand === 'function' ? opts.runStreamingCommand : runStreamingCommand;
    const runActionFn =
      typeof opts.runAction === 'function'
        ? opts.runAction
        : (action, onLine, runOpts) => {
            const resolved = resolveInstallerFn(action.cmd, {
              cwd: validatedCwd || process.cwd(),
              processCwd: process.cwd(),
              ...(opts.env ? { env: opts.env } : {}),
              ...(typeof opts.platform === 'string' ? { platform: opts.platform } : {}),
              ...(typeof opts.homeDir === 'string' ? { homeDir: opts.homeDir } : {}),
            });
            if (!resolved?.ok || !resolved?.path) {
              const errMsg =
                resolved?.error ||
                `Refused to run "${action.cmd}" from inside the current project checkout.`;
              onLine(errMsg, true);
              return Promise.resolve({ ok: false, code: 1, error: errMsg });
            }
            return runStreamingFn(resolved.path, action.args || [], {
              cwd: resolved.cwd || os.tmpdir(),
              env: resolved.env,
              onLine,
              signal: runOpts?.signal,
            });
          };

    if (!assumeYes) {
      if (noInput || !isInteractiveFn()) {
        throw new CliError('Refusing to submit GitHub issue via `--gh` without interactive confirmation.', {
          exitCode: 2,
          code: 'CONFIRMATION_REQUIRED',
          hint: 'Pass `--yes` (or `-y`) to confirm non-interactive submission, or omit `--gh` to preview first.',
        });
      }
      if (!jsonMode) {
        console.log(`\n${c.bold(c.cyan('GitHub Issue Preview (Redacted)'))}`);
        console.log(`${c.bold('Title:')} ${asciiVerbatim(draft.title)}\n`);
        console.log(asciiVerbatim(draft.body));
        console.log('');
      }
      const ok = await promptConfirmFn('Create this public GitHub issue via `gh` now? [y/N] ');
      if (!ok) {
        if (jsonMode) {
          console.log(JSON.stringify({ ok: false, cancelled: true, title: draft.title }, null, 2));
        } else {
          console.log(c.yellow('Cancelled — no issue was created.'));
        }
        return;
      }
    }

    let ghCheck = await checkGhFn({ signal, cwd: validatedCwd, processCwd: process.cwd() });
    if (!ghCheck.available && !ghCheck.timedOut) {
      const ghCatalog = resolveCatalogUtilityInstallAction('util-gh', {
        registry: opts.registry,
        platform: opts.platform,
        brewCmd: opts.brewCmd,
        hasBrew: opts.hasBrew,
      });
      const ghInstallAction = ghCatalog.installAction;
      const canOfferInstall = Boolean(!noInput && !jsonMode && isInteractiveFn() && ghInstallAction?.cmd);
      let installedNow = false;

      if (canOfferInstall) {
        const shouldInstall = await promptConfirmFn(
          `GitHub CLI (gh) is not installed. Install it now via \`${ghInstallAction.label}\`? [y/N] `
        );
        if (shouldInstall) {
          console.log(c.bold(c.cyan('Installing GitHub CLI (gh)…')));
          const installRes = await runActionFn(
            ghInstallAction,
            (line, isErr, meta) => {
              const text = streamLineVerbatim(line, meta);
              (isErr ? console.error : console.log)(isErr ? cErr.red(text) : text);
            },
            { signal }
          );
          if (signal?.aborted || installRes?.cancelled) {
            throw createAbortError('GitHub CLI install aborted');
          }
          if (!installRes?.ok) {
            throw new CliError(
              `Failed to install GitHub CLI (gh): ${installRes?.error || `exit code ${installRes?.code ?? 1}`}`,
              {
                exitCode: 1,
                code: 'GH_INSTALL_FAILED',
                hint: 'Run `hm install util-gh` manually, or use `hm bug-report --open` to open a pre-filled browser draft.',
              }
            );
          }
          installedNow = true;
          ghCheck = await checkGhFn({ signal, cwd: validatedCwd, processCwd: process.cwd() });
        }
      }

      if (!ghCheck.available || !ghCheck.authenticated) {
        const reason = installedNow
          ? ghCheck.available
            ? 'GitHub CLI (gh) was installed, but is not authenticated for github.com'
            : 'GitHub CLI (gh) was installed, but is not yet available on PATH in this session'
          : ghCheck.message || ghCheck.reason || 'gh CLI not found on PATH';
        if (jsonMode) {
          console.log(
            JSON.stringify(
              {
                ok: false,
                error: reason,
                catalogId: 'util-gh',
                installHint: 'hm install util-gh',
                ...(ghInstallAction?.cmd ? { installCommand: ghInstallAction.label } : {}),
                githubUrl: draft.githubUrl,
                savedPath: saveTarget,
              },
              null,
              2
            )
          );
          process.exitCode = 1;
          return;
        }
        const hint = installedNow
          ? ghCheck.available
            ? 'Run `gh auth login`, then re-run `hm bug-report --gh`, or use `hm bug-report --open`.'
            : 'Open a new terminal so PATH refreshes, run `gh auth login`, and re-run `hm bug-report --gh` (or use `hm bug-report --open`).'
          : 'Install GitHub CLI with `hm install util-gh` and run `gh auth login`, or use `hm bug-report --open` to open a pre-filled browser draft.';
        throw new CliError(`Cannot submit via \`gh\`: ${reason}`, {
          exitCode: 1,
          code: 'GH_UNAVAILABLE',
          hint,
        });
      }
    } else if (!ghCheck.available || !ghCheck.authenticated) {
      const reason = ghCheck.message || ghCheck.reason || 'gh CLI is not authenticated for github.com';
      if (jsonMode) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              error: reason,
              githubUrl: draft.githubUrl,
              savedPath: saveTarget,
            },
            null,
            2
          )
        );
        process.exitCode = 1;
        return;
      }
      throw new CliError(`Cannot submit via \`gh\`: ${reason}`, {
        exitCode: 1,
        code: 'GH_UNAVAILABLE',
        hint: 'Run `gh auth login`, or use `hm bug-report --open` to open a pre-filled browser draft.',
      });
    }

    const submitRes = await submitGhFn(draft, {
      bugReportEnabled: true,
      ghCmd: ghCheck.ghCmd || undefined,
      signal, cwd: validatedCwd, processCwd: process.cwd(),
    });
    if (!submitRes.ok) {
      if (jsonMode) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              error: submitRes.error || 'gh issue create failed',
              timedOut: Boolean(submitRes.timedOut),
              githubUrl: draft.githubUrl,
              savedPath: saveTarget,
            },
            null,
            2
          )
        );
        process.exitCode = 1;
        return;
      }
      throw new CliError(`Failed to create GitHub issue via \`gh\`: ${submitRes.error || 'unknown error'}`, {
        exitCode: 1,
        code: 'GH_SUBMIT_FAILED',
        hint: 'Use `hm bug-report --open` or `--save ./report.md` as a fallback.',
      });
    }

    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            submitted: true,
            issueUrl: submitRes.issueUrl,
            title: draft.title,
            savedPath: saveTarget,
          },
          null,
          2
        )
      );
      return;
    }
    console.log(`${c.green('Created GitHub issue:')} ${linkUrl(submitRes.issueUrl, submitRes.issueUrl)}`);
    if (saveTarget) console.log(`${c.gray('Saved copy:')} ${asciiVerbatim(saveTarget)}`);
    return;
  }

  // Handle explicit `--open` browser launch
  if (openInBrowser) {
    if (isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) {
      throw new CliError('Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode).', {
        exitCode: 1,
        code: 'OFFLINE_MODE',
        hint: 'Default Markdown preview and `--save <path>` still work offline; disable offline mode to open a browser URL.',
      });
    }
    const openRes = await openBugReportInBrowser(draft, {
      bugReportEnabled: true,
      signal, cwd: validatedCwd, processCwd: process.cwd(),
    });
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            ok: Boolean(openRes.ok),
            opened: Boolean(openRes.ok),
            githubUrl: openRes.githubUrl || draft.githubUrl,
            urlTruncated: Boolean(openRes.urlTruncated ?? draft.urlTruncated),
            copiedFullBody: Boolean(openRes.copiedFullBody),
            copiedFallback: Boolean(openRes.copiedFallback),
            savedPath: saveTarget,
            ...(openRes.ok ? {} : { error: openRes.error || 'Unable to open browser' }),
          },
          null,
          2
        )
      );
      if (!openRes.ok) process.exitCode = 1;
      return;
    }
    if (openRes.ok) {
      console.log(`${c.green('Opened pre-filled GitHub issue in browser.')}`);
      if (openRes.urlTruncated) {
        console.log(
          openRes.copiedFullBody
            ? c.yellow('Note: Report exceeded browser URL limits — full redacted body was copied to clipboard.')
            : c.yellow('Note: Report exceeded browser URL limits — run `hm bug-report --save ./report.md` for the full body.')
        );
      }
    } else {
      console.error(cErr.yellow(`Could not open browser (${openRes.error || 'unavailable'}).`));
      if (openRes.copiedFallback) {
        console.error(cErr.green('Full redacted report copied to clipboard.'));
      }
      console.log(`Issue URL: ${linkUrl(draft.githubUrl, draft.githubUrl)}`);
      process.exitCode = 1;
    }
    if (saveTarget) console.log(`${c.gray('Saved copy:')} ${asciiVerbatim(saveTarget)}`);
    return;
  }

  // Default read-only output (`--json` or Markdown preview + URL)
  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: 1,
          title: draft.title,
          body: draft.body,
          bodyTruncated: draft.bodyTruncated,
          githubUrl: draft.githubUrl,
          issueUrl: draft.githubUrl,
          urlTruncated: draft.urlTruncated,
          contextKind: draft.contextKind,
          includeDiagnostics: draft.includeDiagnostics,
          diagnosticScope: draft.diagnosticScope,
          bugReportEnabled: enabled,
          ...(reproBundle ? { reproBundle } : {}),
          ...(saveTarget ? { savedPath: saveTarget } : {}),
          diagnostics: diagnosticsBundle,
        },
        null,
        2
      )
    );
    return;
  }

  const outLines = [
    `${c.bold(c.cyan('Harness Manager — Redacted Bug Report Preview'))}`,
    `${c.bold('Title:')} ${asciiVerbatim(draft.title)}`,
    '',
    asciiVerbatim(draft.body),
    '',
    `${c.bold('Pre-filled GitHub Issue URL:')}`,
    linkUrl(draft.githubUrl, draft.githubUrl),
    '',
    ...(saveTarget ? [`${c.green('Saved redacted report to:')} ${asciiVerbatim(saveTarget)}`] : []),
    ...(enabled
      ? [
          c.gray(
            'Read-only preview (nothing was sent). Run with `--open` to open in browser, `--gh` to create via GitHub CLI, or `--save <file>` to export.'
          ),
        ]
      : [
          c.yellow(
            'Outbound bug reporting is disabled (`bugReportEnabled: false`). Re-enable with `hm config bug-report on`, or export with `--save <file>`.'
          ),
        ]),
  ];
  await writePagedOutput(outLines.join('\n'), ctx);
}

export async function cmdBugReport(ctx) {
  await runBugReportCli(ctx, { contextKind: 'general' });
}
