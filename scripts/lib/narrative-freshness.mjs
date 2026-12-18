// Narrative-documentation freshness tripwires (#835):
// 1. Catch stale previous-version strings outside CHANGELOG.md (and verify current-version pins).
// 2. Verify reported dynamic counts (catalog entries, harnesses, companion desktop apps,
//    themes, workflows, and CLI commands) against live repository data.
// Zero runtime npm dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HARNESS_CATALOG, TIER_1_HARNESS_IDS } from '../../src/catalog.js';
import { COMMAND_SPECS } from '../../src/cli/shared.js';
import { DESKTOP_CATALOG } from '../../src/desktop.js';
import { readRegularFileNoFollowSafe } from '../../src/fs-safe.js';
import { BUILTIN_THEMES } from '../../src/themes.js';
import { isInsideDir } from '../external-tool.mjs';
import {
  SEMVER_RE,
  advanceFenceState,
  isChangelogFooterDefLine,
  stripUnfencedHtmlComments,
} from '../extract-release-notes.mjs';

const H2_BRACKET_RE = /^ {0,3}##\s+\[([^\]]+)\](?:\s*-\s*(\S+))?\s*$/;
const HISTORICAL_BEFORE_VER_RE =
  /\b(?:since|starting with|prior to|before|introduced in|added in|removed in|deprecated in)\s+`?$/i;
const HISTORICAL_AFTER_VER_RE = /^`?\s+and earlier\b/i;

