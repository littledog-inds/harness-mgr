import { asciiVerbatim, c, cErr } from '../../ansi.js';
import { resolveCliColumns } from '../layout.js';
import { loadConfig, loadConfigReadOnly } from '../../config.js';
import { getPlatformLabel } from '../../platform.js';
import {
  getAppVersion,
  isDryRun,
  cleanSingleLine,
  CliError,
  writePagedOutput,
  isAbortError,
  throwIfAborted,
  streamLineVerbatim,
  withCliActivity,
} from '../shared.js';
import { createCliProgress } from '../progress.js';
import { warnDeprecated } from '../safety.js';
import { isQuietMode } from '../plain.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../../ecosystem/shared.js';
import { validateDoctorFixReportFlags } from '../../doctor/cli-fix-report.js';
import { FIXABLE_DOCTOR_KINDS, isValidDoctorKind } from '../../doctor-fixers.js';
import { buildDoctorJsonPayload } from '../doctor-json.js';
import { printDoctorText } from './render.js';
import { runDoctorFixCli } from './fix.js';

const VALID_DOCTOR_FORMATS = new Set(['text', 'json', 'github']);

function resolveValidatedDirFlag(rawCwd) {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) {
    throw new CliError('Option `--cwd` requires an existing directory path.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Example: `hm doctor --project --cwd ./my-repo`.',
    });
  }
  const trimmed = rawCwd.trim();
  if (isRemoteOrWslUncPath(trimmed)) {
    throw new CliError(`Invalid \`--cwd\` path "${cleanSingleLine(rawCwd)}": remote/UNC/WSL paths are disallowed.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass a local repository directory path to `--cwd`.',
    });
  }
  const localRes = resolveLocalPathSafe(trimmed, { rejectProtectedAuth: false });
  if (!localRes.ok || !localRes.path || !localRes.isDirectory) {
    throw new CliError(`Invalid \`--cwd\` path "${cleanSingleLine(rawCwd)}": directory does not exist.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass an existing local directory path to `--cwd`.',
    });
  }
  return localRes.path;
}

/** Normalize `hm doctor fix [kind]` and `--fix-path` shorthand (#519, #525); deprecate legacy `--fix`. */
function expandFixPathAlias(ctx) {
  const { flags, positional } = ctx;
  if (String(positional[0] || '').toLowerCase() === 'fix') {
    if (flags.has('--fix') || flags.has('--fix-path')) {
      throw new CliError('`hm doctor fix` cannot be combined with `--fix` or `--fix-path`.', { exitCode: 2, code: 'CONFLICTING_OPTIONS', hint: "Use 'hm doctor fix [kind]' on its own." });
    }
    return { ...ctx, flags: new Set([...flags, '--fix']), positional: positional.slice(1) };
  }
  if (!flags.has('--fix-path')) {
    if (flags.has('--fix')) warnDeprecated(flags, `${cErr.yellow('Warning:')} \`hm doctor --fix\` is deprecated; use \`hm doctor fix\` instead.`, ctx.cliFormat);
    return ctx;
  }
  const conflicts = [
    '--all',
    '--fix',
    '--batch',
    '--group',
    '--audit-fixes',
    '--safe-only',
    '--project',
    '--report',
    '--bug-report',
    '--live',
    '--ci',
    '--strict',
  ].filter((f) => flags.has(f));
  if (conflicts.length > 0 || positional.length > 0) {
    throw new CliError(
      `\`--fix-path\` cannot be combined with ${conflicts.length > 0 ? `\`${conflicts[0]}\`` : 'a positional argument'}.`,
      {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: "Run 'hm doctor --fix-path [--dry-run] [--yes]'.",
      }
    );
  }
  if (String(ctx.cliFormat || '').trim().toLowerCase() === 'github') {
    throw new CliError('`--fix-path` does not support `--format github`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Use `--fix-path` with `--json` or omit `--format`.',
    });
  }
  return { ...ctx, flags: new Set([...flags, '--fix']), positional: ['hm-shadowed'] };
}

function validateDoctorModeFlags(
  flags,
  { isFixMode, isBugReportMode, isProjectMode, isSafeOnly, hasDryRunFlag, hasYesFlag }
) {
  const importOnly = ['--upload', '--merge', '--select', '--dismiss-offline'].find((f) => flags.has(f));
  if (importOnly) {
    throw new CliError(`Option \`${importOnly}\` only applies to \`hm doctor import\`.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Example: hm doctor import ./hm-doctor-bundle.json --upload --dry-run',
    });
  }
  const isReportFailuresMode = flags.has('--report-failures');
  if (isReportFailuresMode && !isFixMode) {
    throw new CliError('Option `--report-failures` requires `--fix`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: "Run 'hm doctor --fix --report-failures' to capture redacted bug-report drafts for failed fixes.",
    });
  }
  if (isReportFailuresMode && hasDryRunFlag) {
    throw new CliError('Option `--report-failures` cannot be combined with `--dry-run`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: "Run 'hm doctor --fix --report-failures' without `--dry-run`.",
    });
  }
  if (
    !isBugReportMode &&
    !(isFixMode && isReportFailuresMode) &&
    ['--open', '--gh', '--save', '--output', '-o', '--title', '--description'].some((f) => flags.has(f))
  ) {
    throw new CliError(
      'Options `--open`, `--gh`, `--save`, `--output`, `-o`, `--title`, and `--description` on `hm doctor` require `--bug-report` or `--fix --report-failures`.',
      {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: "Run 'hm doctor --bug-report --open' or 'hm doctor --fix --report-failures --open'.",
      }
    );
  }
  if (isBugReportMode && (isFixMode || flags.has('--report') || isProjectMode)) {
    throw new CliError('Option `--bug-report` cannot be combined with `--fix`, `--report`, or `--project`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: "Run 'hm doctor --bug-report [--open|--gh|--save <path>|--json]'.",
    });
  }
  if (
    (isSafeOnly ||
      flags.has('--batch') ||
      flags.has('--group') ||
      flags.has('--globs') ||
      flags.has('--paths') ||
      flags.has('--disable-model-invocation')) &&
    !isFixMode
  ) {
    const f = isSafeOnly
      ? '--safe-only'
      : flags.has('--batch')
        ? '--batch'
        : flags.has('--group')
          ? '--group'
          : flags.has('--globs')
            ? '--globs'
            : flags.has('--paths')
              ? '--paths'
              : '--disable-model-invocation';
    throw new CliError(`Option \`${f}\` requires \`--fix\`.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: "Run 'hm doctor --fix --dry-run' to preview automated fixes.",
    });
  }
  if (hasDryRunFlag && !isFixMode) {
    throw new CliError('Option `--dry-run`/`-n` on `hm doctor` requires `--fix`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: "Run 'hm doctor --fix --dry-run' to preview fixable issues without modifying disk.",
    });
  }
  if (hasYesFlag && !isFixMode && !(isBugReportMode && flags.has('--gh'))) {
    throw new CliError('Option `--yes`/`-y` on `hm doctor` requires `--fix` or `--bug-report --gh`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: "Run 'hm doctor --fix --yes' or 'hm doctor --bug-report --gh --yes'.",
    });
  }
}

function validateCommonDoctorOptions(ctx) {
  const { flags, positional, cliCwd, cliFormat } = ctx;
  const isAllMode = flags.has('--all');
  const isProjectMode = flags.has('--project');
  const isCiMode = flags.has('--ci');
  const isStrictMode = flags.has('--strict');
  const quiet = isQuietMode(ctx);
  const rawFormat = typeof cliFormat === 'string' ? cliFormat.trim().toLowerCase() : null;

  if (flags.has('--format')) {
    if (!rawFormat || !VALID_DOCTOR_FORMATS.has(rawFormat)) {
      throw new CliError(
        `Invalid \`--format\` value "${cleanSingleLine(cliFormat || '')}". Expected one of: text, json, github.`,
        {
          exitCode: 2,
          code: 'INVALID_OPTION',
          hint: 'Example: `hm doctor --project --format github` or `hm doctor --project --format json`.',
        }
      );
    }
  }
  if (flags.has('--json') && rawFormat && rawFormat !== 'json') {
    throw new CliError(`Conflicting options \`--json\` and \`--format ${cleanSingleLine(rawFormat)}\` cannot be used together.`, {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Use either `--json` or `--format <text|json|github>`.',
    });
  }
  const effectiveFormat = flags.has('--json') ? 'json' : rawFormat || 'text';
  if (flags.has('--report') && flags.has('--format') && effectiveFormat !== 'text') {
    throw new CliError(`\`--report\` outputs Markdown and cannot be combined with \`--format ${cleanSingleLine(effectiveFormat)}\`.`, {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Remove `--format` when using `--report`, or omit `--report` to use `--format`.',
    });
  }
  if (flags.has('--fix') && flags.has('--format') && effectiveFormat !== 'text' && effectiveFormat !== 'json') {
    throw new CliError(`\`--fix\` does not support \`--format ${cleanSingleLine(effectiveFormat)}\`.`, {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Use `--fix` with `--format json` / `--json` or omit `--format`.',
    });
  }
  const targetCwd = flags.has('--cwd') ? resolveValidatedDirFlag(cliCwd) : null;

  const isFixMode = flags.has('--fix');
  const isBugReportMode = flags.has('--bug-report');
  const isSafeOnly = flags.has('--safe-only');
  const hasDryRunFlag = isDryRun(flags);
  const hasYesFlag = flags.has('--yes') || flags.has('-y');

  validateDoctorModeFlags(flags, {
    isFixMode,
    isBugReportMode,
    isProjectMode,
    isSafeOnly,
    hasDryRunFlag,
    hasYesFlag,
  });
  if (!isFixMode && positional.length > 0 && (effectiveFormat !== 'text' || flags.has('--report') || isBugReportMode)) {
    const option = ['--bug-report', '--report', '--json'].find((flag) => flags.has(flag)) || `--format ${effectiveFormat}`;
    throw new CliError(`\`hm doctor <id>\` supports only native text output and cannot be combined with \`${option}\`.`, {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: "Run 'hm doctor <id>' for a native check or omit the harness ID for general diagnostics.",
    });
  }
  if (isAllMode && (isFixMode || isProjectMode || isBugReportMode || flags.has('--audit-fixes') || positional.length > 0)) {
    throw new CliError(
      'Option `--all` cannot be combined with `--fix`, `--project`, `--bug-report`, `--audit-fixes`, or a harness `<id>`.',
      {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: "Run 'hm doctor --all [--json|--report|--allow-workspace-mcp]'.",
      }
    );
  }

  return {
    isAllMode,
    isProjectMode,
    isCiMode,
    isStrictMode,
    quiet,
    effectiveFormat,
    targetCwd,
    isFixMode,
    isBugReportMode,
    isSafeOnly,
    hasDryRunFlag,
    hasYesFlag,
  };
}

