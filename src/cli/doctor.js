import fs from 'node:fs';
import path from 'node:path';
import { c, padRight } from '../ansi.js';
import {
  resolveCliColumns,
  dividerLine,
  allocateColumnWidths,
  formatTableRow,
  wrapSegments,
  wrapIndentedText,
} from './layout.js';
import { loadConfig } from '../config.js';
import { IS_WIN, getPlatformLabel } from '../platform.js';
import {
  getAppVersion,
  canPromptInteractively,
  isDryRun,
  promptLine,
  promptConfirm,
  cleanSingleLine,
  CliError,
  writePagedOutput,
  isAbortError,
  throwIfAborted,
} from './shared.js';
import { createCliProgress } from './progress.js';
import { runDedupeRemovalPlan } from '../updater.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';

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

export async function cmdDoctor(ctx) {
  const { flags, positional, signal, cliCwd, cliFormat } = ctx;
  const isProjectMode = flags.has('--project');
  const isCiMode = flags.has('--ci');
  const isStrictMode = flags.has('--strict');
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

  // `hm doctor --project` -> fast, read-only, repo-only audit (ZERO home dir reads, ZERO WSL, ZERO network)
  if (isProjectMode) {
    if (flags.has('--fix') || flags.has('--report') || flags.has('--live') || flags.has('--allow-workspace-mcp') || positional.length > 0) {
      throw new CliError('`hm doctor --project` cannot be combined with `--fix`, `--report`, `--live`, `--allow-workspace-mcp`, or a harness `<id>`.', {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Run `hm doctor --project [--ci] [--cwd <dir>] [--format <text|json|github>] [--strict]`.',
      });
    }
    const {
      runProjectDoctorAudit,
      formatProjectAuditGithub,
      formatProjectAuditJson,
      formatProjectAuditText,
    } = await import('../project-audit.js');
    const audit = await runProjectDoctorAudit({
      cwd: targetCwd || process.cwd(),
      format: /** @type {'text' | 'json' | 'github'} */ (effectiveFormat),
      ci: isCiMode,
      failOn: isStrictMode ? 'warn' : 'error',
    });
    if (effectiveFormat === 'json') {
      console.log(formatProjectAuditJson(audit));
    } else if (effectiveFormat === 'github') {
      const ghOut = formatProjectAuditGithub(audit.items, { cwd: audit.cwd });
      if (ghOut) console.log(ghOut);
    } else {
      console.log(formatProjectAuditText(audit, { cols: resolveCliColumns() }));
    }
    if (isCiMode || isStrictMode) {
      process.exitCode = audit.exitCode;
    }
    return;
  }

  const cfg = loadConfig();
  const detectDesktopApps = Boolean(cfg.detectDesktopApps);
  const targetId = positional[0]?.toLowerCase();
  const isFixMode = flags.has('--fix');
  const isLiveMode = flags.has('--live');
  const allowWorkspaceMcp = flags.has('--allow-workspace-mcp');
  const isNativeDoctorMode = !flags.has('--report') && effectiveFormat === 'text' && !isLiveMode && Boolean(targetId);

  if (allowWorkspaceMcp && !isLiveMode) {
    throw new CliError('Option `--allow-workspace-mcp` requires `--live`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: "Run 'hm doctor --live --allow-workspace-mcp' to probe repository/workspace-scoped MCP servers.",
    });
  }
  if (isLiveMode && (isFixMode || Boolean(targetId))) {
    throw new CliError('Option `--live` cannot be combined with `--fix` or a native harness doctor target.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: "Run 'hm doctor --live' (optionally with '--json', '--report', or '--allow-workspace-mcp').",
    });
  }

  const progress = createCliProgress({
    flags,
    signal,
    configNoColor: cfg.noColor === true || isCiMode,
    reducedMotion: Boolean(cfg.reducedMotion) || isCiMode,
    iconMode: ctx.cliIconOverride || undefined,
  });

  let buildDoctorReport;
  let getBatchNativeDoctorTargets;
  let getHostArch;
  let runNativeDoctor;
  let formatBytes;
  let harnesses;
  let artifacts;
  let desktopInfo = null;
  let diagnostics;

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
        buildDoctorReport: buildReport,
        getBatchNativeDoctorTargets: getNativeTargets,
      },
      { getHostArch: hostArchFn },
      { runNativeDoctor: runNativeDoc, formatBytes: fmtBytes },
    ] = await Promise.all([
      import('../scanner.js'),
      import('../desktop.js'),
      import('../sessions.js'),
      import('../ecosystem.js'),
      import('../doctor.js'),
      import('../arch.js'),
      import('../updater.js'),
    ]);
    buildDoctorReport = buildReport;
    getBatchNativeDoctorTargets = getNativeTargets;
    getHostArch = hostArchFn;
    runNativeDoctor = runNativeDoc;
    formatBytes = fmtBytes;

    ({ harnesses, artifacts } = await scanHostHarnesses({ signal }));
    throwIfAborted(signal);

    if (!isFixMode && !isNativeDoctorMode) {
      progress.update('Running doctor diagnostics...');
      if (detectDesktopApps) {
        try {
          desktopInfo = await scanDesktopApps({ signal });
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) throw err;
          desktopInfo = null;
        }
      }
      throwIfAborted(signal);
      attachDiskFootprints(harnesses);
      const ecosystem = scanEcosystem({ installedHarnesses: harnesses, ...(targetCwd ? { cwd: targetCwd } : {}) });
      throwIfAborted(signal);
      diagnostics = runDoctorDiagnostics({
        harnesses,
        artifacts,
        ecosystem,
        desktopInfo,
        detectDesktopApps,
        cwd: targetCwd || process.cwd(),
      });
      if (isLiveMode) {
        throwIfAborted(signal);
        progress.update('Running live MCP and auth health probes...');
        const { runDoctorLiveProbes } = await import('../live-probes.js');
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
  } catch (err) {
    if (!(err instanceof CliError) && !isAbortError(err) && !signal?.aborted) {
      progress.fail(err?.message || 'Doctor diagnostics failed');
    }
    throw err;
  } finally {
    progress.stop();
  }

  // `hm doctor --fix` -> run all pending repairs
  if (isFixMode) {
    const repairCtx =
      effectiveFormat === 'json' && !flags.has('--json')
        ? { ...ctx, flags: new Set([...flags, '--json']), jsonMode: true }
        : ctx;
    await cmdRepair(repairCtx, harnesses, true);
    return;
  }

  // `hm doctor <id>` -> run that harness's native doctor command (e.g. `hermes doctor`, `claude doctor`)
  if (isNativeDoctorMode) {
    const target = harnesses.find((h) => h.installed && (h.id === targetId || h.commands.includes(targetId)));
    if (!target) {
      throw new CliError(`Harness "${cleanSingleLine(targetId)}" is not installed on ${getPlatformLabel()}.`, {
        exitCode: 1,
        code: 'NOT_INSTALLED',
        hint: "Run 'hm status' to see installed harnesses.",
      });
    }
    if (!target.doctorAction) {
      console.log(c.yellow(`${cleanSingleLine(target.name)} does not expose a native doctor command.`));
      return;
    }
    if (target.health === 'needs-repair') {
      console.log(
        c.yellow(
          `Note: ${cleanSingleLine(target.name)} currently reports needing repair (${cleanSingleLine(target.repairAction?.label || 'manual')}).`
        )
      );
      console.log(c.gray(`Run \`hm repair ${cleanSingleLine(target.id)}\` first if native doctor fails.\n`));
    }
    console.log(c.bold(c.cyan(`Running ${cleanSingleLine(target.doctorAction.label)}…\n`)));
    const res = await runNativeDoctor(target, (line, isErr) => {
      (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
    });
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  const setCiExitCodeIfNeeded = () => {
    if (!isCiMode && !isStrictMode) return;
    const s = diagnostics?.summary || { errors: 0, warnings: 0 };
    const failed = isStrictMode ? s.errors > 0 || s.warnings > 0 : s.errors > 0;
    process.exitCode = failed ? 1 : 0;
  };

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
    const { formatProjectAuditGithub } = await import('../project-audit.js');
    const ghOut = formatProjectAuditGithub(diagnostics.items || [], { cwd: targetCwd || process.cwd() });
    if (ghOut) console.log(ghOut);
    setCiExitCodeIfNeeded();
    return;
  }

  // `hm doctor --json` (or `--format json`) -> output explicit projected diagnostic fields ONLY (never raw harness objects)
  if (effectiveFormat === 'json') {
    const items = (diagnostics.items || []).map((item) => {
      const harnessObj = item.harness && typeof item.harness === 'object' ? item.harness : null;
      const harnessStr = typeof item.harness === 'string' ? item.harness : null;
      return {
        key: item.key ?? null,
        kind: item.kind ?? null,
        severity: item.severity ?? null,
        title: item.title ?? null,
        subtitle: item.subtitle ?? null,
        detail: item.detail ?? null,
        harnessId: harnessObj?.id || item.harnessId || harnessStr || null,
        harnessName: harnessObj?.name || null,
        path: item.path || null,
        sizeBytes: item.sizeBytes ?? null,
        ...(Array.isArray(item.cleanupCommands)
          ? {
              cleanupCommands: item.cleanupCommands.map((cmd) => ({
                role: cmd.role ?? null,
                installType: cmd.installType ?? null,
                path: cmd.path ?? null,
                command: cmd.command ?? null,
                note: cmd.note ?? null,
              })),
            }
          : {}),
        ...(item.cloudProvider ? { cloudProvider: item.cloudProvider } : {}),
      };
    });
    const projectHmInstallEntry = (entry) =>
      entry
        ? {
            execPath: entry.execPath ?? null,
            binDir: entry.binDir ?? null,
            entryPath: entry.entryPath ?? null,
            installDir: entry.installDir ?? null,
            installType: entry.installType ?? 'manual',
            shimKind: entry.shimKind ?? null,
            version: entry.version ?? null,
            stale: Boolean(entry.stale),
            commands: Array.isArray(entry.commands) ? [...entry.commands] : [],
            shims: Array.isArray(entry.shims) ? [...entry.shims] : [],
          }
        : null;
    const hmInstall = {
      active: projectHmInstallEntry(diagnostics.hmInstall?.active),
      shadowed: (diagnostics.hmInstall?.shadowed || []).map(projectHmInstallEntry),
      isShadowed: Boolean(diagnostics.hmInstall?.isShadowed),
      cleanupCommands: (diagnostics.hmInstall?.cleanupCommands || []).map((cmd) => ({
        role: cmd.role ?? null,
        installType: cmd.installType ?? null,
        path: cmd.path ?? null,
        command: cmd.command ?? null,
        note: cmd.note ?? null,
      })),
      cloudSync: diagnostics.hmInstall?.cloudSync
        ? {
            provider: diagnostics.hmInstall.cloudSync.provider ?? null,
            matchedSegment: diagnostics.hmInstall.cloudSync.matchedSegment ?? null,
            path: diagnostics.hmInstall.cloudSync.path ?? null,
          }
        : null,
    };
    const authPresence = {
      harnesses: (diagnostics.authPresence?.harnesses || []).map((ah) => ({
        id: ah.id ?? null,
        name: ah.name ?? null,
        present: Boolean(ah.present),
        status: ah.status || (ah.present ? 'present' : 'missing'),
        hasAuthFile: Boolean(ah.hasAuthFile),
        hasEnvKey: Boolean(ah.hasEnvKey),
        expectedEnvVars: Array.isArray(ah.expectedEnvVars) ? [...ah.expectedEnvVars] : [],
        sources: Array.isArray(ah.sources) ? [...ah.sources] : [],
      })),
      envVars: (diagnostics.authPresence?.envVars || []).map((ev) => ({
        name: ev.name ?? null,
        harnessId: ev.harnessId ?? null,
        label: ev.label ?? null,
        present: Boolean(ev.present),
        status: ev.status || (ev.present ? 'present' : 'missing'),
      })),
      conflicts: (diagnostics.authPresence?.conflicts || []).map((cf) => ({
        harnessId: cf.harnessId ?? null,
        envVar: cf.envVar ?? null,
      })),
      overrides: (diagnostics.authPresence?.overrides || []).map((ov) => ({
        name: ov.name ?? null,
        kind: ov.kind ?? null,
        harnessId: ov.harnessId ?? null,
        label: ov.label ?? null,
        active: Boolean(ov.active),
        target: ov.target ?? null,
      })),
      items: (diagnostics.authPresence?.items || []).map((it) => ({
        harnessId: it.auth?.id || it.harness?.id || it.harnessId || null,
        harnessName: it.auth?.name || it.harness?.name || it.harnessName || null,
        hasAuthFile: Boolean(it.auth?.hasAuthFile ?? it.hasAuthFile),
        envVarsPresent: Array.isArray(it.auth?.sources)
          ? it.auth.sources.filter((s) => s !== 'auth file')
          : Array.isArray(it.envVarsPresent)
            ? [...it.envVarsPresent]
            : [],
        authenticated: Boolean(it.auth?.present ?? it.authenticated),
      })),
    };
    const nativeDoctorTargets = (diagnostics.nativeDoctorTargets || []).map((t) => ({
      id: t.id ?? null,
      name: t.name ?? null,
      command: t.doctorAction?.label || null,
    }));
    const liveProbes = diagnostics.liveProbes?.enabled
      ? {
          enabled: true,
          allowWorkspaceMcp: Boolean(diagnostics.liveProbes.allowWorkspaceMcp),
          mcpServers: (diagnostics.liveProbes.mcpServers || []).map((s) => ({
            name: s.name ?? null,
            source: s.source ?? null,
            harnessId: s.harnessId ?? null,
            transport: s.transport ?? null,
            scope: s.scope ?? 'global',
            workspaceScoped: Boolean(s.workspaceScoped),
            configPath: s.configPath ?? null,
            ...(s.url ? { url: s.url } : {}),
            status: s.status ?? null,
            severity: s.severity ?? null,
            toolCount: s.toolCount ?? null,
            contextTokens: s.contextTokens ?? null,
            contextCostLevel: s.contextCostLevel ?? 'none',
            latencyMs: Number(s.latencyMs || 0),
            ...(s.httpStatus ? { httpStatus: s.httpStatus } : {}),
            ...(s.serverInfo ? { serverInfo: s.serverInfo } : {}),
            ...(s.protocolVersion ? { protocolVersion: s.protocolVersion } : {}),
            ...(s.error ? { error: s.error } : {}),
            ...(s.note ? { note: s.note } : {}),
            ...(s.skippedReason ? { skippedReason: s.skippedReason } : {}),
          })),
          auth: (diagnostics.liveProbes.auth || []).map((a) => ({
            harnessId: a.harnessId ?? null,
            name: a.name ?? null,
            installed: Boolean(a.installed),
            authPath: a.authPath ?? null,
            tokenStatus: a.tokenStatus ?? 'missing',
            expiresAt: a.expiresAt ?? null,
            expiryAge: a.expiryAge ?? null,
            hasOAuth: Boolean(a.hasOAuth),
            conflicts: Array.isArray(a.conflicts)
              ? a.conflicts.map((cf) => ({ envVar: cf.envVar ?? null, message: cf.message ?? null }))
              : [],
            cliStatus: a.cliStatus ?? 'not-run',
            cliDetail: a.cliDetail ?? null,
            severity: a.severity ?? 'info',
          })),
          summary: diagnostics.liveProbes.summary || null,
        }
      : undefined;
    console.log(
      JSON.stringify(
        {
          summary: diagnostics.summary,
          items,
          configSyntax: diagnostics.configSyntax,
          pathHygiene: diagnostics.pathHygiene,
          hmInstall,
          toolchains: diagnostics.toolchains,
          authPresence,
          nativeDoctorTargets,
          ...(liveProbes ? { liveProbes } : {}),
        },
        null,
        2
      )
    );
    setCiExitCodeIfNeeded();
    return;
  }

  const cols = resolveCliColumns();
  const detailIndent = cols < 72 ? 4 : 11;
  const subIndent = detailIndent + 2;
  const logWrapped = (text, opts = {}) => {
    for (const line of wrapIndentedText(text, cols, {
      indent: detailIndent,
      continuationIndent: subIndent,
      ...opts,
    })) {
      console.log(line);
    }
  };
  const logPath = (label, filePath, style = c.gray) => {
    if (!filePath) return;
    logWrapped(cleanSingleLine(filePath), {
      indent: subIndent,
      continuationIndent: subIndent + 2,
      prefix: label ? `${label} ` : '',
      style,
      preserveWhitespace: true,
    });
  };

  console.log(`\n${c.bold(c.cyan('Harness Doctor'))}`);
  console.log(`${c.gray(dividerLine(cols))}\n`);
  let issueCount = 0;

  for (const h of harnesses) {
    const safeName = cleanSingleLine(h.name || h.id);
    const safeActivePath = cleanSingleLine(h.activePath || '');
    if (h.health === 'needs-repair') {
      issueCount++;
      logWrapped(cleanSingleLine(h.healthNote || ''), {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.red('[REPAIR]'))} ${c.bold(safeName)}: `,
      });
      if (h.healthDetail) {
        logWrapped(cleanSingleLine(h.healthDetail), { prefix: 'Log hint: ', style: c.yellow });
      }
      if (h.staleLockPath) {
        logWrapped(cleanSingleLine(h.staleLockPath), { prefix: 'Lock:     ', style: c.gray, preserveWhitespace: true });
      }
      logWrapped(
        `Run hm repair ${cleanSingleLine(h.id)} (or hm doctor --fix, or press [f] in Doctor tab)`,
        { prefix: 'Fix:      ' }
      );
      console.log('');
    }
    if (h.installed && !h.inPath && h.addToPathAction) {
      issueCount++;
      logWrapped('is installed on disk but missing from PATH:', {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.yellow('[PATH]'))}   ${c.bold(safeName)} `,
      });
      logWrapped(safeActivePath, { prefix: 'Binary: ', preserveWhitespace: true });
      logWrapped(
        `Press [p] in hm to add ${cleanSingleLine(h.addToPathAction.dir || '')} to User PATH`,
        { prefix: 'Fix:    ' }
      );
      console.log('');
    }
    if (h.installed && h.duplicates?.length) {
      issueCount += h.duplicates.length;
      const actSz = h.sizeBytes ? `, ${formatBytes(h.sizeBytes)}` : '';
      logWrapped(`has ${h.duplicates.length + 1} installs:`, {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.yellow('[DUPLICATE]'))} ${c.bold(safeName)} `,
      });
      logWrapped(
        `${safeActivePath} (${cleanSingleLine(h.source || '—')}, v${cleanSingleLine(h.installedVersion || '—')}${actSz})`,
        { prefix: 'Active:    ', preserveWhitespace: true }
      );
      for (const d of h.duplicates) {
        const dSz = d.sizeBytes ? `, ${formatBytes(d.sizeBytes)}` : '';
        logWrapped(
          `${cleanSingleLine(d.path || '')} (${cleanSingleLine(d.source || '—')}${d.version ? `, v${cleanSingleLine(d.version)}` : ''}${dSz}) — ${cleanSingleLine(d.reason || 'duplicate')}`,
          { prefix: 'Duplicate: ', preserveWhitespace: true }
        );
        if (d.removeAction) {
          logWrapped(cleanSingleLine(d.removeAction.label || ''), {
            indent: subIndent,
            continuationIndent: subIndent + 2,
            prefix: 'Remove: ',
            style: c.cyan,
            preserveWhitespace: true,
          });
        }
      }
      logWrapped(`Run hm dedupe ${cleanSingleLine(h.id)} (or press [d] in Doctor tab)`, {
        prefix: 'Resolve:   ',
      });
      console.log('');
    }
    if (h.installed && h.archMismatch) {
      issueCount++;
      const isIncompatible = h.archStatus === 'incompatible';
      const archBadge = isIncompatible ? c.bold(c.red('[ARCH]')) : c.bold(c.yellow('[ARCH]'));
      const archVal = isIncompatible ? c.red(cleanSingleLine(h.arch || '')) : c.yellow(cleanSingleLine(h.arch || ''));
      const archSuffix = isIncompatible ? ' (incompatible)' : '';
      logWrapped(`on a ${cleanSingleLine(h.hostArch || '')} host${archSuffix}:`, {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${archBadge}   ${c.bold(safeName)} is ${archVal} `,
      });
      logWrapped(safeActivePath, { prefix: 'Binary: ', preserveWhitespace: true });
      if (h.archNote) logWrapped(cleanSingleLine(h.archNote), { prefix: 'Note:   ', style: c.gray });
      if (h.fixArchAction) {
        const shortcut = h.fixArchAction.cmd ? ' (press [f] in Doctor tab)' : '';
        logWrapped(`${cleanSingleLine(h.fixArchAction.label || '')}${shortcut}`, {
          prefix: 'Action: ',
          style: c.cyan,
        });
      }
      console.log('');
    }
    if (h.shimOnly) {
      issueCount++;
      logWrapped(`${cleanSingleLine(h.healthNote || '')} (${safeActivePath})`, {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.gray('[SHIM]')}   ${safeName}: `,
      });
      console.log('');
    }
  }

  const desktopArchItems = (diagnostics.items || []).filter((it) => it.kind === 'arch' && it.desktopApp);
  for (const it of desktopArchItems) {
    issueCount++;
    const app = it.desktopApp;
    const isIncompatible = app.archStatus === 'incompatible';
    const archBadge = isIncompatible ? c.bold(c.red('[ARCH]')) : c.bold(c.yellow('[ARCH]'));
    const archVal = isIncompatible ? c.red(cleanSingleLine(app.arch || '')) : c.yellow(cleanSingleLine(app.arch || ''));
    const archSuffix = isIncompatible ? ' (incompatible)' : '';
    logWrapped(`on a ${cleanSingleLine(app.hostArch || '')} host${archSuffix}:`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${archBadge}   ${c.bold(cleanSingleLine(app.name || app.id))} (desktop app) is ${archVal} `,
    });
    if (it.path) logWrapped(cleanSingleLine(it.path), { prefix: 'App:    ', preserveWhitespace: true });
    if (it.detail) logWrapped(cleanSingleLine(it.detail), { prefix: 'Note:   ', style: c.gray });
    console.log('');
  }

  if (artifacts.length) {
    issueCount += artifacts.length;
    const total = artifacts.reduce((s, a) => s + (a.sizeBytes || 0), 0);
    logWrapped(`${artifacts.length} leftover backup artifact(s) (${formatBytes(total)}):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.cyan('[LEFTOVERS]'))} `,
    });
    const artCols = allocateColumnWidths(
      cols,
      [
        { key: 'type', min: 8, max: 11, weight: 0.3 },
        { key: 'size', min: 7, max: 10, weight: 0.3 },
        { key: 'path', min: 12, flex: true, weight: 2.5 },
      ],
      detailIndent,
      1
    );
    for (const a of artifacts) {
      console.log(
        formatTableRow(
          [cleanSingleLine(a.type || ''), formatBytes(a.sizeBytes), cleanSingleLine(a.path || '')],
          artCols,
          detailIndent,
          1
        )
      );
    }
    console.log('');
    logWrapped('Run hm clean to remove .old binaries (or hm clean --all to also delete .broken-* dirs).');
    console.log('');
  }

  // Expanded diagnostics: config syntax errors, warnings & unreadable/skipped notices
  const configResults = diagnostics.configSyntax || [];
  const invalidConfigs = configResults.filter((cfg) => cfg.valid === false);
  const warningConfigs = configResults.filter(
    (cfg) => cfg.valid === true && Array.isArray(cfg.warnings) && cfg.warnings.length > 0
  );
  const unreadableConfigs = configResults.filter((cfg) => cfg.valid === null && cfg.status === 'unreadable');
  const skippedConfigs = configResults.filter((cfg) => cfg.valid === null && cfg.status !== 'unreadable');
  if (invalidConfigs.length > 0) {
    issueCount += invalidConfigs.length;
    console.log(`  ${c.bold(c.red('[CONFIG]'))} ${invalidConfigs.length} config syntax error(s):`);
    for (const cfg of invalidConfigs) {
      const lineInfo = cfg.errorLine ? ` (line ${cfg.errorLine})` : '';
      const fmt = cleanSingleLine(String(cfg.format || 'config').toUpperCase());
      const scopeTag = cfg.scope === 'project' ? ' · project' : '';
      const harnessLbl = cleanSingleLine(cfg.harness || 'unknown');
      const errMsg = cleanSingleLine(cfg.errorMessage || 'Syntax error');
      logWrapped(`[${harnessLbl}${scopeTag}] ${errMsg}${lineInfo}`, { prefix: `${c.red(fmt)} ` });
      logPath('', cfg.filePath);
    }
    console.log('');
  }
  if (warningConfigs.length > 0) {
    issueCount += warningConfigs.length;
    console.log(`  ${c.bold(c.yellow('[CONFIG]'))} ${warningConfigs.length} config syntax warning(s):`);
    for (const cfg of warningConfigs) {
      const firstWarn = cfg.warnings[0];
      const lineInfo = firstWarn?.line ? ` (line ${firstWarn.line})` : '';
      const fmt = cleanSingleLine(String(cfg.format || 'config').toUpperCase());
      const scopeTag = cfg.scope === 'project' ? ' · project' : '';
      const harnessLbl = cleanSingleLine(cfg.harness || 'unknown');
      const warnMsg = cleanSingleLine(firstWarn?.message || 'Config warning');
      logWrapped(`[${harnessLbl}${scopeTag}] ${warnMsg}${lineInfo}`, { prefix: `${c.yellow(fmt)} ` });
      logPath('', cfg.filePath);
    }
    console.log('');
  }
  if (unreadableConfigs.length > 0) {
    issueCount += unreadableConfigs.length;
    console.log(`  ${c.bold(c.yellow('[CONFIG]'))} ${unreadableConfigs.length} unreadable config file(s):`);
    for (const cfg of unreadableConfigs) {
      const fmt = cleanSingleLine(String(cfg.format || 'config').toUpperCase());
      const scopeTag = cfg.scope === 'project' ? ' · project' : '';
      const harnessLbl = cleanSingleLine(cfg.harness || 'unknown');
      const errMsg = cleanSingleLine(cfg.errorMessage || 'Unable to read config file');
      logWrapped(`[${harnessLbl}${scopeTag}] ${errMsg}`, { prefix: `${c.yellow(fmt)} ` });
      logPath('', cfg.filePath);
    }
    console.log('');
  }
  if (skippedConfigs.length > 0) {
    console.log(`  ${c.bold(c.cyan('[CONFIG]'))} ${skippedConfigs.length} skipped config file(s):`);
    for (const cfg of skippedConfigs) {
      const fmt = cleanSingleLine(String(cfg.format || 'config').toUpperCase());
      const scopeTag = cfg.scope === 'project' ? ' · project' : '';
      const harnessLbl = cleanSingleLine(cfg.harness || 'unknown');
      const errMsg = cleanSingleLine(cfg.errorMessage || 'Skipped validation');
      logWrapped(`[${harnessLbl}${scopeTag}] ${errMsg}`, { prefix: `${c.gray(fmt)} ` });
      logPath('', cfg.filePath);
    }
    console.log('');
  }

  // Expanded diagnostics: plaintext secrets in config files (#158, zero-leak)
  const configSecretItems = (diagnostics.items || []).filter((it) => it.kind === 'config-secret');
  if (configSecretItems.length > 0) {
    issueCount += configSecretItems.length;
    logWrapped(`${configSecretItems.length} hardcoded plaintext secret(s) in config files:`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.red('[SECRET]'))} `,
    });
    for (const it of configSecretItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Secret'))} — `,
      });
      logPath('File:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: overly permissive workspace approvals (#158)
  const workspaceApprovalItems = (diagnostics.items || []).filter((it) => it.kind === 'workspace-approval');
  if (workspaceApprovalItems.length > 0) {
    issueCount += workspaceApprovalItems.length;
    logWrapped(`${workspaceApprovalItems.length} overly permissive workspace approval(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.yellow('[SECURITY]'))} `,
    });
    for (const it of workspaceApprovalItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Approval'))} — `,
      });
      logPath('File:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: broken & Windows-hygiene MCP servers
  const brokenMcpItems = (diagnostics.items || []).filter((it) => it.kind === 'mcp-broken');
  if (brokenMcpItems.length > 0) {
    issueCount += brokenMcpItems.length;
    console.log(`  ${c.bold(c.red('[MCP]'))}    ${brokenMcpItems.length} broken MCP server(s):`);
    for (const it of brokenMcpItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'MCP'))} — `,
      });
      logPath('Config:', it.path);
    }
    console.log('');
  }
  const winMcpItems = (diagnostics.items || []).filter((it) => it.kind === 'mcp-windows');
  if (winMcpItems.length > 0) {
    issueCount += winMcpItems.length;
    console.log(`  ${c.bold(c.yellow('[MCP]'))}    ${winMcpItems.length} Windows MCP warning(s):`);
    for (const it of winMcpItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'MCP'))} — `,
      });
      logPath('Config:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: broken & off-PATH LSPs
  const brokenLspItems = (diagnostics.items || []).filter((it) => it.kind === 'lsp-broken');
  if (brokenLspItems.length > 0) {
    issueCount += brokenLspItems.length;
    console.log(`  ${c.bold(c.red('[LSP]'))}    ${brokenLspItems.length} broken LSP configuration(s):`);
    for (const it of brokenLspItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'LSP'))} — `,
      });
      logPath('Config:', it.path);
    }
    console.log('');
  }

  const offPathLspItems = (diagnostics.items || []).filter((it) => it.kind === 'lsp-off-path');
  if (offPathLspItems.length > 0) {
    issueCount += offPathLspItems.length;
    console.log(`  ${c.bold(c.yellow('[LSP PATH]'))} ${offPathLspItems.length} installed LSP(s) off PATH:`);
    for (const it of offPathLspItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'LSP'))} — `,
      });
      if (it.addPathDir) {
        logPath('Dir:', it.addPathDir, c.cyan);
      }
    }
    console.log('');
  }

  // Expanded diagnostics: broken, CRLF, hygiene & duplicate hooks
  const hookDiagItems = (diagnostics.items || []).filter(
    (it) =>
      it.kind === 'hook-broken' ||
      it.kind === 'hook-crlf' ||
      it.kind === 'hook-hygiene' ||
      it.kind === 'hook-duplicate'
  );
  if (hookDiagItems.length > 0) {
    issueCount += hookDiagItems.length;
    const brokenHookCnt = hookDiagItems.filter((it) => it.kind === 'hook-broken').length;
    console.log(
      `  ${c.bold(brokenHookCnt > 0 ? c.red('[HOOKS]') : c.yellow('[HOOKS]'))}  ${hookDiagItems.length} hook issue(s):`
    );
    for (const it of hookDiagItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Hook'))} — `,
      });
      logPath('Config:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: duplicate & overridden skills
  const skillDiagItems = (diagnostics.items || []).filter((it) => it.kind === 'skill-duplicate' || it.kind === 'skill-override');
  if (skillDiagItems.length > 0) {
    const dupSkillCnt = skillDiagItems.filter((it) => it.kind === 'skill-duplicate').length;
    if (dupSkillCnt > 0) issueCount += dupSkillCnt;
    console.log(
      `  ${c.bold(dupSkillCnt > 0 ? c.yellow('[SKILLS]') : c.cyan('[SKILLS]'))} ${skillDiagItems.length} multi-location skill(s):`
    );
    for (const it of skillDiagItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Skill'))} — `,
      });
      logPath('File:  ', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: instruction precedence, length/truncation caps, @imports & file integrity (#152)
  const ruleDiagItems = (diagnostics.items || []).filter(
    (it) =>
      it.kind === 'instruction-shadowing' ||
      it.kind === 'instruction-size' ||
      it.kind === 'instruction-hygiene'
  );
  if (ruleDiagItems.length > 0) {
    const actionableRuleCnt = ruleDiagItems.filter((it) => it.severity === 'warn' || it.severity === 'error').length;
    if (actionableRuleCnt > 0) issueCount += actionableRuleCnt;
    const hasRuleErr = ruleDiagItems.some((it) => it.severity === 'error');
    const ruleBadge = hasRuleErr ? c.red('[RULES]') : actionableRuleCnt > 0 ? c.yellow('[RULES]') : c.cyan('[RULES]');
    logWrapped(`${ruleDiagItems.length} instruction/rules hygiene finding(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(ruleBadge)}  `,
    });
    for (const it of ruleDiagItems) {
      const sub = it.subtitle ? ` (${cleanSingleLine(it.subtitle)})` : '';
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Rules'))}${sub} — `,
      });
      logPath('File:  ', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: Git .gitignore hygiene leaks (#288)
  const gitignoreItems = (diagnostics.items || []).filter((it) => it.kind === 'gitignore-leak');
  if (gitignoreItems.length > 0) {
    issueCount += gitignoreItems.length;
    const hasGitignoreErr = gitignoreItems.some((it) => it.severity === 'error');
    const gitBadge = hasGitignoreErr ? c.red('[GITIGNORE]') : c.yellow('[GITIGNORE]');
    logWrapped(`${gitignoreItems.length} Git .gitignore hygiene finding(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(gitBadge)} `,
    });
    for (const it of gitignoreItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || '.gitignore'))} — `,
      });
      logPath('File:  ', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: cache bloat (> 250 MB)
  const cacheBloatItems = (diagnostics.items || []).filter((it) => it.kind === 'cache-bloat');
  if (cacheBloatItems.length > 0) {
    issueCount += cacheBloatItems.length;
    logWrapped(`${cacheBloatItems.length} harness(es) exceed 250 MB cache/disk threshold:`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.yellow('[CACHE]'))}  `,
    });
    for (const it of cacheBloatItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Cache'))} (${formatBytes(it.sizeBytes || 0)}): `,
      });
      logPath('Path:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: multi-GB harness state bloat (#157)
  const stateBloatItems = (diagnostics.items || []).filter((it) => it.kind === 'state-bloat');
  if (stateBloatItems.length > 0) {
    const actionableStateCnt = stateBloatItems.filter((it) => it.severity === 'warn' || it.severity === 'error').length;
    if (actionableStateCnt > 0) issueCount += actionableStateCnt;
    const hasHighBloat = stateBloatItems.some((it) => it.severity === 'error');
    const stateBadge = hasHighBloat ? c.red('[STATE]') : actionableStateCnt > 0 ? c.yellow('[STATE]') : c.cyan('[STATE]');
    logWrapped(`${stateBloatItems.length} harness state bloat/cap finding(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(stateBadge)}  `,
    });
    for (const it of stateBloatItems) {
      const metric = it.subtitle ? cleanSingleLine(it.subtitle) : formatBytes(it.sizeBytes || 0);
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'State'))} (${metric}): `,
      });
      logPath('Path:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: stale lockfiles
  const staleLockItems = (diagnostics.items || []).filter((it) => it.kind === 'stale-lock');
  if (staleLockItems.length > 0) {
    issueCount += staleLockItems.length;
    console.log(`  ${c.bold(c.yellow('[LOCK]'))}   ${staleLockItems.length} stale lockfile(s) detected:`);
    for (const it of staleLockItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Lockfile'))} (${formatBytes(it.sizeBytes || 0)}): `,
      });
      logPath('Path:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: auth override conflicts & custom provider env overrides
  const authIssueItems = (diagnostics.items || []).filter(
    (it) => it.kind === 'auth-conflict' || it.kind === 'auth-override'
  );
  if (authIssueItems.length > 0) {
    const warnAuthCnt = authIssueItems.filter((it) => it.severity === 'warn' || it.severity === 'error').length;
    if (warnAuthCnt > 0) issueCount += warnAuthCnt;
    logWrapped(`${authIssueItems.length} auth conflict/override notice(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(warnAuthCnt > 0 ? c.yellow('[AUTH]') : c.cyan('[AUTH]'))}   `,
    });
    for (const it of authIssueItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Auth'))} — `,
      });
    }
    console.log('');
  }

  // Expanded diagnostics: overly open POSIX credential file permissions (#158)
  const authPermItems = (diagnostics.items || []).filter((it) => it.kind === 'auth-perms');
  if (authPermItems.length > 0) {
    issueCount += authPermItems.length;
    logWrapped(`${authPermItems.length} credential file(s) with overly open POSIX permissions:`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.yellow('[PERMS]'))}  `,
    });
    for (const it of authPermItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Permissions'))} — `,
      });
      logPath('File:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: shadowed hm installs on PATH & cloud-synced git checkouts (#256)
  const hmShadowedItems = (diagnostics.items || []).filter((it) => it.kind === 'hm-shadowed');
  if (hmShadowedItems.length > 0) {
    issueCount += hmShadowedItems.length;
    for (const it of hmShadowedItems) {
      const act = it.activeInstall || diagnostics.hmInstall?.active;
      const shList = Array.isArray(it.shadowedInstalls)
        ? it.shadowedInstalls
        : diagnostics.hmInstall?.shadowed || [];
      logWrapped(cleanSingleLine(it.title || 'Multiple hm installs detected on PATH'), {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.yellow('[HM PATH]'))} `,
      });
      if (act) {
        const ver = act.version ? `, v${cleanSingleLine(act.version)}` : '';
        const stale = act.stale ? ', stale' : '';
        logWrapped(`${cleanSingleLine(act.execPath || '')} (${cleanSingleLine(act.installType || 'manual')}${ver}${stale})`, {
          prefix: 'Active:   ',
          preserveWhitespace: true,
        });
      }
      for (const sh of shList) {
        const ver = sh.version ? `, v${cleanSingleLine(sh.version)}` : '';
        const stale = sh.stale ? ', stale' : '';
        logWrapped(`${cleanSingleLine(sh.execPath || '')} (${cleanSingleLine(sh.installType || 'manual')}${ver}${stale})`, {
          prefix: 'Shadowed: ',
          preserveWhitespace: true,
        });
      }
      if (it.shellPrecedenceNote) {
        logWrapped(cleanSingleLine(it.shellPrecedenceNote), {
          prefix: 'Shell:    ',
          style: c.yellow,
        });
      }
      const cmds = Array.isArray(it.cleanupCommands)
        ? it.cleanupCommands
        : diagnostics.hmInstall?.cleanupCommands || [];
      for (const cmd of cmds) {
        if (!cmd || (!cmd.command && !cmd.note)) continue;
        // Never rewrite an executable command during sanitization; withhold it if cleanSingleLine would alter it.
        const safeExecCmd = cmd.command && cleanSingleLine(cmd.command) === cmd.command ? cmd.command : null;
        if (safeExecCmd) {
          const roleLabel = cmd.role === 'active' ? 'Remove active:   ' : 'Remove shadowed: ';
          // Print executable cleanup commands on one physical line so copy-paste never splits quoted paths
          console.log(`${' '.repeat(subIndent)}${roleLabel}${c.cyan(safeExecCmd)}`);
          if (cmd.note) {
            logWrapped(cleanSingleLine(cmd.note), {
              indent: subIndent + 2,
              continuationIndent: subIndent + 2,
              style: c.gray,
            });
          }
        } else if (cmd.note) {
          logWrapped(cleanSingleLine(cmd.note), {
            indent: subIndent,
            continuationIndent: subIndent + 2,
            prefix: 'Guidance:        ',
            style: c.gray,
          });
        }
      }
      console.log('');
    }
  }

  const hmCloudGitItems = (diagnostics.items || []).filter((it) => it.kind === 'hm-cloud-git');
  if (hmCloudGitItems.length > 0) {
    issueCount += hmCloudGitItems.length;
    for (const it of hmCloudGitItems) {
      logWrapped(cleanSingleLine(it.title || 'Active hm git checkout is inside a cloud-synced folder'), {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.yellow('[HM GIT]'))} `,
      });
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: 'Detail: ',
      });
      logPath('Checkout:', it.path);
      console.log('');
    }
  }

  // Opt-in live probes: [LIVE MCP] & [LIVE AUTH] (only rendered when --live was passed)
  if (diagnostics.liveProbes?.enabled) {
    const liveMcps = Array.isArray(diagnostics.liveProbes.mcpServers) ? diagnostics.liveProbes.mcpServers : [];
    const liveMcpSum = diagnostics.liveProbes.summary?.mcp || {};
    const mcpHasErr = liveMcps.some((s) => s.severity === 'error');
    const mcpHasWarn = liveMcps.some((s) => s.severity === 'warn');
    if (mcpHasErr || mcpHasWarn) {
      issueCount += liveMcps.filter((s) => s.severity === 'error' || s.severity === 'warn').length;
    }
    const liveMcpBadge = mcpHasErr
      ? c.red('[LIVE MCP]')
      : mcpHasWarn
        ? c.yellow('[LIVE MCP]')
        : c.green('[LIVE MCP]');
    const mcpHeaderSummary =
      liveMcps.length === 0
        ? 'No MCP servers discovered for live probing.'
        : `${Number(liveMcpSum.probed || 0)} probed (${Number(liveMcpSum.healthy || 0)} ok, ${Number(liveMcpSum.failed || 0)} failed, ${Number(liveMcpSum.timedOut || 0)} timeout, ${Number(liveMcpSum.skipped || 0)} skipped) · ${Number(liveMcpSum.totalTools || 0)} tools (~${Number(liveMcpSum.totalContextTokens || 0)} est. tokens)`;
    logWrapped(mcpHeaderSummary, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(liveMcpBadge)} `,
    });
    for (const s of liveMcps) {
      const statusText = cleanSingleLine(s.status || 'unknown');
      const statusStyled =
        s.severity === 'error'
          ? c.red(statusText)
          : s.severity === 'warn'
            ? c.yellow(statusText)
            : s.status === 'skipped'
              ? c.gray(statusText)
              : c.green(statusText);
      const scopeTag = s.workspaceScoped ? ` [${cleanSingleLine(s.scope || 'workspace')}]` : '';
      const metrics =
        s.toolCount !== null && s.toolCount !== undefined
          ? ` — ${s.toolCount} tools, ~${Number(s.contextTokens || 0)} tokens (${Number(s.latencyMs || 0)}ms)`
          : s.latencyMs
            ? ` (${Number(s.latencyMs)}ms)`
            : '';
      const detailTail = s.error
        ? ` — ${cleanSingleLine(s.error)}`
        : s.note
          ? ` — ${cleanSingleLine(s.note)}`
          : '';
      logWrapped(`${statusStyled}${metrics}${detailTail}`, {
        prefix: `${c.bold(cleanSingleLine(s.name || 'mcp'))} (${cleanSingleLine(s.harnessId || s.source || 'mcp')}${scopeTag}): `,
      });
      if (s.configPath) {
        logPath('Config:', s.configPath);
      }
    }
    console.log('');

    const liveAuth = Array.isArray(diagnostics.liveProbes.auth) ? diagnostics.liveProbes.auth : [];
    const authHasErr = liveAuth.some((a) => a.severity === 'error');
    const authHasWarn = liveAuth.some((a) => a.severity === 'warn');
    if (authHasErr || authHasWarn) {
      issueCount += liveAuth.filter((a) => a.severity === 'error' || a.severity === 'warn').length;
    }
    const liveAuthBadge = authHasErr
      ? c.red('[LIVE AUTH]')
      : authHasWarn
        ? c.yellow('[LIVE AUTH]')
        : c.green('[LIVE AUTH]');
    const liveAuthSum = diagnostics.liveProbes.summary?.auth || {};
    logWrapped(
      `Tier-1 read-only auth health (${Number(liveAuthSum.checked || liveAuth.length)} checked, ${Number(liveAuthSum.expired || 0)} expired, ${Number(liveAuthSum.conflicts || 0)} conflict(s)):`,
      {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(liveAuthBadge)} `,
      }
    );
    for (const a of liveAuth) {
      if (!a.installed && a.tokenStatus === 'missing' && (!a.conflicts || a.conflicts.length === 0)) {
        continue;
      }
      const tokStatus = cleanSingleLine(a.tokenStatus || 'missing');
      const tokStyled =
        tokStatus === 'expired'
          ? c.red(tokStatus)
          : tokStatus === 'expiring-soon' || tokStatus === 'unreadable'
            ? c.yellow(tokStatus)
            : tokStatus === 'valid'
              ? c.green(tokStatus)
              : c.gray(tokStatus);
      const parts = [tokStyled];
      if (a.expiryAge) parts.push(cleanSingleLine(a.expiryAge));
      if (a.cliStatus && a.cliStatus !== 'not-run' && a.cliStatus !== 'unavailable') {
        parts.push(`cli:${cleanSingleLine(a.cliStatus)}`);
      }
      if (Array.isArray(a.conflicts) && a.conflicts.length > 0) {
        parts.push(c.yellow(`conflict:${a.conflicts.map((cf) => cleanSingleLine(cf.envVar)).join(',')}`));
      }
      logWrapped(parts.join(' · '), {
        prefix: `${c.bold(cleanSingleLine(a.name || a.harnessId || 'harness'))}: `,
      });
      if (a.authPath) {
        logPath('Auth:  ', a.authPath);
      }
      for (const cf of a.conflicts || []) {
        logWrapped(cleanSingleLine(cf.message || ''), {
          indent: subIndent,
          continuationIndent: subIndent + 2,
          prefix: 'Warn:  ',
          style: c.yellow,
        });
      }
      if (a.cliDetail && (a.cliStatus === 'unauthenticated' || a.cliStatus === 'timeout' || a.cliStatus === 'error')) {
        logWrapped(cleanSingleLine(a.cliDetail), {
          indent: subIndent,
          continuationIndent: subIndent + 2,
          prefix: 'CLI:   ',
          style: c.yellow,
        });
      }
    }
    console.log('');
  }

  // Environment & Readiness summary (Config Syntax, PATH Hygiene, Core Toolchains, Boolean Auth Presence)
  const cfgTotal = configResults.length;
  const cfgValid = configResults.filter((cfg) => cfg.valid === true).length;
  const cfgWarn = warningConfigs.length + unreadableConfigs.length + skippedConfigs.length;
  const ph = diagnostics.pathHygiene || { totalEntries: 0, validDirs: [], deadDirs: [], duplicates: [] };
  if (ph.deadDirs.length > 0) issueCount++;

  const cfgSummaryParts = [c.green(`${cfgValid} valid`)];
  if (invalidConfigs.length > 0) cfgSummaryParts.push(c.red(`${invalidConfigs.length} invalid`));
  if (warningConfigs.length > 0) cfgSummaryParts.push(c.yellow(`${warningConfigs.length} warn`));
  if (unreadableConfigs.length > 0) cfgSummaryParts.push(c.yellow(`${unreadableConfigs.length} unreadable`));
  if (skippedConfigs.length > 0) cfgSummaryParts.push(c.gray(`${skippedConfigs.length} skipped`));

  const envLabelW = cols < 72 ? 15 : 18;
  const envContIndent = cols < 72 ? detailIndent + 2 : detailIndent + envLabelW + 1;
  const logEnvRow = (label, segments, sep = '  ') => {
    for (const line of wrapSegments(segments, cols, {
      indent: detailIndent,
      continuationIndent: envContIndent,
      sep,
      prefix: `${padRight(c.bold(label), envLabelW)} `,
    })) {
      console.log(line);
    }
  };

  console.log(`  ${c.bold('Environment & Readiness:')}`);
  logEnvRow(
    'Config syntax:',
    cfgTotal === 0
      ? [c.gray('no harness config files found')]
      : invalidConfigs.length === 0 && cfgWarn === 0
        ? [c.green(`${cfgValid}/${cfgTotal} valid`)]
        : cfgSummaryParts,
    ' · '
  );
  logEnvRow(
    'User PATH:',
    [
      `${ph.totalEntries} entries`,
      c.green(`${ph.validDirs.length} valid`),
      ph.deadDirs.length > 0 ? c.yellow(`${ph.deadDirs.length} dead`) : c.gray('0 dead'),
      ph.duplicates.length > 0 ? c.yellow(`${ph.duplicates.length} duplicate`) : c.gray('0 duplicate'),
    ],
    ', '
  );
  if (ph.deadDirs.length > 0) {
    const sampleDead = ph.deadDirs
      .slice(0, 4)
      .map((d) => cleanSingleLine(d))
      .join(', ');
    const more = ph.deadDirs.length > 4 ? ` (+${ph.deadDirs.length - 4} more)` : '';
    logWrapped(`Dead: ${sampleDead}${more}`, {
      indent: envContIndent,
      continuationIndent: envContIndent,
      style: c.gray,
    });
  }
  if (ph.duplicates.length > 0) {
    const sampleDups = ph.duplicates
      .slice(0, 3)
      .map((d) => cleanSingleLine(d))
      .join(', ');
    const more = ph.duplicates.length > 3 ? ` (+${ph.duplicates.length - 3} more)` : '';
    logWrapped(`Dupes: ${sampleDups}${more}`, {
      indent: envContIndent,
      continuationIndent: envContIndent,
      style: c.gray,
    });
  }

  const toolchains = diagnostics.toolchains || [];
  const readyTools = toolchains.filter((t) => t.available).length;
  const toolBadges = toolchains.map((t) => {
    const safeTool = cleanSingleLine(t.name);
    return t.available ? c.green(`${safeTool}:ok`) : t.essential ? c.yellow(`${safeTool}:missing`) : c.gray(`${safeTool}:missing`);
  });
  logEnvRow('Toolchains:', [`${readyTools}/${toolchains.length} ready`, ...toolBadges], '  ');

  // Strictly boolean auth presence (NEVER print auth values!)
  const auth = diagnostics.authPresence || { envVars: [], harnesses: [] };
  const envAuthPills = (auth.envVars || []).map((ev) => {
    const safeVar = cleanSingleLine(ev.name);
    return ev.present ? c.green(`${safeVar}:present`) : c.gray(`${safeVar}:missing`);
  });
  logEnvRow('Auth env vars:', envAuthPills.length > 0 ? envAuthPills : [c.gray('none checked')], '  ');
  if ((auth.harnesses || []).length > 0) {
    const harnessAuthPills = auth.harnesses.map((ah) => {
      const safeH = cleanSingleLine(ah.id || ah.name);
      if (ah.status === 'present' || ah.present) return c.green(`${safeH}:present`);
      if (ah.status === 'n/a') return c.gray(`${safeH}:n/a`);
      return c.yellow(`${safeH}:missing`);
    });
    logEnvRow('Harness auth:', harnessAuthPills, '  ');
  }
  if ((auth.overrides || []).length > 0) {
    const overridePills = auth.overrides.map((ov) =>
      c.yellow(`${cleanSingleLine(ov.name)}=${cleanSingleLine(ov.target || 'enabled')}`)
    );
    logEnvRow('Auth overrides:', overridePills, '  ');
  }
  console.log('');

  // Native harness doctors available
  const nativeTargetMap = new Map();
  for (const t of getBatchNativeDoctorTargets(harnesses)) {
    nativeTargetMap.set(t.id, { id: t.id, label: t.doctorAction?.label || `${t.id} doctor` });
  }
  for (const h of harnesses) {
    if (h.installed && h.doctorAction && !nativeTargetMap.has(h.id)) {
      nativeTargetMap.set(h.id, { id: h.id, label: h.doctorAction.label });
    }
  }
  const nativeDocs = [...nativeTargetMap.values()];
  if (nativeDocs.length) {
    console.log(`  ${c.bold('Native harness doctors available:')}`);
    const nativeCols = allocateColumnWidths(
      cols,
      [
        { key: 'cmd', min: 14, max: 26, weight: 1 },
        { key: 'label', min: 12, flex: true, weight: 2 },
      ],
      detailIndent,
      2
    );
    for (const nd of nativeDocs) {
      console.log(
        formatTableRow(
          [c.cyan(`hm doctor ${cleanSingleLine(nd.id)}`), c.gray(`-> ${cleanSingleLine(nd.label)}`)],
          nativeCols,
          detailIndent,
          2
        )
      );
    }
    console.log('');
  }

  const s = diagnostics.summary || { errors: 0, warnings: 0, info: 0 };
  if (issueCount === 0 && s.errors === 0 && s.warnings === 0) {
    for (const line of wrapIndentedText(
      'All clean! No duplicates, broken installs, config errors, or ecosystem issues found.',
      cols,
      { indent: 2, continuationIndent: 2, style: c.green }
    )) {
      console.log(line);
    }
  } else {
    for (const line of wrapSegments(
      [
        s.errors > 0 ? c.red(`${s.errors} error(s)`) : c.green('0 errors'),
        s.warnings > 0 ? c.yellow(`${s.warnings} warning(s)`) : c.gray('0 warnings'),
        c.gray(`${s.info} info`),
      ],
      cols,
      { indent: 2, continuationIndent: 4, sep: ' · ', prefix: `${c.bold('Summary:')} ` }
    )) {
      console.log(line);
    }
  }
  for (const line of wrapIndentedText(
    'Tip: Run hm doctor --report for a redacted Markdown report, hm doctor --project --ci for repo-only CI checks, or hm doctor --json for JSON.',
    cols,
    { indent: 2, continuationIndent: 2, style: c.gray }
  )) {
    console.log(line);
  }
  console.log('');
  setCiExitCodeIfNeeded();
}