function normalizeNewlines(text) {
  return String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract all semver release versions from `CHANGELOG.md` `## [X.Y.Z]` headings in order.
 *
 * @param {string} changelogText
 * @returns {string[]}
 */
export function extractChangelogVersions(changelogText) {
  const lines = normalizeNewlines(changelogText).split('\n');
  const fence = { inFence: false, char: '', len: 0 };
  const versions = [];

  for (const line of lines) {
    const wasInFence = fence.inFence;
    advanceFenceState(fence, line);
    if (wasInFence || fence.inFence) continue;
    const m = H2_BRACKET_RE.exec(line);
    if (!m) continue;
    const raw = m[1].trim();
    if (raw.toLowerCase() === 'unreleased') continue;
    if (SEMVER_RE.test(raw)) versions.push(raw);
  }
  return versions;
}

/**
 * Find the release version immediately preceding `currentVersion` in `CHANGELOG.md`.
 *
 * @param {string} changelogText
 * @param {string} currentVersion
 * @returns {string | null}
 */
export function extractPreviousReleaseVersion(changelogText, currentVersion) {
  const versions = extractChangelogVersions(changelogText);
  const idx = versions.indexOf(currentVersion);
  if (idx >= 0 && idx + 1 < versions.length) return versions[idx + 1];
  // Mid-cycle (currentVersion not yet in CHANGELOG.md): fall back to newest prior release heading.
  return versions.find((v) => v !== currentVersion) || null;
}

/**
 * List tracked Markdown files under `repoRoot` (POSIX relative paths), falling back to a
 * filesystem walk of root, `docs/`, and `packaging/winget/` when `repoRoot` is not a git repo.
 *
 * @param {string} repoRoot
 * @returns {string[]}
 */
export function listNarrativeMarkdownFiles(repoRoot) {
  const absRoot = path.resolve(repoRoot);
  if (fs.existsSync(path.join(absRoot, '.git'))) {
    const res = spawnSync('git', ['ls-files', '-z', '--', '*.md'], {
      cwd: absRoot,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    if (res.status === 0 && !res.error) {
      return res.stdout
        .split('\0')
        .filter(Boolean)
        .filter((rel) => {
          try {
            return fs.statSync(path.join(absRoot, rel)).isFile();
          } catch {
            return false;
          }
        })
        .sort();
    }
  }
  const files = [];
  const collectDir = (relDir) => {
    const abs = relDir ? path.join(absRoot, relDir) : absRoot;
    let entries = [];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push(relDir ? `${relDir}/${entry.name}` : entry.name);
      }
    }
  };
  collectDir('');
  collectDir('docs');
  collectDir('packaging/winget');
  return files.sort();
}

/**
 * Compute live dynamic counts directly from `repoRoot` (with optional overrides for tests).
 *
 * @param {string} repoRoot
 * @param {Partial<{
 *   catalogEntries: number,
 *   harnesses: number,
 *   tier1Harnesses: number,
 *   desktopApps: number,
 *   themes: number,
 *   workflows: number,
 *   workflowFiles: string[],
 *   cliCommands: number,
 *   cliCommandNames: string[],
 * }>} [overrides]
 */
export function getLiveRepoCounts(repoRoot, overrides = {}) {
  const absRoot = path.resolve(repoRoot);

  let catalogEntries = overrides.catalogEntries;
  if (typeof catalogEntries !== 'number') {
    const regPath = path.join(absRoot, 'catalog', 'registry.json');
    try {
      const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      catalogEntries =
        (Array.isArray(reg.harnesses) ? reg.harnesses.length : 0) +
        (Array.isArray(reg.apps) ? reg.apps.length : 0) +
        (Array.isArray(reg.utilities) ? reg.utilities.length : 0) +
        (Array.isArray(reg.mcps) ? reg.mcps.length : 0) +
        (Array.isArray(reg.skills) ? reg.skills.length : 0) +
        (Array.isArray(reg.lsps) ? reg.lsps.length : 0);
    } catch {
      catalogEntries = 0;
    }
  }

  let workflowFiles = overrides.workflowFiles;
  if (!Array.isArray(workflowFiles)) {
    const wfDir = path.join(absRoot, '.github', 'workflows');
    try {
      workflowFiles = fs
        .readdirSync(wfDir)
        .filter((f) => /\.ya?ml$/i.test(f))
        .sort();
    } catch {
      workflowFiles = [];
    }
  }

  const cliCommandNames = Array.isArray(overrides.cliCommandNames)
    ? overrides.cliCommandNames
    : COMMAND_SPECS.map((s) => s.name);

  return {
    catalogEntries,
    harnesses: typeof overrides.harnesses === 'number' ? overrides.harnesses : HARNESS_CATALOG.length,
    tier1Harnesses: typeof overrides.tier1Harnesses === 'number' ? overrides.tier1Harnesses : TIER_1_HARNESS_IDS.length,
    desktopApps: typeof overrides.desktopApps === 'number' ? overrides.desktopApps : DESKTOP_CATALOG.length,
    themes: typeof overrides.themes === 'number' ? overrides.themes : BUILTIN_THEMES.length,
    workflows: typeof overrides.workflows === 'number' ? overrides.workflows : workflowFiles.length,
    workflowFiles,
    cliCommands: typeof overrides.cliCommands === 'number' ? overrides.cliCommands : cliCommandNames.length,
    cliCommandNames,
  };
}

/**
 * Return lines of a narrative Markdown document eligible for freshness checks.
 * For `ROADMAP.md`, shipped milestone history before `## Planned Milestones` is skipped
 * because it records historical releases by design.
 *
 * @param {string} relFile
 * @param {string} text
 * @returns {Array<{ lineNo: number, line: string, inFence: boolean }>}
 */
function activeNarrativeLines(relFile, text) {
  const rawLines = normalizeNewlines(text).split('\n');
  let startIdx = 0;
  if (relFile === 'ROADMAP.md') {
    const plannedIdx = rawLines.findIndex((l) => /^##\s+Planned Milestones\b/i.test(l));
    if (plannedIdx < 0) return [];
    startIdx = plannedIdx;
  }

  const fence = { inFence: false, char: '', len: 0 };
  const out = [];
  for (let i = 0; i < rawLines.length; i++) {
    const wasInFence = fence.inFence;
    advanceFenceState(fence, rawLines[i]);
    if (i < startIdx) continue;
    out.push({ lineNo: i + 1, line: rawLines[i], inFence: wasInFence || fence.inFence });
  }
  return out;
}

/**
 * Extract workflow filenames linked in the `## Workflows` table of `docs/ci.md`.
 *
 * @param {string} ciDocText
 * @returns {string[]}
 */
export function extractCiDocWorkflowFiles(ciDocText) {
  const lines = normalizeNewlines(ciDocText).split('\n');
  const found = [];
  let inSection = false;
  let fence = { inFence: false, char: '', len: 0 };
  for (const line of lines) {
    const wasInFence = fence.inFence;
    advanceFenceState(fence, line);
    if (wasInFence || fence.inFence) continue;
    if (/^##\s+Workflows\b/i.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection && /^##\s+/.test(line)) break;
    if (!inSection || !line.trim().startsWith('|')) continue;
    const m = /\[\s*`([^`]+\.ya?ml)`\s*\]\(\.\.\/\.github\/workflows\/([^)\s]+)\)/.exec(line);
    if (m) found.push(m[2]);
  }
  return found;
}

/**
 * Run narrative-doc freshness tripwires against `repoRoot`:
 * - Stale previous-version strings outside `CHANGELOG.md`
 * - Current-version pin checks in `docs/install.md`, `packaging/winget/README.md`, and `ROADMAP.md`
 * - Dynamic count claims (catalog entries, harnesses, desktop apps, themes, workflows, CLI commands)
 *   verified against live repository data
 *
 * @param {string} repoRoot
 * @param {{
 *   version?: string,
 *   changelogText?: string,
 *   previousVersion?: string | null,
 *   files?: string[],
 *   liveCounts?: Parameters<typeof getLiveRepoCounts>[1],
 * }} [opts]
 */
export function checkNarrativeDocFreshness(repoRoot, opts = {}) {
  const absRoot = path.resolve(repoRoot);
  const errors = [];

  let version = typeof opts.version === 'string' ? opts.version.trim() : '';
  if (!version) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(absRoot, 'package.json'), 'utf8'));
      version = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
    } catch (err) {
      errors.push(`narrative-docs: failed to read package.json (${err.message})`);
      return { ok: false, checkedFiles: 0, countChecks: 0, errors };
    }
  }

  let changelogText = typeof opts.changelogText === 'string' ? opts.changelogText : '';
  if (!changelogText) {
    try {
      changelogText = fs.readFileSync(path.join(absRoot, 'CHANGELOG.md'), 'utf8');
    } catch {
      changelogText = '';
    }
  }

  const previousVersion =
    opts.previousVersion !== undefined
      ? opts.previousVersion
      : version && changelogText
        ? extractPreviousReleaseVersion(changelogText, version)
        : null;

  const prevVersionRe =
    previousVersion && previousVersion !== version
      ? new RegExp(`(?<![\\d.])v?${escapeRegExp(previousVersion)}(?!\\d|\\.\\d)`, 'g')
      : null;

  const counts = getLiveRepoCounts(absRoot, opts.liveCounts);
  const allMdFiles = Array.isArray(opts.files) ? opts.files : listNarrativeMarkdownFiles(absRoot);
  const activeFiles = allMdFiles.filter((rel) => rel !== 'CHANGELOG.md');

  let countChecks = 0;

  for (const rel of activeFiles) {
    let text;
    try {
      text = fs.readFileSync(path.join(absRoot, rel), 'utf8');
    } catch {
      continue;
    }

    const entries = activeNarrativeLines(rel, text);
    if (rel === 'ROADMAP.md' && entries.length === 0) {
      errors.push('narrative-docs: ROADMAP.md is missing its "## Planned Milestones" heading');
    }
    for (const { lineNo, line, inFence } of entries) {
      // 1a. Stale previous-version tripwire (includes fenced examples in install.md / winget README!)
      if (prevVersionRe) {
        let hasStalePrev = false;
        for (const m of line.matchAll(prevVersionRe)) {
          const before = line.slice(0, m.index);
          const after = line.slice(m.index + m[0].length);
          if (HISTORICAL_BEFORE_VER_RE.test(before) || HISTORICAL_AFTER_VER_RE.test(after)) continue;
          hasStalePrev = true;
          break;
        }
        if (hasStalePrev) {
          errors.push(
            `narrative-docs: ${rel}:${lineNo} contains stale previous version "${previousVersion}" (current is "${version}")`
          );
        }
      }

      // 1b. Current-version pin assertions on known versioned examples
      if (version && rel === 'docs/install.md') {
        for (const m of line.matchAll(/(?:archive\/refs\/tags\/v|-Version\s+v|--version\s+v)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g)) {
          if (m[1] !== version) {
            errors.push(
              `narrative-docs: ${rel}:${lineNo} pins version "v${m[1]}", expected current "v${version}"`
            );
          }
        }
      }
      if (version && rel === 'packaging/winget/README.md') {
        for (const m of line.matchAll(/(?:current version \(`|gh release download v|--version\s+)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g)) {
          if (m[1] !== version) {
            errors.push(
              `narrative-docs: ${rel}:${lineNo} references version "${m[1]}", expected current "${version}"`
            );
          }
        }
      }
      if (version && rel === 'ROADMAP.md') {
        const planned = /^##\s+Planned Milestones\s+\(Post-`v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)`\)/.exec(line);
        if (planned && planned[1] !== version) {
          errors.push(
            `narrative-docs: ${rel}:${lineNo} Planned Milestones heading references "v${planned[1]}", expected "v${version}"`
          );
        }
      }

      if (inFence) continue;

      // 2. Dynamic count tripwires against live repo data
      // 2a. Catalog entries
      for (const m of line.matchAll(/\b(\d{2,4})-entry(?:\s+Discover)?\s+catalog\b|\b(\d{2,4})\s+curated(?:\s+catalog)?\s+(?:entries|items)\b/gi)) {
        const claimed = Number.parseInt(m[1] || m[2], 10);
        countChecks++;
        if (counts.catalogEntries > 0 && claimed !== counts.catalogEntries) {
          errors.push(
            `narrative-docs: ${rel}:${lineNo} claims ${claimed} catalog entries, live catalog/registry.json has ${counts.catalogEntries}`
          );
        }
      }

      // 2b. Harnesses / coding CLIs
      for (const m of line.matchAll(/\b(\d{1,3})\s+coding\s+CLIs\b|\b(\d{1,3})\s+supported\s+harnesses\b/gi)) {
        const claimed = Number.parseInt(m[1] || m[2], 10);
        countChecks++;
        if (claimed !== counts.harnesses) {
          errors.push(
            `narrative-docs: ${rel}:${lineNo} claims ${claimed} coding CLIs/harnesses, live HARNESS_CATALOG has ${counts.harnesses}`
          );
        }
      }
      const moreMatch =
        /Claude Code,\s+OpenAI Codex,\s+Cursor,\s+OpenCode,\s+Gemini CLI,\s+and\s+(\d{1,3})\s+more\b/.exec(line);
      if (moreMatch) {
        const claimedTotal = counts.tier1Harnesses + Number.parseInt(moreMatch[1], 10);
        countChecks++;
        if (claimedTotal !== counts.harnesses) {
          errors.push(
            `narrative-docs: ${rel}:${lineNo} claims ${counts.tier1Harnesses} + ${moreMatch[1]} (${claimedTotal}) CLIs, live HARNESS_CATALOG has ${counts.harnesses}`
          );
        }
      }

      // 2c. Companion desktop apps
      for (const m of line.matchAll(/\b(\d{1,3})\s+companion\s+desktop\s+apps\b/gi)) {
        const claimed = Number.parseInt(m[1], 10);
        countChecks++;
        if (claimed !== counts.desktopApps) {
          errors.push(
            `narrative-docs: ${rel}:${lineNo} claims ${claimed} companion desktop apps, live DESKTOP_CATALOG has ${counts.desktopApps}`
          );
        }
      }

      // 2d. Built-in themes (bounded word window prevents unrelated mentions on the same line matching)
      for (const m of line.matchAll(/\b(\d{1,3})\s+built-in(?:\s+[a-z0-9,-]+){0,5}\s+themes?\b|\b(\d{1,3})-theme\b/gi)) {
        const claimed = Number.parseInt(m[1] || m[2], 10);
        countChecks++;
        if (claimed !== counts.themes) {
          errors.push(
            `narrative-docs: ${rel}:${lineNo} claims ${claimed} built-in themes, live BUILTIN_THEMES has ${counts.themes}`
          );
        }
      }

      // 2e. Workflows narrative count
      for (const m of line.matchAll(/\b(\d{1,3})\s+GitHub\s+Actions\s+workflows\b/gi)) {
        const claimed = Number.parseInt(m[1], 10);
        countChecks++;
        if (counts.workflows > 0 && claimed !== counts.workflows) {
          errors.push(
            `narrative-docs: ${rel}:${lineNo} claims ${claimed} workflows, live .github/workflows/ has ${counts.workflows}`
          );
        }
      }

      // 2f. CLI commands narrative count
      for (const m of line.matchAll(/\b(\d{1,3})\s+(?:top-level\s+)?CLI\s+commands\b/gi)) {
        const claimed = Number.parseInt(m[1], 10);
        countChecks++;
        if (claimed !== counts.cliCommands) {
          errors.push(
            `narrative-docs: ${rel}:${lineNo} claims ${claimed} CLI commands, live COMMAND_SPECS has ${counts.cliCommands}`
          );
        }
      }
    }

    // 3. Structural live-count parity for workflows in docs/ci.md and CLI commands in docs/cli-reference.md
    if (rel === 'docs/ci.md' && counts.workflowFiles.length > 0) {
      const docWorkflows = extractCiDocWorkflowFiles(text);
      const docSet = new Set(docWorkflows);
      const liveSet = new Set(counts.workflowFiles);
      countChecks++;
      const missingWf = counts.workflowFiles.filter((f) => !docSet.has(f));
      const staleWf = docWorkflows.filter((f) => !liveSet.has(f));
      if (missingWf.length > 0) {
        errors.push(`narrative-docs: docs/ci.md Workflows table is missing ${missingWf.join(', ')}`);
      }
      if (staleWf.length > 0) {
        errors.push(`narrative-docs: docs/ci.md Workflows table lists removed workflow(s) ${staleWf.join(', ')}`);
      }
    }

    if (rel === 'docs/cli-reference.md' && counts.cliCommandNames.length > 0) {
      countChecks++;
      const missingCmds = counts.cliCommandNames.filter(
        (cmd) => !new RegExp(`\`hm ${escapeRegExp(cmd)}(?:\\b|\\s|\\[|\`)`).test(text)
      );
      if (missingCmds.length > 0) {
        errors.push(
          `narrative-docs: docs/cli-reference.md is missing CLI command(s): ${missingCmds.join(', ')}`
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    checkedFiles: activeFiles.length,
    countChecks,
    previousVersion,
    counts,
    errors,
  };
}

// ---------------------------------------------------------------------------
// Advisory Jev (jev-1.14.0) doc-freshness & AI-writing-tell pre-filter (#1124)
// ---------------------------------------------------------------------------

export const DEFAULT_JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const DEFAULT_JEV_MODEL = 'jev-1.14.0';
export const DEFAULT_JEV_PROSE_THRESHOLD = 0.75;
export const DEFAULT_JEV_PROSE_TIMEOUT_MS = 10_000;
export const DEFAULT_JEV_PROSE_MAX_CHUNK_BYTES = 2048;
export const DEFAULT_JEV_PROSE_BATCH_SIZE = 12;
export const MAX_JEV_PROSE_BATCH_SIZE = 50;
export const MAX_JEV_REQUEST_BYTES = 96 * 1024;
export const MAX_JEV_RESPONSE_BYTES = 256 * 1024;
export const MAX_JEV_PROSE_FILE_BYTES = 1024 * 1024;
export const TYPESAFE_API_KEY_ENV = 'TYPESAFE_API_KEY';

export const JEV_PROSE_LABELS = Object.freeze(['ai_writing_tell', 'possible_stale_claim']);

const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const REF_LINK_DEF_RE = /^ {0,3}\[[^\]]+\]:[ \t]*\S+/;
const MARKDOWN_EXT_RE = /\.(?:md|markdown)$/i;
const SENSITIVE_BASENAME_RE =
  /^(?:\.env(?:\.[^/]+)?|\.npmrc|\.netrc|\.pypirc|\.htpasswd|id_(?:rsa|ed25519|ecdsa|dsa)|credentials\.json|agents(?:\.(?:local|override))?\.md|claude(?:\.(?:local|override))?\.md|gemini\.md|soul\.md|\.hermes\.md)$/i;