async function runProjectDoctorMode(ctx, { effectiveFormat, targetCwd, isCiMode, isStrictMode, quiet }) {
  const { flags, positional, signal } = ctx;
  if (
    flags.has('--fix') ||
    flags.has('--report') ||
    flags.has('--live') ||
    flags.has('--allow-workspace-mcp') ||
    positional.length > 0
  ) {
    throw new CliError(
      '`hm doctor --project` cannot be combined with `--fix`, `--report`, `--live`, `--allow-workspace-mcp`, or a harness `<id>`.',
      {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Run `hm doctor --project [--ci] [--cwd <dir>] [--format <text|json|github>] [--strict]`.',
      }
    );
  }
  const {
    runProjectDoctorAudit,
    formatProjectAuditGithub,
    formatProjectAuditJson,
    formatProjectAuditText,
  } = await import('../../project-audit.js');
  const audit = await runProjectDoctorAudit({
    cwd: targetCwd || process.cwd(),
    format: /** @type {'text' | 'json' | 'github'} */ (effectiveFormat),
    ci: isCiMode,
    failOn: isStrictMode ? 'warn' : 'error',
    signal,
  });
  if (effectiveFormat === 'json') {
    console.log(formatProjectAuditJson(audit));
  } else if (effectiveFormat === 'github') {
    const ghOut = formatProjectAuditGithub(audit.items, { cwd: audit.cwd });
    if (ghOut) console.log(ghOut);
  } else if (quiet) {
    const failingItems = (audit.items || []).filter((it) =>
      isStrictMode ? it.severity === 'error' || it.severity === 'warn' : it.severity === 'error'
    );
    for (const it of failingItems) {
      console.error(
        cErr.red(`[${cleanSingleLine(it.kind || 'doctor')}] ${cleanSingleLine(it.title || it.detail || 'Issue detected')}`)
      );
    }
  } else {
    console.log(formatProjectAuditText(audit, { cols: resolveCliColumns() }));
  }
  if (isCiMode || isStrictMode) {
    process.exitCode = audit.exitCode;
  }
}

