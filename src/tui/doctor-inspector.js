// Pure TUI renderer for `[3] Doctor` inspector / detail popup (zero filesystem/network I/O).

import { doctorRow as kvRow } from './primitives.js';
import {
  BOX,
  c,
  getIconMode,
  icons,
  renderBox,
  sanitizeText,
  theme,
  truncateVisible,
  wrapText,
} from '../ansi.js';
import { formatBytes } from '../updater.js';
import { resolveDoctorItemGuidance } from '../doctor-guidance.js';
import { buildGuidanceInspectorRows } from '../guidance.js';
import { formatDiskFootprint } from '../sessions.js';
import { buildDetailPopupFooter } from './modals.js';
import { appendDoctorLspInspector } from './doctor-lsp.js';
import { renderPathPendingRestartInspector } from './doctor-path.js';
import { resolveDanglingSymlinkTargetDisplay } from '../doctor/dangling-preview.js';
import { redactDoctorHomePath } from '../doctor-tier3.js';
import {
  FIX_TIERS,
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  buildTier3RemediationSteps,
  getFixTierLabel,
  isFixableWinTomlBackslashItem,
  isItemAutoFixable,
  promotedTier,
  redactDoctorText,
} from '../doctor-fixers.js';
import {
  computeSummaryFromState,
  doctorFixTierBadge,
  getRawDoctorItems,
  normalizeSeverity,
  resolveItemFixTier,
} from './doctor-shared.js';

/**
 * @param {string[]} content
 * @param {any} text
 * @param {number} innerW
 * @param {(s: string) => string} [colorFn]
 */
function pushWrapped(content, text, innerW, colorFn = theme.subtle) {
  for (const l of wrapText(sanitizeText(text), Math.max(8, innerW - 2))) {
    content.push(' ' + colorFn(l));
  }
}

function renderEmptyDoctorInspector(state, width, height, innerW, innerH, sep, boxTitle, hitMap, isPopup) {
  const content = [];
  const rawAll = getRawDoctorItems(state);
  const summary = computeSummaryFromState(state, rawAll);
  const diag = state?.doctorDiagnostics || null;

  content.push(` ${c.bold(theme.ok(`${icons.check} System Health`))}`);
  content.push(sep);
  content.push(kvRow('Errors', summary.errors > 0 ? theme.err(String(summary.errors)) : theme.ok('0'), innerW));
  content.push(kvRow('Warnings', summary.warnings > 0 ? theme.warn(String(summary.warnings)) : theme.ok('0'), innerW));
  const skippedPart = summary.configsSkipped > 0 ? `, ${summary.configsSkipped} skipped` : '';
  content.push(kvRow('Configs', theme.subtle(`${summary.configsChecked} checked (${summary.configsInvalid} invalid${skippedPart})`), innerW));
  if (summary.toolchainsTotal > 0) {
    content.push(kvRow('Toolchains', theme.subtle(`${summary.toolchainsReady}/${summary.toolchainsTotal} ready`), innerW));
  }
  if (diag?.pathHygiene) {
    content.push(kvRow('PATH', theme.subtle(`${diag.pathHygiene.deadDirs.length} dead, ${diag.pathHygiene.duplicates.length} dupes`), innerW));
  }
  if (diag?.authPresence?.envVars) {
    const envPresent = diag.authPresence.envVars.filter((v) => v.present).length;
    content.push(kvRow('Auth Env', theme.subtle(`${envPresent}/${diag.authPresence.envVars.length} keys set`), innerW));
  }

  if (isPopup) {
    const bodyCap = Math.max(1, innerH - 2);
    const maxScroll = Math.max(0, content.length - bodyCap);
    const scrollOff = Math.max(0, Math.min(Math.floor(Number(state?.inspectorScroll) || 0), maxScroll));
    const sliced = content.slice(scrollOff, scrollOff + bodyCap);
    while (sliced.length < bodyCap) sliced.push('');
    sliced.push(sep, buildDetailPopupFooter(innerW, { scrollable: maxScroll > 0 }));
    const rightTitle = maxScroll > 0 ? theme.muted(`${scrollOff + 1}-${Math.min(content.length, scrollOff + bodyCap)}/${content.length}`) : '';
    if (hitMap) hitMap.inspectorMaxScroll = maxScroll;
    const scrollbar = maxScroll > 0 ? { offset: scrollOff, visible: bodyCap, total: content.length } : null;
    return renderBox({ title: boxTitle, rightTitle, width, height, content: sliced.slice(0, innerH), focused: true, dimInactive: false, scrollbar });
  }

  content.push('');
  content.push(sep);
  content.push(truncateVisible(` ${theme.keyCap('B')} ${theme.text('batch doctors')}`, innerW));
  content.push(truncateVisible(` ${theme.keyCap('c')} ${theme.text('copy redacted report')}`, innerW));
  const maxScroll = Math.max(0, content.length - innerH);
  const scrollOff = Math.max(0, Math.min(Math.floor(Number(state?.inspectorScroll) || 0), maxScroll));
  const sliced = content.slice(scrollOff, scrollOff + innerH);
  const rightTitle = maxScroll > 0 ? theme.muted(`${scrollOff + 1}-${Math.min(content.length, scrollOff + innerH)}/${content.length} [ ]`) : '';
  if (hitMap) hitMap.inspectorMaxScroll = maxScroll;
  const scrollbar = maxScroll > 0 ? { offset: scrollOff, visible: innerH, total: content.length } : null;
  return renderBox({ title: boxTitle, rightTitle, width, height, content: sliced, focused: false, dimInactive: true, scrollbar });
}

