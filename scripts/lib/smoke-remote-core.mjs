// Core helpers for the Remote-Control Feature Smoke Suite (#276).
// Zero runtime npm dependencies (Node >= 20, ESM).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { stripAnsi, visibleLength } from '../../src/ansi.js';
import { redactSensitiveOutput } from '../../src/redaction.js';

const WIN_USER_SKIP = new Set([
  '<user>',
  'public',
  'default',
  'default user',
  'all users',
  'user',
]);

const MAC_USER_SKIP = new Set(['<user>', 'shared', 'user']);
const LINUX_USER_SKIP = new Set(['<user>', 'user']);

const QUOTED_WIN_USERS_PATH_RE =
  /(['"`])([A-Za-z]:)(\\\\|\\|\/)Users\3(<user>|(?:Default User|All Users)|[^\\/\r\n"'`<>|,;:)\]}]+)\1/gi;
const QUOTED_WSL_MNT_USERS_PATH_RE =
  /(['"`])(\/mnt\/[a-z]\/Users\/)(<user>|(?:Default User|All Users)|[^\\/\r\n"'`<>|,;:)\]}]+)\1/gi;
// Profile-name character classes. NAME excludes quotes; NAME_Q keeps apostrophes (`O'Brien`).
const NAME = String.raw`[^\s\\/"'\`<>|,;:)\]}]`;
const NAME_Q = String.raw`[^\s\\/"\`<>|,;:)\]}]`;
// A profile name followed by a path separator is redacted whole, including spaces and apostrophes
// (`/Users/Jane Smith/Library`, `/home/Jane Smith/work`, `C:\Users\O'Brien\x`).
const MULTI_NAME = `${NAME_Q}+(?:[ \\t]+${NAME_Q}+)*`;
// A bare trailing name keeps an apostrophe only when a letter follows it (`O'Brien`, not a closing quote).
const BARE_NAME = `${NAME}+(?:'[A-Za-z]${NAME}*)*`;
const WIN_RESERVED = String.raw`(?:Default User|All Users)(?=[\\/\s"'\`<>|,;:)\]}]|$)`;

const WIN_USERS_PATH_RE = new RegExp(
  String.raw`([A-Za-z]:)(\\\\|\\|\/)Users\2(<user>|${WIN_RESERVED}|${MULTI_NAME}(?=[\\/])|${BARE_NAME})`,
  'gi'
);
const WSL_MNT_USERS_PATH_RE = new RegExp(
  String.raw`(\/mnt\/[a-z]\/Users\/)(<user>|${WIN_RESERVED}|${MULTI_NAME}(?=\/)|${BARE_NAME})`,
  'gi'
);
const WSL_UNC_HOME_PATH_RE =
  /(\\\\wsl(?:\$|\.localhost)\\[^\\\s]+\\home\\|\/\/wsl(?:\$|\.localhost)\/[^/\s]+\/home\/)(<user>|[^\s\\/"'`<>|,;:)\]}]+)/gi;
// A quoted bare profile path is the whole home directory: `"/Users/Jane Smith"` has no trailing separator.
// The name may hold the OTHER quote characters (`"/Users/O'Brien"`).
const QUOTED_MAC_USERS_PATH_RE = /(['"`])\/Users\/((?:(?!\1)[^\\/\r\n<>|])+)\1/g;
const QUOTED_LINUX_HOME_PATH_RE = /(['"`])\/home\/((?:(?!\1)[^\\/\r\n<>|])+)\1/g;
const MAC_USERS_PATH_RE = new RegExp(
  String.raw`(?<![A-Za-z]:)\/Users\/(<user>|${MULTI_NAME}(?=\/)|${BARE_NAME})`,
  'g'
);
const LINUX_HOME_PATH_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])\/home\/(<user>|${MULTI_NAME}(?=\/)|${BARE_NAME})`,
  'g'
);

const AUTH_BEARER_LINE_RE =
  /(\bAuthorization[ \t]*:[ \t]*Bearer[ \t]+)(?:\[REDACTED\]|<REDACTED>|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s\r\n"']+)/gi;
const HM_REMOTE_TOKEN_ASSIGN_RE =
  /(\bHM_REMOTE_TOKEN[ \t]*=[ \t]*)(?:\[REDACTED\]|<REDACTED>|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}{)\]]+)/gi;

const JS_ARTIFACT_RE = /\b(?:undefined|NaN)\b|\[object Object\]|vunknown/;
const DUPLICATE_SOURCE_RE = /\b(?:Workspace\s*,\s*Workspace|Global\s*,\s*Global|User\s*,\s*User)\b/i;
const TOP_BORDER_RE = /^╭.*╮$/;
const PANEL_BORDER_ROW_RE = /^[╭│╰].*[╮│┃╯]$/;

/**
 * @param {unknown} val
 * @param {string} fallback
 * @returns {string}
 */
function slugifySegment(val, fallback) {
  const collapsed = String(val ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-');
  let start = 0;
  let end = collapsed.length;
  while (start < end && collapsed[start] === '-') start++;
  while (end > start && collapsed[end - 1] === '-') end--;
  return collapsed.slice(start, end) || fallback;
}

function escapeRegexChars(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Exact known macOS homes: catches a bare unquoted `/Users/Jane Smith` that ends the path.
function scrubExactMacHomePaths(text, homeDirs) {
  let out = text;
  for (const rawHome of homeDirs) {
    if (typeof rawHome !== 'string') continue;
    const m = /^\/Users\/([^/]+)\/?$/.exec(rawHome.trim());
    if (!m || MAC_USER_SKIP.has(m[1].toLowerCase())) continue;
    const exact = new RegExp(`(?<![A-Za-z]:)/Users/${escapeRegexChars(m[1])}(?![^\\s\\\\/"'\`<>|,;:)\\]}])`, 'g');
    out = out.replace(exact, '/Users/<user>');
  }
  return out;
}

function scrubExactWindowsHomePaths(text, homeDirs) {
  let out = text;
  for (const rawHome of homeDirs) {
    if (typeof rawHome !== 'string' || !rawHome.trim()) continue;
    const m = /^([A-Za-z]):[\\/]Users[\\/]([^\\/]+)[\\/]?$/i.exec(rawHome.trim());
    if (!m) continue;
    const drive = m[1];
    const profileName = m[2];
    if (WIN_USER_SKIP.has(profileName.toLowerCase())) continue;
    const escapedProfile = escapeRegexChars(profileName);
    const nativeRe = new RegExp(
      `(${drive}:)(\\\\\\\\|\\\\|\\/)Users\\2${escapedProfile}(?=[\\\\/\\s"'` + '`' + `<>|,;:)\\]}]|$)`,
      'gi'
    );
    out = out.replace(nativeRe, (_full, drv, sep) => `${drv}${sep}Users${sep}<user>`);
    const wslRe = new RegExp(
      `(\\/mnt\\/${drive.toLowerCase()}\\/Users\\/)${escapedProfile}(?=[\\/\\s"'` + '`' + `<>|,;:)\\]}]|$)`,
      'gi'
    );
    out = out.replace(wslRe, '$1<user>');
  }
  return out;
}

/**
 * Scrub personal home-directory usernames across macOS, Linux/WSL, and Windows paths,
 * redact `HM_REMOTE_TOKEN=...`, `Authorization: Bearer ...`, any `opts.extraTokens`,
 * and run `redactSensitiveOutput` idempotently.
 *
 * @param {unknown} text
 * @param {{ extraTokens?: string[], homeDir?: string }} [opts]
 * @returns {string}
 */
export function redactSmokeText(text, opts = {}) {
  if (text === null || text === undefined) return '';
  let out = stripAnsi(String(text));

  // Scrub exact known Windows home directories first (handles bare paths with spaces like `C:\Users\Jane Smith`).
  const knownHomes = [];
  if (typeof opts?.homeDir === 'string' && opts.homeDir.trim()) knownHomes.push(opts.homeDir);
  try {
    const hostHome = os.homedir();
    if (typeof hostHome === 'string' && hostHome.trim()) knownHomes.push(hostHome);
  } catch {
    // Ignore restricted os.homedir()
  }
  out = scrubExactWindowsHomePaths(out, knownHomes);

  // Scrub quoted bare Windows/WSL profile paths first (e.g. "C:/Users/Jane Smith" without trailing sep).
  out = out.replace(QUOTED_WIN_USERS_PATH_RE, (full, quote, drive, sep, name) =>
    WIN_USER_SKIP.has(name.trim().toLowerCase()) ? full : `${quote}${drive}${sep}Users${sep}<user>${quote}`
  );
  out = out.replace(QUOTED_MAC_USERS_PATH_RE, (full, quote, name) =>
    MAC_USER_SKIP.has(name.trim().toLowerCase()) ? full : `${quote}/Users/<user>${quote}`
  );
  out = out.replace(QUOTED_LINUX_HOME_PATH_RE, (full, quote, name) =>
    LINUX_USER_SKIP.has(name.trim().toLowerCase()) ? full : `${quote}/home/<user>${quote}`
  );
  out = scrubExactMacHomePaths(out, knownHomes);
  out = out.replace(QUOTED_WSL_MNT_USERS_PATH_RE, (full, quote, prefix, name) =>
    WIN_USER_SKIP.has(name.trim().toLowerCase()) ? full : `${quote}${prefix}<user>${quote}`
  );

  // Scrub OS home-directory usernames BEFORE redactSensitiveOutput so current-user
  // paths preserve OS-style `<user>` placeholders instead of collapsing to `~`.
  out = out.replace(WIN_USERS_PATH_RE, (full, drive, sep, name) =>
    WIN_USER_SKIP.has(name.toLowerCase()) ? full : `${drive}${sep}Users${sep}<user>`
  );
  out = out.replace(WSL_MNT_USERS_PATH_RE, (full, prefix, name) =>
    WIN_USER_SKIP.has(name.toLowerCase()) ? full : `${prefix}<user>`
  );
  out = out.replace(WSL_UNC_HOME_PATH_RE, (full, prefix, name) =>
    LINUX_USER_SKIP.has(name.toLowerCase()) ? full : `${prefix}<user>`
  );
  out = out.replace(MAC_USERS_PATH_RE, (full, name) =>
    MAC_USER_SKIP.has(name.toLowerCase()) ? full : '/Users/<user>'
  );
  out = out.replace(LINUX_HOME_PATH_RE, (full, name) =>
    LINUX_USER_SKIP.has(name.toLowerCase()) ? full : '/home/<user>'
  );

  // Preserve `Authorization: Bearer [REDACTED]` scheme across redactSensitiveOutput even for short tokens.
  out = out.replace(AUTH_BEARER_LINE_RE, '$1[REDACTED]');

  out = redactSensitiveOutput(out, opts?.homeDir ? { homeDir: opts.homeDir } : {});

  // Normalize HM_REMOTE_TOKEN and Authorization: Bearer values to `<REDACTED>`.
  out = out.replace(AUTH_BEARER_LINE_RE, '$1<REDACTED>');
  out = out.replace(HM_REMOTE_TOKEN_ASSIGN_RE, '$1<REDACTED>');

  if (Array.isArray(opts?.extraTokens) && opts.extraTokens.length > 0) {
    const tokens = [
      ...new Set(
        opts.extraTokens.filter(
          (tok) =>
            typeof tok === 'string' &&
            tok.trim().length > 0 &&
            tok !== '<REDACTED>' &&
            tok !== '[REDACTED]'
        )
      ),
    ].sort((a, b) => b.length - a.length);

    for (const token of tokens) {
      out = out.replaceAll(token, '<REDACTED>');
    }
  }

  return out;
}

/**
 * Build a deterministic, lowercase, OS-independent fingerprint for an anomaly.
 *
 * @param {{ kind?: string, label?: string } | null | undefined} anomaly
 * @returns {string}
 */
export function buildSmokeFingerprint(anomaly) {
  const kind = slugifySegment(anomaly?.kind, 'unknown');
  const label = slugifySegment(anomaly?.label, 'screen');
  return `smoke:${kind}:${label}`;
}

/**
 * Analyze a captured TUI screen for layout, artifact, duplicate-source, and secret-leak anomalies.
 *
 * @param {string} screenText
 * @param {{ label?: string, expectedCols?: number, expectedRows?: number, canaryTokens?: string[] }} [options]
 * @returns {{
 *   lines: string[],
 *   anomalies: Array<{
 *     kind: string,
 *     fingerprint: string,
 *     label: string,
 *     severity: 'bug' | 'warn',
 *     detail: string,
 *     row?: number,
 *     excerpt?: string,
 *   }>
 * }}
 */
export function analyzeCapturedScreen(
  screenText,
  { label = 'screen', expectedCols = 0, expectedRows = 0, canaryTokens = [] } = {}
) {
  const rawText = String(screenText ?? '');
  const normalizedRaw = rawText.replace(/\r\n?/g, '\n');
  const strippedText = stripAnsi(normalizedRaw);
  const bodyForLines = strippedText.endsWith('\n') ? strippedText.slice(0, -1) : strippedText;
  const lines = bodyForLines.length === 0 ? [] : bodyForLines.split('\n');

  const activeCanaries = Array.isArray(canaryTokens)
    ? canaryTokens.filter((t) => typeof t === 'string' && t.length > 0)
    : [];
  const redactOpts = activeCanaries.length > 0 ? { extraTokens: activeCanaries } : {};

  /** @type {Array<{ kind: string, fingerprint: string, label: string, severity: 'bug' | 'warn', detail: string, row?: number, excerpt?: string }>} */
  const anomalies = [];

  /**
   * @param {{ kind: string, severity: 'bug' | 'warn', detail: string, row?: number, excerpt?: string }} item
   */
  const pushAnomaly = ({ kind, severity, detail, row, excerpt }) => {
    const entry = {
      kind,
      fingerprint: buildSmokeFingerprint({ kind, label }),
      label,
      severity,
      detail: redactSmokeText(detail, redactOpts),
    };
    if (typeof row === 'number') {
      entry.row = row;
    }
    if (excerpt !== undefined) {
      entry.excerpt = redactSmokeText(excerpt, redactOpts);
    }
    anomalies.push(entry);
  };

  // 1. row-count
  if (Number.isFinite(expectedRows) && expectedRows > 0 && lines.length !== expectedRows) {
    const colsNote =
      Number.isFinite(expectedCols) && expectedCols > 0 ? ` (${expectedCols}x${expectedRows})` : '';
    pushAnomaly({
      kind: 'row-count',
      severity: lines.length === 0 ? 'bug' : 'warn',
      detail: `Rendered ${lines.length} row(s), expected ${expectedRows}${colsNote}`,
      excerpt: lines.slice(0, 3).join('\n'),
    });
  }

  // 2. js-artifact
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(JS_ARTIFACT_RE);
    if (match) {
      pushAnomaly({
        kind: 'js-artifact',
        severity: 'bug',
        row: i + 1,
        detail: `Detected JS rendering artifact "${match[0]}" on row ${i + 1}`,
        excerpt: lines[i],
      });
      break;
    }
  }

  // 3. duplicate-source
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(DUPLICATE_SOURCE_RE);
    if (match) {
      pushAnomaly({
        kind: 'duplicate-source',
        severity: 'bug',
        row: i + 1,
        detail: `Detected duplicate source label "${match[0]}" on row ${i + 1}`,
        excerpt: lines[i],
      });
      break;
    }
  }

  // 4. border-misalignment
  let topBorderWidth = null;
  let topBorderIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmedRight = lines[i].trimEnd();
    if (TOP_BORDER_RE.test(trimmedRight)) {
      topBorderWidth = visibleLength(trimmedRight);
      topBorderIdx = i;
      break;
    }
  }

  if (topBorderWidth !== null) {
    /** @type {{ row: number, actual: number, expected: number, line: string } | null} */
    let firstMisaligned = null;
    let misalignedCount = 0;

    for (let i = 0; i < lines.length; i++) {
      if (i === topBorderIdx) continue;
      const trimmedRight = lines[i].trimEnd();
      if (!PANEL_BORDER_ROW_RE.test(trimmedRight)) continue;
      if (trimmedRight.includes('╭─ ')) continue;

      const actual = visibleLength(trimmedRight);
      if (Math.abs(actual - topBorderWidth) >= 2) {
        misalignedCount++;
        if (!firstMisaligned) {
          firstMisaligned = {
            row: i + 1,
            actual,
            expected: topBorderWidth,
            line: trimmedRight,
          };
        }
      }
    }

    if (firstMisaligned) {
      const extraNote = misalignedCount > 1 ? ` (${misalignedCount} rows total)` : '';
      pushAnomaly({
        kind: 'border-misalignment',
        severity: 'bug',
        row: firstMisaligned.row,
        detail: `Border right edge at col ${firstMisaligned.actual} vs top border col ${firstMisaligned.expected} on row ${firstMisaligned.row}${extraNote}`,
        excerpt: firstMisaligned.line,
      });
    }
  }

  // 5. secret-leak
  if (activeCanaries.length > 0) {
    const rawLines = (normalizedRaw.endsWith('\n') ? normalizedRaw.slice(0, -1) : normalizedRaw).split('\n');
    for (const canary of activeCanaries) {
      if (rawText.includes(canary) || strippedText.includes(canary)) {
        let leakRow = 1;
        let leakLine = '';
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].includes(canary) || (rawLines[i] && rawLines[i].includes(canary))) {
            leakRow = i + 1;
            leakLine = lines[i] || rawLines[i] || '';
            break;
          }
        }
        pushAnomaly({
          kind: 'secret-leak',
          severity: 'bug',
          row: leakRow,
          detail: `Canary secret token leaked in captured screen output on row ${leakRow}`,
          excerpt: leakLine,
        });
        break;
      }
    }
  }

  return { lines, anomalies };
}

