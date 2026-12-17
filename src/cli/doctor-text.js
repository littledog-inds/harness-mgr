import { asciiVerbatim, asciiVerbatimData, c } from '../ansi.js';
import { FIX_TIERS, getFixTierBadge, getItemFixTier, redactDoctorHomePath, redactDoctorText } from '../doctor-fixers.js';
import { formatDoctorGuidanceCliLine } from './doctor-json.js';
import { resolveCliColumns, wrapIndentedText } from './layout.js';
import { cleanSingleLine } from './shared.js';

/** @param {any[]} items */
export function createDoctorText(items) {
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
    logWrapped(asciiVerbatim(cleanSingleLine(filePath)), {
      indent: subIndent,
      continuationIndent: subIndent + 2,
      prefix: label ? `${label} ` : '',
      style,
      preserveWhitespace: true,
    });
  };
  const logGuidance = (itemOrKind) => {
    const line = formatDoctorGuidanceCliLine(itemOrKind);
    if (line) logWrapped(line, { indent: subIndent, continuationIndent: subIndent + 2 });
  };

  // Track individual rows, not kinds or keys. Some sections print the underlying
  // record instead of the diagnostic, e.g. a harness with several distinct issues.
  const remaining = new Set(items);
  const finishFinding = (item) => {
    remaining.delete(item);
    logGuidance(item);
  };
  const bySource = new Map();
  for (const it of items) {
    const source = it.configResult ?? it.artifact ?? it.duplicate ?? it.harness;
    if (!source || typeof source !== 'object') continue;
    if (!bySource.has(source)) bySource.set(source, new Map());
    bySource.get(source).set(it.kind, it);
  }
  const markSource = (kind, source) => remaining.delete(bySource.get(source)?.get(kind));

  // Live rows carry public probe data rather than a reference to the diagnostic.
  // Match only the status actually printed. A tool count alone does not explain
  // an mcp-context-cost threshold violation, so keep that finding for [OTHER].
  const markLiveMcp = (server) => {
    if (!['error', 'timeout', 'skipped'].includes(server.status)) return;
    if (server.status === 'skipped' && server.skippedReason !== 'workspace-opt-in-required') return;
    const kind = `mcp-live-${server.status}`;
    // The final component of the probe key is the private project path.
    const prefix = `${kind}:${server.harnessId}:${server.name}:${server.configPath || ''}:`;
    for (const it of remaining) {
      if (it.kind === kind && it.key?.startsWith(prefix)) {
        remaining.delete(it);
        break;
      }
    }
  };
  const markLiveAuth = (auth) => {
    for (const it of remaining) {
      if (it.harness !== auth.harnessId) continue;
      if (it.kind === 'live-auth-expired' && ['expired', 'expiring-soon', 'unreadable'].includes(auth.tokenStatus)) remaining.delete(it);
      if (it.kind === 'live-auth-status' && ['unauthenticated', 'timeout', 'error'].includes(auth.cliStatus)) remaining.delete(it);
      if (it.kind === 'live-auth-conflict' && auth.conflicts?.some((cf) => cf.envVar === it.envVar)) remaining.delete(it);
    }
  };

  /** @param {string} label @param {any[]} findings */
  const logFindings = (label, findings) => {
    if (!findings.length) return 0;
    const actionable = findings.filter((it) => it.severity === 'error' || it.severity === 'warn').length;
    const color = findings.some((it) => it.severity === 'error') ? c.red : actionable ? c.yellow : c.cyan;
    console.log(`  ${c.bold(color(label))} ${findings.length} finding(s):`);
    for (const it of findings) {
      const severity = it.severity === 'error' ? c.red('[error]') : it.severity === 'warn' ? c.yellow('[warn]') : c.cyan('[info]');
      const tier = getFixTierBadge(it.fixTier || getItemFixTier(it));
      const kind = safeText(it.kind) || 'doctor';
      const title = safeText(it.title);
      const file = safeText(redactDoctorHomePath(it.path));
      const line = Number.isSafeInteger(it.line) && it.line > 0 ? `:${it.line}` : '';
      // Skill lint subtitles give the reason without repeating the entire path and remediation.
      const brief = ['skill-budget', 'skill-broken-reference', 'skill-eager-load'].includes(it.kind);
      const detail = safeText((brief && it.subtitle) || it.detail || it.subtitle);
      logWrapped(asciiVerbatimData(title, [file]), {
        prefix: `${severity} ${c.gray(tier)} ${c.bold(kind)} `,
      });
      if (detail && detail !== title) logWrapped(asciiVerbatimData(detail, [file]), { indent: subIndent });
      if (file) logPath('File:', file + line);
      finishFinding(it);
    }
    console.log('');
    return actionable;
  };

  return { cols, detailIndent, subIndent, logWrapped, logPath, logGuidance, finishFinding, markSource, markLiveMcp, markLiveAuth, remaining, logFindings };
}

function safeText(value) {
  return redactDoctorText(cleanSingleLine(value));
}

/** @param {any[]} configResults @param {ReturnType<typeof createDoctorText>} output */
export function printConfigSyntax(configResults, output) {
  const { logWrapped, logPath, logGuidance, markSource } = output;
  let issueCount = 0;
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
      const tierBadge = getFixTierBadge(
        getItemFixTier({ kind: 'config-syntax', configResult: cfg, detail: errMsg })
      );
      logWrapped(`[${harnessLbl}${scopeTag}] ${errMsg}${lineInfo}`, {
        prefix: `${c.gray(tierBadge)} ${c.red(fmt)} `,
      });
      logPath('', cfg.filePath);
      markSource('config-syntax', cfg);
      logGuidance({ kind: 'config-syntax', configResult: cfg, path: cfg.filePath, winTomlBackslash: cfg.format === 'toml' && /unescaped windows backslash/i.test(errMsg) });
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
      const tierBadge = getFixTierBadge(
        getItemFixTier({ kind: 'config-syntax', configResult: cfg, detail: warnMsg })
      );
      logWrapped(`[${harnessLbl}${scopeTag}] ${warnMsg}${lineInfo}`, {
        prefix: `${c.gray(tierBadge)} ${c.yellow(fmt)} `,
      });
      logPath('', cfg.filePath);
      markSource('config-syntax', cfg);
      logGuidance({ kind: 'config-syntax', configResult: cfg, path: cfg.filePath, winTomlBackslash: cfg.format === 'toml' && /unescaped windows backslash/i.test(warnMsg) });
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
      logWrapped(`[${harnessLbl}${scopeTag}] ${errMsg}`, {
        prefix: `${c.gray(getFixTierBadge(FIX_TIERS.MANUAL_GUIDED))} ${c.yellow(fmt)} `,
      });
      logPath('', cfg.filePath);
      markSource('config-syntax', cfg);
      logGuidance({ kind: 'config-syntax', configResult: cfg, path: cfg.filePath });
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
      logWrapped(`[${harnessLbl}${scopeTag}] ${errMsg}`, {
        prefix: `${c.gray(getFixTierBadge(FIX_TIERS.MANUAL_GUIDED))} ${c.gray(fmt)} `,
      });
      logPath('', cfg.filePath);
      markSource('config-syntax', cfg);
      logGuidance({ kind: 'config-syntax', configResult: cfg, path: cfg.filePath });
    }
    console.log('');
  }
  return { issueCount, invalidConfigs, warningConfigs, unreadableConfigs, skippedConfigs };
}
