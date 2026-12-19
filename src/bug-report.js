import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { DEFAULT_CONFIG, isValidEnvironmentId } from './config.js';
import { isGithubAuthEnabled, isOfflineMode } from './net.js';
import { segmentGraphemes } from './text.js';
import { redactSensitiveOutput } from './redaction.js';
import {
  buildDiagnosticBundleFromState,
  buildTransparentEnvironmentMetadata,
  formatDiagnosticBundleMarkdown,
  resolveDiagnosticScope,
} from './diagnostics.js';
import {
  IS_WSL,
  WSL_DISTRO,
  copyToClipboardAsync,
  resolveAuthoritativeWindowsSystemRoot,
  resolveWindowsExplorerExe,
} from './platform.js';
import { getAppVersion } from './app-version.js';
import { buildNoticeBugReportSection } from './bug-report-notice.js';
import { formatFieldFixPreview, formatTroubleshootBugDraftPreview } from './troubleshoot-session.js';
import { buildDoctorFixFailureBugSection } from './doctor/fix-failure-packets.js';
import { formatReproBundleMarkdownSection } from './repro/bug-report-repro.js';
import {
  buildSafeHandoffEnv,
  resolveSafeExternalCommand,
} from './safe-env.js';

export const GITHUB_REPO = 'littledog-inds/harness-mgr';
const GITHUB_HOST = 'github.com';
const GITHUB_REPO_QUALIFIED = `${GITHUB_HOST}/${GITHUB_REPO}`;
export const GITHUB_ISSUES_NEW_URL = `https://${GITHUB_HOST}/${GITHUB_REPO}/issues/new`;
export const MAX_GITHUB_ISSUE_URL_CHARS = 6000;
export const MAX_GITHUB_BODY_CHARS = 60000;
const URL_TRUNCATION_NOTE_COPIED =
  '\n\n---\n_Note: Report was truncated to fit URL length limits. Full redacted report copied to clipboard — paste here._';
const URL_TRUNCATION_NOTE_MANUAL =
  '\n\n---\n_Note: Report was truncated to fit URL length limits. Copy the full redacted report from Harness Manager ([c]) and paste it here._';
const BODY_TRUNCATION_NOTE =
  '\n\n---\n_Note: Output was truncated to fit GitHub issue body size limits (65,536 chars max)._';

const MAX_TITLE_CHARS = 180;
const MAX_LOG_LINES = 120;
const MAX_NOTICES = 15;
export const MAX_BUG_DESCRIPTION_CHARS = 1000;
const GH_CHECK_TIMEOUT_MS = 3000;
const GH_SUBMIT_TIMEOUT_MS = 20000;
const DEFAULT_BROWSER_LAUNCH_GRACE_MS = 350;
const WIN_SYSTEM_ROOT_RE = /^C:[\\/]Windows$/i;
const SAFE_DISTRO_NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;

function redactBugText(text, opts = {}) {
  if (text === null || text === undefined) return '';
  return redactSensitiveOutput(String(text), {
    homeDir: opts.homeDir,
    truncatedHead: Boolean(opts.truncatedHead),
  });
}

function redactSingleLine(text, opts = {}) {
  const maxLen = Number.isFinite(opts.maxLen) ? Math.max(1, Math.floor(opts.maxLen)) : 0;
  const clean = redactBugText(text, opts).replace(/\s+/g, ' ').trim();
  if (!maxLen || clean.length <= maxLen) return clean;
  return truncateBugDescriptionSafe(clean, Math.max(1, maxLen - 3)).trimEnd() + '...';
}

export function truncateBugDescriptionSafe(text, maxCodeUnits = MAX_BUG_DESCRIPTION_CHARS) {
  const str = String(text ?? '');
  const limit =
    Number.isFinite(maxCodeUnits) && maxCodeUnits >= 0
      ? Math.floor(maxCodeUnits)
      : MAX_BUG_DESCRIPTION_CHARS;
  if (str.length <= limit) return str;
  let out = '';
  for (const grapheme of segmentGraphemes(str)) {
    if (out.length + grapheme.length > limit) break;
    out += grapheme;
  }
  return out;
}

function redactUserDescription(raw, opts = {}) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const redacted = redactBugText(trimmed, opts)
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim();
  if (!redacted) return '';
  const maxLen = Number.isFinite(opts.maxLen) ? Math.max(1, Math.floor(opts.maxLen)) : MAX_BUG_DESCRIPTION_CHARS;
  return truncateBugDescriptionSafe(redacted, maxLen).trimEnd();
}