/**
 * Match a smoke anomaly against an array of open GitHub issues to avoid filing duplicates.
 * Exact `<!-- smoke-fingerprint:... -->` matches take precedence over kind/keyword heuristics.
 *
 * @param {{ kind?: string, label?: string, fingerprint?: string } | null | undefined} anomaly
 * @param {Array<{ number: number, title: string, body?: string, state?: string }>} [openIssues]
 * @returns {{ number: number, title: string } | null}
 */
export function matchExistingOpenIssue(anomaly, openIssues = []) {
  if (!anomaly || !Array.isArray(openIssues) || openIssues.length === 0) return null;

  const candidates = openIssues.filter(
    (issue) =>
      issue &&
      typeof issue.number === 'number' &&
      typeof issue.title === 'string' &&
      String(issue.state || 'OPEN').toUpperCase() !== 'CLOSED'
  );
  if (candidates.length === 0) return null;

  const fp = String(anomaly.fingerprint || buildSmokeFingerprint(anomaly)).toLowerCase();
  const fpMarker = `<!-- smoke-fingerprint:${fp} -->`;

  // Pass 1: exact fingerprint marker in issue body
  for (const issue of candidates) {
    const bodyLower = String(issue.body || '').toLowerCase();
    if (bodyLower.includes(fpMarker)) {
      return { number: issue.number, title: issue.title };
    }
  }

  // Pass 2: normalized kind/keyword heuristic match (skip issues already tagged with a different smoke fingerprint)
  const kind = slugifySegment(anomaly.kind, '');
  if (!kind) return null;

  for (const issue of candidates) {
    const bodyLower = String(issue.body || '').toLowerCase();
    if (bodyLower.includes('<!-- smoke-fingerprint:')) {
      continue;
    }
    const haystack = `${issue.title}\n${issue.body || ''}`.toLowerCase();
    let matched = false;

    switch (kind) {
      case 'border-misalignment':
        matched =
          haystack.includes('border-misalignment') ||
          (haystack.includes('border') &&
            (haystack.includes('align') ||
              haystack.includes('hm remote screen') ||
              haystack.includes('right edge') ||
              haystack.includes('right-edge')));
        break;
      case 'duplicate-source':
        matched =
          haystack.includes('duplicate-source') ||
          haystack.includes('workspace, workspace') ||
          haystack.includes('global, global') ||
          haystack.includes('user, user') ||
          (haystack.includes('duplicate') && haystack.includes('source'));
        break;
      case 'non-ascii':
        matched =
          haystack.includes('non-ascii') ||
          (haystack.includes('--ascii') &&
            (haystack.includes('glyph') ||
              haystack.includes('unicode') ||
              haystack.includes('box-drawing')));
        break;
      case 'econnrefused':
        matched =
          haystack.includes('econnrefused') ||
          (haystack.includes('connection refused') && haystack.includes('remote'));
        break;
      case 'js-artifact':
        matched =
          haystack.includes('js-artifact') ||
          haystack.includes('vunknown') ||
          (haystack.includes('[object object]') &&
            (haystack.includes('tui') || haystack.includes('screen') || haystack.includes('render')));
        break;
      case 'secret-leak':
        matched =
          haystack.includes('secret-leak') ||
          (haystack.includes('canary') && haystack.includes('leak')) ||
          (haystack.includes('secret') && haystack.includes('leak') && haystack.includes('screen'));
        break;
      case 'row-count':
        matched =
          haystack.includes('row-count') ||
          (haystack.includes('row count') &&
            (haystack.includes('remote screen') || haystack.includes('viewport') || haystack.includes('overflow')));
        break;
      default:
        matched = false;
        break;
    }

    if (matched) {
      return { number: issue.number, title: issue.title };
    }
  }

  return null;
}