function renderConfigDoctorInspector(kind, item, content, actionRows, innerW, sep) {
  if (kind === 'config-syntax') {
    const cfg = item.configResult || {};
    const fmt = String(cfg.format || 'config').toUpperCase();
    const isSkipped = cfg.status === 'skipped';
    const isUnreadable = cfg.status === 'unreadable';
    const isWarning = cfg.valid === true && Array.isArray(cfg.warnings) && cfg.warnings.length > 0;
    const headerColor = isSkipped ? theme.info : isUnreadable || isWarning ? theme.warn : theme.err;
    const headerSuffix = isSkipped ? `· ${fmt} skipped` : isUnreadable ? `· ${fmt} unreadable` : isWarning ? `· ${fmt} warning` : `· ${fmt} syntax`;
    content.push(` ${c.bold(headerColor(sanitizeText(cfg.harness || item.harness || 'Config')))} ${theme.muted(headerSuffix)}`);
    content.push(sep);
    content.push(kvRow('Format', theme.accent2(fmt), innerW));
    if (cfg.scope === 'project') content.push(kvRow('Scope', theme.warn('project'), innerW));
    if (isSkipped) {
      const limitLabel = formatBytes(cfg.maxBytes || 512 * 1024).replace(/\.0(?=\s)/, '');
      content.push(kvRow('Status', theme.info(`Skipped (>${limitLabel})`), innerW));
      if (cfg.sizeBytes || item.sizeBytes) content.push(kvRow('Size', theme.subtle(formatBytes(cfg.sizeBytes || item.sizeBytes)), innerW));
    } else if (isUnreadable) {
      content.push(kvRow('Status', theme.warn('Unreadable'), innerW));
    } else if (isWarning) {
      if (cfg.warnings[0]?.line) content.push(kvRow('Line', theme.warn(String(cfg.warnings[0].line)), innerW));
    } else if (cfg.errorLine) {
      content.push(kvRow('Line', theme.err(String(cfg.errorLine)), innerW));
    }
    if (item.path) content.push(kvRow('File', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    const fallbackMsg = isSkipped ? 'Skipped (>512 KB validation limit)' : isUnreadable ? 'Unable to read config file' : isWarning ? cfg.warnings[0]?.message || 'Config warning' : 'Syntax error detected';
    pushWrapped(content, isWarning ? cfg.warnings[0]?.message || item.detail || fallbackMsg : cfg.errorMessage || item.detail || fallbackMsg, innerW, isSkipped ? theme.subtle : theme.warn);
    actionRows.push(
      isFixableWinTomlBackslashItem(item)
        ? `${theme.keyCap('f')} ${theme.accent2('escape TOML (diff)')}  ${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}`
        : `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}`
    );
    return true;
  }

  if (kind === 'config-secret') {
    const sf = item.secretFinding || {};
    content.push(` ${c.bold(theme.err(sanitizeText(sf.secretType || 'Plaintext Secret')))} ${theme.muted('· config secret')}`);
    content.push(sep);
    const scopeLabel = sf.scope ? (sf.scope === 'project' ? theme.warn('project') : theme.subtle('global')) : '';
    const harnessVal = sf.harness || item.harness;
    if (harnessVal) content.push(kvRow('Harness', `${theme.accent2(sanitizeText(String(harnessVal)))}${scopeLabel ? ` ${theme.muted('·')} ${scopeLabel}` : ''}`, innerW));
    else if (scopeLabel) content.push(kvRow('Scope', scopeLabel, innerW));
    if (sf.keyHint) content.push(kvRow('Key', `${theme.warn(sanitizeText(sf.keyHint))}${sf.line ? ` ${theme.muted('·')} ${theme.err(`line ${sf.line}`)}` : ''}`, innerW));
    else if (sf.line) content.push(kvRow('Line', theme.err(String(sf.line)), innerW));
    if (item.path) content.push(kvRow('File', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail || 'Move hardcoded secrets out of config files and use ${ENV_VAR} interpolation instead.', innerW, theme.subtle);
    actionRows.push(item.path ? `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}` : `${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    return true;
  }

  if (kind === 'workspace-approval') {
    content.push(` ${c.bold(theme.warn(sanitizeText(item.title || 'Workspace Approval')))} ${theme.muted('· repo policy')}`);
    content.push(sep);
    if (item.harness) content.push(kvRow('Harness', theme.accent2(sanitizeText(String(item.harness))), innerW));
    if (item.subtitle) content.push(kvRow('Setting', theme.warn(sanitizeText(item.subtitle)), innerW));
    if (item.path) content.push(kvRow('File', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail || 'Overly permissive workspace approval setting detected in repository config.', innerW, theme.subtle);
    actionRows.push(item.path ? `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}` : `${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    return true;
  }

  if (kind === 'auth-perms') {
    content.push(` ${c.bold(theme.warn(sanitizeText(item.title || 'Credential Permissions')))} ${theme.muted('· POSIX mode')}`);
    content.push(sep);
    if (item.harness) content.push(kvRow('Harness', theme.accent2(sanitizeText(String(item.harness))), innerW));
    if (item.modeOctal) content.push(kvRow('Mode', theme.warn(sanitizeText(item.modeOctal)), innerW));
    content.push(kvRow('Expected', theme.ok('600 (owner-only)'), innerW));
    if (item.path) content.push(kvRow('File', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail || 'Restrict credential file permissions with chmod 600.', innerW, theme.subtle);
    actionRows.push(`${theme.keyCap('f')} ${theme.ok('chmod 600')}`);
    return true;
  }

  return false;
}

function renderEcosystemDoctorInspector(kind, item, content, actionRows, innerW, sep) {
  if (kind === 'mcp-broken' || kind === 'mcp-windows') {
    const mcp = item.mcp || {};
    const isWinWarn = kind === 'mcp-windows';
    content.push(` ${c.bold((isWinWarn ? theme.warn : theme.err)(sanitizeText(mcp.name || item.title)))} ${theme.muted(isWinWarn ? '· Windows MCP' : '· broken MCP')}`);
    content.push(sep);
    if (mcp.source) content.push(kvRow('Source', theme.subtle(sanitizeText(mcp.source)), innerW));
    if (mcp.transport) content.push(kvRow('Transport', theme.accent2(sanitizeText(mcp.transport)), innerW));
    if (mcp.target) content.push(kvRow('Target', theme.warn(sanitizeText(mcp.target)), innerW));
    if (item.path) content.push(kvRow('Config', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    actionRows.push(
      isWinWarn
        ? `${theme.keyCap('f')} ${theme.accent2('auto-fix (diff)')}  ${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}`
        : `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('i')} ${theme.accent2('discover')}`
    );
    return true;
  }

  if (kind === 'hook-broken' || kind === 'statusline-broken' || kind === 'hook-crlf' || kind === 'hook-hygiene') {
    const isBrokenHook = kind === 'hook-broken' || kind === 'statusline-broken';
    const hookTag = kind === 'statusline-broken' ? '· broken statusline' : isBrokenHook ? '· broken hook' : kind === 'hook-crlf' ? '· CRLF shebang' : '· hook hygiene';
    content.push(` ${c.bold((isBrokenHook ? theme.err : theme.warn)(sanitizeText(item.title || 'Hook')))} ${theme.muted(hookTag)}`);
    content.push(sep);
    if (item.harness) content.push(kvRow('Harness', theme.accent2(sanitizeText(String(item.harness))), innerW));
    if (item.hook?.event) content.push(kvRow('Event', theme.subtle(sanitizeText(String(item.hook.event))), innerW));
    if (item.path) content.push(kvRow('Path', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    if (item.path) {
      actionRows.push(
        kind === 'hook-crlf'
          ? `${theme.keyCap('f')} ${theme.ok('normalize LF')}  ${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}`
          : `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}`
      );
    } else {
      actionRows.push(`${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    }
    return true;
  }

  if (kind === 'instruction-shadowing' || kind === 'instruction-size' || kind === 'instruction-hygiene') {
    const sev = normalizeSeverity(item.severity);
    const headerColor = sev === 'error' ? theme.err : sev === 'info' ? theme.info : theme.warn;
    const tag = kind === 'instruction-shadowing' ? '· instruction shadowing' : kind === 'instruction-size' ? '· instruction size cap' : '· rules hygiene';
    content.push(` ${c.bold(headerColor(sanitizeText(item.title || 'Rules')))} ${theme.muted(tag)}`);
    content.push(sep);
    if (item.harness) {
      const hLabel = typeof item.harness === 'string' ? item.harness : item.harness?.name || item.harness?.id;
      if (hLabel) content.push(kvRow('Harness', theme.accent2(sanitizeText(String(hLabel))), innerW));
    }
    if (item.subtitle) content.push(kvRow('Status', headerColor(sanitizeText(item.subtitle)), innerW));
    if (item.sizeBytes > 0) content.push(kvRow('Size', theme.subtle(formatBytes(item.sizeBytes)), innerW));
    const dup = item.duplicateParagraph;
    if (dup) {
      content.push(kvRow('Class', headerColor(sanitizeText(dup.classification)), innerW));
      content.push(kvRow('Loaded by', theme.accent2(sanitizeText(dup.consumers.join(', ') || '—')), innerW));
      for (const occ of dup.occurrences.slice(0, 5)) {
        content.push(kvRow('At', theme.muted(sanitizeText(`${redactDoctorText(occ.path)}:${occ.lineStart}`)), innerW));
      }
      if (dup.occurrences.length > 5) content.push(' ' + theme.muted(`… and ${dup.occurrences.length - 5} more`));
      content.push('');
      pushWrapped(content, `“${dup.preview}”`, innerW, theme.text);
    } else if (item.path) {
      content.push(kvRow('File', theme.muted(sanitizeText(item.path)), innerW));
      if (item.symlinkTarget) {
        const safeTarget = resolveDanglingSymlinkTargetDisplay(item, '', { redactPath: redactDoctorHomePath, redactText: redactDoctorText });
        if (safeTarget) content.push(kvRow('Target', theme.muted(sanitizeText(safeTarget)), innerW));
      }
    }
    content.push('');
    pushWrapped(content, item.detail || 'Instruction / rules hygiene issue detected.', innerW, theme.subtle);
    if (dup && isItemAutoFixable(item)) {
      actionRows.push(`${theme.keyCap('f')} ${theme.accent2('dedupe (diff)')}  ${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}`);
    } else if (item.path && isItemAutoFixable(item)) {
      actionRows.push(`${theme.keyCap('f')} ${theme.ok(item.danglingInstructionLink ? 'remove link' : 'fix')}  ${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    } else if (item.path) {
      actionRows.push(`${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    } else {
      actionRows.push(`${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    }
    return true;
  }

  return false;
}

function renderInstallDoctorInspector(kind, item, content, actionRows, innerW, innerH, sep, state) {
  if (kind === 'repair') {
    const h = item.harness || {};
    content.push(` ${c.bold(theme.err(sanitizeText(h.name || item.title)))} ${theme.muted('· repair needed')}`);
    content.push(sep);
    pushWrapped(content, item.detail, innerW, theme.text);
    if (h.healthDetail) {
      content.push('');
      content.push(' ' + theme.muted('Last update.log error:'));
      pushWrapped(content, h.healthDetail, innerW, theme.warn);
    }
    content.push('');
    content.push(kvRow('Repair', theme.accent2(sanitizeText(h.repairAction?.label || 'manual')), innerW));
    if (h.doctorAction) content.push(kvRow('Doctor', theme.accent2(sanitizeText(h.doctorAction.label)), innerW));
    const repairActs = [`${theme.keyCap('f')} ${theme.text('repair + verify')}`];
    if (h.doctorAction) repairActs.push(`${theme.keyCap('o')} ${theme.text('native doctor')}`);
    else if (item.path) repairActs.push(`${theme.keyCap('o')} ${theme.text('open folder')}`);
    actionRows.push(repairActs.join('  '));
    return true;
  }

  if (kind === 'path-not-persisted') {
    content.push(kvRow('Dir', theme.warn(sanitizeText(item.addPathDir)), innerW));
    pushWrapped(content, sanitizeText(item.detail), innerW, theme.subtle);
    if (isItemAutoFixable(item)) actionRows.push(`${theme.keyCap('f')} ${theme.text('review PATH change')}`);
    return true;
  }

  if (kind === 'path' || kind === 'not-in-path') {
    const h = item.harness || {};
    const dir = item.addPathDir || h.activeDir || '';
    content.push(` ${c.bold(theme.warn(sanitizeText(h.name || item.title)))} ${theme.muted('· missing from PATH')}`);
    content.push(sep);
    if (h.activePath || item.path) content.push(kvRow('Binary', theme.subtle(sanitizeText(h.activePath || item.path)), innerW));
    if (dir) content.push(kvRow('Dir', theme.accent2(sanitizeText(dir)), innerW));
    content.push('');
    pushWrapped(content, 'Found on disk, but its directory is not in your User PATH.', innerW, theme.subtle);
    actionRows.push(`${theme.keyCap('p')} ${theme.text('add to User PATH')}`);
    return true;
  }

  if (kind === 'npm-allow-scripts') {
    const info = item.npmAllowScripts || {};
    const h = item.harness || {};
    content.push(` ${c.bold(theme.warn(sanitizeText(h.name || info.pkgName || item.title)))} ${theme.muted('· allowScripts')}`);
    content.push(sep);
    if (info.spec) content.push(kvRow('Package', theme.accent2(sanitizeText(info.spec)), innerW));
    if (Array.isArray(info.stalePins) && info.stalePins.length > 0) content.push(kvRow('Stale Pin', theme.warn(sanitizeText(info.stalePins.join(', '))), innerW));
    if (info.scriptsSummary) content.push(kvRow('Scripts', theme.warn(sanitizeText(info.scriptsSummary)), innerW));
    if (info.prefixDir) content.push(kvRow('Prefix', theme.muted(sanitizeText(info.prefixDir)), innerW));
    content.push('');
    pushWrapped(content, item.detail || 'npm 11.20+ allowScripts skipped lifecycle install scripts for this package.', innerW, theme.subtle);
    const scriptActs = info.canAutoFix === false ? [] : [`${theme.keyCap('f')} ${theme.accent2('approve policy')}`];
    if (item.path) scriptActs.push(`${theme.keyCap('o')} ${theme.text('open package.json')}`);
    actionRows.push(scriptActs.join('  '));
    return true;
  }

  if (kind === 'duplicate') {
    const h = item.harness || {};
    const dup = item.duplicate || {};
    content.push(` ${c.bold(theme.warn(sanitizeText(h.name || item.title)))} ${theme.muted('· duplicate')}`);
    content.push(sep);
    content.push(kvRow('Kept', theme.ok(sanitizeText(h.source || '—')), innerW));
    content.push(kvRow('Dup', theme.warn(sanitizeText(dup.source || '—')), innerW));
    content.push(kvRow('Version', theme.subtle(sanitizeText(dup.version || '—')), innerW));
    if (dup.sizeBytes) content.push(kvRow('Disk', theme.subtle(formatBytes(dup.sizeBytes)), innerW));
    content.push(kvRow('Reason', theme.muted(sanitizeText(dup.reason || '—')), innerW));
    content.push(kvRow('Path', theme.muted(sanitizeText(dup.path || item.path || '—')), innerW));
    content.push(kvRow('Action', theme.accent2(sanitizeText(dup.removeAction?.label || 'Manual')), innerW));
    actionRows.push(`${theme.keyCap('x')} ${theme.warn('choose kept')}  ${theme.keyCap('d')} ${theme.text('remove')}  ${theme.keyCap('D')} ${theme.text('all')}`);
    return true;
  }

  if (kind === 'arch' || kind === 'arch-mismatch') {
    const target = item.companion || item.harness || item.desktopApp || item.utility || {};
    const displayName = item.companion ? `${item.desktopApp?.name || ''} (${item.companion.name || item.companion.id})` : target.name || item.title;
    const sev = normalizeSeverity(item.severity);
    const archColor = sev === 'error' ? theme.err : sev === 'info' ? theme.info : theme.warn;
    const archIcon = sev === 'error' ? icons.error : sev === 'info' ? icons.avail : icons.warn;
    const archTag = sev === 'error' ? '· incompatible arch' : sev === 'info' ? '· x64-only (emulated)' : '· arch mismatch';
    content.push(` ${c.bold(archColor(sanitizeText(displayName)))} ${theme.muted(archTag)}`);
    content.push(sep);
    content.push(kvRow('Installed', archColor(`${archIcon} ${sanitizeText(target.arch || '—')}`), innerW));
    content.push(kvRow('Host OS', theme.ok(sanitizeText(target.hostArch || '—')), innerW));
    content.push(kvRow('Path', theme.muted(sanitizeText(target.activePath || target.path || target.installPath || item.path || '—')), innerW));
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    if (item.harness?.fixArchAction) {
      content.push(kvRow('Action', theme.accent2(sanitizeText(item.harness.fixArchAction.label)), innerW));
      if (isItemAutoFixable(item) || (item.harness.fixArchAction.isCheckOnly && item.harness.fixArchAction.cmd)) {
        actionRows.push(`${theme.keyCap('f')} ${theme.text(item.harness.fixArchAction.available ? `reinstall ${target.hostArch}` : 'check update')}`);
      }
    }
    return true;
  }

  if (kind === 'path-hygiene') {
    const dirs = Array.isArray(item.dirs) ? item.dirs : [];
    const label = item.hygieneKind === 'dead' ? 'dead PATH dirs' : item.hygieneKind === 'skipped-wsl' ? 'unprobed WSL UNC entries' : 'duplicate PATH entries';
    const headerColor = item.hygieneKind === 'dead' ? theme.warn : theme.info;
    content.push(` ${c.bold(headerColor('PATH Hygiene'))} ${theme.muted(`· ${label}`)}`);
    content.push(sep);
    content.push(kvRow('Count', theme.warn(String(dirs.length)), innerW));
    const maxList = Math.max(2, innerH - 10);
    for (const d of dirs.slice(0, maxList)) content.push(' ' + truncateVisible(theme.muted(`• ${sanitizeText(d)}`), innerW - 2));
    if (dirs.length > maxList) content.push(' ' + theme.muted(`… and ${dirs.length - maxList} more`));
    if (isItemAutoFixable(item)) actionRows.push(`${theme.keyCap('f')} ${theme.ok('clean User PATH')}`);
    return true;
  }

  if (kind === 'path-pending-restart') {
    renderPathPendingRestartInspector(content, item, sep, innerW, innerH, { kvRow, pushWrapped });
    return true;
  }

  if (kind === 'node-eol' || kind === 'node-outdated') {
    const rt = item.nodeRuntime || {};
    const color = item.severity === 'info' ? theme.info : theme.warn;
    const what = rt.eol?.isEol ? 'end-of-life' : kind === 'node-eol' ? 'approaching end-of-life' : 'behind Active LTS';
    content.push(` ${c.bold(color(`Node.js v${sanitizeText(rt.version || '?')}`))} ${theme.muted(`· ${what}`)}`);
    content.push(sep);
    content.push(kvRow('Manager', theme.accent2(sanitizeText(rt.manager?.label || 'unknown')), innerW));
    if (rt.lts?.activeVersion) content.push(kvRow('Active LTS', theme.ok(`v${sanitizeText(rt.lts.activeVersion)}`), innerW));
    if (rt.eol?.date) content.push(kvRow('EOL', theme.subtle(sanitizeText(rt.eol.date)), innerW));
    for (const cmd of rt.upgrade?.commands || []) content.push(kvRow('Upgrade', theme.accent2(sanitizeText(cmd)), innerW));
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    if (rt.upgrade?.auto) actionRows.push(`${theme.keyCap('f')} ${theme.accent2('upgrade')}`);
    return true;
  }

  if (kind === 'toolchain') {
    const tool = item.toolchain || {};
    const autoFix = isItemAutoFixable(item);
    const tone = tool.essential || tool.required ? theme.warn : theme.info;
    content.push(` ${c.bold(tone(sanitizeText(tool.name || item.title)))} ${theme.muted(tool.essential || tool.required ? '· missing runtime' : '· optional runtime')}`, sep, kvRow('Runtime', theme.accent2(sanitizeText(tool.name || '—')), innerW), kvRow('Priority', tool.essential ? theme.warn('core') : tool.required ? theme.warn('required') : theme.muted('optional'), innerW));
    if (Array.isArray(tool.requiredBy) && tool.requiredBy.length > 0) content.push(kvRow('Needed by', theme.subtle(sanitizeText(tool.requiredBy.join(', '))), innerW));
    content.push('');
    pushWrapped(content, item.detail || 'Executable not found on PATH.', innerW, theme.subtle);
    const allTools = state?.doctorDiagnostics?.toolchains || [];
    if (allTools.length > 0) content.push('', kvRow('Ready', theme.ok(sanitizeText(allTools.filter((t) => t.available).map((t) => t.name).join(', ') || 'none')), innerW));
    actionRows.push(autoFix ? `${theme.keyCap('f')} ${theme.accent2('install')}  ${theme.keyCap('i')} ${theme.accent2('discover')}` : `${theme.keyCap('i')} ${theme.accent2('discover')}`);
    return true;
  }

  if (kind === 'hm-shadowed') {
    const active = item.activeInstall || null;
    const shadowed = Array.isArray(item.shadowedInstalls) ? item.shadowedInstalls : [];
    const totalCount = (active ? 1 : 0) + shadowed.length;
    content.push(` ${c.bold(theme.warn('Multiple hm Installs'))} ${theme.muted(`· ${totalCount || 2} on PATH`)}`);
    content.push(sep);
    if (active) {
      const ver = active.version ? ` v${sanitizeText(active.version)}` : '';
      content.push(kvRow('Active', theme.ok(`${sanitizeText(active.installType || 'manual')}${ver}`), innerW));
      if (active.execPath) content.push(kvRow('Path', theme.muted(sanitizeText(active.execPath)), innerW));
    }
    for (const sh of shadowed.slice(0, 3)) {
      const ver = sh.version ? ` v${sanitizeText(sh.version)}` : '';
      content.push(kvRow('Shadowed', theme.warn(`${sanitizeText(sh.installType || 'manual')}${ver}`), innerW));
      if (sh.execPath) content.push(kvRow('Path', theme.muted(sanitizeText(sh.execPath)), innerW));
    }
    if (shadowed.length > 3) content.push(' ' + theme.muted(`… and ${shadowed.length - 3} more shadowed`));
    content.push('');
    pushWrapped(content, 'Choose which hm installation to keep and safely remove shadowed copies (config.json & backups are preserved).', innerW, theme.subtle);
    actionRows.push(
      isItemAutoFixable(item)
        ? `${theme.keyCap('f')} ${theme.accent2('choose kept & fix')}${item.path ? `  ${theme.keyCap('o')} ${theme.text('open folder')}` : ''}`
        : `${theme.keyCap('f')} ${theme.text('manual guidance')}${item.path ? `  ${theme.keyCap('o')} ${theme.text('open folder')}` : ''}`
    );
    return true;
  }

  return false;
}

function renderStateAndMiscDoctorInspector(kind, item, itemTier, informational, content, actionRows, innerW, sep) {
  if (kind === 'state-bloat') {
    const sb = item.stateBloat || {};
    const sev = normalizeSeverity(item.severity);
    const isErr = sev === 'error';
    const isInfo = sev === 'info';
    const headerColor = isErr ? theme.err : isInfo ? theme.info : theme.warn;
    const isIncomplete = Boolean(sb.truncated || sb.incomplete || sb.readErrors > 0);
    const headerTag = isIncomplete && sb.exceededThreshold === false ? (sb.readErrors > 0 && !sb.truncated ? '· scan incomplete' : '· scan capped') : '· state bloat';
    content.push(` ${c.bold(headerColor(sanitizeText(sb.label || item.title || 'State Bloat')))} ${theme.muted(headerTag)}`);
    content.push(sep);
    if (item.harness || sb.harnessId) content.push(kvRow('Harness', theme.accent2(sanitizeText(String(item.harness || sb.harnessId))), innerW));
    if (sb.refCount != null) content.push(kvRow('Refs', (isErr ? theme.err : isInfo ? theme.info : theme.warn)(`${sb.refCount}${isIncomplete ? '+' : ''}`), innerW));
    if (item.sizeBytes > 0) content.push(kvRow('Footprint', (isErr ? theme.err : isInfo ? theme.info : theme.warn)(`${formatBytes(item.sizeBytes)}${isIncomplete ? '+' : ''}`), innerW));
    if (sb.walBytes > 0) content.push(kvRow('WAL', theme.subtle(formatBytes(sb.walBytes)), innerW));
    if (item.path) content.push(kvRow('Path', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail || 'Harness state directory exceeds bloat threshold.', innerW, theme.subtle);
    if (isItemAutoFixable(item)) actionRows.push(`${theme.keyCap('f')} ${theme.accent2('prune old')}  ${theme.keyCap('o')} ${theme.text('open folder')}`);
    else if (item.path) actionRows.push(`${theme.keyCap('o')} ${theme.text('open folder')}`);
  } else if (kind === 'cache-bloat' || kind === 'data-footprint') {
    const h = item.harness || {};
    const cacheDirs = item.cacheDirs || item.pruneTarget?.cacheDirs || [];
    const canPrune = Boolean(kind === 'cache-bloat' && item.pruneTarget?.canPrune && cacheDirs.length > 0);
    const ascii = getIconMode() === 'ascii';
    const isCapped = Boolean(item.footprintCapped || h.diskFootprintCapped);
    const isUnscanned = Boolean(item.footprintUnscanned || h.diskFootprintUnscanned);
    const footprintVal = formatDiskFootprint(isUnscanned ? null : item.sizeBytes || 0, { capped: isCapped, unscanned: isUnscanned, ascii });
    const paintSev = item.severity === 'info' ? theme.info : theme.warn;
    content.push(` ${c.bold(paintSev(sanitizeText(h.name || item.title)))} ${theme.muted(canPrune ? '· cache bloat' : '· data footprint')}`);
    content.push(sep);
    content.push(kvRow('Footprint', paintSev(footprintVal), innerW));
    if (canPrune) {
      content.push(kvRow('Caches', theme.subtle(`${cacheDirs.length} dir${cacheDirs.length === 1 ? '' : 's'}`), innerW));
      for (const dir of cacheDirs.slice(0, 3)) content.push(kvRow('Dir', theme.muted(sanitizeText(dir)), innerW));
    } else if (item.path) {
      content.push(kvRow('Data Dir', theme.muted(sanitizeText(item.path)), innerW));
    }
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    if (canPrune) actionRows.push(`${theme.keyCap('K')} ${theme.text('prune harness cache')}`);
    else if (item.path) actionRows.push(`${theme.keyCap('o')} ${theme.text('open folder')}`);
  } else if (kind === 'stale-lock') {
    const h = item.harness || {};
    content.push(` ${c.bold(theme.warn(sanitizeText(h.name || item.title)))} ${theme.muted('· stale lock')}`);
    content.push(sep);
    content.push(kvRow('Size', theme.subtle(formatBytes(item.sizeBytes || 0)), innerW));
    if (item.path) content.push(kvRow('Lockfile', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    actionRows.push(`${theme.keyCap('f')} ${theme.text('remove stale lockfile')}`);
  } else if (kind === 'skill-duplicate') {
    const sk = item.skill || {};
    content.push(` ${c.bold((normalizeSeverity(item.severity) === 'info' ? theme.info : theme.warn)(sanitizeText(sk.name || item.title || 'Duplicate Skill')))} ${theme.muted('· duplicate skill')}`);
    content.push(sep);
    if (Array.isArray(sk.scopes) && sk.scopes.length > 0) content.push(kvRow('Scopes', theme.subtle(sanitizeText(redactDoctorText(sk.scopes.join(', ')))), innerW));
    if (Array.isArray(sk.paths)) for (const sp of sk.paths.slice(0, 3)) content.push(kvRow('Copy', theme.muted(sanitizeText(sp)), innerW));
    content.push('');
    pushWrapped(content, item.detail || 'Identical skill copies detected across harnesses.', innerW, theme.subtle);
    actionRows.push(isItemAutoFixable(item) ? `${theme.keyCap('f')} ${theme.accent2('symlink/dedupe')}  ${theme.keyCap('v')} ${theme.text('preview')}` : item.path ? `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}` : `${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
  } else if (kind === 'skill-override') {
    const sk = item.skill || {};
    content.push(` ${c.bold(theme.accent2(sanitizeText(sk.name || item.title || 'Skill Override')))} ${theme.muted('· skill override')}`);
    content.push(sep);
    if (Array.isArray(sk.scopes) && sk.scopes.length > 0) content.push(kvRow('Scopes', theme.subtle(sanitizeText(redactDoctorText(sk.scopes.join(', ')))), innerW));
    if (Array.isArray(sk.paths) && sk.paths.length > 0) for (const sp of sk.paths.slice(0, 3)) content.push(kvRow('Copy', theme.muted(sanitizeText(sp)), innerW));
    else if (item.path) content.push(kvRow('File', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail || 'Customized local skill override across harness locations.', innerW, theme.subtle);
    const resolvePrefix = isItemAutoFixable(item) ? `${theme.keyCap('f')} ${theme.accent2('resolve')}  ` : '';
    if (item.path) {
      actionRows.push(`${resolvePrefix}${theme.keyCap('v')} ${theme.text('preview/diff')}  ${theme.keyCap('o')} ${theme.text('open')}`);
      actionRows.push(`${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    } else {
      actionRows.push(`${resolvePrefix}${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    }
  } else if (kind === 'auth-conflict' || kind === 'auth-override') {
    const isWarn = normalizeSeverity(item.severity) === 'warn';
    content.push(` ${c.bold((isWarn ? theme.warn : theme.info)(sanitizeText(item.title || 'Auth')))} ${theme.muted(kind === 'auth-conflict' ? '· auth conflict' : '· auth override')}`);
    content.push(sep);
    if (item.envVar) content.push(kvRow('Env Var', theme.accent2(sanitizeText(item.envVar)), innerW));
    if (item.overrideTarget) content.push(kvRow('Target', theme.subtle(sanitizeText(item.overrideTarget)), innerW));
    content.push('');
    pushWrapped(content, item.detail || 'Auth configuration notice.', innerW, theme.subtle);
    actionRows.push(`${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
  } else if (kind === 'auth') {
    const auth = item.auth || {};
    content.push(` ${c.bold(theme.info(sanitizeText(auth.name || item.title)))} ${theme.muted('· auth presence')}`);
    content.push(sep);
    content.push(kvRow('Status', auth.present ? theme.ok('present') : theme.warn('missing'), innerW));
    content.push(kvRow('Auth File', auth.hasAuthFile ? theme.ok('present') : theme.muted('missing'), innerW));
    content.push(kvRow('Env Key', auth.hasEnvKey ? theme.ok('present') : theme.muted('missing'), innerW));
    if (auth.expectedEnvVars?.length) content.push(kvRow('Env Vars', theme.subtle(sanitizeText(auth.expectedEnvVars.join(', '))), innerW));
    content.push('');
    pushWrapped(content, 'Presence check only — secret values are never read or displayed.', innerW, theme.muted);
  } else if (kind === 'artifact') {
    const art = item.artifact || {};
    content.push(` ${c.bold(theme.accent2(sanitizeText(art.name || item.title)))}`);
    content.push(sep);
    content.push(kvRow('Type', theme.subtle(sanitizeText(art.type || 'artifact')), innerW));
    content.push(kvRow('Size', theme.warn(formatBytes(art.sizeBytes ?? item.sizeBytes ?? 0)), innerW));
    content.push(kvRow('Path', theme.muted(sanitizeText(art.path || item.path || '—')), innerW));
    actionRows.push(`${theme.keyCap('O')} ${theme.text('clean .old')}  ${theme.keyCap('C')} ${theme.text('clean all')}`);
  } else {
    content.push(` ${c.bold(theme.text(sanitizeText(item.title || 'Diagnostic')))}`);
    content.push(sep);
    if (item.path) content.push(kvRow('Path', theme.muted(sanitizeText(item.path)), innerW));
    if (item.detail) {
      content.push('');
      pushWrapped(content, item.detail, innerW, theme.subtle);
    }
    if (!informational && itemTier === FIX_TIERS.MANUAL_GUIDED) {
      actionRows.push(
        item.path && TIER3_FILE_BACKED_PREVIEW_KINDS.has(kind)
          ? `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}`
          : `${theme.keyCap('a')} ${theme.accent2('ask agent')}`
      );
    }
  }
}

/**
 * Render the `[3] Doctor` inspector panel with rich contextual details and one-key action hints.
 */
export function buildDoctorInspectorPanel(state, selectedItem, width, height, hitMap = null, opts = {}) {
  const isPopup = Boolean(opts?.isPopup);
  const innerW = Math.max(16, width - 2);
  const innerH = Math.max(4, height - 2);
  const sep = ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)));
  const boxTitle = isPopup ? c.bold(theme.accent('Item Details')) : theme.subtle('Inspector');

  if (!selectedItem) {
    return renderEmptyDoctorInspector(state, width, height, innerW, innerH, sep, boxTitle, hitMap, isPopup);
  }

  const content = [];
  const item = selectedItem;
  const kind = item.kind;
  const itemTier = resolveItemFixTier(item);
  const informational = kind === 'path-pending-restart';
  const tierSummaryValue = informational ? theme.info('Informational') : `${doctorFixTierBadge(item)} ${theme.subtle(getFixTierLabel(itemTier))}`;
  const actionRows = [];

  if (
    !renderConfigDoctorInspector(kind, item, content, actionRows, innerW, sep) &&
    !renderEcosystemDoctorInspector(kind, item, content, actionRows, innerW, sep) &&
    !appendDoctorLspInspector(kind, item, content, actionRows, innerW, { sep, kvRow, pushWrapped }) &&
    !renderInstallDoctorInspector(kind, item, content, actionRows, innerW, innerH, sep, state)
  ) {
    renderStateAndMiscDoctorInspector(kind, item, itemTier, informational, content, actionRows, innerW, sep);
  }

  if (promotedTier(item) && !actionRows.some((row) => row.includes(theme.keyCap('f')))) {
    actionRows.unshift(`${theme.keyCap('f')} ${theme.accent2('preview fix')}`);
  }

  const metaRows = [kvRow('Fix Tier', tierSummaryValue, innerW), ...buildGuidanceInspectorRows(resolveDoctorItemGuidance(item), innerW, kvRow, opts)];
  if (content.length >= 2) content.splice(2, 0, ...metaRows);
  else content.push(...metaRows);

  if (!informational && itemTier === FIX_TIERS.MANUAL_GUIDED) {
    const nextSteps = buildTier3RemediationSteps(item);
    if (nextSteps.length > 0) {
      content.push('');
      content.push(' ' + theme.muted('Next Steps:'));
      for (let i = 0; i < Math.min(3, nextSteps.length); i++) {
        pushWrapped(content, `${i + 1}. ${nextSteps[i]}`, innerW, theme.subtle);
      }
    }
  }

  if (actionRows.length === 0) actionRows.push(`${theme.keyCap('a')} ${theme.accent2('ask agent')}`);

  const ask = `${theme.keyCap('a')} ${theme.accent2('ask agent')}`;
  const inFooter = opts.footerKeys?.has('a');
  const extraRows = inFooter ? actionRows.map((r) => r.replace(ask, '').trimEnd()).filter(Boolean) : actionRows;
  const askHint = inFooter || extraRows.some((r) => r.includes('ask agent')) ? '' : ask + '  ';
  const globalRow = `${askHint}${theme.keyCap('B')} ${theme.subtle('batch doctors')}  ${theme.keyCap('c')} ${theme.subtle('copy report')}`;
  const footerLineCount = isPopup ? 2 : 2 + extraRows.length;
  const bodyCap = Math.max(1, innerH - footerLineCount);
  const maxScroll = Math.max(0, content.length - bodyCap);
  const scrollOff = Math.max(0, Math.min(Math.floor(Number(state?.inspectorScroll) || 0), maxScroll));
  const visibleBody = content.slice(scrollOff, scrollOff + bodyCap);
  if (isPopup) while (visibleBody.length < bodyCap) visibleBody.push('');
  const footerLines = isPopup
    ? [sep, buildDetailPopupFooter(innerW, { scrollable: maxScroll > 0 })]
    : [sep, ...extraRows.map((r) => ' ' + truncateVisible(r, innerW - 1)), ' ' + truncateVisible(globalRow, innerW - 1)];
  const rightTitle = maxScroll > 0 ? theme.muted(`${scrollOff + 1}-${Math.min(content.length, scrollOff + bodyCap)}/${content.length}${isPopup ? '' : ' [ ]'}`) : '';
  if (hitMap) hitMap.inspectorMaxScroll = maxScroll;
  const finalContent = [...visibleBody, ...footerLines].slice(0, innerH);
  const scrollbar = maxScroll > 0 ? { offset: scrollOff, visible: bodyCap, total: content.length } : null;

  return renderBox({ title: boxTitle, rightTitle, width, height, content: finalContent, focused: isPopup, dimInactive: !isPopup, scrollbar });
}