function escapeInlineCodeSpan(text) {
  return String(text ?? '').replace(/`/g, "'");
}

function formatVersionForProse(ver) {
  const clean = String(ver ?? '').trim();
  if (!clean) return '';
  return /^\d/.test(clean) ? `v${clean}` : clean;
}

function pickLastMeaningfulLogLine(redactedLines, homeDir) {
  if (!Array.isArray(redactedLines) || redactedLines.length === 0) return '';
  for (let i = redactedLines.length - 1; i >= 0; i--) {
    const candidate = redactSingleLine(redactedLines[i] || '', { homeDir, maxLen: 160 });
    if (!candidate) continue;
    if (/^\(no output (?:captured|emitted by command)\)$/i.test(candidate)) continue;
    if (/^[-=─_~*]{3,}$/.test(candidate)) continue;
    return escapeInlineCodeSpan(candidate);
  }
  return '';
}

function buildAutoLogDescription({ cleanTask, cleanCmd, statusStr, lastLine }) {
  const taskSpan = escapeInlineCodeSpan(cleanTask);
  const cmdPart = cleanCmd ? ` while running \`${escapeInlineCodeSpan(cleanCmd)}\`` : '';
  const tailPart = lastLine ? ` Last output: \`${lastLine}\`.` : '';
  return `\`${taskSpan}\` ${statusStr}${cmdPart}.${tailPart}`;
}

function buildAutoItemDescription(safeItem) {
  const nameSpan = escapeInlineCodeSpan(safeItem?.name || 'Selected item');
  const details = [];
  if (safeItem?.kind) details.push(safeItem.kind);
  if (safeItem?.version) {
    const curVer = formatVersionForProse(safeItem.version);
    const latVer = safeItem.latestVersion ? formatVersionForProse(safeItem.latestVersion) : '';
    if (latVer && latVer.toLowerCase() !== curVer.toLowerCase()) {
      details.push(`${curVer}, latest ${latVer}`);
    } else {
      details.push(curVer);
    }
  }
  if (safeItem?.source) details.push(`source: ${safeItem.source}`);
  if (safeItem?.health) details.push(`status: ${safeItem.health}`);
  const detailSuffix = details.length > 0 ? ` (${details.join(', ')})` : '';
  return `Issue with \`${nameSpan}\`${detailSuffix}.`;
}

function buildAutoGeneralDescription(verClean, history, homeDir) {
  const list = Array.isArray(history) ? history : [];
  const recentProblem = list.find(
    (entry) => entry && (entry.level === 'error' || entry.level === 'warn') && String(entry.text || '').trim()
  );
  if (recentProblem) {
    const lvl = redactSingleLine(recentProblem.level || 'warn', { homeDir, maxLen: 16 });
    const txt = escapeInlineCodeSpan(redactSingleLine(recentProblem.text || '', { homeDir, maxLen: 180 }));
    if (txt) {
      return `Issue encountered in \`hm v${verClean}\`. Most recent ${lvl}: \`${txt}\`.`;
    }
  }
  return `Issue encountered in \`hm v${verClean}\`.`;
}

function chooseSafeMarkdownFence(text) {
  let longest = 0;
  let cur = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') {
      cur++;
      if (cur > longest) longest = cur;
    } else {
      cur = 0;
    }
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

function formatLogStatus({ ok, cancelled, exitCode, signal = null, blockedInstallScripts = null }) {
  if (cancelled) return 'cancelled';
  if (signal) return `failed (signal ${signal})`;
  if (ok === true && Array.isArray(blockedInstallScripts) && blockedInstallScripts.length > 0) {
    return Number.isInteger(exitCode)
      ? `completed with unreviewed install scripts (exit code ${exitCode})`
      : 'completed with unreviewed install scripts';
  }
  if (ok === true) {
    return Number.isInteger(exitCode) ? `succeeded (exit code ${exitCode})` : 'succeeded';
  }
  if (ok === false) {
    return Number.isInteger(exitCode) ? `failed (exit code ${exitCode})` : 'failed';
  }
  if (Number.isInteger(exitCode)) {
    return exitCode === 0 ? 'succeeded (exit code 0)' : `failed (exit code ${exitCode})`;
  }
  return 'completed';
}

function summarizeWslEnvironment(wslInfo, platform, opts = {}) {
  const runningInWsl =
    typeof opts.isWsl === 'boolean'
      ? opts.isWsl
      : platform === 'linux' &&
        (IS_WSL || Boolean(opts.env?.WSL_DISTRO_NAME || opts.env?.WSL_INTEROP || process.env.WSL_DISTRO_NAME));

  if (runningInWsl) {
    const rawDistro =
      typeof opts.wslDistro === 'string'
        ? opts.wslDistro.trim()
        : typeof opts.env?.WSL_DISTRO_NAME === 'string'
          ? opts.env.WSL_DISTRO_NAME.trim()
          : platform === 'linux'
            ? String(WSL_DISTRO || process.env.WSL_DISTRO_NAME || '').trim()
            : '';
    if (rawDistro && rawDistro !== 'WSL' && SAFE_DISTRO_NAME_RE.test(rawDistro)) {
      return `Running inside WSL (${rawDistro})`;
    }
    return 'Running inside WSL';
  }

  const distros = Array.isArray(wslInfo?.distros) ? wslInfo.distros : [];
  const available = Boolean(wslInfo?.available) || distros.length > 0;
  if (platform !== 'win32') {
    return available ? `available (${distros.length} distro${distros.length === 1 ? '' : 's'})` : 'N/A';
  }
  if (!available) return 'unavailable';
  const running = distros.filter((d) => d?.state === 'Running').length;
  return `available (${distros.length} distro${distros.length === 1 ? '' : 's'}, ${running} running)`;
}

function buildEnvironmentLines({
  appVersion,
  platform,
  arch,
  nodeVersion,
  wslInfo,
  isWsl,
  wslDistro,
  env,
  config,
  environmentId,
  homeDir,
  bundleEnvironment,
}) {
  if (bundleEnvironment && typeof bundleEnvironment === 'object') {
    const ver = redactSingleLine(bundleEnvironment.appVersion || appVersion || getAppVersion() || 'unknown', { homeDir, maxLen: 40 });
    const plat = redactSingleLine(bundleEnvironment.platform || platform || process.platform, { homeDir, maxLen: 32 });
    const lines = [
      '### Environment',
      `- **hm version:** v${ver.replace(/^v/i, '')}`,
    ];
    if (bundleEnvironment.environmentIdOptedOut) {
      lines.push('- **Environment GUID:** _(opted out)_');
    } else if (bundleEnvironment.environmentId) {
      lines.push(`- **Environment GUID:** \`${redactSingleLine(bundleEnvironment.environmentId, { homeDir, maxLen: 64 })}\``);
    }
    if (bundleEnvironment.systemInfoOptedOut) {
      lines.push(`- **OS / Platform:** ${plat} _(extended system info opted out)_`);
    } else {
      const cpuArch = redactSingleLine(bundleEnvironment.arch || arch || process.arch, { homeDir, maxLen: 32 });
      const osExtra = bundleEnvironment.osRelease
        ? ` - ${redactSingleLine(bundleEnvironment.osFamily || plat, { homeDir, maxLen: 32 })} ${redactSingleLine(bundleEnvironment.osRelease, { homeDir, maxLen: 48 })}`
        : '';
      const osBuild = bundleEnvironment.osVersion
        ? ` - ${redactSingleLine(bundleEnvironment.osVersion, { homeDir, maxLen: 96 })}`
        : '';
      const nodeVer = redactSingleLine(bundleEnvironment.nodeVersion || nodeVersion || process.version, { homeDir, maxLen: 32 });
      const v8Part = bundleEnvironment.v8Version ? ` (V8 ${redactSingleLine(bundleEnvironment.v8Version, { homeDir, maxLen: 32 })})` : '';
      const wslText = redactSingleLine(bundleEnvironment.wslSummary || 'N/A', { homeDir, maxLen: 80 });
      lines.push(
        `- **OS / Platform:** ${plat} (${cpuArch})${osExtra}${osBuild}`,
        `- **Node.js:** ${nodeVer}${v8Part}`,
        `- **WSL:** ${wslText}`
      );
    }
    return lines;
  }

  const cfg = config && typeof config === 'object' ? config : {};
  const shareEnvId = cfg.shareEnvironmentId !== false;
  const shareSysInfo = cfg.shareSystemInfo !== false;
  const ver = redactSingleLine(appVersion || getAppVersion() || 'unknown', { maxLen: 40 });
  const plat = redactSingleLine(platform || process.platform, { maxLen: 32 });
  const cpuArch = redactSingleLine(arch || process.arch, { maxLen: 32 });
  const nodeVer = redactSingleLine(nodeVersion || process.version, { maxLen: 32 });
  const wslSummary = summarizeWslEnvironment(wslInfo, platform || process.platform, { isWsl, wslDistro, env });
  const resolvedEnvId =
    typeof environmentId === 'string' && isValidEnvironmentId(environmentId)
      ? environmentId.trim().toLowerCase()
      : typeof cfg.environmentId === 'string' && isValidEnvironmentId(cfg.environmentId)
        ? cfg.environmentId.trim().toLowerCase()
        : null;

  const lines = [
    '### Environment',
    `- **hm version:** v${ver.replace(/^v/i, '')}`,
  ];
  if (!shareEnvId) {
    lines.push('- **Environment GUID:** _(opted out)_');
  } else if (resolvedEnvId) {
    lines.push(`- **Environment GUID:** \`${resolvedEnvId}\``);
  }
  if (!shareSysInfo) {
    lines.push(`- **OS / Platform:** ${plat} _(extended system info opted out)_`);
  } else {
    const meta = buildTransparentEnvironmentMetadata({
      appVersion,
      platform,
      arch,
      nodeVersion,
      wslInfo,
      isWsl,
      wslDistro,
      env,
      config: cfg,
      environmentId: resolvedEnvId,
      homeDir,
    });
    const osExtra = meta.osRelease ? ` - ${meta.osFamily} ${meta.osRelease}` : '';
    const osBuild = meta.osVersion ? ` - ${meta.osVersion}` : '';
    lines.push(
      `- **OS / Platform:** ${plat} (${cpuArch})${osExtra}${osBuild}`,
      `- **Node.js:** ${nodeVer}${meta.v8Version ? ` (V8 ${meta.v8Version})` : ''}`,
      `- **WSL:** ${wslSummary}`
    );
  }
  return lines;
}

const VALID_CONTEXT_KINDS = new Set(['general', 'log', 'item', 'doctor', 'notice', 'preview', 'troubleshoot-bug', 'troubleshoot-fix']);

/**
 * Return whether direct `gh issue create` submission should be enabled for a bug report modal/draft.
 * Prevents blank boilerplate submissions from unmodified `general` drafts while unlocking `[G]`
 * for rich contexts (`log`, `item`, `doctor`, `notice`, `preview`) and for `general` drafts once
 * the user adds a description or attaches the full diagnostic bundle.
 */
export function canSubmitBugReportViaGh(bm) {
  if (!bm || typeof bm !== 'object') return false;
  if (bm.bugReportEnabled === false) return false;
  const kind = VALID_CONTEXT_KINDS.has(bm.contextKind) ? bm.contextKind : 'general';
  if (kind !== 'general') return true;
  return Boolean(
    (typeof bm.userDescription === 'string' && bm.userDescription.trim()) ||
      Boolean(bm.includeDiagnostics)
  );
}

function extractSafeItemSummary(item, tabId, homeDir) {
  const it = item && typeof item === 'object' ? item : {};
  // Exclude internal selection keys (`it.key`) which may encode local config or project paths
  const rawId = it.id || it.harness?.id || it.config?.id || it.skill?.id || it.lsp?.id || null;
  const rawName =
    it.name ||
    it.harness?.name ||
    it.title ||
    it.config?.name ||
    it.mcpGroup?.displayName ||
    it.mcp?.name ||
    it.skill?.name ||
    it.lsp?.name ||
    it.distro?.name ||
    'Selected item';
  const rawKind = it.itemKind || it.discoverKind || it.kind || tabId || 'item';
  const rawSource =
    it.source || it.harness?.source || it.via || it.mcp?.source || it.lsp?.source || it.skill?.source || null;
  const rawVersion =
    it.installedVersion ||
    it.version ||
    it.harness?.installedVersion ||
    it.skill?.installedVersion ||
    it.skill?.version ||
    it.lsp?.version ||
    null;
  const rawLatest = it.latestVersion || it.harness?.latestVersion || null;
  const rawArch = it.archLabel || it.arch || it.harness?.archLabel || it.harness?.arch || null;
  const rawHealth =
    it.health ||
    it.harness?.health ||
    it.severity ||
    it.status ||
    it.updateStatus ||
    it.mcpGroup?.status ||
    it.mcp?.status ||
    it.lsp?.status ||
    null;

  const clean = (val, maxLen = 160) => {
    if (val === null || val === undefined || val === '') return null;
    const out = redactSingleLine(val, { homeDir, maxLen });
    return out || null;
  };

  return {
    id: clean(rawId, 120),
    name: clean(rawName, 120) || 'Selected item',
    kind: clean(rawKind, 60) || 'item',
    source: clean(rawSource, 160),
    version: clean(rawVersion, 80),
    latestVersion: clean(rawLatest, 80),
    arch: clean(rawArch, 80),
    health: clean(rawHealth, 80),
    tab: clean(tabId, 40),
  };
}

/**
 * Return whether outbound in-app bug reporting (browser open / gh CLI submit) is enabled.
 */
export function isBugReportEnabled(stateOrConfig) {
  if (!stateOrConfig || typeof stateOrConfig !== 'object') {
    return Boolean(DEFAULT_CONFIG.bugReportEnabled);
  }
  const cfg =
    stateOrConfig.config && typeof stateOrConfig.config === 'object' ? stateOrConfig.config : stateOrConfig;
  if (typeof cfg.bugReportEnabled === 'boolean') {
    return cfg.bugReportEnabled;
  }
  return Boolean(DEFAULT_CONFIG.bugReportEnabled);
}

function findUnclosedMarkdownFence(text) {
  let openFence = null;
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^(`{3,})/);
    if (!m) continue;
    const ticks = m[1];
    if (!openFence) {
      openFence = ticks;
    } else if (ticks.length >= openFence.length && /^`+\s*$/.test(line)) {
      openFence = null;
    }
  }
  return openFence;
}