function validateHostDoctorOptions(ctx, { isAllMode, isFixMode, isLiveMode, allowWorkspaceMcp, targetId }) {
  const { flags, positional } = ctx;
  if (isFixMode && flags.has('--report')) {
    throw new CliError('Option `--fix` cannot be combined with `--report`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: "Run 'hm doctor --fix --dry-run' to preview fixes, or 'hm doctor --report' for Markdown output.",
    });
  }
  if (isFixMode && positional.length > 1) {
    throw new CliError('`hm doctor --fix` accepts at most one diagnostic `<kind>` filter.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: `Example: \`hm doctor --fix auth-perms\`. Fixable kinds: ${FIXABLE_DOCTOR_KINDS.join(', ')}.`,
    });
  }
  if (isFixMode && positional.length === 1 && !isValidDoctorKind(targetId)) {
    throw new CliError(`Unknown Doctor diagnostic kind "${cleanSingleLine(positional[0] ?? '')}".`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: `Fixable kinds: ${FIXABLE_DOCTOR_KINDS.join(', ')}.`,
    });
  }
  if (allowWorkspaceMcp && !isLiveMode && !isAllMode) {
    throw new CliError('Option `--allow-workspace-mcp` requires `--live` or `--all`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: "Run 'hm doctor --live --allow-workspace-mcp' or 'hm doctor --all --allow-workspace-mcp'.",
    });
  }
  if (isLiveMode && (isFixMode || Boolean(targetId))) {
    throw new CliError('Option `--live` cannot be combined with `--fix` or a native harness doctor target.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: "Run 'hm doctor --live' (optionally with '--json', '--report', or '--allow-workspace-mcp').",
    });
  }
}

