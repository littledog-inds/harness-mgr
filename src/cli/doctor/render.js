import { asciiVerbatim, c, padRight } from '../../ansi.js';
import {
  dividerLine,
  allocateColumnWidths,
  formatTableRow,
  wrapSegments,
  wrapIndentedText,
} from '../layout.js';
import { cleanSingleLine } from '../shared.js';
import { formatNodeRuntimeSummary } from '../../node-runtime.js';
import { createDoctorText, printConfigSyntax } from '../doctor-text.js';
import {
  printHarnessFindings,
  printInstallFindings,
  printEcosystemFindings,
  printProjectAndStateFindings,
  printRuntimeFindings,
  printLiveProbes,
} from './render-findings.js';

function renderEnvironmentReadiness(diagnostics, pendingPath, configs, io) {
  const { cols, detailIndent, logWrapped } = io;
  const { invalidConfigs, warningConfigs, unreadableConfigs, skippedConfigs } = configs;
  const configResults = diagnostics.configSyntax || [];
  const cfgTotal = configResults.length;
  const cfgValid = configResults.filter((cfg) => cfg.valid === true).length;
  const cfgWarn = warningConfigs.length + unreadableConfigs.length + skippedConfigs.length;
  const ph = diagnostics.pathHygiene || { totalEntries: 0, validDirs: [], deadDirs: [], duplicates: [] };
  const addedIssues = ph.deadDirs.length > 0 && (
    (diagnostics.items || []).some((it) => it.kind === 'path-hygiene' && it.hygieneKind === 'dead') ||
    !pendingPath.some((it) => it.hygieneKind === 'dead')
  ) ? 1 : 0;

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
    const sampleDead = ph.deadDirs.slice(0, 4).map((d) => asciiVerbatim(cleanSingleLine(d))).join(', ');
    const more = ph.deadDirs.length > 4 ? ` (+${ph.deadDirs.length - 4} more)` : '';
    logWrapped(`Dead: ${sampleDead}${more}`, {
      indent: envContIndent,
      continuationIndent: envContIndent,
      style: c.gray,
    });
  }
  if (ph.duplicates.length > 0) {
    const sampleDups = ph.duplicates.slice(0, 3).map((d) => asciiVerbatim(cleanSingleLine(d))).join(', ');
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
    return t.available
      ? c.green(`${safeTool}:ok`)
      : t.offPath
        ? c.yellow(`${safeTool}:off-path`)
        : t.essential
          ? c.yellow(`${safeTool}:missing`)
          : c.gray(`${safeTool}:missing`);
  });
  logEnvRow('Toolchains:', [`${readyTools}/${toolchains.length} ready`, ...toolBadges], '  ');
  if (diagnostics.nodeRuntime) {
    logEnvRow('Node.js:', [cleanSingleLine(formatNodeRuntimeSummary(diagnostics.nodeRuntime))], '  ');
  }

  // Print presence only. Never print credential values.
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
      if (ah.status === 'n/a' || ah.status === 'unknown') return c.gray(`${safeH}:${ah.status}${ah.statusDetail ? ' (' + cleanSingleLine(ah.statusDetail) + ')' : ''}`);
      return c.yellow(`${safeH}:missing`);
    });
    logEnvRow('Harness auth:', harnessAuthPills, '  ');
  }
  if ((auth.overrides || []).length > 0) {
    const overridePills = auth.overrides.map((ov) =>
      c.yellow(`${cleanSingleLine(ov.name)}=${asciiVerbatim(cleanSingleLine(ov.target || 'enabled'))}`)
    );
    logEnvRow('Auth overrides:', overridePills, '  ');
  }
  console.log('');
  return addedIssues;
}

function renderNativeDoctorsAndSummary(diagnostics, harnesses, getBatchNativeDoctorTargets, issueCount, io) {
  const { cols, detailIndent } = io;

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
          [c.cyan(`hm doctor ${cleanSingleLine(nd.id)}`), c.gray(`-> ${asciiVerbatim(cleanSingleLine(nd.label))}`)],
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
}

/**
 * Print the normal human-readable view of the same scan used by doctor --json.
 * @param {{ diagnostics: any, harnesses: any[], artifacts: any[], formatBytes: typeof import('../../updater.js').formatBytes,
 *   getBatchNativeDoctorTargets: typeof import('../../doctor.js').getBatchNativeDoctorTargets }} scan
 */
export function printDoctorText({ diagnostics, harnesses, artifacts, formatBytes, getBatchNativeDoctorTargets }) {
  const items = diagnostics.items || [];
  const output = createDoctorText(items);
  const { cols, logFindings, remaining } = output;
  console.log(`\n${c.bold(c.cyan('Harness Doctor'))}`);
  console.log(`${c.gray(dividerLine(cols))}\n`);

  const pendingPath = items.filter((it) => it.kind === 'path-pending-restart');
  let issueCount = printHarnessFindings(diagnostics, harnesses, formatBytes, pendingPath, output);
  issueCount += printInstallFindings(diagnostics, artifacts, formatBytes, output);
  const configResults = diagnostics.configSyntax || [];
  const configs = printConfigSyntax(configResults, output);
  issueCount += configs.issueCount;
  issueCount += printEcosystemFindings(diagnostics, output);
  issueCount += printProjectAndStateFindings(diagnostics, formatBytes, output);
  issueCount += printRuntimeFindings(diagnostics, output);
  issueCount += printLiveProbes(diagnostics, output);

  // Include every remaining finding, even when readiness only shows aggregate counts.
  issueCount += logFindings('[OTHER]', [...remaining]);

  issueCount += renderEnvironmentReadiness(diagnostics, pendingPath, configs, output);
  renderNativeDoctorsAndSummary(diagnostics, harnesses, getBatchNativeDoctorTargets, issueCount, output);
}