/**
 * Cap a Markdown body to `maxChars` (default 60,000, safely under GitHub's 65,536-char limit),
 * cleanly closing any open Markdown code fence before appending a truncation notice.
 */
export function capBugReportBody(body, maxChars = MAX_GITHUB_BODY_CHARS) {
  const safeBody = String(body ?? '');
  const limit = Number.isFinite(maxChars) && maxChars >= 200 ? Math.floor(maxChars) : MAX_GITHUB_BODY_CHARS;
  if (safeBody.length <= limit) {
    return { body: safeBody, bodyTruncated: false };
  }

  const formatPrefix = (prefixLen) => {
    let slice = safeBody.slice(0, Math.max(0, prefixLen));
    const lastNl = slice.lastIndexOf('\n');
    if (lastNl > Math.floor(prefixLen * 0.6)) {
      slice = slice.slice(0, lastNl);
    }
    slice = slice.trimEnd();
    const openFence = findUnclosedMarkdownFence(slice);
    const fenceCloser = openFence ? `\n${openFence}` : '';
    return `${slice}${fenceCloser}${BODY_TRUNCATION_NOTE}`;
  };

  let lo = 0;
  let hi = safeBody.length;
  let best = BODY_TRUNCATION_NOTE.trim().slice(0, limit);
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = formatPrefix(mid);
    if (candidate.length <= limit) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { body: best, bodyTruncated: true };
}

function makeGitHubNewIssueUrl(title, body) {
  const u = new URL(GITHUB_ISSUES_NEW_URL);
  u.searchParams.set('title', title);
  u.searchParams.set('body', body);
  return u.toString();
}

/**
 * Build a pre-filled GitHub new-issue URL capped strictly at `maxUrlChars` (default 6000).
 * When the full body exceeds the cap, truncates cleanly at a line/char boundary, closes any
 * open Markdown code fence, and appends a clipboard note ONLY when `opts.clipboardCopied === true`
 * (otherwise instructs the user to copy manually from Harness Manager).
 */