async function collectHostDoctorData(ctx, opts, cfg) {
  const { flags, signal } = ctx;
  const { isFixMode, hasDryRunFlag, isNativeDoctorMode, isLiveMode, allowWorkspaceMcp, isCiMode, quiet, targetCwd } =
    opts;
  const detectDesktopApps = Boolean(cfg.detectDesktopApps);

  const progress = createCliProgress({
    flags,
    quiet,
    signal,
    configNoColor: cfg.noColor === true || isCiMode,
    reducedMotion: Boolean(cfg.reducedMotion) || isCiMode,
    iconMode: ctx.cliIconOverride || undefined,
  });

  // #595/#1074: resolve Node.js runtime with a shared per-scan WinGet probe cache (`--fix --dry-run` skips cache writes).
  const wingetProbeCache = new Map();
  const nodeRuntimePromise = isNativeDoctorMode
    ? Promise.resolve(null)
    : import('../../node-runtime.js')
        .then((m) =>
          m.resolveNodeRuntime({
            signal,
            cwd: targetCwd || process.cwd(),
            skipCacheWrite: Boolean(isFixMode && hasDryRunFlag),
            wingetProbeCache,
          })
        )
        .catch(() => null);

  progress.start('Scanning harnesses for doctor...');
  try {
    const [
      { scanHostHarnesses },
      { scanDesktopApps },
      { attachDiskFootprints },
      { scanEcosystem },
      {
        runDoctorDiagnostics,
        attachLiveProbeResults,
        buildDoctorReport,
        getBatchNativeDoctorTargets,
        isTrustedStaleLockPath,
      },
      { getHostArch },
      { runNativeDoctor, formatBytes },
      { scanInstalledUtilitiesAsync },
    ] = await Promise.all([
      import('../../scanner.js'),
      import('../../desktop.js'),
      import('../../sessions.js'),
      import('../../ecosystem.js'),
      import('../../doctor.js'),
      import('../../arch.js'),
      import('../../updater.js'),
      import('../../utilities.js'),
    ]);

    let desktopInfo = null;
    ctx._runPostDiagnostics = async () => {
      const freshHost = await scanHostHarnesses({ signal });
      attachDiskFootprints(freshHost.harnesses);
      const freshEco = scanEcosystem({
        installedHarnesses: freshHost.harnesses,
        probeLspVersions: false,
        ...(targetCwd ? { cwd: targetCwd } : {}),
      });
      return runDoctorDiagnostics({
        harnesses: freshHost.harnesses,
        artifacts: freshHost.artifacts,
        ecosystem: freshEco,
        desktopInfo,
        detectDesktopApps,
        keepLatestOldBackup: cfg.keepLatestOldBackup !== false,
        cwd: targetCwd || process.cwd(),
      });
    };

    const dryRunRegistry =
      !isNativeDoctorMode && isFixMode && hasDryRunFlag
        ? (await import('../../registry.js')).getActiveRegistry({ registryUrl: cfg.registryUrl || '', readOnly: true })
        : null;
    let desktopError = null;
    let utilitiesError = null;
    const desktopPromise =
      !isNativeDoctorMode && detectDesktopApps
        ? scanDesktopApps({ signal }).catch((err) => {
            if (isAbortError(err) || signal?.aborted) desktopError = err;
            return null;
          })
        : Promise.resolve(null);
    const utilitiesPromise = isNativeDoctorMode
      ? Promise.resolve([])
      : scanInstalledUtilitiesAsync({
          onlyInstalled: true,
          probeVersions: false,
          signal,
          wingetProbeCache,
          ...(dryRunRegistry ? { registry: dryRunRegistry } : {}),
        }).catch((err) => {
          if (isAbortError(err) || signal?.aborted) utilitiesError = err;
          return [];
        });

    const { harnesses, artifacts } = await scanHostHarnesses({
      signal,
      ...(isFixMode && hasDryRunFlag ? { skipCacheWrite: true, config: cfg } : {}),
    });
    throwIfAborted(signal);

    let ecosystem = null;
    let diagnostics;

    if (!isNativeDoctorMode) {
      progress.update('Running doctor diagnostics...');
      attachDiskFootprints(harnesses);
      ecosystem = scanEcosystem({
        installedHarnesses: harnesses,
        // #631: run trusted catalog LSP binaries' version flag so a broken one (a rustup proxy without
        // its component) is reported; bounded so a slow server cannot stall Doctor.
        probeLspVersions: true,
        probeDeadlineMs: Date.now() + 5000,
        ...(dryRunRegistry ? { registry: dryRunRegistry, skipCacheWrite: true } : {}),
        ...(targetCwd ? { cwd: targetCwd } : {}),
      });
      const [resolvedDesktop, utilities, nodeRuntime] = await Promise.all([
        desktopPromise,
        utilitiesPromise,
        nodeRuntimePromise,
      ]);
      if (desktopError) throw desktopError;
      if (utilitiesError) throw utilitiesError;
      throwIfAborted(signal);
      desktopInfo = resolvedDesktop;
      diagnostics = runDoctorDiagnostics({
        harnesses,
        artifacts,
        ecosystem,
        desktopInfo,
        detectDesktopApps,
        utilities,
        keepLatestOldBackup: cfg.keepLatestOldBackup !== false,
        cwd: targetCwd || process.cwd(),
        nodeRuntime,
      });
      if (dryRunRegistry) {
        diagnostics._dryRunRegistry = dryRunRegistry;
      }
      if (isLiveMode) {
        throwIfAborted(signal);
        progress.update('Running live MCP and auth health probes...');
        const { runDoctorLiveProbes } = await import('../../live-probes.js');
        const liveProbes = await runDoctorLiveProbes({
          harnesses,
          ecosystem,
          cwd: targetCwd || process.cwd(),
          allowWorkspaceMcp,
          signal,
          appVersion: ctx.appVersion,
          debugLog: ctx.debugLog,
        });
        throwIfAborted(signal);
        attachLiveProbeResults(diagnostics, liveProbes);
      }
    }

    return {
      buildDoctorReport,
      getBatchNativeDoctorTargets,
      isTrustedStaleLockPath,
      getHostArch,
      runNativeDoctor,
      formatBytes,
      harnesses,
      artifacts,
      desktopInfo,
      detectDesktopApps,
      ecosystem,
      diagnostics,
    };
  } catch (err) {
    if (!(err instanceof CliError) && !isAbortError(err) && !signal?.aborted) {
      progress.fail(err?.message || 'Doctor diagnostics failed');
    }
    throw err;
  } finally {
    progress.stop();
  }
}

