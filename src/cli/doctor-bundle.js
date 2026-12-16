// CLI handlers for work-safe offline diagnostic export/import bundles (#687):
// `hm doctor export -o <path>`, `hm doctor import <bundle>`, and `hm errors import <bundle>`.
// Zero runtime dependencies; shell: false everywhere.

import path from 'node:path';
import { c, cErr, padRight } from '../ansi.js';
import { checkGhCliAvailabilityAsync, GITHUB_REPO } from '../bug-report.js';
import { loadConfigReadOnly } from '../config.js';
import { runCapturedNativeDoctors } from '../doctor-batch.js';
import {
  analyzeImportedBundle,
  buildOfflineDoctorBundle,
  formatOfflineDoctorBundleMarkdown,
  mergeImportedBundleErrors,
  readAndParseDoctorBundle,
  uploadImportedBundleItems,
  writeOfflineDoctorBundle,
} from '../doctor-bundle.js';
import { findErrorEntries, readErrorJournal } from '../error-journal.js';
import { buildErrorIssueDraft, isOfflineError } from '../error-upload.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { isOfflineMode } from '../net.js';
import { dividerLine, resolveCliColumns } from './layout.js';
import { isQuietMode } from './plain.js';
import {
  CliError,
  canPromptInteractively,
  cleanSingleLine,
  getAppVersion,
  promptConfirm,
  writePagedOutput,
} from './shared.js';