export function buildGitHubIssueUrl(title, body, opts = {}) {
  const maxUrlChars =
    Number.isFinite(opts.maxUrlChars) && opts.maxUrlChars >= 400
      ? Math.floor(opts.maxUrlChars)
      : MAX_GITHUB_ISSUE_URL_CHARS;
  const safeTitle = redactSingleLine(title || 'Bug report', {
    homeDir: opts.homeDir,
    maxLen: MAX_TITLE_CHARS,
  });
  const safeBody = String(body ?? '');
  const truncNote = opts.clipboardCopied === true ? URL_TRUNCATION_NOTE_COPIED : URL_TRUNCATION_NOTE_MANUAL;

  const fullUrl = makeGitHubNewIssueUrl(safeTitle, safeBody);
  if (fullUrl.length <= maxUrlChars) {
    return { githubUrl: fullUrl, urlTruncated: false };
  }

  const formatTruncatedBody = (prefixLen) => {
    let slice = safeBody.slice(0, Math.max(0, prefixLen));
    const lastNl = slice.lastIndexOf('\n');
    if (lastNl > Math.floor(prefixLen * 0.6)) {
      slice = slice.slice(0, lastNl);
    }
    slice = slice.trimEnd();
    const openFence = findUnclosedMarkdownFence(slice);
    const fenceCloser = openFence ? `\n${openFence}` : '';
    return `${slice}${fenceCloser}${truncNote}`;
  };

  let lo = 0;
  let hi = safeBody.length;
  let bestUrl = null;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidateBody = formatTruncatedBody(mid);
    const candidateUrl = makeGitHubNewIssueUrl(safeTitle, candidateBody);
    if (candidateUrl.length <= maxUrlChars) {
      bestUrl = candidateUrl;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (!bestUrl) {
    const minimalUrl = makeGitHubNewIssueUrl(safeTitle.slice(0, 80), truncNote.trim());
    bestUrl = minimalUrl.length <= maxUrlChars ? minimalUrl : makeGitHubNewIssueUrl('Bug report', '');
  }

  return { githubUrl: bestUrl, urlTruncated: true };
}

/**
 * Build a strictly redacted GitHub bug report draft for any CLI/TUI invocation context:
 * - `'general'` (Command Palette / CLI): environment, recent redacted notices, optional full diagnostics
 * - `'log'` (Log Modal): redacted command label, exit code, redacted output lines, environment summary
 * - `'item'` (Item Details Popup / Action Menu): redacted allowlisted item metadata, environment summary
 * - `'doctor'` (Doctor Tab / Finding / `hm doctor --bug-report`): finding & Doctor summary, environment
 * - `'notice'` (Notices History Modal): recent errors/warnings highlighted, environment
 * - `'preview'` (Text / Diff Preview Modal): redacted modal title & excerpt, environment
 */
export function buildBugReportDraft(opts = {}) {
  const contextKind = VALID_CONTEXT_KINDS.has(opts.contextKind) ? opts.contextKind : 'general';
  const state = opts.state && typeof opts.state === 'object' ? opts.state : {};
  const homeDir = typeof opts.homeDir === 'string' ? opts.homeDir : undefined;
  const appVersion = opts.appVersion || state.appVersion || getAppVersion() || 'unknown';
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const nodeVersion = opts.nodeVersion || process.version;
  const config = opts.config || state.config || null;
  const bundleEnv = opts.diagnosticsBundle?.environment;
  const hasExplicitGuidOpt = typeof opts.includeEnvironmentId === 'boolean';
  const includeEnvironmentId = hasExplicitGuidOpt
    ? opts.includeEnvironmentId
    : bundleEnv && typeof bundleEnv === 'object' && typeof bundleEnv.environmentIdOptedOut === 'boolean'
      ? !bundleEnv.environmentIdOptedOut
      : config?.shareEnvironmentId !== false;
  const effectiveConfig =
    config && typeof config === 'object'
      ? { ...config, shareEnvironmentId: includeEnvironmentId }
      : { shareEnvironmentId: includeEnvironmentId };
  const resolvedEnvironmentId =
    typeof opts.environmentId === 'string' && isValidEnvironmentId(opts.environmentId)
      ? opts.environmentId.trim().toLowerCase()
      : typeof config?.environmentId === 'string' && isValidEnvironmentId(config.environmentId)
        ? config.environmentId.trim().toLowerCase()
        : null;
  const adjustBundleForGuid = (bundle) => {
    if (!bundle || typeof bundle !== 'object') return bundle;
    if (!bundle.environment || typeof bundle.environment !== 'object') return bundle;
    if (!includeEnvironmentId) {
      return {
        ...bundle,
        environment: {
          ...bundle.environment,
          environmentId: null,
          environmentIdOptedOut: true,
        },
      };
    }
    // Preserve supplied bundle's own environmentId and opt-out status; never substitute a
    // local client's GUID into a diagnostic bundle collected from another environment.
    return bundle;
  };
  const suppliedBundle = opts.diagnosticsBundle ? adjustBundleForGuid(opts.diagnosticsBundle) : null;
  const maxBodyChars =
    Number.isFinite(opts.maxBodyChars) && opts.maxBodyChars >= 200
      ? Math.floor(opts.maxBodyChars)
      : MAX_GITHUB_BODY_CHARS;

  const diagnosticScope = resolveDiagnosticScope({ ...opts, contextKind });
  const includeDiagnostics = diagnosticScope !== 'off';
  const provided = suppliedBundle || null;
  let diagnosticsBundle = null;
  if (includeDiagnostics && provided && (provided.scope || 'full') === diagnosticScope) {
    diagnosticsBundle = provided;
  } else if (includeDiagnostics) {
    const built = buildDiagnosticBundleFromState({
      state,
      config: effectiveConfig,
      appVersion,
      platform,
      arch,
      nodeVersion,
      wslInfo: state.wslInfo,
      isWsl: opts.isWsl,
      wslDistro: opts.wslDistro,
      env: opts.env,
      homeDir,
      environmentId: opts.environmentId,
      doctorDiagnostics: opts.doctorDiagnostics ?? state.doctorDiagnostics,
      harnesses: opts.harnesses ?? state.harnesses,
      ecosystem: opts.ecosystem ?? state.ecosystem,
      noticeHistory: opts.noticeHistory ?? state.noticeHistory,
      diagnosticScope,
      contextKind,
      item: opts.item,
    });
    // A bundle of another scope is re-built, but it still owns the host description.
    diagnosticsBundle = provided
      ? { ...built, environment: provided.environment || built.environment, config: provided.config || built.config, tui: provided.tui || built.tui }
      : built;
  }
  const envLines = buildEnvironmentLines({
    appVersion,
    platform,
    arch,
    nodeVersion,
    wslInfo: state.wslInfo,
    isWsl: opts.isWsl,
    wslDistro: opts.wslDistro,
    env: opts.env,
    config: effectiveConfig,
    environmentId: includeEnvironmentId ? resolvedEnvironmentId : null,
    homeDir,
    bundleEnvironment: (diagnosticsBundle || provided)?.environment || null,
  });

  const diagnosticsMarkdown = diagnosticsBundle
    ? formatDiagnosticBundleMarkdown(diagnosticsBundle, { homeDir, omitHostIdentity: true })
    : '';

  let title = '';
  let bodyLines = [];
  let outputTrimmed = false;
  let autoDescription = '';
  const cleanUserDescription = redactUserDescription(opts.userDescription, { homeDir });
  const cleanTitleOverride =
    typeof opts.titleOverride === 'string' && opts.titleOverride.trim()
      ? redactSingleLine(opts.titleOverride, { homeDir, maxLen: MAX_TITLE_CHARS })
      : '';
  let finalDescription = '';

  if (contextKind === 'log') {
    const modal = opts.modal && typeof opts.modal === 'object' ? opts.modal : {};
    const cleanTask = redactSingleLine(modal.title || 'Command output', { homeDir, maxLen: 100 }) || 'Command output';
    const cleanCmd = modal.commandLabel
      ? redactSingleLine(modal.commandLabel, { homeDir, maxLen: 160 }).replace(/`/g, "'")
      : '';
    const statusStr = formatLogStatus({
      ok: modal.ok,
      cancelled: modal.cancelled,
      exitCode: modal.exitCode,
      signal: modal.signal || null,
      blockedInstallScripts: modal.blockedInstallScripts || null,
    });
    const rawJoined = Array.isArray(modal.lines)
      ? modal.lines.map((l) => String(l ?? '')).join('\n')
      : typeof modal.lines === 'string'
        ? modal.lines
        : '';
    const redactedLines = rawJoined
      ? redactBugText(rawJoined, { homeDir, truncatedHead: Boolean(modal.truncatedHead) }).split('\n')
      : [];
    while (redactedLines.length > 0 && redactedLines[redactedLines.length - 1] === '') {
      redactedLines.pop();
    }
    const trimmed = redactedLines.length > MAX_LOG_LINES ? redactedLines.slice(-MAX_LOG_LINES) : redactedLines;
    let outputText = trimmed.length > 0 ? trimmed.join('\n') : '(no output captured)';
    const outHeading =
      redactedLines.length > MAX_LOG_LINES
        ? `### Redacted Output (last ${trimmed.length} of ${redactedLines.length} lines)`
        : `### Redacted Output (${trimmed.length} ${trimmed.length === 1 ? 'line' : 'lines'})`;

    const lastLine = pickLastMeaningfulLogLine(trimmed, homeDir);
    autoDescription = buildAutoLogDescription({ cleanTask, cleanCmd, statusStr, lastLine });
    finalDescription = cleanUserDescription || autoDescription;

    title = redactSingleLine(`Bug: ${cleanTask} (${statusStr})`, { homeDir, maxLen: MAX_TITLE_CHARS });
    const headerLines = [
      '### Description',
      finalDescription,
      '',
      '### Command Context',
      `- **Task:** ${cleanTask}`,
      ...(cleanCmd ? [`- **Command:** \`${cleanCmd}\``] : []),
      `- **Status:** ${statusStr}`,
      ...(Number.isInteger(modal.exitCode) ? [`- **Exit Code:** ${modal.exitCode}`] : []),
      '',
      ...envLines,
      '',
      outHeading,
    ];

    // Reserve budget for headers, environment block, and fences so oversized log output is
    // trimmed from the BEGINNING, always preserving the final error/failure tail lines.
    const initialFence = chooseSafeMarkdownFence(outputText);
    const headerLen = headerLines.join('\n').length + initialFence.length * 2 + 12;
    const outputBudget = Math.max(120, maxBodyChars - headerLen);
    if (outputText.length > outputBudget) {
      outputTrimmed = true;
      const omitPrefix = '... (earlier log lines omitted)\n';
      const tailBudget = Math.max(40, outputBudget - omitPrefix.length);
      let tail = outputText.slice(-tailBudget);
      const firstNl = tail.indexOf('\n');
      if (firstNl >= 0 && firstNl < tail.length - 1) {
        tail = tail.slice(firstNl + 1);
      }
      outputText = `${omitPrefix}${tail}`;
    }

    const fence = chooseSafeMarkdownFence(outputText);
    bodyLines = [
      ...headerLines,
      `${fence}text`,
      outputText,
      fence,
    ];
  } else if (contextKind === 'item') {
    const safeItem = extractSafeItemSummary(opts.item, opts.tabId, homeDir);
    autoDescription = buildAutoItemDescription(safeItem);
    finalDescription = cleanUserDescription || autoDescription;
    title = redactSingleLine(`Bug: ${safeItem.name} (${safeItem.kind})`, { homeDir, maxLen: MAX_TITLE_CHARS });
    const itemMetaLines = ['### Selected Item'];
    if (safeItem.id) itemMetaLines.push(`- **ID:** ${safeItem.id}`);
    itemMetaLines.push(`- **Name:** ${safeItem.name}`);
    itemMetaLines.push(`- **Kind:** ${safeItem.kind}`);
    if (safeItem.tab) itemMetaLines.push(`- **Tab:** ${safeItem.tab}`);
    if (safeItem.source) itemMetaLines.push(`- **Source:** ${safeItem.source}`);
    if (safeItem.version) itemMetaLines.push(`- **Version:** ${safeItem.version}`);
    if (safeItem.latestVersion) itemMetaLines.push(`- **Latest Version:** ${safeItem.latestVersion}`);
    if (safeItem.arch) itemMetaLines.push(`- **Architecture:** ${safeItem.arch}`);
    if (safeItem.health) itemMetaLines.push(`- **Health / Status:** ${safeItem.health}`);

    bodyLines = [
      '### Description',
      finalDescription,
      '',
      ...itemMetaLines,
      '',
      ...envLines,
    ];
  } else if (contextKind === 'doctor' && Array.isArray(opts.doctorFixFailures) && opts.doctorFixFailures.length > 0) {
    ({ title, autoDescription, finalDescription, bodyLines } = buildDoctorFixFailureBugSection(opts, {
      envLines,
      homeDir,
      cleanUserDescription,
    }));
  } else if (contextKind === 'doctor') {
    const docDiag = opts.doctorDiagnostics || state.doctorDiagnostics || null;
    const item = opts.item && typeof opts.item === 'object' ? opts.item : null;
    const findingTitle = item
      ? redactSingleLine(item.title || item.name || item.kind || 'Doctor finding', { homeDir, maxLen: 120 })
      : '';
    const findingKind = item ? redactSingleLine(item.kind || 'finding', { homeDir, maxLen: 48 }) : '';
    const findingSev = item ? redactSingleLine(item.severity || 'info', { homeDir, maxLen: 20 }) : '';
    const findingDetail = item
      ? redactSingleLine(item.detail || item.subtitle || '', { homeDir, maxLen: 240 })
      : '';
    const s = docDiag?.summary || { total: 0, errors: 0, warnings: 0, info: 0 };

    if (item && findingTitle) {
      autoDescription = `Doctor finding \`${escapeInlineCodeSpan(findingKind || 'finding')}\` (${findingSev || 'info'}): \`${escapeInlineCodeSpan(findingTitle)}\`${findingDetail ? ` — ${escapeInlineCodeSpan(findingDetail)}` : ''}.`;
      title = redactSingleLine(`Bug (Doctor): ${findingTitle}`, { homeDir, maxLen: MAX_TITLE_CHARS });
    } else {
      autoDescription = `Doctor diagnostics report (${s.errors || 0} errors, ${s.warnings || 0} warnings, ${s.total || 0} total findings).`;
      title = redactSingleLine(
        `Bug (Doctor): ${s.errors || 0} error(s), ${s.warnings || 0} warning(s)`,
        { homeDir, maxLen: MAX_TITLE_CHARS }
      );
    }
    finalDescription = cleanUserDescription || autoDescription;

    const doctorLines = ['### Doctor Context'];
    if (item && findingTitle) {
      doctorLines.push(`- **Finding:** ${findingTitle}`);
      if (findingKind) doctorLines.push(`- **Kind:** ${findingKind}`);
      if (findingSev) doctorLines.push(`- **Severity:** ${findingSev}`);
      if (item.fixTier) doctorLines.push(`- **Fix Tier:** ${redactSingleLine(item.fixTier, { homeDir, maxLen: 32 })}`);
      if (findingDetail) doctorLines.push(`- **Detail:** ${findingDetail}`);
    }
    // Host-wide counts are unrelated to a single-finding report unless full scope was chosen.
    if (!(item && findingTitle) || diagnosticScope === 'full') {
      doctorLines.push(
        `- **Summary:** ${s.total || 0} total (${s.errors || 0} errors, ${s.warnings || 0} warnings, ${s.info || 0} info)`
      );
    }

    bodyLines = [
      '### Description',
      finalDescription,
      '',
      ...doctorLines,
      '',
      ...envLines,
    ];
  } else if (contextKind === 'notice') {
    ({ title, autoDescription, finalDescription, bodyLines } = buildNoticeBugReportSection(opts, {
      state,
      appVersion,
      envLines,
      homeDir,
      cleanUserDescription,
      redactSingleLine,
      escapeInlineCodeSpan,
      maxTitleChars: MAX_TITLE_CHARS,
      maxNotices: MAX_NOTICES,
    }));
  } else if (contextKind === 'preview') {
    const preview = opts.preview && typeof opts.preview === 'object' ? opts.preview : {};
    const previewTitle =
      redactSingleLine(preview.title || 'Preview output', { homeDir, maxLen: 120 }) || 'Preview output';
    const previewKind = redactSingleLine(preview.kind || 'text', { homeDir, maxLen: 32 }) || 'text';
    const rawPreviewText = Array.isArray(preview.lines)
      ? preview.lines.map((l) => String(l ?? '')).join('\n')
      : typeof preview.text === 'string'
        ? preview.text
        : '';
    const redactedPreviewLines = rawPreviewText
      ? redactBugText(rawPreviewText, { homeDir }).split('\n').slice(0, 60)
      : [];
    autoDescription = `Issue while viewing \`${escapeInlineCodeSpan(previewTitle)}\` (${previewKind} preview).`;
    finalDescription = cleanUserDescription || autoDescription;
    title = redactSingleLine(`Bug: ${previewTitle}`, { homeDir, maxLen: MAX_TITLE_CHARS });
    const excerptText = redactedPreviewLines.join('\n').trim();
    const fence = chooseSafeMarkdownFence(excerptText || '(empty)');
    bodyLines = [
      '### Description',
      finalDescription,
      '',
      '### Preview Context',
      `- **Modal:** ${previewKind}`,
      `- **Title:** ${previewTitle}`,
      '',
      ...envLines,
      ...(excerptText ? ['', '### Redacted Preview Excerpt', `${fence}text`, excerptText, fence] : []),
    ];
  } else if (contextKind === 'troubleshoot-bug' || contextKind === 'troubleshoot-fix') {
    const ev = opts.troubleshootEvent && typeof opts.troubleshootEvent === 'object' ? opts.troubleshootEvent : {};
    const built = contextKind === 'troubleshoot-fix'
      ? formatFieldFixPreview(ev, { homeDir })
      : formatTroubleshootBugDraftPreview(ev, { homeDir });
    title = redactSingleLine(built.title, { homeDir, maxLen: MAX_TITLE_CHARS });
    autoDescription = redactSingleLine(ev.summary || built.title, { homeDir, maxLen: 240 });
    finalDescription = cleanUserDescription || autoDescription;
    bodyLines = [...(cleanUserDescription ? ['### User Notes', cleanUserDescription, ''] : []), ...built.sections, '', ...envLines];
  } else {
    const verClean = redactSingleLine(appVersion, { homeDir, maxLen: 40 }).replace(/^v/i, '');
    title = redactSingleLine(`Bug report (hm v${verClean})`, { homeDir, maxLen: MAX_TITLE_CHARS });
    const history = Array.isArray(state.noticeHistory) ? state.noticeHistory.slice(0, MAX_NOTICES) : [];
    autoDescription = buildAutoGeneralDescription(verClean, history, homeDir);
    finalDescription = cleanUserDescription || autoDescription;
    const noticeLines =
      history.length > 0
        ? history.map((entry) => {
            const lvl = redactSingleLine(entry?.level || 'info', { homeDir, maxLen: 16 });
            const txt = redactSingleLine(entry?.text || '', { homeDir, maxLen: 240 }) || '(empty)';
            return `- [${lvl}] ${txt}`;
          })
        : ['- (none recorded)'];

    bodyLines = [
      '### Description',
      finalDescription,
      '',
      '### Steps to Reproduce',
      '1. ',
      '',
      ...envLines,
      '',
      '### Recent Notices / Errors',
      ...noticeLines,
    ];
  }

  if (cleanTitleOverride) {
    title = cleanTitleOverride;
  }

  const reproBundleSection = opts.reproBundle ? formatReproBundleMarkdownSection(opts.reproBundle) : '';
  if (reproBundleSection) bodyLines.push('', reproBundleSection);
  if (diagnosticsMarkdown) {
    bodyLines.push('', diagnosticsMarkdown);
  }

  let rawBody = bodyLines.join('\n');
  if (!includeEnvironmentId) {
    const knownGuids = new Set(
      [
        resolvedEnvironmentId,
        opts.environmentId,
        opts.config?.environmentId,
        state?.config?.environmentId,
        state?.remoteControl?.environmentId,
        opts.diagnosticsBundle?.environment?.environmentId,
      ]
        .filter((v) => typeof v === 'string' && v.trim().length >= 8)
        .map((v) => v.trim())
    );
    const scrubGuidText = (text) => {
      if (typeof text !== 'string' || !text || knownGuids.size === 0) return text;
      let out = text;
      for (const guid of knownGuids) {
        const escapedFull = guid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp(escapedFull, 'gi'), '[redacted-environment-id]');
        const prefix8 = guid.slice(0, 8);
        if (/^[0-9a-f]{8}$/i.test(prefix8)) {
          const escapedPrefix = prefix8.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          out = out.replace(
            new RegExp(`(\\benv=)${escapedPrefix}\\b`, 'gi'),
            '$1[redacted]'
          );
          out = out.replace(
            new RegExp(`(Environment GUID:?\\s*)${escapedPrefix}(?:\\.\\.\\.|…)?`, 'gi'),
            '$1[redacted-environment-id]'
          );
        }
      }
      return out;
    };
    title = scrubGuidText(title);
    rawBody = scrubGuidText(rawBody);
    finalDescription = scrubGuidText(finalDescription);
    autoDescription = scrubGuidText(autoDescription);
  }
  const { body, bodyTruncated } = capBugReportBody(rawBody, opts.maxBodyChars);
  // Before any clipboard copy has occurred, never claim the body is already on the clipboard.
  const { githubUrl, urlTruncated } = buildGitHubIssueUrl(title, body, {
    maxUrlChars: opts.maxUrlChars,
    homeDir,
    clipboardCopied: false,
  });

  return {
    title,
    body,
    bodyTruncated: bodyTruncated || outputTrimmed,
    githubUrl,
    urlTruncated,
    contextKind,
    includeDiagnostics,
    includeEnvironmentId,
    diagnosticScope,
    reproBundle: opts.reproBundle || null,
    description: finalDescription,
    autoDescription,
    userDescription: cleanUserDescription,
  };
}

/**
 * Rebuild a bug report draft toggling the Environment GUID on/off for this preview.
 */
export function rebuildBugReportDraftWithEnvironmentId(draft, includeEnvironmentId, diagnosticsBundle = null, opts = {}) {
  const src = draft && typeof draft === 'object' ? draft : {};
  const nextIncludeGuid = Boolean(includeEnvironmentId);
  const nextIncludeDiag = Boolean(src.includeDiagnostics);
  if (src._draftOpts && typeof src._draftOpts === 'object') {
    const baseOpts = { ...src._draftOpts };
    if (!diagnosticsBundle) delete baseOpts.diagnosticsBundle;
    return buildBugReportDraft({
      ...baseOpts,
      ...opts,
      userDescription: src.userDescription || '',
      includeDiagnostics: nextIncludeDiag,
      diagnosticScope: src.diagnosticScope,
      includeEnvironmentId: nextIncludeGuid,
      ...(diagnosticsBundle ? { diagnosticsBundle } : {}),
    });
  }
  return buildBugReportDraft({
    contextKind: src.contextKind || 'general',
    userDescription: src.userDescription || '',
    includeDiagnostics: nextIncludeDiag,
    diagnosticScope: src.diagnosticScope,
    includeEnvironmentId: nextIncludeGuid,
    ...(diagnosticsBundle ? { diagnosticsBundle } : {}),
    ...opts,
  });
}

/**
 * Rebuild a bug report draft with a new diagnostic scope (`'focused' | 'full' | 'off'`).
 * A boolean is also accepted: `true` selects the context's default scope.
 */
export function rebuildBugReportDraftWithDiagnostics(draft, scope, diagnosticsBundle = null, opts = {}) {
  const src = draft && typeof draft === 'object' ? draft : {};
  const base = src._draftOpts && typeof src._draftOpts === 'object' ? src._draftOpts : { contextKind: src.contextKind || 'general' };
  const keepGuid = typeof src.includeEnvironmentId === 'boolean' ? src.includeEnvironmentId : undefined;
  return buildBugReportDraft({
    ...base,
    ...opts,
    userDescription: src.userDescription || '',
    includeDiagnostics: Boolean(scope),
    diagnosticScope: typeof scope === 'string' ? scope : undefined,
    ...(typeof keepGuid === 'boolean' ? { includeEnvironmentId: keepGuid } : {}),
    ...(diagnosticsBundle ? { diagnosticsBundle } : {}),
  });
}

/**
 * Rebuild a bug report draft with an updated (redacted) user description, live-recalculating
 * `body`, `bodyTruncated`, `githubUrl`, and `urlTruncated`.
 * Falls back to the draft's auto-generated description when `userDescription` is empty/whitespace.
 */
export function rebuildBugReportDraftWithDescription(draft, userDescription, opts = {}) {
  const src = draft && typeof draft === 'object' ? draft : {};
  const keepGuid = typeof src.includeEnvironmentId === 'boolean' ? src.includeEnvironmentId : undefined;
  if (src._draftOpts && typeof src._draftOpts === 'object') {
    return buildBugReportDraft({
      ...src._draftOpts,
      ...opts,
      includeDiagnostics:
        typeof opts.includeDiagnostics === 'boolean' ? opts.includeDiagnostics : Boolean(src.includeDiagnostics),
      ...(typeof keepGuid === 'boolean' ? { includeEnvironmentId: keepGuid } : {}),
      diagnosticScope: typeof opts.includeDiagnostics === 'boolean' ? opts.diagnosticScope : src.diagnosticScope,
      userDescription,
    });
  }
  const homeDir = typeof opts.homeDir === 'string' ? opts.homeDir : undefined;
  const cleanUser = redactUserDescription(userDescription, { homeDir });
  const autoDesc =
    typeof src.autoDescription === 'string' && src.autoDescription.trim()
      ? src.autoDescription.trim()
      : 'Bug report.';
  const nextDesc = cleanUser || autoDesc;
  const existingBody = String(src.body || '');
  const prevDesc = typeof src.description === 'string' ? src.description : '';
  const heading = '### Description\n';
  let updatedRawBody;
  if (existingBody.startsWith(heading)) {
    const rest = existingBody.slice(heading.length);
    if (prevDesc && rest.startsWith(prevDesc)) {
      const afterPrev = rest.slice(prevDesc.length);
      if (afterPrev === '' || afterPrev.startsWith('\n\n### ')) {
        updatedRawBody = `${heading}${nextDesc}${afterPrev}`;
      }
    }
    if (updatedRawBody === undefined) {
      const nextSectionIdx = rest.indexOf('\n\n### ');
      updatedRawBody =
        nextSectionIdx >= 0
          ? `${heading}${nextDesc}${rest.slice(nextSectionIdx)}`
          : `${heading}${nextDesc}`;
    }
  } else if (existingBody) {
    updatedRawBody = `${heading}${nextDesc}\n\n${existingBody}`;
  } else {
    updatedRawBody = `${heading}${nextDesc}`;
  }
  const { body, bodyTruncated } = capBugReportBody(updatedRawBody, opts.maxBodyChars);
  const title = typeof src.title === 'string' && src.title ? src.title : 'Bug report';
  const { githubUrl, urlTruncated } = buildGitHubIssueUrl(title, body, {
    maxUrlChars: opts.maxUrlChars,
    homeDir,
    clipboardCopied: false,
  });
  return {
    title,
    body,
    bodyTruncated: bodyTruncated || Boolean(src.bodyTruncated),
    githubUrl,
    urlTruncated,
    contextKind: VALID_CONTEXT_KINDS.has(src.contextKind) ? src.contextKind : 'general',
    includeDiagnostics: Boolean(src.includeDiagnostics),
    diagnosticScope: resolveDiagnosticScope(src),
    description: nextDesc,
    autoDescription: autoDesc,
    userDescription: cleanUser,
  };
}

/**
 * Append pasted text into an active Bug Report inline description editor buffer.
 * Preserves line breaks in `editBuffer` so multiline secret blocks split across stdin chunks
 * (e.g. YAML `credentials:` followed by indented values in the next chunk) keep their structure
 * until full-buffer redaction runs at commit time (`redactUserDescription`).
 */
export function handleBugReportDescriptionPaste(bm, pastedText) {
  if (!bm || !bm.editingDescription) return false;
  const raw = String(pastedText ?? '');
  if (!raw) return false;
  const cleaned = raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t+/g, ' ')
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');
  if (!cleaned) return false;
  const current = String(bm.editBuffer || '');
  const remaining = Math.max(0, MAX_BUG_DESCRIPTION_CHARS - current.length);
  if (remaining <= 0) return false;
  const addition = truncateBugDescriptionSafe(cleaned, remaining);
  if (!addition) return false;
  bm.editBuffer = current + addition;
  return true;
}