async function runNativeDoctorMode(harnesses, targetId, quiet, runNativeDoctor) {
  const target = harnesses.find((h) => h.installed && (h.id === targetId || h.commands.includes(targetId)));
  if (!target) {
    throw new CliError(`Harness "${cleanSingleLine(targetId)}" is not installed on ${getPlatformLabel()}.`, {
      exitCode: 1,
      code: 'NOT_INSTALLED',
      hint: "Run 'hm status' to see installed harnesses.",
    });
  }
  if (!target.doctorAction) {
    if (!quiet) {
      console.log(c.yellow(`${cleanSingleLine(target.name)} does not expose a native doctor command.`));
    }
    return;
  }
  if (!quiet) {
    if (target.health === 'needs-repair') {
      console.log(
        c.yellow(
          `Note: ${cleanSingleLine(target.name)} currently reports needing repair (${asciiVerbatim(cleanSingleLine(target.repairAction?.label || 'manual'))}).`
        )
      );
      console.log(c.gray(`Run \`hm repair ${cleanSingleLine(target.id)}\` first if native doctor fails.\n`));
    }
    console.log(c.bold(c.cyan(`Running ${asciiVerbatim(cleanSingleLine(target.doctorAction.label))}…\n`)));
  }
  let sawErr = false;
  const res = await runNativeDoctor(target, (line, isErr, meta) => {
    const text = streamLineVerbatim(line, meta);
    if (isErr) {
      sawErr = true;
      console.error(cErr.red(text));
    } else if (!quiet) {
      console.log(text);
    }
  });
  if (quiet && !res?.ok) {
    if (res?.skipped) {
      console.error(cErr.red(`${cleanSingleLine(target.name || target.id)}: no native doctor command configured`));
    } else if (!sawErr) {
      const exitCode = Number.isInteger(res?.code) ? res.code : 1;
      console.error(cErr.red(`${cleanSingleLine(target.name || target.id)}: doctor failed (exit ${exitCode})`));
    }
  }
  process.exitCode = res.ok ? 0 : 1;
}