/**
 * Format a redacted GitHub bug issue payload from a smoke anomaly and environment metadata.
 *
 * @param {{ kind?: string, label?: string, fingerprint?: string, severity?: string, detail?: string, row?: number, excerpt?: string }} anomaly
 * @param {{ environmentId?: string, environmentGuid?: string, systemInfoOptedOut?: boolean, platform?: string, os?: string, nodeVersion?: string | null, hmVersion?: string, extraTokens?: string[], canaryTokens?: string[], homeDir?: string }} [envInfo]
 * @returns {{ title: string, body: string, labels: string[] }}
 */
export function formatSmokeBugIssue(anomaly, envInfo = {}) {
  const extraTokens = [
    ...(Array.isArray(envInfo?.extraTokens) ? envInfo.extraTokens : []),
    ...(Array.isArray(envInfo?.canaryTokens) ? envInfo.canaryTokens : []),
  ];
  const redactOpts = {
    extraTokens,
    homeDir: envInfo?.homeDir,
  };

  const kind = slugifySegment(anomaly?.kind, 'anomaly');
  const rawLabel = String(anomaly?.label || 'screen');
  const cleanLabel = redactSmokeText(rawLabel, redactOpts).replace(/\s+/g, ' ').trim() || 'screen';
  const fingerprint = String(anomaly?.fingerprint || buildSmokeFingerprint({ kind, label: cleanLabel }));
  const severity = anomaly?.severity === 'warn' ? 'warn' : 'bug';
  const detail = redactSmokeText(String(anomaly?.detail || 'Smoke anomaly detected.'), redactOpts).trim();
  const excerpt = redactSmokeText(String(anomaly?.excerpt || ''), redactOpts).trim();
  const systemInfoOptedOut = Boolean(envInfo?.systemInfoOptedOut);

  const envGuid = redactSmokeText(
    String(envInfo?.environmentId || envInfo?.environmentGuid || 'unavailable'),
    redactOpts
  ).trim();
  const osPlatform = redactSmokeText(
    String(
      envInfo?.platform ||
        envInfo?.os ||
        (systemInfoOptedOut ? 'withheld (opted-out)' : `${process.platform} (${process.arch})`)
    ),
    redactOpts
  ).trim();
  const nodeVersion = redactSmokeText(
    String(
      envInfo?.nodeVersion || (systemInfoOptedOut ? 'withheld (opted-out)' : process.version)
    ),
    redactOpts
  ).trim();
  const hmVersion = redactSmokeText(
    String(envInfo?.hmVersion || 'unknown'),
    redactOpts
  ).trim();

  const rawTitle = `fix(tui): [smoke] ${kind} detected on ${cleanLabel}`;
  const safeTitle = redactSmokeText(rawTitle, redactOpts).replace(/[\r\n]+/g, ' ').trim();
  const title = safeTitle.length > 120 ? `${safeTitle.slice(0, 117).trimEnd()}...` : safeTitle;

  const rowLine = typeof anomaly?.row === 'number' ? `- **Row:** ${anomaly.row}\n` : '';
  const excerptBlock = excerpt ? excerpt : '(no screen excerpt captured)';

  const rawBody = [
    '## Summary',
    '',
    `Automated remote-control smoke suite detected a \`${kind}\` anomaly (${severity}).`,
    '',
    `- **Repro Label:** \`${cleanLabel}\``,
    `- **Detail:** ${detail}`,
    rowLine ? rowLine.trimEnd() : null,
    '',
    '## Environment',
    '',
    `- **Environment GUID:** \`${envGuid}\``,
    `- **OS / Platform:** ${osPlatform}`,
    `- **Node.js:** ${nodeVersion}`,
    `- **hm version:** ${hmVersion}`,
    '',
    '## Redacted Screen Excerpt',
    '',
    '```text',
    excerptBlock,
    '```',
    '',
    `<!-- smoke-fingerprint:${fingerprint} -->`,
  ]
    .filter((line) => line !== null)
    .join('\n');

  const body = redactSmokeText(rawBody, redactOpts);

  const labels = ['type: bug', 'area: tui'];
  if (kind === 'secret-leak') {
    labels.push('area: security');
  }

  return { title, body, labels };
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Create a fully isolated smoke sandbox directory tree inside a newly allocated child directory
 * under `rootDir` (never touches `os.homedir()`, and cleanup removes ONLY the allocated child dir).
 *
 * @param {string} rootDir
 * @returns {{
 *   rootDir: string,
 *   homeDir: string,
 *   workspaceDir: string,
 *   canaryToken: string,
 *   stalePrefixDir: string,
 *   crlfHookPath: string,
 *   cleanup: () => void,
 * }}
 */
export function createSandboxFixture(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('createSandboxFixture requires a non-empty rootDir path.');
  }
  const absParent = path.resolve(rootDir);
  if (normalizePathForCompare(absParent) === normalizePathForCompare(path.parse(absParent).root)) {
    throw new Error(`createSandboxFixture refused filesystem root path: ${absParent}`);
  }
  if (normalizePathForCompare(absParent) === normalizePathForCompare(os.homedir())) {
    throw new Error(`createSandboxFixture refused os.homedir() path: ${absParent}`);
  }
  fs.mkdirSync(absParent, { recursive: true });
  const fixtureRoot = fs.mkdtempSync(path.join(absParent, 'hm-smoke-'));
  const homeDir = path.join(fixtureRoot, 'home');
  const workspaceDir = path.join(fixtureRoot, 'workspace');
  const stalePrefixDir = path.join(fixtureRoot, 'stale-npm-prefix');

  // Construct synthetic test canary & redactable API key dynamically at runtime so
  // static secret scanners (Gitleaks) never flag source literals.
  const canarySuffix = ['9f8e', '7d6c', '5b4a'].join('');
  const canaryToken = ['HM', 'SMOKE', 'CANARY', 'SECRET', canarySuffix].join('_');
  const syntheticApiKey = ['sk', 'ant', 'api03', '0'.repeat(40)].join('-');

  // Isolated hm config (seeded for both POSIX XDG and Windows LOCALAPPDATA layouts under homeDir)
  const hmConfig = {
    welcomeCompleted: true,
    showWhatsNew: false,
    lastSeenVersion: '9.9.9',
    detectDesktopApps: false,
  };
  for (const cfgDir of [
    path.join(homeDir, '.config', 'harness-mgr'),
    path.join(homeDir, 'AppData', 'Local', 'harness-mgr'),
  ]) {
    fs.mkdirSync(cfgDir, { recursive: true });
    writeFileAtomic(path.join(cfgDir, 'config.json'), JSON.stringify(hmConfig, null, 2) + '\n');
  }

  // Isolated home Claude config + env with synthetic redactable key & canary
  const homeClaudeDir = path.join(homeDir, '.claude');
  fs.mkdirSync(homeClaudeDir, { recursive: true });
  writeFileAtomic(
    path.join(homeClaudeDir, 'settings.json'),
    JSON.stringify(
      {
        env: {
          ANTHROPIC_API_KEY: syntheticApiKey,
          HM_SMOKE_CANARY_SECRET: canaryToken,
        },
      },
      null,
      2
    ) + '\n'
  );
  writeFileAtomic(
    path.join(homeClaudeDir, '.env'),
    `ANTHROPIC_API_KEY=${syntheticApiKey}\nHM_SMOKE_CANARY_SECRET=${canaryToken}\n`
  );

  // Isolated workspace fixtures: .claude/settings.json, CRLF hook script (Tier 1 safe-auto fixture),
  // AGENTS.md, and a workspace skill
  const wsClaudeDir = path.join(workspaceDir, '.claude');
  const wsHooksDir = path.join(wsClaudeDir, 'hooks');
  const wsSkillDir = path.join(workspaceDir, '.agents', 'skills', 'smoke-skill');
  fs.mkdirSync(wsHooksDir, { recursive: true });
  fs.mkdirSync(wsSkillDir, { recursive: true });
  const crlfHookPath = path.join(wsHooksDir, 'smoke-check.sh');
  writeFileAtomic(crlfHookPath, '#!/usr/bin/env bash\r\necho "smoke ok"\r\n');
  writeFileAtomic(
    path.join(wsClaudeDir, 'settings.json'),
    JSON.stringify(
      {
        permissions: { allow: ['Read', 'Glob', 'Grep'] },
        env: { HM_SMOKE_WORKSPACE: 'true' },
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                {
                  type: 'command',
                  command: 'bash .claude/hooks/smoke-check.sh',
                  timeout: 5,
                },
              ],
            },
          ],
        },
      },
      null,
      2
    ) + '\n'
  );
  writeFileAtomic(
    path.join(workspaceDir, 'AGENTS.md'),
    '# Smoke Workspace\n\nSynthetic workspace instructions for isolated remote smoke tests.\n'
  );
  writeFileAtomic(
    path.join(wsSkillDir, 'SKILL.md'),
    [
      '---',
      'name: smoke-skill',
      'description: Synthetic workspace skill for remote smoke testing',
      '---',
      '',
      '# Smoke Skill',
      '',
      'Used by the isolated remote-control smoke suite.',
      '',
    ].join('\n')
  );

  // Local npm wrapper directory (`stalePrefixDir`) with stale allowScripts entry
  const toolDir = path.join(stalePrefixDir, 'node_modules', '@smoke', 'tool');
  fs.mkdirSync(toolDir, { recursive: true });
  writeFileAtomic(
    path.join(stalePrefixDir, 'package.json'),
    JSON.stringify(
      {
        name: 'hm-smoke-wrapper',
        version: '1.0.0',
        private: true,
        allowScripts: {
          '@smoke/tool@1.0.0': true,
        },
        dependencies: {
          '@smoke/tool': '^1.1.0',
        },
      },
      null,
      2
    ) + '\n'
  );
  writeFileAtomic(
    path.join(toolDir, 'package.json'),
    JSON.stringify(
      {
        name: '@smoke/tool',
        version: '1.1.0',
        scripts: {
          postinstall: 'node ./post.js',
        },
      },
      null,
      2
    ) + '\n'
  );
  writeFileAtomic(path.join(toolDir, 'post.js'), '// synthetic smoke fixture placeholder\n');

  const cleanup = () => {
    try {
      fs.rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Best-effort cleanup on locked handles
    }
  };

  return {
    rootDir: fixtureRoot,
    homeDir,
    workspaceDir,
    canaryToken,
    stalePrefixDir,
    crlfHookPath,
    cleanup,
  };
}

// Check original TUI paints before remote redaction can mask overflow or strip colors.
export function validJourneyFrame(frame, cols, rows) {
  const sgr = /\x1b\[[0-9;]*m/g;
  if (typeof frame !== 'string' || !sgr.test(frame)) return false;
  const text = frame.replace(sgr, '').replace(/\r\n/g, '\n').replace(/\n$/, '');
  if (/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(text)) return false;
  const lines = text.split('\n');
  return lines.length === rows && lines.every(line => visibleLength(line) <= cols);
}
