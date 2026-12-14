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
import { BUILTIN_THEMES } from '../../src/themes.js';
import { SEMVER_RE, advanceFenceState } from '../extract-release-notes.mjs';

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