export async function cmdRepair(ctx, preScanned = null, fixAll = false) {
  const { flags, positional } = ctx;
  const [{ scanHostHarnesses }, { repairHostHarness }] = await Promise.all([
    import('../scanner.js'),
    import('../updater.js'),
  ]);
  const harnesses = preScanned || (await scanHostHarnesses()).harnesses;
  const installed = harnesses.filter((h) => h.installed);
  const targetId = fixAll ? null : positional[0]?.toLowerCase();
  const isJson = flags.has('--json');

  const onLine = (line, isErr) => {
    if (isJson) return;
    (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
  };

  let targets = [];
  if (fixAll || flags.has('--all') || !targetId) {
    targets = installed.filter((h) => h.health === 'needs-repair' && h.repairAction?.cmd);
    if (targets.length === 0) {
      if (isJson) {
        console.log(JSON.stringify({ ok: true, repaired: [], message: 'No broken harnesses currently need repair.' }, null, 2));
      } else {
        console.log(c.green('No broken harnesses currently need repair.'));
      }
      return;
    }
  } else {
    const found = installed.find((h) => h.id === targetId || h.commands.includes(targetId));
    if (!found) {
      throw new CliError(`Harness "${cleanSingleLine(targetId)}" is not installed on ${getPlatformLabel()}.`, {
        exitCode: 1,
        code: 'NOT_INSTALLED',
        hint: "Run 'hm status' to see installed harnesses.",
        details: { repaired: [] },
      });
    }
    if (!found.repairAction?.cmd) {
      throw new CliError(`${cleanSingleLine(found.name)} has no automated repair command configured.`, {
        exitCode: 1,
        code: 'NO_REPAIR_ACTION',
        details: { repaired: [] },
      });
    }
    targets = [found];
  }

  let allOk = true;
  const repaired = [];
  for (const h of targets) {
    const res = await repairHostHarness(h, onLine, { runDoctorAfter: true });
    if (!res.ok) allOk = false;
    repaired.push({
      id: h.id,
      name: h.name,
      ok: Boolean(res.ok),
      code: res.code ?? null,
      ...(res.error ? { error: res.error } : {}),
    });
  }
  if (isJson) {
    console.log(JSON.stringify({ ok: allOk, repaired }, null, 2));
  }
  process.exitCode = allOk ? 0 : 1;
}

export function getDedupeActiveCopyUnsafeReason(target, activeCopy, toRemove = []) {
  if (!activeCopy || activeCopy.role !== 'ACTIVE') {
    return 'active copy is not a healthy binary';
  }
  if (
    /shim/i.test(activeCopy.source || '') ||
    Boolean(target.shimOnly) ||
    Boolean(target.shimWarning) ||
    target.health === 'shim-only'
  ) {
    const detail = cleanSingleLine(activeCopy.source || target.healthNote || 'shim');
    return `active copy is a shim (${detail})`;
  }
  if (target.health === 'needs-repair' || Boolean(target.needsRepair)) {
    const detail = cleanSingleLine(target.healthNote || 'needs-repair');
    return `active copy needs repair (${detail})`;
  }
  if (target.health && target.health !== 'ok') {
    const note = target.healthNote ? ` — ${cleanSingleLine(target.healthNote)}` : '';
    return `active copy is not a healthy binary (health: ${cleanSingleLine(target.health)}${note})`;
  }
  if (!activeCopy.path || !fs.existsSync(activeCopy.path)) {
    return 'active executable path does not exist on disk';
  }
  if (
    target.probeFailed === true ||
    target.probeTimedOut === true ||
    !activeCopy.version ||
    activeCopy.version === 'unknown' ||
    /package\.json/i.test(String(target.versionSource || ''))
  ) {
    return 'active executable version could not be directly probed';
  }
  const norm = (p) => {
    try {
      const rp = fs.realpathSync(p);
      return (IS_WIN ? rp.toLowerCase() : rp).replace(/[\\/]+$/, '');
    } catch {
      const rp = path.resolve(p);
      return (IS_WIN ? rp.toLowerCase() : rp).replace(/[\\/]+$/, '');
    }
  };
  const keepNorm = norm(activeCopy.path);
  const keepDirNorm = norm(path.dirname(activeCopy.path));
  for (const dup of toRemove) {
    const act = dup?.removeAction;
    if (!act) continue;
    const candidates = [
      dup.path,
      act.path,
      act.targetPath,
      act.packageDir,
      act.prefix,
      ...(Array.isArray(act.paths) ? act.paths : []),
    ].filter((v) => typeof v === 'string' && v.trim());
    for (const cPath of candidates) {
      const cNorm = norm(cPath);
      if (
        cNorm === keepNorm ||
        keepNorm.startsWith(cNorm + path.sep) ||
        (act.prefix && norm(act.prefix) === keepDirNorm) ||
        (act.cmd && activeCopy.removeAction?.label && act.label === activeCopy.removeAction.label)
      ) {
        return `duplicate removal action (${cleanSingleLine(act.label || cPath)}) overlaps the kept installation`;
      }
    }
  }
  return null;
}

export async function cmdDedupe(ctx, deps = null) {
  const { flags, positional, signal } = ctx;
  const [{ scanHostHarnesses }, { removeInstallAction, formatBytes }] =
    deps?.scanner && deps?.updater
      ? [deps.scanner, deps.updater]
      : await Promise.all([import('../scanner.js'), import('../updater.js')]);
  const { harnesses } = await scanHostHarnesses();
  const withDups = harnesses.filter((h) => h.installed && h.duplicates?.length > 0);
  const dryRun = isDryRun(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));
  const isInteractive =
    typeof deps?.isInteractive === 'function'
      ? Boolean(deps.isInteractive(ctx))
      : canPromptInteractively(ctx);

  if (withDups.length === 0) {
    console.log(c.green('No duplicate harness installations detected.'));
    return;
  }

  const targetId = positional[0]?.toLowerCase();
  let target = null;
  if (targetId) {
    target = withDups.find((h) => h.id === targetId || h.commands.includes(targetId));
    if (!target) {
      throw new CliError(
        `No duplicates found for "${cleanSingleLine(targetId)}". Harnesses with duplicates: ${withDups.map((h) => h.id).join(', ')}`,
        { exitCode: 1, code: 'NO_DUPLICATES' }
      );
    }
  } else if (withDups.length === 1) {
    target = withDups[0];
  } else {
    console.log(`\n${c.bold(c.cyan('Harnesses with duplicate installations:'))}\n`);
    for (const h of withDups) {
      console.log(`  ${padRight(c.cyan(h.id), 12)} ${h.name} (${h.duplicates.length + 1} copies)`);
    }
    console.log(`\nRun ${c.bold('hm dedupe <id>')} to choose which copy to keep.\n`);
    return;
  }

  const copies = [
    {
      index: 1,
      role: 'ACTIVE',
      source: target.source,
      version: target.installedVersion,
      path: target.activePath,
      sizeBytes: target.sizeBytes,
      removeAction: target.removeAction,
    },
    ...target.duplicates.map((d, i) => ({
      index: i + 2,
      role: 'DUPLICATE',
      source: d.source,
      version: d.version || 'unknown',
      path: d.path,
      sizeBytes: d.sizeBytes,
      removeAction: d.removeAction,
    })),
  ];

  console.log(`\n${c.bold(c.cyan(`Deduplicate ${target.name}`))} (${copies.length} installs found)\n`);
  for (const cp of copies) {
    const badge = cp.role === 'ACTIVE' ? c.green('[ACTIVE]   ') : c.yellow('[DUPLICATE]');
    const sz = cp.sizeBytes ? ` (${formatBytes(cp.sizeBytes)})` : '';
    console.log(`  ${c.bold(`[${cp.index}]`)} ${badge} ${c.bold(cp.source)}  v${cp.version}${sz}`);
    console.log(`      Path:   ${c.gray(cp.path)}`);
    console.log(`      Remove: ${c.gray(cp.removeAction?.label || 'Manual removal')}`);
  }
  console.log('');

  if (dryRun) {
    const defaultRemove = copies.slice(1);
    console.log(c.bold('Dry-run preview (if keeping [1] Active):'));
    for (const r of defaultRemove) {
      console.log(`  Would run: ${c.cyan(r.removeAction?.label || 'Manual')}`);
    }
    console.log('');
    return;
  }

  const executeRemoval = async (keep, toRemove, { printPlan = true } = {}) => {
    if (printPlan) {
      console.log(`\n  ${c.green('KEEP:')}   [${keep.index}] ${keep.source} (${keep.path})`);
      for (const r of toRemove) {
        console.log(`  ${c.red('REMOVE:')} [${r.index}] ${r.source} -> ${c.cyan(r.removeAction?.label || 'Manual')}`);
      }
    }
    const onLine = (line, isErr) => (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
    const planRes = await runDedupeRemovalPlan(toRemove, {
      onLine,
      signal,
      removeAction: removeInstallAction,
      onItemStart: (r) => {
        console.log(c.bold(c.cyan(`\n=== Removing [${r.index}] ${r.source} ===`)));
      },
    });
    if (planRes.cancelled) {
      console.log(c.gray('\nCancelled.'));
      process.exitCode = 130;
      return;
    }
    console.log(planRes.ok ? c.green(`\nDone! ${target.name} is now deduplicated.`) : c.yellow('\nFinished with some warnings/errors above.'));
    process.exitCode = planRes.ok ? 0 : 1;
  };

  if (autoYes) {
    const unsafeReason = getDedupeActiveCopyUnsafeReason(target, copies[0], copies.slice(1));
    if (unsafeReason) {
      throw new CliError(`Refusing unattended deduplication for ${target.name} with --yes: ${unsafeReason}.`, {
        exitCode: 1,
        code: 'UNSAFE_DEDUPE',
        hint: `Run 'hm dedupe ${target.id}' interactively to choose which copy to keep.`,
      });
    }
    await executeRemoval(copies[0], copies.slice(1));
    return;
  }

  if (flags.has('--json') || !isInteractive) {
    throw new CliError(
      `${noInputFlag ? 'Interactive input disabled (`--no-input`).' : 'Non-interactive/CI terminal detected.'} Refusing to run \`hm dedupe\` without confirmation.`,
      {
        exitCode: 2,
        code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
        hint: 'Pass --yes (-y) to confirm non-interactively, or --dry-run (-n) to preview.',
      }
    );
  }

  const promptOpts = {
    input: ctx?.stdin || process.stdin,
    output: ctx?.stderr || process.stderr,
    signal,
  };
  const rawChoice = await promptLine(`Which copy do you want to KEEP? [1-${copies.length}, or q to cancel]: `, promptOpts);
  const choice = rawChoice === null ? '' : rawChoice.trim().toLowerCase();
  if (!choice || choice === 'q') {
    console.log(c.gray('Cancelled.'));
    return;
  }
  const keepIdx = Number(choice);
  if (!Number.isInteger(keepIdx) || keepIdx < 1 || keepIdx > copies.length) {
    throw new CliError(`Invalid selection: ${cleanSingleLine(choice)}`, {
      exitCode: 1,
      code: 'INVALID_SELECTION',
    });
  }

  const keep = copies[keepIdx - 1];
  const toRemove = copies.filter((_, idx) => idx !== keepIdx - 1);

  console.log(`\n  ${c.green('KEEP:')}   [${keep.index}] ${keep.source} (${keep.path})`);
  for (const r of toRemove) {
    console.log(`  ${c.red('REMOVE:')} [${r.index}] ${r.source} -> ${c.cyan(r.removeAction?.label || 'Manual')}`);
  }

  const confirmed = await promptConfirm(`\nProceed with removing ${toRemove.length} copy/copies? [y/N]: `, promptOpts);
  if (!confirmed) {
    console.log(c.gray('Cancelled.'));
    return;
  }

  await executeRemoval(keep, toRemove, { printPlan: false });
}

export async function cmdClean(ctx, deps = null) {
  const { flags, signal } = ctx;
  const [{ scanLeftoverArtifacts }, { cleanLeftoverArtifacts, planBackupCleanup, formatBytes }] =
    deps?.scanner && deps?.updater
      ? [deps.scanner, deps.updater]
      : await Promise.all([import('../scanner.js'), import('../updater.js')]);
  const artifacts = scanLeftoverArtifacts();
  const includeDirs = flags.has('--all');
  const purge = flags.has('--purge') || includeDirs;
  const dryRun = isDryRun(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));
  const keepLatestCfg =
    deps && typeof deps.keepLatestOldBackup === 'boolean'
      ? deps.keepLatestOldBackup
      : Boolean(loadConfig().keepLatestOldBackup);
  const keepLatestOld = !purge && keepLatestCfg;

  if (artifacts.length === 0) {
    console.log(c.green('No leftover backup artifacts to clean.'));
    return;
  }
  const plan = planBackupCleanup(artifacts, { includeDirs, keepLatestOld });
  if (dryRun) {
    console.log(c.bold('Dry-run preview (no files will be deleted):'));
    if (plan.toRemove.length === 0) {
      console.log(c.gray('  Would remove 0 artifact(s).'));
    } else {
      for (const item of plan.toRemove) {
        console.log(`  Would remove: ${c.cyan(cleanSingleLine(item.path || ''))} (${formatBytes(item.sizeBytes || 0)})`);
      }
      console.log(c.green(`Would remove ${plan.toRemove.length} artifact(s), freeing ${formatBytes(plan.bytesToFree)}.`));
    }
    if (plan.kept.length > 0) {
      console.log(c.gray(`Would keep ${plan.kept.length} newest .old binary for rollback (pass --purge or --all to include).`));
    }
    if (plan.skippedDirs.length > 0) {
      console.log(c.gray(`Would skip ${plan.skippedDirs.length} .broken-* director(ies) (pass --all to include).`));
    }
    return;
  }
  const snapshotArtifactIdentity = (itemPath) => {
    if (!itemPath || typeof itemPath !== 'string') return null;
    try {
      const st = fs.lstatSync(itemPath, { bigint: true });
      return {
        dev: st.dev,
        ino: st.ino,
        isDir: st.isDirectory(),
        isFile: st.isFile(),
        isSymlink: st.isSymbolicLink(),
        size: st.size,
        mtimeNs: st.mtimeNs,
        birthtimeNs: st.birthtimeNs,
      };
    } catch {
      return null;
    }
  };
  const identitiesMatch = (before, after) => {
    if (!before || !after) return false;
    if (before.isSymlink || after.isSymlink) return false;
    if (before.isDir !== after.isDir || before.isFile !== after.isFile) return false;
    if (before.dev !== after.dev || before.ino !== after.ino) return false;
    if (!before.isDir && (before.size !== after.size || before.mtimeNs !== after.mtimeNs)) return false;
    if (before.isDir && before.birthtimeNs !== after.birthtimeNs) return false;
    return true;
  };

  let effectiveArtifacts = artifacts;
  const skippedChanged = [];
  if (purge && !autoYes && plan.toRemove.length > 0) {
    const isInteractive =
      typeof deps?.isInteractive === 'function'
        ? Boolean(deps.isInteractive(ctx))
        : canPromptInteractively(ctx);
    if (flags.has('--json') || !isInteractive) {
      const modeFlag = flags.has('--purge') ? '--purge' : '--all';
      throw new CliError(`Refusing to run \`hm clean ${modeFlag}\` non-interactively without confirmation.`, {
        exitCode: 2,
        code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
        hint: 'Pass --yes (-y) to confirm purge, or --dry-run (-n) to preview.',
      });
    }
    const prePromptIdentities = new Map(
      plan.toRemove.map((item) => [item.path, snapshotArtifactIdentity(item.path)])
    );
    const confirmFn =
      typeof deps?.promptConfirm === 'function'
        ? deps.promptConfirm
        : (q) =>
            promptConfirm(q, {
              input: ctx?.stdin || process.stdin,
              output: ctx?.stderr || process.stderr,
              signal,
            });
    const confirmed = await confirmFn(`Purge ${plan.toRemove.length} backup/artifact item(s) permanently? [y/N] `);
    if (!confirmed) {
      console.log(c.gray('Cancelled.'));
      return;
    }
    // Revalidate each planned target after interactive confirmation to avoid TOCTOU deletion of replaced paths
    const blockedPaths = new Set();
    for (const [targetPath, beforeId] of prePromptIdentities.entries()) {
      const afterId = snapshotArtifactIdentity(targetPath);
      if (beforeId === null && afterId === null) continue;
      if (beforeId === null || !identitiesMatch(beforeId, afterId)) {
        blockedPaths.add(targetPath);
        skippedChanged.push(targetPath);
      }
    }
    if (blockedPaths.size > 0) {
      effectiveArtifacts = artifacts.filter((item) => !blockedPaths.has(item.path));
    }
  }
  const res = cleanLeftoverArtifacts(effectiveArtifacts, { includeDirs, keepLatestOld });
  console.log(c.green(`Removed ${res.removedCount} artifact(s), freed ${formatBytes(res.freedBytes)}.`));
  if (res.keptCount > 0) {
    console.log(c.gray(`Kept ${res.keptCount} newest .old binary for rollback (pass --purge or --all to delete everything).`));
  }
  if (!includeDirs && artifacts.some((a) => a.isDirectory)) {
    console.log(c.gray('Skipped .broken-* directories (pass --all to remove them too).'));
  }
  for (const changedPath of skippedChanged) {
    console.error(
      c.yellow(`Skipped "${cleanSingleLine(changedPath)}": target changed while awaiting confirmation (re-run to confirm).`)
    );
  }
  for (const e of res.errors) {
    console.error(c.red(`Failed to remove ${e.path}: ${e.error}`));
  }
  if (res.errors.length > 0 || skippedChanged.length > 0) {
    process.exitCode = 1;
  }
}