/**
 * Safely resolve the GitHub CLI (`gh`) executable outside the current working directory.
 */
export function resolveSafeGhExecutable(opts = {}) {
  return resolveSafeExternalCommand('gh', opts);
}

function isRegularExecutableFile(filePath, fsOps) {
  try {
    if (!fsOps.statSync(filePath).isFile()) return false;
    if (typeof fsOps.accessSync === 'function') {
      fsOps.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function resolveWindowsRundll32Exe(opts = {}) {
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const hasFile = (p) => {
    try {
      return fsOps.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const authRoot = resolveAuthoritativeWindowsSystemRoot(opts);
  if (authRoot) {
    const candidate = `${authRoot}\\System32\\rundll32.exe`;
    return hasFile(candidate) ? candidate : null;
  }
  const rawSystemRoot = String(env.SystemRoot || env.SYSTEMROOT || '').trim();
  const rawWinDir = String(env.windir || env.WINDIR || '').trim();
  if (rawSystemRoot || rawWinDir) {
    const matched = [rawSystemRoot, rawWinDir]
      .filter(Boolean)
      .every((rawRoot) => WIN_SYSTEM_ROOT_RE.test(rawRoot.replace(/[\\/]+$/, '')));
    if (!matched) return null;
  }
  const fallback = 'C:\\Windows\\System32\\rundll32.exe';
  return hasFile(fallback) ? fallback : null;
}

/**
 * Resolve a checkout-safe browser opener outside the current working directory / git repo.
 * Never spawns bare `xdg-open`, `wslview`, or `open` from untrusted or CWD-shadowed PATH entries.
 */
export function resolveSafeBrowserLauncher(url, opts = {}) {
  const safeUrl = parseValidatedGitHubUrl(url);
  if (!safeUrl) return null;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const fsOps = opts.fs || fs;
  const isWsl =
    typeof opts.isWsl === 'boolean'
      ? opts.isWsl
      : platform === 'linux' && (IS_WSL || Boolean(opts.env?.WSL_DISTRO_NAME || opts.env?.WSL_INTEROP));

  if (platform === 'win32') {
    const rundll = resolveWindowsRundll32Exe(opts);
    if (rundll) {
      return { cmd: rundll, args: ['url.dll,FileProtocolHandler', safeUrl], windowsHide: true };
    }
    const explorer = resolveWindowsExplorerExe(opts);
    if (explorer) {
      return { cmd: explorer, args: [safeUrl], windowsHide: false };
    }
    return null;
  }

  if (platform === 'darwin') {
    if (isRegularExecutableFile('/usr/bin/open', fsOps)) {
      return { cmd: '/usr/bin/open', args: [safeUrl], windowsHide: true };
    }
    const resolvedOpen = resolveSafeExternalCommand('open', opts);
    return resolvedOpen ? { cmd: resolvedOpen, args: [safeUrl], windowsHide: true } : null;
  }

  if (isWsl) {
    const wslview = resolveSafeExternalCommand('wslview', opts);
    if (wslview) return { cmd: wslview, args: [safeUrl], windowsHide: true };
    const wslExplorer = resolveSafeExternalCommand('explorer.exe', opts);
    if (wslExplorer) return { cmd: wslExplorer, args: [safeUrl], windowsHide: false };
  }

  const xdgOpen = resolveSafeExternalCommand('xdg-open', opts);
  return xdgOpen ? { cmd: xdgOpen, args: [safeUrl], windowsHide: true } : null;
}

/**
 * Spawn the resolved checkout-safe browser launcher with `shell: false` and observe
 * immediate spawn errors or fast non-zero exits (e.g. headless Linux / missing display).
 */
export function launchBrowserUrlAsync(url, opts = {}) {
  const safeUrl = parseValidatedGitHubUrl(url);
  if (!safeUrl) {
    return Promise.resolve({ ok: false, error: 'Invalid GitHub issue URL' });
  }
  const spec = opts.launcher || resolveSafeBrowserLauncher(safeUrl, opts);
  if (!spec?.cmd) {
    return Promise.resolve({ ok: false, error: 'No safe system browser launcher available' });
  }
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, aborted: true, error: 'Cancelled' });
  }
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const graceMs =
    Number.isFinite(opts.launchGraceMs) && opts.launchGraceMs >= 0
      ? Math.floor(opts.launchGraceMs)
      : DEFAULT_BROWSER_LAUNCH_GRACE_MS;

  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(spec.cmd, spec.args, {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: Boolean(spec.windowsHide),
        env: buildSafeHandoffEnv(opts.env || process.env, opts),
      });
    } catch (err) {
      resolve({ ok: false, error: err?.message || 'Browser launch failed' });
      return;
    }

    if (!child) {
      resolve({ ok: false, error: 'Browser launch failed' });
      return;
    }

    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch { /* best-effort listener cleanup */ }
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onAbort = () => {
      try {
        child.kill?.();
      } catch { /* child already exited */ }
      finish({ ok: false, aborted: true, error: 'Cancelled' });
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener?.('abort', onAbort, { once: true });
    }

    child.on?.('error', (err) => {
      finish({ ok: false, error: err?.message || 'Browser launch failed' });
    });

    const onExit = (code, closeSignal) => {
      if (signal?.aborted) {
        finish({ ok: false, aborted: true, error: 'Cancelled' });
        return;
      }
      if (code === 0 && !closeSignal) {
        finish({ ok: true });
      } else {
        const detail = closeSignal ? `signal ${closeSignal}` : `exit code ${code}`;
        finish({ ok: false, error: `Browser launcher failed (${detail})` });
      }
    };

    child.on?.('exit', onExit);
    child.on?.('close', onExit);

    timer = setTimeout(() => {
      try {
        child.unref?.();
      } catch { /* child already exited or unref unsupported */ }
      finish({ ok: true });
    }, graceMs);
  });
}