function resolveExportFormat(outputPath, rawFormat) {
  const fmt = typeof rawFormat === 'string' ? rawFormat.trim().toLowerCase() : '';
  if (fmt === 'md' || fmt === 'markdown') return 'md';
  if (fmt === 'json') return 'json';
  if (fmt && fmt !== 'text') {
    throw new CliError(`Invalid \`--format\` value "${cleanSingleLine(rawFormat)}" for \`hm doctor export\`. Expected \`json\` or \`md\`.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Example: hm doctor export -o ./hm-doctor-bundle.json or hm doctor export -o ./hm-doctor-bundle.md',
    });
  }
  const ext = path.extname(String(outputPath || '')).toLowerCase();
  return ext === '.md' || ext === '.markdown' ? 'md' : 'json';
}

function previewBundleErrorMerge(bundle, opts = {}) {
  const incoming = Array.isArray(bundle?.errorJournal?.entries) ? bundle.errorJournal.entries : [];
  const existingRead = readErrorJournal(opts);
  const existingByFp = new Set(
    (existingRead.ok ? existingRead.entries : [])
      .filter((e) => typeof e?.fingerprint === 'string' && e.fingerprint)
      .map((e) => e.fingerprint)
  );
  let added = 0;
  let merged = 0;
  let skipped = 0;
  const seenIncoming = new Set();
  for (const e of incoming) {
    if (!e || typeof e.fingerprint !== 'string' || !e.fingerprint) {
      skipped++;
      continue;
    }
    if (existingByFp.has(e.fingerprint) || seenIncoming.has(e.fingerprint)) merged++;
    else {
      seenIncoming.add(e.fingerprint);
      added++;
    }
  }
  return { ok: true, dryRun: true, added, merged, skipped };
}

/**
 * Run `hm doctor export -o <path> [--format json|md] [--live] [--all] [--cwd <dir>] [--json]`.
 *
 * @param {any} ctx
 * @param {Record<string, any>} deps
 */
export async function runDoctorExportCli(ctx, deps = {}) {
  const { flags, positional, signal } = ctx;
  const outputPath = ctx.cliSavePath || ctx.cliOutPath || positional[1] || null;
  if (!outputPath) {
    throw new CliError('Missing output path for `hm doctor export`. Pass `-o <path>` (or `-o -` for stdout).', {
      exitCode: 2,
      code: 'MISSING_OPTION',
      hint: 'Example: hm doctor export -o ./hm-doctor-bundle.json',
    });
  }
  const bundleFormat = resolveExportFormat(outputPath, ctx.cliFormat);
  const quiet = isQuietMode(ctx);
  const targetCwd = deps.targetCwd || process.cwd();
  const includeLive = flags.has('--live') || flags.has('--all');
  const includeProjectAudit = flags.has('--all');

  let diagnostics = deps.diagnostics || null;
  let harnesses = deps.harnesses || [];
  let liveProbes = diagnostics?.liveProbes || null;
  let nativeDoctors = Array.isArray(deps.nativeDoctors) ? deps.nativeDoctors : null;
  let projectAudit = deps.projectAudit || null;

  if (!diagnostics) {
    const cfg = loadConfigReadOnly();
    const detectDesktopApps = Boolean(cfg.detectDesktopApps);
    const [
      { scanHostHarnesses },
      { attachDiskFootprints },
      { scanEcosystem },
      { runDoctorDiagnostics, attachLiveProbeResults },
      { scanDesktopApps },
      { scanInstalledUtilitiesAsync },
      { resolveNodeRuntime },
    ] = await Promise.all([
      import('../scanner.js'),
      import('../sessions.js'),
      import('../ecosystem.js'),
      import('../doctor.js'),
      import('../desktop.js'),
      import('../utilities.js'),
      import('../node-runtime.js'),
    ]);
    const [scanned, desktopInfo, utilities, nodeRuntime] = await Promise.all([
      scanHostHarnesses({ signal, skipCacheWrite: true }),
      detectDesktopApps ? scanDesktopApps({ signal }).catch(() => null) : Promise.resolve(null),
      scanInstalledUtilitiesAsync({ onlyInstalled: true, probeVersions: false, signal }).catch(() => []),
      resolveNodeRuntime({ signal, cwd: targetCwd, skipCacheWrite: true }).catch(() => null),
    ]);
    harnesses = scanned.harnesses || [];
    attachDiskFootprints(harnesses);
    const ecosystem = deps.ecosystem || scanEcosystem({ installedHarnesses: harnesses, probeLspVersions: false, cwd: targetCwd });
    diagnostics = runDoctorDiagnostics({
      harnesses,
      artifacts: scanned.artifacts || [],
      ecosystem,
      desktopInfo,
      detectDesktopApps,
      utilities,
      keepLatestOldBackup: cfg.keepLatestOldBackup !== false,
      nodeRuntime,
      cwd: targetCwd,
    });
    if (includeLive) {
      const { runDoctorLiveProbes } = await import('../live-probes.js');
      liveProbes = await runDoctorLiveProbes({
        harnesses,
        ecosystem,
        cwd: targetCwd,
        allowWorkspaceMcp: flags.has('--allow-workspace-mcp'),
        signal,
        appVersion: ctx.appVersion || getAppVersion(),
        debugLog: ctx.debugLog,
      });
      attachLiveProbeResults(diagnostics, liveProbes);
    }
  }

  if (nativeDoctors === null) {
    const hostDiscoveryOff = /^(?:1|true|yes)$/i.test(String(process.env.HM_DISABLE_HOST_DISCOVERY || '').trim());
    const shouldRunNative = (flags.has('--all') || typeof deps.runNativeDoctor === 'function') && !hostDiscoveryOff;
    if (shouldRunNative) {
      const runNative =
        typeof deps.runNativeDoctor === 'function'
          ? deps.runNativeDoctor
          : (await import('../updater.js')).runNativeDoctor;
      nativeDoctors = await runCapturedNativeDoctors(harnesses, {
        runNativeDoctor: runNative,
        signal,
        homeDir: deps.homeDir,
      });
    } else {
      nativeDoctors = [];
    }
  }

  if (includeProjectAudit && !projectAudit) {
    const { runProjectDoctorAudit } = await import('../project-audit.js');
    projectAudit = await runProjectDoctorAudit({ cwd: targetCwd, format: 'json', signal }).catch(() => null);
  }

  const journalRead =
    Array.isArray(deps.errorEntries)
      ? { ok: true, entries: deps.errorEntries }
      : readErrorJournal(deps.configDir ? { configDir: deps.configDir } : {});

  const built = buildOfflineDoctorBundle({
    diagnostics,
    harnesses,
    nativeDoctors,
    liveProbes,
    projectAudit,
    errorEntries: journalRead.ok ? journalRead.entries : [],
    appVersion: ctx.appVersion || getAppVersion(),
    platform: deps.platform || process.platform,
    arch: deps.arch || process.arch,
    nodeVersion: deps.nodeVersion || process.version,
    homeDir: deps.homeDir,
    cwd: targetCwd,
    username: deps.username,
    hostname: deps.hostname,
    workRepoNames: deps.workRepoNames,
    workOrgNames: deps.workOrgNames,
  });

  let content = built.jsonText;
  let selfCheck = built.redactionSelfCheck;
  if (bundleFormat === 'md') {
    const md = formatOfflineDoctorBundleMarkdown(built.bundle, built.ctx);
    content = md.markdownText;
    selfCheck = md.redactionSelfCheck;
  }

  const written = writeOfflineDoctorBundle(outputPath, content, selfCheck);
  if (!written.ok) {
    throw new CliError(written.error || 'Failed to write offline diagnostic bundle.', {
      exitCode: 1,
      code: written.code || 'EXPORT_FAILED',
    });
  }

  if (written.stdout) {
    process.stdout.write(content);
    if (!quiet) {
      console.error(cErr.gray(selfCheck.summary));
    }
    return;
  }

  if (flags.has('--json')) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          ok: true,
          path: written.path,
          format: bundleFormat,
          bytes: written.bytes,
          summary: built.bundle.summary,
          redactionSelfCheck: selfCheck,
        },
        null,
        2
      )
    );
    return;
  }

  if (!quiet) {
    console.log(`\n${c.bold(c.green('Exported work-safe offline Doctor bundle'))}`);
    console.log(`  File:     ${cleanSingleLine(written.path)} (${written.bytes} bytes, ${bundleFormat}, mode 0600)`);
    console.log(`  Contents: ${built.bundle.summary.totalFindings} finding(s), ${built.bundle.summary.nativeDoctorsRun} native doctor(s), ${built.bundle.summary.unfiledErrors} unfiled error(s)`);
    console.log(`  ${c.green(selfCheck.summary)}`);
    console.log(c.gray('  Next: Copy this file to a personal machine and run `hm doctor import <bundle>` or `hm errors import <bundle> --upload`.'));
    console.log('');
  }
}

async function runBundleUploadFlow(ctx, deps, bundle, { mode, idFilters = [], beforeUpload = null }) {
  const { flags, signal } = ctx;
  const isJson = flags.has('--json');
  const quiet = isQuietMode(ctx);
  const dryRun = flags.has('--dry-run') || flags.has('-n');
  const select = flags.has('--select');
  const assumeYes = flags.has('--yes') || flags.has('-y');
  const noInput = Boolean(ctx?.noInput || flags.has('--no-input'));

  if (select && (isJson || assumeYes)) {
    throw new CliError('Option `--select` asks about each item and cannot be combined with `--json` or `--yes`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
    });
  }

  const allErrors = Array.isArray(bundle?.errorJournal?.entries) ? bundle.errorJournal.entries : [];
  let errorCandidates = allErrors.filter((e) => e.state === 'new');
  if (idFilters.length > 0) {
    const picked = [];
    for (const rawId of idFilters) {
      const hits = findErrorEntries(allErrors, rawId);
      if (hits.length !== 1) {
        throw new CliError(
          hits.length === 0 ? `No imported error matches "${cleanSingleLine(rawId)}".` : `Imported error id "${cleanSingleLine(rawId)}" is ambiguous.`,
          { exitCode: 2, code: hits.length === 0 ? 'ERROR_NOT_FOUND' : 'AMBIGUOUS_ID' }
        );
      }
      if (!picked.includes(hits[0])) picked.push(hits[0]);
    }
    errorCandidates = picked.filter((e) => e.state === 'new');
  }

  if (flags.has('--dismiss-offline')) {
    errorCandidates = errorCandidates.filter((e) => !isOfflineError(e));
  }

  let doctorFindings =
    mode === 'doctor' && idFilters.length === 0
      ? (bundle?.findings || []).filter((f) => f.severity === 'error')
      : [];

  if (errorCandidates.length === 0 && doctorFindings.length === 0) {
    beforeUpload?.();
    return { ok: true, dryRun, errorResults: [], findingResults: [] };
  }

  if (dryRun) {
    beforeUpload?.();
    const res = await uploadImportedBundleItems(bundle, {
      errorEntries: errorCandidates,
      doctorFindings,
      dryRun: true,
    });
    return { ok: true, dryRun: true, ...res };
  }

  const config = deps.config || loadConfigReadOnly();
  if (config.bugReportEnabled === false) {
    throw new CliError('Outbound bug reporting is disabled in configuration (`bugReportEnabled: false`).', {
      exitCode: 1,
      code: 'BUG_REPORT_DISABLED',
      hint: "Run 'hm config bug-report on' to allow filing issues.",
    });
  }
  const effectiveEnv = deps.env ?? ctx?.env ?? process.env;
  if (isOfflineMode({ env: effectiveEnv })) {
    throw new CliError('Cannot upload issues while offline mode is active.', {
      exitCode: 1,
      code: 'OFFLINE',
      hint: "Run without --offline / HM_OFFLINE=1, or pass '--dry-run' to preview.",
    });
  }
  const checkGh = typeof deps.checkGh === 'function' ? deps.checkGh : checkGhCliAvailabilityAsync;
  const gh = await checkGh({ signal });
  if (!gh?.authenticated) {
    throw new CliError(`GitHub CLI is not ready: ${cleanSingleLine(gh?.reason || 'gh unavailable')}.`, {
      exitCode: 1,
      code: 'GH_UNAVAILABLE',
      hint: "Run 'hm install util-gh', then 'gh auth login', and try again.",
    });
  }

  const prompt =
    typeof deps.prompt === 'function'
      ? deps.prompt
      : (q) => promptConfirm(q, { input: ctx?.stdin || process.stdin, output: ctx?.stderr || process.stderr, signal });
  const promptCtx = { ...ctx, env: effectiveEnv };

  if (select) {
    if (!canPromptInteractively(promptCtx) || noInput) {
      throw new CliError('Option `--select` requires an interactive terminal.', {
        exitCode: 2,
        code: 'INTERACTION_DISABLED',
      });
    }
    const chosenErrors = [];
    for (const e of errorCandidates) {
      if (await prompt(`File imported error ${e.id} (${cleanSingleLine(e.code)}: ${cleanSingleLine(buildErrorIssueDraft(e).title)})? [y/N]: `)) {
        chosenErrors.push(e);
      }
    }
    const chosenFindings = [];
    for (const f of doctorFindings) {
      if (await prompt(`File imported Doctor finding ${cleanSingleLine(f.kind)} (${cleanSingleLine(f.title)})? [y/N]: `)) {
        chosenFindings.push(f);
      }
    }
    errorCandidates = chosenErrors;
    doctorFindings = chosenFindings;
    if (errorCandidates.length === 0 && doctorFindings.length === 0) {
      beforeUpload?.();
      if (!quiet) console.log(c.gray('Nothing selected.'));
      return { ok: true, dryRun: false, errorResults: [], findingResults: [] };
    }
  } else if (!assumeYes) {
    if (isJson || noInput || !canPromptInteractively(promptCtx)) {
      throw new CliError('Refusing to upload imported issues non-interactively without `--yes`.', {
        exitCode: 2,
        code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
        hint: 'Pass --yes (-y) to confirm non-interactively, or --dry-run to preview.',
      });
    }
    const total = errorCandidates.length + doctorFindings.length;
    const confirmed = await prompt(`File up to ${total} deduplicated GitHub issue(s) on ${GITHUB_REPO}? [y/N]: `);
    if (!confirmed) {
      beforeUpload?.();
      if (!quiet) console.log(c.gray('Cancelled.'));
      return { ok: true, cancelled: true, dryRun: false, errorResults: [], findingResults: [] };
    }
  }

  beforeUpload?.();
  const res = await uploadImportedBundleItems(bundle, {
    errorEntries: errorCandidates,
    doctorFindings,
    dryRun: false,
    persist: flags.has('--merge'),
    configDir: deps.configDir,
    env: deps.env ?? ctx?.env,
    offline: flags.has('--offline') ? true : undefined,
    bugReportEnabled: config.bugReportEnabled !== false,
    runGh: deps.runGh,
    submit: deps.submit,
    ghCmd: gh.ghCmd || undefined,
    signal,
    now: deps.now,
  });
  const failed = [...res.errorResults, ...res.findingResults].filter((r) => r.action === 'failed' || r.action === 'created-unsaved');
  return { ok: failed.length === 0, dryRun: false, ...res };
}

/**
 * Shared implementation for `hm doctor import <bundle>` and `hm errors import <bundle> [<id>...]`.
 *
 * @param {any} ctx
 * @param {Record<string, any>} deps
 * @param {{ mode: 'doctor' | 'errors', bundlePath: string | null, idFilters?: string[] }} opts
 */
export async function runBundleImportCli(ctx, deps, { mode, bundlePath, idFilters = [] }) {
  const { flags } = ctx;
  const isJson = flags.has('--json');
  const quiet = isQuietMode(ctx);
  if (!bundlePath) {
    throw new CliError(`Missing bundle path for \`hm ${mode} import <bundle>\`.`, {
      exitCode: 2,
      code: 'MISSING_ARG',
      hint: `Example: hm ${mode} import ./hm-doctor-bundle.json`,
    });
  }
  if (!flags.has('--upload')) {
    if (flags.has('--select') || flags.has('--dismiss-offline')) {
      const bad = flags.has('--select') ? '--select' : '--dismiss-offline';
      throw new CliError(`Option \`${bad}\` on \`hm ${mode} import\` requires \`--upload\`.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Pass \`--upload\` together with \`${bad}\`.`,
      });
    }
    if (idFilters.length > 0) {
      throw new CliError(`Error id filters on \`hm ${mode} import\` require \`--upload\`.`, {
        exitCode: 2,
        code: 'INVALID_ARG',
        hint: `Example: hm ${mode} import ./hm-doctor-bundle.json --upload ${cleanSingleLine(idFilters[0])}`,
      });
    }
  }

  const parsed = readAndParseDoctorBundle(bundlePath);
  if (!parsed.ok) {
    throw new CliError(parsed.error || 'Failed to read offline diagnostic bundle.', {
      exitCode: parsed.code === 'NOT_FOUND' || parsed.code === 'INVALID_PATH' ? 2 : 1,
      code: parsed.code || 'IMPORT_FAILED',
    });
  }

  const bundle = parsed.bundle;
  const analysis = analyzeImportedBundle(bundle);
  const isDry = flags.has('--dry-run') || flags.has('-n');
  let mergeResult = null;
  const performMerge = () => {
    if (!flags.has('--merge')) return;
    if (isDry) {
      mergeResult = previewBundleErrorMerge(bundle, deps.configDir ? { configDir: deps.configDir } : {});
    } else {
      mergeResult = mergeImportedBundleErrors(bundle, deps.configDir ? { configDir: deps.configDir } : {});
      if (!mergeResult.ok) {
        throw new CliError('Failed to merge imported errors into local error journal.', {
          exitCode: 1,
          code: 'ERROR_JOURNAL_WRITE_FAILED',
          details: { reason: mergeResult.reason || null },
        });
      }
    }
  };

  let uploadResult = null;
  if (flags.has('--upload')) {
    const forceUpload = flags.has('--force') || flags.has('-f');
    if (!isDry && !forceUpload && parsed.redactionCheck && !parsed.redactionCheck.passed) {
      throw new CliError(
        `Refusing to upload imported bundle: ${cleanSingleLine(parsed.redactionCheck.summary || 'redaction self-check failed')}`,
        {
          exitCode: 1,
          code: 'REDACTION_SELF_CHECK_FAILED',
          hint: 'Inspect and scrub the bundle before uploading (or re-export via `hm doctor export`).',
        }
      );
    }
    // Run upload pre-flight checks & confirmation BEFORE mutating errors.jsonl via --merge.
    uploadResult = await runBundleUploadFlow(ctx, deps, bundle, { mode, idFilters, beforeUpload: performMerge });
  } else {
    performMerge();
  }

  if (isJson) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          ok: uploadResult ? uploadResult.ok : true,
          mode,
          path: parsed.path,
          format: parsed.format,
          bundle,
          analysis,
          redactionCheck: parsed.redactionCheck,
          ...(mergeResult ? { merge: mergeResult } : {}),
          ...(uploadResult ? { upload: uploadResult } : {}),
        },
        null,
        2
      )
    );
    if (uploadResult && !uploadResult.ok) process.exitCode = 1;
    return;
  }

  if (quiet) {
    if (uploadResult && !uploadResult.ok) process.exitCode = 1;
    return;
  }

  const cols = resolveCliColumns();
  const env = bundle.environment || {};
  const lines = [
    '',
    c.bold(c.cyan(`Imported Offline Diagnostic Bundle (${parsed.format})`)),
    c.gray(dividerLine(cols)),
    '',
    `  File:        ${cleanSingleLine(parsed.path)}`,
    `  Generated:   ${cleanSingleLine(bundle.generatedAt || 'unknown')}`,
    `  Environment: ${cleanSingleLine(env.platform || 'unknown')} (${cleanSingleLine(env.arch || 'unknown')}), Node ${cleanSingleLine(env.nodeVersion || 'unknown')}, hm ${cleanSingleLine(env.hmVersion || 'unknown')}`,
    `  Redaction:   ${parsed.redactionCheck?.passed ? c.green(parsed.redactionCheck.summary) : c.yellow(parsed.redactionCheck?.summary || 'Check warning')}`,
    '',
    `  ${c.bold('Analysis Summary:')}`,
    `    Doctor Findings: ${analysis.totalFindings} (${analysis.grouped.bySeverity.error} error(s), ${analysis.grouped.bySeverity.warn} warning(s), ${analysis.grouped.bySeverity.info} info)`,
    `    Error Journal:   ${analysis.totalErrors} entry(ies) (${analysis.unfiledErrors.length} unfiled)`,
    `    Native Doctors:  ${bundle.nativeDoctors.length} run (${analysis.failedNativeDoctors.length} failed)`,
  ];

  if (analysis.topKinds.length > 0) {
    lines.push(`    Top Kinds:       ${analysis.topKinds.map((k) => `${k.kind}(${k.count})`).join(', ')}`);
  }

  if (analysis.unfiledErrors.length > 0) {
    lines.push('', `  ${c.bold('Imported Unfiled Errors (#675):')}`);
    for (const e of analysis.unfiledErrors) {
      lines.push(`    ${c.bold(e.id)}  ${padRight(`${e.count}x`, 5)} ${cleanSingleLine(e.code)}: ${cleanSingleLine(e.message)}`);
    }
  }

  if (mergeResult) {
    lines.push(
      '',
      mergeResult.dryRun
        ? c.cyan(`  Dry run — would merge into local error journal: ${mergeResult.added} to add, ${mergeResult.merged} to update, ${mergeResult.skipped} skipped (no files modified).`)
        : c.green(`  Merged into local error journal: ${mergeResult.added} added, ${mergeResult.merged} updated, ${mergeResult.skipped} skipped.`)
    );
  }

  if (uploadResult) {
    lines.push('', `  ${c.bold(uploadResult.dryRun ? 'Upload Dry Run:' : 'GitHub Issue Upload Results:')}`);
    for (const r of [...uploadResult.errorResults, ...uploadResult.findingResults]) {
      const label = r.id || r.kind || r.fingerprint;
      if (r.action === 'created') lines.push(`    ${c.green('filed')}        ${label} -> #${r.issueNumber || '?'} ${r.issueUrl || ''}`);
      else if (r.action === 'linked') lines.push(`    ${c.cyan('linked')}       ${label} -> existing #${r.issueNumber} ${r.issueUrl || ''}`);
      else if (r.action === 'would-create') lines.push(`    ${c.cyan('would-create')} ${label}`);
      else if (r.action === 'skipped') lines.push(`    ${c.gray('skipped')}      ${label}`);
      else lines.push(`    ${c.red('failed')}       ${label}: ${cleanSingleLine(r.error || 'unknown error')}`);
    }
  } else {
    lines.push(
      '',
      c.gray(`  Next: Pass '--upload --dry-run' to preview deduplicated GitHub issues, '--merge' to add errors to your local journal, or '--json' to feed to an AI coding agent.`)
    );
  }
  lines.push('');
  await writePagedOutput(`${lines.join('\n')}\n`, ctx);
  if (uploadResult && !uploadResult.ok) process.exitCode = 1;
}

export async function runDoctorImportCli(ctx, deps = {}) {
  return runBundleImportCli(ctx, deps, {
    mode: 'doctor',
    bundlePath: ctx.positional[1] || null,
    idFilters: ctx.positional.slice(2),
  });
}

export async function runErrorsImportCli(ctx, deps = {}) {
  return runBundleImportCli(ctx, deps, {
    mode: 'errors',
    bundlePath: ctx.positional[1] || null,
    idFilters: ctx.positional.slice(2),
  });
}