async function dispatchDoctorBundleSubcommand(ctx, subCmd) {
  const { flags, cliCwd } = ctx;
  const unsupported =
    subCmd === 'export'
      ? [
          '--dry-run',
          '-n',
          '--yes',
          '-y',
          '--safe-only',
          '--report',
          '--ci',
          '--strict',
          '--audit-fixes',
          '--batch',
          '--group',
          '--report-failures',
          '--upload',
          '--merge',
          '--select',
          '--dismiss-offline',
        ]
      : [
          '--all',
          '--live',
          '--safe-only',
          '--report',
          '--ci',
          '--strict',
          '--audit-fixes',
          '--batch',
          '--group',
          '--report-failures',
          '--allow-workspace-mcp',
        ];
  const bad = unsupported.find((f) => flags.has(f));
  if (bad) {
    throw new CliError(`Option \`${bad}\` is not supported with \`hm doctor ${subCmd}\`.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint:
        subCmd === 'export'
          ? 'Example: hm doctor export -o ./hm-doctor-bundle.json [--format json|md] [--live] [--all]'
          : 'Example: hm doctor import ./hm-doctor-bundle.json [--merge] [--upload] [--dry-run]',
    });
  }
  const targetCwd = flags.has('--cwd') ? resolveValidatedDirFlag(cliCwd) : null;
  const mod = await import('../doctor-bundle.js');
  const deps = targetCwd ? { targetCwd } : {};
  return subCmd === 'export' ? mod.runDoctorExportCli(ctx, deps) : mod.runDoctorImportCli(ctx, deps);
}

async function emitDoctorDiagnosticsOutput(ctx, opts, cfg, data) {
  const { flags } = ctx;
  const { isBugReportMode, isCiMode, isStrictMode, quiet, effectiveFormat, targetCwd } = opts;
  const {
    buildDoctorReport,
    getBatchNativeDoctorTargets,
    getHostArch,
    formatBytes,
    harnesses,
    artifacts,
    ecosystem,
    diagnostics,
  } = data;

  const setCiExitCodeIfNeeded = () => {
    if (!isCiMode && !isStrictMode) return;
    const s = diagnostics?.summary || { errors: 0, warnings: 0 };
    const failed = isStrictMode ? s.errors > 0 || s.warnings > 0 : s.errors > 0;
    process.exitCode = failed ? 1 : 0;
  };

  // `hm doctor --bug-report` -> redacted Doctor GitHub bug report draft / preview / open / gh / save / json
  if (isBugReportMode) {
    const { runBugReportCli } = await import('../bug-report.js');
    await runBugReportCli(ctx, {
      contextKind: 'doctor',
      config: cfg,
      harnesses,
      artifacts,
      ecosystem,
      doctorDiagnostics: diagnostics,
      includeDiagnostics: true,
    });
    const prevCode = typeof process.exitCode === 'number' ? process.exitCode : 0;
    setCiExitCodeIfNeeded();
    if (prevCode !== 0) process.exitCode = prevCode;
    return;
  }

  // `hm doctor --report` -> print strictly redacted Markdown diagnostic report
  if (flags.has('--report')) {
    const report = buildDoctorReport({
      appVersion: getAppVersion(),
      platform: process.platform,
      arch: getHostArch(),
      nodeVersion: process.version,
      harnesses,
      diagnostics,
    });
    await writePagedOutput(report, ctx);
    setCiExitCodeIfNeeded();
    return;
  }

  // `hm doctor --format github` -> GitHub Actions annotations
  if (effectiveFormat === 'github') {
    const { formatProjectAuditGithub } = await import('../../project-audit.js');
    const ghOut = formatProjectAuditGithub(diagnostics.items || [], { cwd: targetCwd || process.cwd() });
    if (ghOut) console.log(ghOut);
    setCiExitCodeIfNeeded();
    return;
  }

  // `hm doctor --json` (or `--format json`) -> output explicit projected diagnostic fields ONLY (never raw harness objects)
  if (effectiveFormat === 'json') {
    console.log(JSON.stringify(buildDoctorJsonPayload(diagnostics), null, 2));
    setCiExitCodeIfNeeded();
    return;
  }

  if (quiet) {
    const severeItems = (diagnostics.items || []).filter((it) =>
      isStrictMode ? it.severity === 'error' || it.severity === 'warn' : it.severity === 'error'
    );
    for (const it of severeItems) {
      console.error(
        cErr.red(`[${cleanSingleLine(it.kind || 'doctor')}] ${cleanSingleLine(it.title || it.detail || 'Issue detected')}`)
      );
    }
    setCiExitCodeIfNeeded();
    return;
  }

  printDoctorText({ diagnostics, harnesses, artifacts, formatBytes, getBatchNativeDoctorTargets });
  setCiExitCodeIfNeeded();
}

export async function cmdDoctor(rawCtx) {
  const ctx = expandFixPathAlias(rawCtx);
  const { flags, positional, signal } = ctx;
  const subCmd = positional[0]?.toLowerCase();
  if (
    !flags.has('--fix') &&
    !flags.has('--project') &&
    !flags.has('--bug-report') &&
    (subCmd === 'export' || subCmd === 'import')
  ) {
    return dispatchDoctorBundleSubcommand(ctx, subCmd);
  }

  const opts = validateCommonDoctorOptions(ctx);
  const {
    isAllMode,
    isProjectMode,
    isCiMode,
    isStrictMode,
    quiet,
    effectiveFormat,
    targetCwd,
    isFixMode,
    isSafeOnly,
    hasDryRunFlag,
    hasYesFlag,
  } = opts;

  if (isFixMode && flags.has('--group')) (await import('../doctor-all.js')).resolveDoctorBatchGroup(ctx);
  if (isFixMode) validateDoctorFixReportFlags(ctx);

  if (flags.has('--audit-fixes')) {
    const { runDoctorAuditFixesCli } = await import('../../doctor/fix-audit.js');
    runDoctorAuditFixesCli(ctx, { effectiveFormat, isCiMode, isStrictMode });
    return;
  }

  // `hm doctor --project` -> fast, read-only, repo-only audit (ZERO home dir reads, ZERO WSL, ZERO network)
  if (isProjectMode) {
    await runProjectDoctorMode(ctx, opts);
    return;
  }

  const cfg = isFixMode && hasDryRunFlag ? loadConfigReadOnly() : loadConfig();
  const targetId = positional[0]?.toLowerCase();
  const isLiveMode = flags.has('--live');
  const allowWorkspaceMcp = flags.has('--allow-workspace-mcp');
  validateHostDoctorOptions(ctx, { isAllMode, isFixMode, isLiveMode, allowWorkspaceMcp, targetId });

  const isNativeDoctorMode = !isFixMode && Boolean(targetId);
  const data = await collectHostDoctorData(
    ctx,
    { ...opts, isNativeDoctorMode, isLiveMode, allowWorkspaceMcp },
    cfg
  );
  const {
    isTrustedStaleLockPath,
    getHostArch,
    runNativeDoctor,
    formatBytes,
    harnesses,
    artifacts,
    desktopInfo,
    detectDesktopApps,
    ecosystem,
    diagnostics,
  } = data;

  if (isAllMode) {
    const { runDoctorAllCli } = await import('../doctor-all.js');
    await runDoctorAllCli(ctx, {
      diagnostics,
      harnesses,
      artifacts,
      ecosystem,
      desktopInfo,
      detectDesktopApps,
      keepLatestOldBackup: cfg.keepLatestOldBackup !== false,
      targetCwd: targetCwd || process.cwd(),
      effectiveFormat,
      arch: getHostArch(),
      runNativeDoctor,
    });
    return;
  }

  // `hm doctor --fix [kind] [--batch --group <...>] [--safe-only] [--dry-run|-n] [--yes|-y] [--json]`
  if (isFixMode) {
    const isBatchFix = flags.has('--batch') || flags.has('--group');
    const fixDeps = {
      diagnostics,
      harnesses,
      ecosystem,
      offline: flags.has('--offline') ? true : undefined,
      configOffline: Boolean(cfg.offlineMode),
      ...(typeof ctx._runPostDiagnostics === 'function' ? { runPostDiagnostics: ctx._runPostDiagnostics } : {}),
      effectiveFormat,
      targetCwd: targetCwd || process.cwd(),
      kindFilter: targetId || null,
      safeOnly: isSafeOnly,
      dryRun: hasDryRunFlag,
      assumeYes: hasYesFlag,
      signal,
      isTrustedStaleLockPath,
      formatBytes,
    };
    const runFix = async () =>
      isBatchFix ? (await import('../doctor-all.js')).runDoctorBatchFixCli(ctx, fixDeps) : runDoctorFixCli(ctx, fixDeps);
    // `hm doctor --fix --dry-run` is contractually zero-write (it even skips config migration), so it is not recorded.
    if (hasDryRunFlag) {
      await runFix();
    } else {
      await withCliActivity(ctx, { action: 'repair', targets: targetId ? [targetId] : [], summary: 'hm doctor --fix' }, runFix);
    }
    return;
  }

  // `hm doctor <id>` -> run that harness's native doctor command (e.g. `hermes doctor`, `claude doctor`)
  if (isNativeDoctorMode) {
    await runNativeDoctorMode(harnesses, targetId, quiet, runNativeDoctor);
    return;
  }

  await emitDoctorDiagnosticsOutput(ctx, opts, cfg, data);
}