/**
 * Run one command (in practice `gh`) with `shell: false`, a scrubbed environment, a timeout, and optional stdin.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ spawn?: Function, env?: Record<string, string | undefined>, signal?: AbortSignal | null, timeoutMs?: number, input?: string, useGithubToken?: boolean }} [opts]
 * @returns {Promise<{ ok: boolean, code: number | null, stdout: string, stderr: string, aborted?: boolean, timedOut?: boolean, error: Error | null }>}
 * @feature subprocess
 * @boundary Spawns the resolved gh executable with shell: false, a scrubbed handoff environment (GitHub tokens dropped unless allowed), a timeout, and an abort signal.
 */
export function runCommandAsync(cmd, args, opts = {}) {
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : GH_CHECK_TIMEOUT_MS;
  const signal = opts.signal || null;
  const stdinText = typeof opts.input === 'string' ? opts.input : null;

  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, code: null, stdout: '', stderr: '', aborted: true, error: null });
      return;
    }

    let child;
    try {
      const baseEnv = opts.env || process.env;
      const childEnv = buildSafeHandoffEnv(baseEnv);
      if (!isGithubAuthEnabled({ env: baseEnv, useGithubToken: opts.useGithubToken })) {
        for (const k of Object.keys(childEnv)) {
          const upper = k.toUpperCase();
          if (upper === 'GH_TOKEN' || upper === 'GITHUB_TOKEN') {
            delete childEnv[k];
          }
        }
      }
      child = spawnFn(cmd, args, {
        shell: false,
        windowsHide: true,
        env: childEnv,
        stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, code: null, stdout: '', stderr: '', aborted: false, error: err });
      return;
    }

    if (!child) {
      resolve({ ok: false, code: null, stdout: '', stderr: '', aborted: false, error: new Error('spawn failed') });
      return;
    }

    let settled = false;
    let timedOut = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    const MAX_CAPTURE = 32 * 1024;

    const killChild = () => {
      try {
        child.stdin?.destroy?.();
      } catch { /* best-effort stdin teardown */ }
      try {
        child.kill?.('SIGKILL');
      } catch {
        try {
          child.kill?.();
        } catch { /* child already exited */ }
      }
    };

    let timer = null;
    const onAbort = () => {
      killChild();
      finish({ ok: false, code: null, stdout: stdoutBuf, stderr: stderrBuf, aborted: true, error: null });
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch { /* best-effort listener cleanup */ }
      }
      resolve(result);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener?.('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      timedOut = true;
      killChild();
      finish({
        ok: false,
        code: null,
        stdout: stdoutBuf,
        stderr: stderrBuf || 'Timed out',
        aborted: false,
        timedOut: true,
        error: null,
      });
    }, timeoutMs);

    child.stdout?.on?.('data', (chunk) => {
      if (stdoutBuf.length < MAX_CAPTURE) {
        stdoutBuf += String(chunk).slice(0, MAX_CAPTURE - stdoutBuf.length);
      }
    });
    child.stderr?.on?.('data', (chunk) => {
      if (stderrBuf.length < MAX_CAPTURE) {
        stderrBuf += String(chunk).slice(0, MAX_CAPTURE - stderrBuf.length);
      }
    });
    child.on?.('error', (err) => {
      finish({ ok: false, code: null, stdout: stdoutBuf, stderr: stderrBuf, aborted: false, error: err });
    });
    child.on?.('close', (code) => {
      finish({
        ok: !timedOut && !signal?.aborted && code === 0,
        code,
        stdout: stdoutBuf,
        stderr: stderrBuf,
        aborted: Boolean(signal?.aborted),
        timedOut,
        error: null,
      });
    });

    if (stdinText !== null && child.stdin) {
      child.stdin.on?.('error', () => {});
      try {
        child.stdin.end?.(stdinText);
      } catch { /* child closed stdin early; exit handler reports failure */ }
    }
  });
}