const LOCAL_MD_SUFFIX_RE = /\.(?:local|override)\.md$/i;
const ENV_TEMPLATE_BASENAME_RE = /^\.env\.(?:example|sample|template)$/i;
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const MAX_JEV_ERROR_CHARS = 240;
const MAX_TIMEOUT_MS = 2_147_483_647;

// Keep all Jev question wording, criteria, and shared state in one auditable block.
export const JEV_PROSE_PROMPT = Object.freeze({
  task: 'release-gate-doc-prose-prefilter',
  ai_writing_tell: Object.freeze({
    questionTemplate:
      'Does `chunks.{key}.text` (from `chunks.{key}.file` lines `chunks.{key}.lines`) contain AI-writing tells such as not-X-but-Y contrasts, inflated promotional hype, or hollow stock filler prose?',
    criteria: Object.freeze({
      true: 'The paragraph uses characteristic AI-writing patterns such as "not just X, but Y" or "it is not X, it is Y" contrasts, inflated marketing hype ("seamless", "game-changer", "elevate", "supercharge", "revolutionize", "delve"), or hollow stock filler framing.',
      false: 'The paragraph is direct, concrete technical documentation or release-note prose without promotional hype, formulaic not-X-but-Y contrasts, or stock filler.',
    }),
  }),
  possible_stale_claim: Object.freeze({
    questionTemplate:
      'Does `chunks.{key}.text` (from `chunks.{key}.file` lines `chunks.{key}.lines`) contain a version number, release reference, or numerical count claim that conflicts with `repo_context` or looks outdated?',
    criteria: Object.freeze({
      true: 'The paragraph states a version number, release reference, or numeric count (catalog entries, harnesses, apps, themes, workflows, CLI commands) that contradicts `repo_context` or presents an older version as current.',
      false: 'The paragraph matches `repo_context`, makes no version or count claims, or explicitly frames an older version as historical context.',
    }),
  }),
});

/**
 * @typedef {{
 *   file: string,
 *   startLine: number,
 *   endLine: number,
 *   lineRange: string,
 *   text: string,
 *   bytes: number,
 * }} NarrativeProseChunk
 */

/**
 * @typedef {{
 *   target: string,
 *   file: string,
 *   startLine: number,
 *   endLine: number,
 *   lineRange: string,
 *   labels: string[],
 *   scores: { ai_writing_tell: number | null, possible_stale_claim: number | null },
 *   maxScore: number,
 *   preview: string,
 * }} JevProseFlaggedTarget
 */

/**
 * Redact bearer tokens, API keys, and terminal control characters from diagnostic text.
 *
 * @param {unknown} value
 * @param {string} [secretKey]
 * @returns {string}
 */