/**
 * Check whether the GitHub CLI (`gh`) is safely available and authenticated against `github.com`.
 */
export async function checkGhCliAvailabilityAsync(opts = {}) {
  if (isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) {
    return {
      available: false,
      authenticated: false,
      offline: true,
      ghCmd: null,
      reason: 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); GitHub CLI auth probe skipped',
    };
  }
  const ghCmd = typeof opts.ghCmd === 'string' && opts.ghCmd.trim() ? opts.ghCmd.trim() : resolveSafeGhExecutable(opts);
  if (!ghCmd) {
    return {
      available: false,
      authenticated: false,
      ghCmd: null,
      reason: 'gh CLI not found on PATH',
    };
  }
  const runOpts = {
    spawn: opts.spawn,
    env: opts.env,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs || GH_CHECK_TIMEOUT_MS,
  };
  let res = await runCommandAsync(ghCmd, ['auth', 'status', '--hostname', GITHUB_HOST, '--active'], runOpts);
  if (
    !res.ok &&
    !res.aborted &&
    !res.timedOut &&
    !res.error &&
    /unknown flag[^\n]*--active|flag provided but not defined[^\n]*-active/i.test(`${res.stderr}\n${res.stdout}`)
  ) {
    res = await runCommandAsync(ghCmd, ['auth', 'status', '--hostname', GITHUB_HOST], runOpts);
  }
  if (res.aborted) {
    return { available: true, authenticated: false, ghCmd, aborted: true, reason: 'cancelled' };
  }
  if (res.timedOut) {
    return {
      available: false,
      authenticated: false,
      timedOut: true,
      ghCmd,
      reason: 'timeout',
      message: 'GitHub CLI auth check timed out — press [g] to retry or [o] for browser.',
    };
  }
  if (res.ok) {
    return { available: true, authenticated: true, ghCmd, reason: null };
  }
  const reason = res.error
    ? redactSingleLine(res.error.message || 'gh unavailable', { maxLen: 120 })
    : 'gh CLI is not authenticated for github.com (run `gh auth login`)';
  return {
    available: !res.error,
    authenticated: false,
    ghCmd: res.error ? null : ghCmd,
    reason,
  };
}

function parseValidatedGitHubUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  for (const token of raw.trim().split(/\s+/)) {
    try {
      const u = new URL(token);
      if (u.protocol === 'https:' && u.hostname === GITHUB_HOST) {
        return u.toString();
      }
    } catch { /* token is not a valid URL; try next */ }
  }
  return null;
}

/**
 * Submit a redacted bug report draft using `gh issue create` pinned to `github.com`
 * with `shell: false` and `--body-file -` piped over stdin (never shell interpolation).
 *
 * @feature subprocess
 * @feature network
 * @boundary Submits a secret-redacted bug report to GitHub via gh issue create with shell: false and body piped over stdin.
 */
export async function submitBugReportViaGh(draft, opts = {}) {
  if (opts.bugReportEnabled === false) {
    return {
      ok: false,
      disabled: true,
      error: 'In-app bug reporting is disabled in Preferences',
      fallbackSuggested: false,
    };
  }
  if (isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) {
    return {
      ok: false,
      offline: true,
      error: 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); GitHub issue submission is disabled',
      fallbackSuggested: false,
    };
  }
  const ghCmd = typeof opts.ghCmd === 'string' && opts.ghCmd.trim() ? opts.ghCmd.trim() : resolveSafeGhExecutable(opts);
  if (!ghCmd) {
    return {
      ok: false,
      error: 'gh CLI is not available',
      fallbackSuggested: true,
    };
  }

  const safeTitle = redactSingleLine(draft?.title || 'Bug report', { maxLen: MAX_TITLE_CHARS }) || 'Bug report';
  const { body: safeBody } = capBugReportBody(String(draft?.body || ''), opts.maxBodyChars);
  const args = [
    'issue',
    'create',
    '--repo',
    GITHUB_REPO_QUALIFIED,
    '--title',
    safeTitle,
    '--body-file',
    '-',
  ];

  const res = await runCommandAsync(ghCmd, args, {
    spawn: opts.spawn,
    env: opts.env,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs || GH_SUBMIT_TIMEOUT_MS,
    input: safeBody,
  });

  if (res.aborted) {
    return {
      ok: false,
      aborted: true,
      error: 'Cancelled',
      fallbackSuggested: false,
    };
  }

  if (res.timedOut) {
    return {
      ok: false,
      timedOut: true,
      error: 'Submission timed out — check existing GitHub issues before retrying to avoid duplicates',
      fallbackSuggested: false,
    };
  }

  if (res.ok) {
    const issueUrl = parseValidatedGitHubUrl(res.stdout) || `https://${GITHUB_HOST}/${GITHUB_REPO}/issues`;
    return { ok: true, issueUrl };
  }

  const errDetail = redactSingleLine(res.error?.message || res.stderr || res.stdout || 'gh issue create failed', {
    maxLen: 160,
  });
  return {
    ok: false,
    error: errDetail || 'gh issue create failed',
    fallbackSuggested: true,
  };
}

/**
 * Open a pre-filled GitHub issue URL in the user's default browser using a checkout-safe launcher.
 * When the URL is truncated, attempts clipboard copy FIRST and reflects the real copy outcome
 * in the URL's truncation note (never instructing the user to paste if copy failed).
 * Falls back to copying the full body when browser opening fails (e.g. headless/SSH).
 *
 * @feature subprocess
 * @boundary Opens a validated pre-filled GitHub issue URL in the system browser using a checkout-safe launcher.
 */
export async function openBugReportInBrowser(draft, opts = {}) {
  if (opts.bugReportEnabled === false) {
    return {
      ok: false,
      disabled: true,
      copiedFullBody: false,
      copiedFallback: false,
      error: 'In-app bug reporting is disabled in Preferences',
    };
  }
  if (isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) {
    return {
      ok: false,
      offline: true,
      copiedFullBody: false,
      copiedFallback: false,
      error: 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); browser submission is disabled',
    };
  }

  const signal = opts.signal || null;
  if (signal?.aborted) {
    return { ok: false, aborted: true, copiedFullBody: false, copiedFallback: false, error: 'Cancelled' };
  }

  const copyFn = typeof opts.copyToClipboardAsync === 'function' ? opts.copyToClipboardAsync : copyToClipboardAsync;

  let copiedFullBody = false;
  if (draft?.urlTruncated && draft?.body) {
    try {
      copiedFullBody = Boolean(await copyFn(draft.body, { signal }));
    } catch {
      copiedFullBody = false;
    }
  }

  if (signal?.aborted || (typeof opts.shouldLaunch === 'function' && !opts.shouldLaunch())) {
    return {
      ok: false,
      aborted: true,
      urlTruncated: Boolean(draft?.urlTruncated),
      copiedFullBody,
      copiedFallback: false,
      error: 'Cancelled',
    };
  }

  // Rebuild truncated URL using the actual clipboard copy outcome so we never tell the user
  // to paste stale private clipboard contents when copy failed.
  let targetUrl = draft?.githubUrl;
  if (draft?.urlTruncated && typeof draft?.title === 'string' && typeof draft?.body === 'string') {
    targetUrl = buildGitHubIssueUrl(draft.title, draft.body, {
      maxUrlChars: opts.maxUrlChars,
      clipboardCopied: copiedFullBody,
    }).githubUrl;
  }

  const safeUrl = parseValidatedGitHubUrl(targetUrl);
  if (!safeUrl) {
    return {
      ok: false,
      copiedFullBody,
      copiedFallback: false,
      error: 'Invalid GitHub issue URL',
    };
  }

  let opened = false;
  let openError = 'Unable to open browser';
  if (typeof opts.openExternalTarget === 'function') {
    try {
      opened = Boolean(await opts.openExternalTarget(safeUrl));
    } catch (err) {
      opened = false;
      openError = err?.message || openError;
    }
  } else {
    const launchRes = await launchBrowserUrlAsync(safeUrl, {
      platform: opts.platform,
      isWsl: opts.isWsl,
      fs: opts.fs,
      env: opts.env,
      processCwd: opts.processCwd,
      cwd: opts.cwd,
      spawn: opts.spawn,
      signal,
      launcher: opts.launcher,
      launchGraceMs: opts.launchGraceMs,
    });
    if (launchRes.aborted) {
      return {
        ok: false,
        aborted: true,
        urlTruncated: Boolean(draft?.urlTruncated),
        copiedFullBody,
        copiedFallback: false,
        error: 'Cancelled',
      };
    }
    opened = Boolean(launchRes.ok);
    if (!opened && launchRes.error) {
      openError = launchRes.error;
    }
  }

  if (opened) {
    return {
      ok: true,
      githubUrl: safeUrl,
      urlTruncated: Boolean(draft?.urlTruncated),
      copiedFullBody,
      copiedFallback: false,
    };
  }

  if (signal?.aborted) {
    return {
      ok: false,
      aborted: true,
      urlTruncated: Boolean(draft?.urlTruncated),
      copiedFullBody,
      copiedFallback: false,
      error: 'Cancelled',
    };
  }

  let copiedFallback = copiedFullBody;
  if (!copiedFallback && draft?.body) {
    try {
      copiedFallback = Boolean(await copyFn(draft.body, { signal }));
    } catch {
      copiedFallback = false;
    }
  }

  return {
    ok: false,
    githubUrl: safeUrl,
    urlTruncated: Boolean(draft?.urlTruncated),
    copiedFullBody,
    copiedFallback,
    error: openError,
  };
}