export function redactJevText(value, secretKey = '') {
  let text = typeof value === 'string' ? value : value instanceof Error ? value.message : String(value ?? '');
  if (secretKey && secretKey.length >= 4) {
    text = text.replaceAll(secretKey, '[REDACTED]');
  }
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(TYPESAFE_API_KEY\s*[:=]\s*)[^\s,;'"`]+/gi, '$1[REDACTED]')
    .replace(/\b(?:ts|sk|api|key)_[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED]')
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .trim();
  if (text.length > MAX_JEV_ERROR_CHARS) {
    return `${text.slice(0, MAX_JEV_ERROR_CHARS)}...`;
  }
  return text;
}

/**
 * Validate the Jev endpoint URL: requires HTTPS, or HTTP strictly on loopback hosts for local testing.
 *
 * @param {string} endpoint
 * @returns {string}
 */
export function validateJevEndpointUrl(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint.trim()) {
    throw new Error('Jev endpoint URL must be a non-empty string');
  }
  let parsed;
  try {
    parsed = new URL(endpoint.trim());
  } catch {
    throw new Error(`Invalid Jev endpoint URL: ${redactJevText(endpoint)}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Jev endpoint URL must not embed credentials');
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(`Jev endpoint URL must use https: (or http: on localhost/127.0.0.1/::1): ${parsed.protocol}`);
  }
  return parsed.toString();
}

function isHorizontalRuleLine(line) {
  const trimmed = line.trim();
  if (trimmed.length < 3) return false;
  const ch = trimmed[0];
  if (ch !== '-' && ch !== '*' && ch !== '_') return false;
  let count = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i];
    if (c === ch) count++;
    else if (c !== ' ' && c !== '\t') return false;
  }
  return count >= 3;
}

function isMarkdownTableSeparatorLine(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  return /^[|: \t-]+$/.test(trimmed);
}

function sanitizePreview(text, maxChars = 120) {
  const cleaned = String(text || '')
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function formatLineRange(startLine, endLine) {
  return startLine === endLine ? String(startLine) : `${startLine}-${endLine}`;
}

function isSensitiveRelPath(relPosix) {
  const segments = relPosix.split('/');
  for (const seg of segments) {
    if (seg.toLowerCase() === '.git') return true;
  }
  const base = segments[segments.length - 1] || '';
  if (ENV_TEMPLATE_BASENAME_RE.test(base)) return false;
  return SENSITIVE_BASENAME_RE.test(base) || LOCAL_MD_SUFFIX_RE.test(base) || SENSITIVE_EXT_RE.test(base);
}

/**
 * Split one line into UTF-8 byte-bounded segments without splitting multi-byte codepoints.
 *
 * @param {string} line
 * @param {number} maxBytes
 * @returns {string[]}
 */
function splitLineByUtf8Bytes(line, maxBytes) {
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) return [line];
  /** @type {string[]} */
  const out = [];
  let cur = '';
  let curBytes = 0;

  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (curBytes + chBytes > maxBytes) {
      if (cur) {
        const lastSpace = cur.lastIndexOf(' ');
        if (lastSpace > 0 && lastSpace >= Math.floor(cur.length * 0.5)) {
          const head = cur.slice(0, lastSpace).trimEnd();
          const tail = cur.slice(lastSpace + 1);
          const nextCur = tail + ch;
          const nextBytes = Buffer.byteLength(nextCur, 'utf8');
          if (head && nextBytes <= maxBytes) {
            out.push(head);
            cur = nextCur;
            curBytes = nextBytes;
            continue;
          }
        }
        out.push(cur);
      }
      cur = ch;
      curBytes = chBytes;
    } else {
      cur += ch;
      curBytes += chBytes;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Extract active lines of `CHANGELOG.md` (`## [Unreleased]` plus the top release section),
 * preserving exact 1-based line numbers and skipping older historical releases and HTML comments.
 *
 * @param {string} changelogText
 * @returns {Array<{ lineNo: number, line: string, inFence: boolean }>}
 */
export function extractActiveChangelogLines(changelogText) {
  const rawLines = normalizeNewlines(changelogText).split('\n');
  const lines = stripUnfencedHtmlComments(rawLines);
  const fence = { inFence: false, char: '', len: 0 };
  const out = [];
  let datedReleaseHeadings = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const wasInFence = fence.inFence;
    advanceFenceState(fence, line);
    const inFence = wasInFence || fence.inFence;
    if (!inFence) {
      if (isChangelogFooterDefLine(line)) break;
      const m = H2_BRACKET_RE.exec(line);
      if (m) {
        const raw = m[1].trim();
        if (raw.toLowerCase() !== 'unreleased' && SEMVER_RE.test(raw)) {
          datedReleaseHeadings++;
          if (datedReleaseHeadings > 1) break;
        }
      }
    }
    out.push({ lineNo: i + 1, line, inFence });
  }
  return out;
}

/**
 * Split a Markdown document into paragraph chunks of at most `maxChunkBytes` UTF-8 bytes
 * (default `2048` bytes / 2 KiB), skipping fenced code blocks and preserving exact 1-based
 * `startLine`/`endLine` line ranges across LF, CRLF, and CR line endings.
 *
 * @param {string} relFile
 * @param {string} text
 * @param {{ maxChunkBytes?: number, scopeActiveOnly?: boolean }} [options]
 * @returns {NarrativeProseChunk[]}
 */
export function chunkMarkdownParagraphs(relFile, text, options = {}) {
  const maxChunkBytes =
    options.maxChunkBytes === undefined ? DEFAULT_JEV_PROSE_MAX_CHUNK_BYTES : Number(options.maxChunkBytes);
  if (!Number.isInteger(maxChunkBytes) || maxChunkBytes < 64) {
    throw new Error(`maxChunkBytes must be an integer >= 64, got: ${options.maxChunkBytes}`);
  }
  const normalizedFile = String(relFile || '').replaceAll('\\', '/');
  const scopeActiveOnly = options.scopeActiveOnly !== false;

  /** @type {Array<{ lineNo: number, line: string, inFence: boolean }>} */
  let lineEntries;
  if (scopeActiveOnly && normalizedFile === 'CHANGELOG.md') {
    lineEntries = extractActiveChangelogLines(text);
  } else if (scopeActiveOnly && normalizedFile === 'ROADMAP.md') {
    const cleanText = stripUnfencedHtmlComments(normalizeNewlines(text).split('\n')).join('\n');
    lineEntries = activeNarrativeLines(normalizedFile, cleanText);
  } else {
    const rawLines = stripUnfencedHtmlComments(normalizeNewlines(text).split('\n'));
    const fence = { inFence: false, char: '', len: 0 };
    lineEntries = [];
    for (let i = 0; i < rawLines.length; i++) {
      const wasInFence = fence.inFence;
      advanceFenceState(fence, rawLines[i]);
      lineEntries.push({ lineNo: i + 1, line: rawLines[i], inFence: wasInFence || fence.inFence });
    }
  }

  /** @type {NarrativeProseChunk[]} */
  const chunks = [];
  /** @type {Array<{ lineNo: number, text: string }>} */
  let para = [];

  const emitLineSlice = (entries) => {
    if (entries.length === 0) return;
    const joined = entries.map((e) => e.text).join('\n').trim();
    if (!joined) return;
    const bytes = Buffer.byteLength(joined, 'utf8');
    const startLine = entries[0].lineNo;
    const endLine = entries[entries.length - 1].lineNo;
    chunks.push({
      file: normalizedFile,
      startLine,
      endLine,
      lineRange: formatLineRange(startLine, endLine),
      text: joined,
      bytes,
    });
  };

  const flushParagraph = () => {
    if (para.length === 0) return;
    const currentPara = para;
    para = [];

    const fullText = currentPara.map((e) => e.text).join('\n').trim();
    if (!fullText) return;
    if (Buffer.byteLength(fullText, 'utf8') <= maxChunkBytes) {
      emitLineSlice(currentPara);
      return;
    }

    /** @type {Array<{ lineNo: number, text: string }>} */
    let acc = [];
    let accBytes = 0;
    for (const entry of currentPara) {
      const lineBytes = Buffer.byteLength(entry.text, 'utf8');
      if (lineBytes > maxChunkBytes) {
        emitLineSlice(acc);
        acc = [];
        accBytes = 0;
        for (const piece of splitLineByUtf8Bytes(entry.text, maxChunkBytes)) {
          const trimmedPiece = piece.trim();
          if (!trimmedPiece) continue;
          const pieceBytes = Buffer.byteLength(trimmedPiece, 'utf8');
          chunks.push({
            file: normalizedFile,
            startLine: entry.lineNo,
            endLine: entry.lineNo,
            lineRange: formatLineRange(entry.lineNo, entry.lineNo),
            text: trimmedPiece,
            bytes: pieceBytes,
          });
        }
        continue;
      }

      const sepBytes = acc.length > 0 ? 1 : 0;
      if (acc.length > 0 && accBytes + sepBytes + lineBytes > maxChunkBytes) {
        emitLineSlice(acc);
        acc = [entry];
        accBytes = lineBytes;
      } else {
        acc.push(entry);
        accBytes += sepBytes + lineBytes;
      }
    }
    emitLineSlice(acc);
  };

  for (const { lineNo, line, inFence } of lineEntries) {
    if (inFence) {
      flushParagraph();
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || isHorizontalRuleLine(trimmed) || isMarkdownTableSeparatorLine(trimmed) || REF_LINK_DEF_RE.test(trimmed)) {
      flushParagraph();
      continue;
    }
    para.push({ lineNo, text: line.trimEnd() });
  }
  flushParagraph();

  return chunks;
}

/**
 * Strictly list Git-tracked Markdown files (`git ls-files`). Never falls back to an untracked
 * filesystem walk so ignored/local files (such as `AGENTS.md` or `*.local.md`) can never be
 * uploaded to an external API.
 *
 * @param {string} absRoot
 * @param {{ runGit?: typeof spawnSync }} [options]
 * @returns {{ ok: true, files: string[], reason: null } | { ok: false, files: string[], reason: string }}
 */
export function listTrackedMarkdownFilesStrict(absRoot, options = {}) {
  if (!fs.existsSync(path.join(absRoot, '.git'))) {
    return {
      ok: false,
      files: [],
      reason: 'git metadata not found; refusing to upload untracked Markdown files',
    };
  }
  const runGit = options.runGit || spawnSync;
  const res = runGit('git', ['ls-files', '-z', '--', '*.md', '*.markdown'], {
    cwd: absRoot,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  if (res.error || res.status !== 0 || typeof res.stdout !== 'string') {
    return {
      ok: false,
      files: [],
      reason: 'git ls-files failed; refusing to upload untracked Markdown files',
    };
  }
  const files = res.stdout.split('\0').filter(Boolean).sort();
  return { ok: true, files, reason: null };
}

/**
 * Safely read a regular Markdown file inside `repoRoot` without following symlinks,
 * rejecting non-Markdown targets, oversized files (> `MAX_JEV_PROSE_FILE_BYTES`),
 * sensitive/local agent configs, and (for auto-discovery) resolved targets outside `trackedSet`.
 *
 * @param {string} absRoot
 * @param {string} realRoot
 * @param {string} relFile
 * @param {{ trackedSet?: Set<string> | null }} [opts]
 * @returns {{ ok: true, relPosix: string, text: string } | { ok: false, reason: string }}
 */
function readRepoMarkdownFileSafe(absRoot, realRoot, relFile, opts = {}) {
  if (typeof relFile !== 'string' || !relFile.trim()) {
    return { ok: false, reason: 'empty file path' };
  }
  const raw = relFile.trim();
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, reason: 'path contains control characters' };
  }
  if (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(raw)) {
    return { ok: false, reason: 'Windows drive path cannot resolve inside POSIX repo root' };
  }
  const normalized = process.platform === 'win32' ? raw : raw.replaceAll('\\', '/');
  if (!MARKDOWN_EXT_RE.test(normalized)) {
    return { ok: false, reason: `refusing non-Markdown file: ${redactJevText(raw)}` };
  }
  const candidate = path.resolve(absRoot, normalized);
  if (!isInsideDir(candidate, absRoot)) {
    return { ok: false, reason: `path escapes repository root: ${redactJevText(raw)}` };
  }

  let realTarget;
  try {
    realTarget = fs.realpathSync.native(candidate);
  } catch {
    return { ok: false, reason: `file not found: ${redactJevText(raw)}` };
  }
  if (!isInsideDir(realTarget, realRoot)) {
    return { ok: false, reason: `symlink resolves outside repository root: ${redactJevText(raw)}` };
  }

  const relPosix = path.relative(realRoot, realTarget).split(path.sep).join('/');
  if (!relPosix || !MARKDOWN_EXT_RE.test(relPosix)) {
    return { ok: false, reason: `resolved target is not a Markdown file: ${redactJevText(relPosix || raw)}` };
  }
  if (isSensitiveRelPath(relPosix)) {
    return { ok: false, reason: `refusing to read sensitive path: ${redactJevText(relPosix)}` };
  }
  if (opts.trackedSet && !opts.trackedSet.has(relPosix)) {
    return { ok: false, reason: `resolved target is not in tracked Markdown set: ${redactJevText(relPosix)}` };
  }

  // Open `candidate` directly with O_NOFOLLOW (never `realTarget`) so leaf symlinks are always rejected.
  const readRes = readRegularFileNoFollowSafe(candidate, {
    maxBytes: MAX_JEV_PROSE_FILE_BYTES,
    skipTruncated: true,
  });
  if (readRes.status !== 'ok') {
    return { ok: false, reason: `unable to read regular non-symlink file (${readRes.status}): ${relPosix}` };
  }
  if (readRes.truncated) {
    return { ok: false, reason: `file exceeds ${MAX_JEV_PROSE_FILE_BYTES}-byte Jev prose limit: ${relPosix}` };
  }
  return { ok: true, relPosix, text: readRes.raw };
}

/**
 * Collect and chunk tracked Markdown documents (plus optional draft release notes) under `repoRoot`.
 *
 * @param {string} repoRoot
 * @param {{
 *   files?: string[],
 *   draftReleaseNotes?: string | { file: string, text: string } | null,
 *   maxChunkBytes?: number,
 *   scopeActiveOnly?: boolean,
 *   runGit?: typeof spawnSync,
 * }} [options]
 */
export function collectNarrativeProseChunks(repoRoot, options = {}) {
  const absRoot = path.resolve(repoRoot);
  let realRoot = absRoot;
  try {
    realRoot = fs.realpathSync.native(absRoot);
  } catch {
    realRoot = absRoot;
  }

  const maxChunkBytes =
    options.maxChunkBytes === undefined ? DEFAULT_JEV_PROSE_MAX_CHUNK_BYTES : Number(options.maxChunkBytes);
  const scopeActiveOnly = options.scopeActiveOnly !== false;

  /** @type {string[]} */
  let candidateFiles;
  /** @type {Set<string> | null} */
  let trackedSet = null;
  if (Array.isArray(options.files)) {
    candidateFiles = [...options.files];
  } else {
    const tracked = listTrackedMarkdownFilesStrict(absRoot, { runGit: options.runGit });
    if (!tracked.ok) {
      return { files: [], chunks: [], skippedFiles: [], discoveryError: tracked.reason };
    }
    candidateFiles = tracked.files;
    trackedSet = new Set(tracked.files);
  }

  const seenFiles = new Set();
  /** @type {string[]} */
  const files = [];
  /** @type {NarrativeProseChunk[]} */
  const chunks = [];
  /** @type {Array<{ file: string, reason: string }>} */
  const skippedFiles = [];

  const appendFile = (relFile, fileTrackedSet) => {
    const readRes = readRepoMarkdownFileSafe(absRoot, realRoot, relFile, { trackedSet: fileTrackedSet });
    if (!readRes.ok) {
      skippedFiles.push({ file: String(relFile || ''), reason: readRes.reason });
      return;
    }
    if (seenFiles.has(readRes.relPosix)) return;
    seenFiles.add(readRes.relPosix);
    files.push(readRes.relPosix);
    chunks.push(
      ...chunkMarkdownParagraphs(readRes.relPosix, readRes.text, {
        maxChunkBytes,
        scopeActiveOnly,
      })
    );
  };

  for (const rel of candidateFiles) {
    appendFile(rel, trackedSet);
  }

  if (typeof options.draftReleaseNotes === 'string' && options.draftReleaseNotes.trim()) {
    appendFile(options.draftReleaseNotes.trim(), null);
  } else if (
    options.draftReleaseNotes &&
    typeof options.draftReleaseNotes === 'object' &&
    typeof options.draftReleaseNotes.text === 'string'
  ) {
    const draftFile =
      typeof options.draftReleaseNotes.file === 'string' && options.draftReleaseNotes.file.trim()
        ? options.draftReleaseNotes.file.trim().replaceAll('\\', '/')
        : 'RELEASE_NOTES.md';
    if (!seenFiles.has(draftFile)) {
      seenFiles.add(draftFile);
      files.push(draftFile);
      chunks.push(
        ...chunkMarkdownParagraphs(draftFile, options.draftReleaseNotes.text, {
          maxChunkBytes,
          scopeActiveOnly: false,
        })
      );
    }
  }

  return { files, chunks, skippedFiles, discoveryError: null };
}

/**
 * Build one TypeSafe System One (`/v1/systemone`) request payload classifying a batch of
 * Markdown chunks for `ai_writing_tell` and `possible_stale_claim`.
 *
 * @param {NarrativeProseChunk[]} batch
 * @param {{
 *   currentVersion?: string,
 *   previousVersion?: string | null,
 *   counts?: ReturnType<typeof getLiveRepoCounts>,
 * }} repoContext
 * @param {{ model?: string }} [options]
 */
export function buildJevProseRequestPayload(batch, repoContext = {}, options = {}) {
  const model = options.model || DEFAULT_JEV_MODEL;
  const counts = repoContext.counts;
  /** @type {Record<string, { file: string, lines: string, text: string }>} */
  const stateChunks = {};
  /** @type {Record<string, any>} */
  const questions = {};

  for (let i = 0; i < batch.length; i++) {
    const chunk = batch[i];
    const key = `c${i}`;
    stateChunks[key] = {
      file: chunk.file,
      lines: chunk.lineRange,
      text: chunk.text,
    };
    questions[`${key}__ai_writing_tell`] = {
      type: 'noul',
      instructions: JEV_PROSE_PROMPT.ai_writing_tell.questionTemplate.replaceAll('{key}', key),
      criteria: {
        true: JEV_PROSE_PROMPT.ai_writing_tell.criteria.true,
        false: JEV_PROSE_PROMPT.ai_writing_tell.criteria.false,
      },
    };
    questions[`${key}__possible_stale_claim`] = {
      type: 'noul',
      instructions: JEV_PROSE_PROMPT.possible_stale_claim.questionTemplate.replaceAll('{key}', key),
      criteria: {
        true: JEV_PROSE_PROMPT.possible_stale_claim.criteria.true,
        false: JEV_PROSE_PROMPT.possible_stale_claim.criteria.false,
      },
    };
  }

  return {
    model,
    state: {
      task: JEV_PROSE_PROMPT.task,
      repo_context: {
        current_version: repoContext.currentVersion || 'unknown',
        previous_version: repoContext.previousVersion || 'none',
        ...(counts
          ? {
              live_counts: {
                catalog_entries: counts.catalogEntries,
                harnesses: counts.harnesses,
                tier1_harnesses: counts.tier1Harnesses,
                desktop_apps: counts.desktopApps,
                themes: counts.themes,
                workflows: counts.workflows,
                cli_commands: counts.cliCommands,
              },
            }
          : {}),
      },
      chunks: stateChunks,
    },
    questions,
  };
}

/**
 * Partition prose chunks into bounded batches respecting both `batchSize` and `maxRequestBytes`.
 *
 * @param {NarrativeProseChunk[]} chunks
 * @param {{
 *   batchSize?: number,
 *   maxRequestBytes?: number,
 *   repoContext?: Parameters<typeof buildJevProseRequestPayload>[1],
 *   model?: string,
 * }} [options]
 * @returns {NarrativeProseChunk[][]}
 */
export function batchProseChunks(chunks, options = {}) {
  const batchSize = options.batchSize === undefined ? DEFAULT_JEV_PROSE_BATCH_SIZE : Number(options.batchSize);
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_JEV_PROSE_BATCH_SIZE) {
    throw new Error(`batchSize must be an integer between 1 and ${MAX_JEV_PROSE_BATCH_SIZE}, got: ${options.batchSize}`);
  }
  const maxRequestBytes =
    options.maxRequestBytes === undefined ? MAX_JEV_REQUEST_BYTES : Number(options.maxRequestBytes);
  if (!Number.isInteger(maxRequestBytes) || maxRequestBytes < 2048) {
    throw new Error(`maxRequestBytes must be an integer >= 2048, got: ${options.maxRequestBytes}`);
  }
  const repoContext = options.repoContext || {};
  const model = options.model || DEFAULT_JEV_MODEL;

  /** @type {NarrativeProseChunk[][]} */
  const batches = [];
  /** @type {NarrativeProseChunk[]} */
  let current = [];

  for (const chunk of chunks) {
    const standaloneBytes = Buffer.byteLength(
      JSON.stringify(buildJevProseRequestPayload([chunk], repoContext, { model })),
      'utf8'
    );
    if (standaloneBytes > maxRequestBytes) {
      throw new Error(
        `Single chunk serialized payload (${standaloneBytes} bytes) exceeds maxRequestBytes (${maxRequestBytes})`
      );
    }

    if (current.length === 0) {
      current = [chunk];
      continue;
    }

    const candidate = [...current, chunk];
    const fitsCount = candidate.length <= batchSize;
    const fitsBytes =
      Buffer.byteLength(JSON.stringify(buildJevProseRequestPayload(candidate, repoContext, { model })), 'utf8') <=
      maxRequestBytes;

    if (fitsCount && fitsBytes) {
      current = candidate;
    } else {
      batches.push(current);
      current = [chunk];
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Normalize caller-supplied fixture chunks and enforce the `<= maxChunkBytes` invariant.
 *
 * @param {Array<Partial<NarrativeProseChunk>>} rawChunks
 * @param {number} maxChunkBytes
 * @returns {NarrativeProseChunk[]}
 */
function normalizeProseChunks(rawChunks, maxChunkBytes) {
  /** @type {NarrativeProseChunk[]} */
  const out = [];
  for (const item of rawChunks) {
    if (!item || typeof item !== 'object') continue;
    const file = typeof item.file === 'string' && item.file.trim() ? item.file.trim().replaceAll('\\', '/') : 'fixture.md';
    const text = typeof item.text === 'string' ? normalizeNewlines(item.text).trim() : '';
    if (!text) continue;
    const startLine = Number.isInteger(item.startLine) && item.startLine >= 1 ? item.startLine : 1;
    const lineCount = text.split('\n').length;
    const endLine =
      Number.isInteger(item.endLine) && item.endLine >= startLine ? item.endLine : startLine + lineCount - 1;
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes <= maxChunkBytes) {
      out.push({
        file,
        startLine,
        endLine,
        lineRange: formatLineRange(startLine, endLine),
        text,
        bytes,
      });
      continue;
    }
    const split = chunkMarkdownParagraphs(file, text, { maxChunkBytes, scopeActiveOnly: false });
    const offset = startLine - 1;
    for (const piece of split) {
      const adjStart = piece.startLine + offset;
      const adjEnd = piece.endLine + offset;
      out.push({
        file,
        startLine: adjStart,
        endLine: adjEnd,
        lineRange: formatLineRange(adjStart, adjEnd),
        text: piece.text,
        bytes: piece.bytes,
      });
    }
  }
  return out;
}

/**
 * Read a JSON response body with a strict byte cap and abort racing.
 *
 * @param {Response | Record<string, any>} response
 * @param {(work: Promise<any>) => Promise<any>} raceWithAbort
 * @param {number} maxBytes
 */
async function readBoundedJsonResponse(response, raceWithAbort, maxBytes) {
  if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    const parts = [];
    let total = 0;
    const streamRead = (async () => {
      for await (const chunk of response.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          Promise.resolve(response.body.cancel?.()).catch(() => {
            // Best-effort cancellation after exceeding byte budget.
          });
          throw Object.assign(new Error(`Jev response exceeded ${maxBytes} bytes`), { code: 'ERR_RESPONSE_TOO_LARGE' });
        }
        parts.push(buf);
      }
      return JSON.parse(Buffer.concat(parts).toString('utf8'));
    })();
    return raceWithAbort(streamRead);
  }
  if (typeof response.text === 'function') {
    const raw = await raceWithAbort(Promise.resolve(response.text()));
    if (typeof raw !== 'string') {
      throw new Error('Jev response text was not a string');
    }
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
      throw Object.assign(new Error(`Jev response exceeded ${maxBytes} bytes`), { code: 'ERR_RESPONSE_TOO_LARGE' });
    }
    return JSON.parse(raw);
  }
  if (typeof response.json === 'function') {
    return raceWithAbort(Promise.resolve(response.json()));
  }
  throw new Error('Jev response had no readable body');
}

/**
 * Execute one Jev batch request with a bounded timeout (`10s` default) and fail-open error classification.
 *
 * @param {string} endpoint
 * @param {string} apiKey
 * @param {string} payloadStr
 * @param {{ fetchImpl: typeof fetch, timeoutMs: number, signal?: AbortSignal }} opts
 */
async function postJevProseBatch(endpoint, apiKey, payloadStr, { fetchImpl, timeoutMs, signal }) {
  const controller = new AbortController();
  let timedOut = false;
  /** @type {(err: Error) => void} */
  let rejectAbort = () => {};
  const abortPromise = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  abortPromise.catch(() => {
    // Expected when the request completes before timeout/abort.
  });

  const timer = setTimeout(() => {
    timedOut = true;
    const timeoutErr = Object.assign(new Error(`Jev request timed out after ${timeoutMs}ms`), { name: 'TimeoutError' });
    controller.abort(timeoutErr);
    rejectAbort(timeoutErr);
  }, timeoutMs);

  const onExternalAbort = () => {
    const rawReason = signal?.reason;
    const msg = rawReason instanceof Error ? rawReason.message : 'Request aborted';
    const abortErr = Object.assign(new Error(msg, rawReason !== undefined ? { cause: rawReason } : undefined), {
      name: 'AbortError',
    });
    controller.abort(abortErr);
    rejectAbort(abortErr);
  };

  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      return { ok: false, apiCalled: false, reason: 'api_error', detail: 'Request aborted before dispatch' };
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const raceWithAbort = (work) => {
    work.catch(() => {
      // Suppress late rejection if timeout/abort settles the race first.
    });
    return Promise.race([work, abortPromise]);
  };

  try {
    const response = await raceWithAbort(
      Promise.resolve().then(() =>
        fetchImpl(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: payloadStr,
          signal: controller.signal,
        })
      )
    );

    if (!response || typeof response.ok !== 'boolean') {
      return {
        ok: false,
        apiCalled: true,
        reason: 'invalid_api_response',
        detail: 'Jev fetch returned an invalid response object',
      };
    }

    if (!response.ok) {
      controller.abort();
      // Cancel unused HTTP error body non-blocking so a stalled stream cancel never hangs past timeoutMs.
      Promise.resolve(response.body?.cancel?.()).catch(() => {
        // Best-effort cancellation of unused HTTP error body.
      });
      const status = Number(response.status);
      const statusText = Number.isInteger(status) && status >= 100 && status <= 599 ? `HTTP ${status}` : 'an HTTP error';
      return {
        ok: false,
        apiCalled: true,
        reason: 'api_http_error',
        detail: `Jev API returned ${statusText}`,
      };
    }

    let data;
    try {
      data = await readBoundedJsonResponse(response, raceWithAbort, MAX_JEV_RESPONSE_BYTES);
    } catch (err) {
      if (timedOut || controller.signal.aborted) throw err;
      const detail =
        err?.code === 'ERR_RESPONSE_TOO_LARGE'
          ? `Jev response exceeded ${MAX_JEV_RESPONSE_BYTES} bytes`
          : 'Failed to parse Jev JSON response';
      return { ok: false, apiCalled: true, reason: 'invalid_api_response', detail };
    }

    if (
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      !data.answers ||
      typeof data.answers !== 'object' ||
      Array.isArray(data.answers)
    ) {
      return {
        ok: false,
        apiCalled: true,
        reason: 'invalid_api_response',
        detail: 'Jev response missing valid answers map',
      };
    }

    return { ok: true, apiCalled: true, data };
  } catch (err) {
    const errName = /** @type {Error} */ (err)?.name;
    if (timedOut || errName === 'TimeoutError') {
      return {
        ok: false,
        apiCalled: true,
        reason: 'api_timeout',
        detail: `Jev request timed out after ${timeoutMs}ms`,
      };
    }
    if (signal?.aborted || errName === 'AbortError') {
      return {
        ok: false,
        apiCalled: true,
        reason: 'api_timeout',
        detail: `Jev request aborted (${redactJevText(err, apiKey)})`,
      };
    }
    return {
      ok: false,
      apiCalled: true,
      reason: 'api_error',
      detail: `Jev request failed: ${redactJevText(err, apiKey)}`,
    };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Run the opt-in advisory Jev (`jev-1.14.0`) doc-freshness and AI-writing-tell pre-filter.
 *
 * Strictly advisory and fail-open: never weakens deterministic checks, disables cleanly when
 * `TYPESAFE_API_KEY` is absent, and emits a redacted warning on API/timeout errors.
 *
 * @param {string} repoRoot
 * @param {{
 *   version?: string,
 *   changelogText?: string,
 *   previousVersion?: string | null,
 *   files?: string[],
 *   draftReleaseNotes?: string | { file: string, text: string } | null,
 *   chunks?: Array<Partial<NarrativeProseChunk>>,
 *   liveCounts?: Parameters<typeof getLiveRepoCounts>[1],
 *   apiKey?: string,
 *   env?: Record<string, string | undefined>,
 *   endpoint?: string,
 *   model?: string,
 *   threshold?: number,
 *   timeoutMs?: number,
 *   maxChunkBytes?: number,
 *   batchSize?: number,
 *   scopeActiveOnly?: boolean,
 *   fetchImpl?: typeof fetch,
 *   signal?: AbortSignal,
 * }} [options]
 */
export async function runJevProsePrefilter(repoRoot, options = {}) {
  const absRoot = path.resolve(repoRoot);
  const threshold = options.threshold === undefined ? DEFAULT_JEV_PROSE_THRESHOLD : Number(options.threshold);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold >= 1) {
    throw new Error(`threshold must be a finite number in [0, 1), got: ${options.threshold}`);
  }

  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_JEV_PROSE_TIMEOUT_MS : Number(options.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be a positive finite number <= ${MAX_TIMEOUT_MS}, got: ${options.timeoutMs}`);
  }

  const maxChunkBytes =
    options.maxChunkBytes === undefined ? DEFAULT_JEV_PROSE_MAX_CHUNK_BYTES : Number(options.maxChunkBytes);
  if (!Number.isInteger(maxChunkBytes) || maxChunkBytes < 64) {
    throw new Error(`maxChunkBytes must be an integer >= 64, got: ${options.maxChunkBytes}`);
  }

  const batchSize = options.batchSize === undefined ? DEFAULT_JEV_PROSE_BATCH_SIZE : Number(options.batchSize);
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_JEV_PROSE_BATCH_SIZE) {
    throw new Error(`batchSize must be an integer between 1 and ${MAX_JEV_PROSE_BATCH_SIZE}, got: ${options.batchSize}`);
  }

  const requestedModel =
    typeof options.model === 'string' && options.model.trim() ? options.model.trim() : DEFAULT_JEV_MODEL;
  if (!SAFE_MODEL_RE.test(requestedModel)) {
    throw new Error(`Invalid Jev model identifier: ${redactJevText(requestedModel)}`);
  }

  const endpoint = validateJevEndpointUrl(options.endpoint || DEFAULT_JEV_ENDPOINT);
  const env = options.env || process.env;
  const rawApiKey = options.apiKey !== undefined ? options.apiKey : env[TYPESAFE_API_KEY_ENV];
  const apiKey = typeof rawApiKey === 'string' ? rawApiKey.trim() : '';

  let version = typeof options.version === 'string' ? options.version.trim() : '';
  if (!version) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(absRoot, 'package.json'), 'utf8'));
      version = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
    } catch {
      version = '';
    }
  }

  let changelogText = typeof options.changelogText === 'string' ? options.changelogText : '';
  if (!changelogText) {
    try {
      changelogText = fs.readFileSync(path.join(absRoot, 'CHANGELOG.md'), 'utf8');
    } catch {
      changelogText = '';
    }
  }

  const previousVersion =
    options.previousVersion !== undefined
      ? options.previousVersion
      : version && changelogText
        ? extractPreviousReleaseVersion(changelogText, version)
        : null;

  const counts = getLiveRepoCounts(absRoot, options.liveCounts);

  /** @type {NarrativeProseChunk[]} */
  let chunks;
  /** @type {string[]} */
  let checkedFiles;
  /** @type {Array<{ file: string, reason: string }>} */
  let skippedFiles = [];
  /** @type {string | null} */
  let discoveryError = null;

  if (Array.isArray(options.chunks)) {
    chunks = normalizeProseChunks(options.chunks, maxChunkBytes);
    checkedFiles = Array.from(new Set(chunks.map((c) => c.file))).sort();
  } else {
    const collected = collectNarrativeProseChunks(absRoot, {
      files: options.files,
      draftReleaseNotes: options.draftReleaseNotes,
      maxChunkBytes,
      scopeActiveOnly: options.scopeActiveOnly,
      runGit: options.runGit,
    });
    chunks = collected.chunks;
    checkedFiles = collected.files;
    skippedFiles = collected.skippedFiles;
    discoveryError = collected.discoveryError;
  }

  if (discoveryError) {
    return {
      ok: true,
      advisory: true,
      model: requestedModel,
      endpoint,
      threshold,
      checkedFiles: 0,
      files: [],
      skippedFiles,
      totalChunks: 0,
      evaluatedChunks: 0,
      batchesAttempted: 0,
      batchesSucceeded: 0,
      apiCalled: false,
      degraded: true,
      degradedReason: 'tracked_files_unavailable',
      warning: `jev-prose: ${discoveryError}; skipping advisory pre-filter (fail-open)`,
      usage: null,
      flagged: [],
    };
  }

  if (!apiKey) {
    return {
      ok: true,
      advisory: true,
      model: requestedModel,
      endpoint,
      threshold,
      checkedFiles: checkedFiles.length,
      files: checkedFiles,
      skippedFiles,
      totalChunks: chunks.length,
      evaluatedChunks: 0,
      batchesAttempted: 0,
      batchesSucceeded: 0,
      apiCalled: false,
      degraded: true,
      degradedReason: 'missing_api_key',
      warning: `jev-prose: ${TYPESAFE_API_KEY_ENV} is not set; skipping advisory pre-filter (fail-open)`,
      usage: null,
      flagged: [],
    };
  }

  if (chunks.length === 0) {
    return {
      ok: true,
      advisory: true,
      model: requestedModel,
      endpoint,
      threshold,
      checkedFiles: checkedFiles.length,
      files: checkedFiles,
      skippedFiles,
      totalChunks: 0,
      evaluatedChunks: 0,
      batchesAttempted: 0,
      batchesSucceeded: 0,
      apiCalled: false,
      degraded: skippedFiles.length > 0,
      degradedReason: skippedFiles.length > 0 ? 'skipped_files' : null,
      warning:
        skippedFiles.length > 0
          ? `jev-prose: skipped ${skippedFiles.length} unreadable/unsafe Markdown file(s)`
          : null,
      usage: null,
      flagged: [],
    };
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return {
      ok: true,
      advisory: true,
      model: requestedModel,
      endpoint,
      threshold,
      checkedFiles: checkedFiles.length,
      files: checkedFiles,
      skippedFiles,
      totalChunks: chunks.length,
      evaluatedChunks: 0,
      batchesAttempted: 0,
      batchesSucceeded: 0,
      apiCalled: false,
      degraded: true,
      degradedReason: 'api_error',
      warning: 'jev-prose: global fetch is unavailable; skipping advisory pre-filter (fail-open)',
      usage: null,
      flagged: [],
    };
  }

  const repoContext = { currentVersion: version, previousVersion, counts };
  const batches = batchProseChunks(chunks, { batchSize, repoContext, model: requestedModel });

  /** @type {JevProseFlaggedTarget[]} */
  const flagged = [];
  let responseModel = requestedModel;
  let evaluatedChunks = 0;
  let batchesAttempted = 0;
  let batchesSucceeded = 0;
  let apiCalled = false;
  let degraded = false;
  let degradedReason = null;
  let warning = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let hasUsage = false;

  for (let bIdx = 0; bIdx < batches.length; bIdx++) {
    const batch = batches[bIdx];
    const payload = buildJevProseRequestPayload(batch, repoContext, { model: requestedModel });
    const payloadStr = JSON.stringify(payload);
    batchesAttempted++;

    const res = await postJevProseBatch(endpoint, apiKey, payloadStr, {
      fetchImpl,
      timeoutMs,
      signal: options.signal,
    });
    if (res.apiCalled) apiCalled = true;

    if (!res.ok) {
      degraded = true;
      degradedReason = res.reason;
      warning = `jev-prose: ${res.detail} on batch ${bIdx + 1}/${batches.length}; failing open (${evaluatedChunks}/${chunks.length} chunk(s) evaluated)`;
      break;
    }

    batchesSucceeded++;
    const data = res.data;
    const rawModel = typeof data.model === 'string' ? data.model.trim() : '';
    if (rawModel && SAFE_MODEL_RE.test(rawModel)) {
      responseModel = rawModel;
    }
    if (
      data.usage &&
      typeof data.usage === 'object' &&
      Number.isInteger(data.usage.input_tokens) &&
      data.usage.input_tokens >= 0 &&
      Number.isInteger(data.usage.output_tokens) &&
      data.usage.output_tokens >= 0
    ) {
      hasUsage = true;
      inputTokens += data.usage.input_tokens;
      outputTokens += data.usage.output_tokens;
    }

    let missingAnswers = 0;
    for (let i = 0; i < batch.length; i++) {
      const chunk = batch[i];
      const key = `c${i}`;
      /** @type {{ ai_writing_tell: number | null, possible_stale_claim: number | null }} */
      const scores = { ai_writing_tell: null, possible_stale_claim: null };
      let anyValid = false;

      for (const label of JEV_PROSE_LABELS) {
        const qKey = `${key}__${label}`;
        const ans = Object.prototype.hasOwnProperty.call(data.answers, qKey) ? data.answers[qKey] : null;
        if (
          ans &&
          typeof ans === 'object' &&
          ans.type === 'noul' &&
          typeof ans.noul === 'number' &&
          Number.isFinite(ans.noul) &&
          ans.noul >= 0 &&
          ans.noul <= 1
        ) {
          scores[label] = ans.noul;
          anyValid = true;
        } else {
          missingAnswers++;
        }
      }

      if (anyValid) {
        evaluatedChunks++;
      }

      const labels = JEV_PROSE_LABELS.filter((label) => typeof scores[label] === 'number' && scores[label] > threshold);
      if (labels.length > 0) {
        const maxScore = Math.max(...labels.map((label) => /** @type {number} */ (scores[label])));
        flagged.push({
          target: `${chunk.file}:${chunk.lineRange}`,
          file: chunk.file,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          lineRange: chunk.lineRange,
          labels,
          scores,
          maxScore,
          preview: sanitizePreview(chunk.text),
        });
      }
    }

    if (missingAnswers > 0 && !degraded) {
      degraded = true;
      degradedReason = 'incomplete_api_response';
      warning = `jev-prose: Jev response omitted or returned invalid Noul scores for ${missingAnswers} question(s) in batch ${bIdx + 1}/${batches.length}; failing open`;
    }
  }

  flagged.sort((a, b) => a.file.localeCompare(b.file) || a.startLine - b.startLine || a.endLine - b.endLine);

  if (!warning && skippedFiles.length > 0) {
    degraded = true;
    degradedReason = 'skipped_files';
    warning = `jev-prose: skipped ${skippedFiles.length} unreadable/unsafe Markdown file(s)`;
  }

  return {
    ok: true,
    advisory: true,
    model: responseModel,
    endpoint,
    threshold,
    checkedFiles: checkedFiles.length,
    files: checkedFiles,
    skippedFiles,
    totalChunks: chunks.length,
    evaluatedChunks,
    batchesAttempted,
    batchesSucceeded,
    apiCalled,
    degraded,
    degradedReason,
    warning,
    usage: hasUsage ? { input_tokens: inputTokens, output_tokens: outputTokens } : null,
    flagged,
  };
}

/**
 * Format a compact JSON shortlist object suitable for release agents (`RELEASE*`).
 *
 * @param {Awaited<ReturnType<typeof runJevProsePrefilter>>} report
 */
export function formatJevProseShortlistJson(report) {
  return {
    advisory: true,
    model: report.model,
    threshold: report.threshold,
    degraded: report.degraded,
    degradedReason: report.degradedReason,
    warning: report.warning,
    checkedFiles: report.checkedFiles,
    totalChunks: report.totalChunks,
    evaluatedChunks: report.evaluatedChunks,
    flaggedCount: report.flagged.length,
    flagged: report.flagged.map((item) => ({
      target: item.target,
      file: item.file,
      lineRange: item.lineRange,
      labels: item.labels,
      scores: item.scores,
      preview: item.preview,
    })),
  };
}

/**
 * Format a concise text shortlist of flagged `file:lineRange` targets above threshold.
 *
 * @param {Awaited<ReturnType<typeof runJevProsePrefilter>>} report
 * @returns {string}
 */
export function formatJevProseShortlistText(report) {
  if (!report.flagged || report.flagged.length === 0) {
    if (report.degraded && report.warning) {
      return `Advisory Jev prose pre-filter degraded: ${report.warning}`;
    }
    return `No Markdown paragraphs flagged above ${report.threshold.toFixed(2)} (${report.evaluatedChunks} chunk(s) across ${report.checkedFiles} file(s)).`;
  }
  const lines = [
    `Advisory Jev prose shortlist (${report.flagged.length} target(s) > ${report.threshold.toFixed(2)} across ${report.checkedFiles} file(s)):`,
  ];
  for (const item of report.flagged) {
    const scoreParts = item.labels.map((label) => {
      const val = item.scores[label];
      return `${label}=${typeof val === 'number' ? val.toFixed(2) : 'n/a'}`;
    });
    lines.push(`  - ${item.target} [${scoreParts.join(', ')}] "${item.preview}"`);
  }
  return lines.join('\n');
}
