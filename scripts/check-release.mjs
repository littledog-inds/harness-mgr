#!/usr/bin/env node
import fs from 'node:fs';
import { needsSnapshot, snapshotFiles, verifySnapshot } from './sync-data-snapshots.mjs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildExternalEnv,
  getPathEnvValue,
  isInsideDir,
  resolveExternalNodeTool,
  resolveExternalTool,
} from './external-tool.mjs';
import {
  SEMVER_RE,
  advanceFenceState,
  assertValidRepoSlug,
  extractPrevTagFromChangelog,
  isChangelogFooterDefLine,
  parseMarkdownLinkDefLine,
  parseRepoSlugFromPackage,
  selectPublishedPredecessor,
  stripUnfencedHtmlComments,
} from './extract-release-notes.mjs';
import { snapshotErrorMessage, syncKnowledgeSnapshot } from './sync-knowledge-snapshot.mjs';
import { DEFAULT_CONFIG } from '../src/config.js';
import { checkScreenshotsFreshness } from './capture-screenshot.mjs';
import { checkTrustIndex } from './generate-trust-index.mjs';
import {
  TYPESAFE_API_KEY_ENV,
  checkNarrativeDocFreshness,
  formatJevProseShortlistJson,
  formatJevProseShortlistText,
  redactJevText,
  runJevProsePrefilter,
} from './lib/narrative-freshness.mjs';
import {
  evaluateDoctorRuleFreshness,
  formatDoctorRuleFreshnessSummary,
} from '../src/doctor/rule-quality.js';
import {
  GENERIC_SECRET_SCANNING_TYPES,
  GENERIC_SECRET_SCANNING_TYPES_QUERY,
  dedupeSecretScanningAlerts,
} from './lib/secret-scanning-types.mjs';

export {
  checkScreenshotsFreshness,
  checkNarrativeDocFreshness,
  runJevProsePrefilter,
  GENERIC_SECRET_SCANNING_TYPES,
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const WINGET_MANIFEST_FILES = Object.freeze([
  'packaging/winget/manifests/LittleDogInds.HarnessManager.yaml',
  'packaging/winget/manifests/LittleDogInds.HarnessManager.locale.en-US.yaml',
  'packaging/winget/manifests/LittleDogInds.HarnessManager.installer.yaml',
]);

export const REQUIRED_PACK_FILES = Object.freeze([
  'package.json',
  'bin/hm.js',
  'catalog/registry.json',
  'skills/hm/SKILL.md',
  'man/hm.1',
  'README.md',
  'LICENSE',
  'CHANGELOG.md',
]);

export const DISALLOWED_PACK_PREFIXES = Object.freeze([
  'test/',
  'docs/',
  'scripts/',
  '.github/',
  '.git/',
  'memory-bank/',
]);

const DISALLOWED_PACK_BASENAMES = new Set([
  'agents.md',
  'agents.local.md',
  'agents.override.md',
  'claude.md',
  'claude.local.md',
  'gemini.md',
  'soul.md',
  '.cursorrules',
  '.windsurfrules',
  '.clinerules',
  '.env',
]);
const DISALLOWED_PACK_DIR_SEGMENTS = new Set([
  '.agents',
  'memory-bank',
  '.claude',
  '.codex',
  '.cursor',
  '.opencode',
  '.gemini',
  '.hermes',
  '.grok',
  '.goose',
  '.cline',
  '.windsurf',
  '.herdr',
  '.pi',
  '.superpowers',
  '.worktrees',
  'worktrees',
]);
const DISALLOWED_PACK_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx'];

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const H2_BRACKET_RE = /^ {0,3}##\s+\[([^\]]+)\](?:\s*-\s*(\S+))?\s*$/;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const SUBPROCESS_TIMEOUT_MS = 30_000;
// Packing the full release on a busy Windows runner takes longer than a gh request.
const NPM_PACK_TIMEOUT_MS = 120_000;

export function isValidSemver(raw) {
  return typeof raw === 'string' && SEMVER_RE.test(raw.trim());
}

export function isValidIsoDate(raw) {
  if (typeof raw !== 'string') return false;
  const match = ISO_DATE_RE.exec(raw.trim());
  if (!match) return false;
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Parse the top release heading in CHANGELOG.md (first `## [...]` after `## [Unreleased]`).
 *
 * @param {string} changelogText
 */
export function parseTopChangelogRelease(changelogText) {
  const lines = String(changelogText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const fence = { inFence: false, char: '', len: 0 };
  let topIdx = -1;
  let version = null;
  let date = null;

  for (let i = 0; i < lines.length; i++) {
    const wasInFence = fence.inFence;
    advanceFenceState(fence, lines[i]);
    if (wasInFence || fence.inFence) continue;
    const match = H2_BRACKET_RE.exec(lines[i]);
    if (!match) continue;
    if (match[1].toLowerCase() === 'unreleased') continue;
    topIdx = i;
    version = match[1];
    date = match[2] || null;
    break;
  }

  if (topIdx === -1) {
    return { found: false, version: null, date: null, body: '' };
  }

  const bodyLines = [];
  const bodyFence = { inFence: false, char: '', len: 0 };
  for (let i = topIdx + 1; i < lines.length; i++) {
    const wasInFence = bodyFence.inFence;
    advanceFenceState(bodyFence, lines[i]);
    if (!wasInFence && !bodyFence.inFence) {
      if (/^ {0,3}##\s+\[/.test(lines[i]) || isChangelogFooterDefLine(lines[i])) {
        break;
      }
    }
    bodyLines.push(lines[i]);
  }

  return {
    found: true,
    version,
    date,
    body: bodyLines.join('\n').trim(),
  };
}

const COMMONMARK_PUNCT_ESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;
const ALLOWED_PACK_FILES = new Set([...REQUIRED_PACK_FILES, 'PRIVACY.md']);
const ALLOWED_PACK_RUNTIME_RE = /^(?:bin\/[^/]+\.(?:m?js)|src\/(?:[^/]+\/)*[^/]+\.(?:m?js))$/;
const ALLOWED_SNAPSHOT_FILES = new Set(snapshotFiles);
const ALLOWED_PACK_MAN_RE = /^man\/[a-z0-9._-]+\.[1-9]$/;
const ALLOWED_PACK_TYPES_RE = /^types\/[a-z-]+\.d\.ts$/;

/**
 * Parse a single top-level (column-0) YAML scalar value for `key`, handling
 * single-quoted, double-quoted, and plain scalars with optional inline `# comment`.
 * Ignores indented keys (e.g. inside multiline block scalars).
 *
 * @param {string} yamlText
 * @param {string} key
 * @returns {{ found: boolean, value: string | null, duplicate: boolean }}
 */
export function extractTopLevelYamlScalar(yamlText, key) {
  const lines = String(yamlText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const prefix = `${key}:`;
  const values = [];

  for (const line of lines) {
    if (!line.startsWith(prefix)) continue;
    const afterColon = line.slice(prefix.length);
    // YAML requires whitespace or end-of-line after the mapping `:` separator
    if (afterColon.length > 0 && afterColon[0] !== ' ' && afterColon[0] !== '\t') {
      continue;
    }
    const rawRest = afterColon.trim();
    if (!rawRest) {
      values.push('');
      continue;
    }
    if (rawRest.startsWith('\'')) {
      let val = '';
      let i = 1;
      let closed = false;
      while (i < rawRest.length) {
        if (rawRest[i] === '\'' && rawRest[i + 1] === '\'') {
          val += '\'';
          i += 2;
          continue;
        }
        if (rawRest[i] === '\'') {
          closed = true;
          i++;
          break;
        }
        val += rawRest[i++];
      }
      const trailing = rawRest.slice(i);
      const validTrailing = closed && /^(?:[ \t]+#.*|[ \t]*)$/.test(trailing);
      values.push(validTrailing ? val : null);
    } else if (rawRest.startsWith('"')) {
      let val = '';
      let i = 1;
      let closed = false;
      while (i < rawRest.length) {
        if (rawRest[i] === '\\' && i + 1 < rawRest.length) {
          val += rawRest[i + 1];
          i += 2;
          continue;
        }
        if (rawRest[i] === '"') {
          closed = true;
          i++;
          break;
        }
        val += rawRest[i++];
      }
      const trailing = rawRest.slice(i);
      const validTrailing = closed && /^(?:[ \t]+#.*|[ \t]*)$/.test(trailing);
      values.push(validTrailing ? val : null);
    } else {
      // Plain YAML scalar: strip inline `# comment` preceded by whitespace
      const commentIdx = rawRest.search(/\s+#/);
      const scalar = commentIdx >= 0 ? rawRest.slice(0, commentIdx).trim() : rawRest;
      values.push(scalar);
    }
  }

  return {
    found: values.length > 0,
    value: values.length > 0 ? values[0] : null,
    duplicate: values.length > 1,
  };
}

/**
 * Check version synchronization across `package.json`, `CHANGELOG.md`, and all 3 WinGet manifests.
 *
 * @param {{
 *   pkgVersion: string,
 *   changelogText: string,
 *   wingetManifests: Array<{ file: string, content: string }>,
 * }} input
 */
export function checkVersionSync(input) {
  const errors = [];
  const pkgVersion = typeof input?.pkgVersion === 'string' ? input.pkgVersion.trim() : '';

  if (!isValidSemver(pkgVersion)) {
    errors.push(`package.json: invalid semver version "${pkgVersion}"`);
  }

  const top = parseTopChangelogRelease(input?.changelogText || '');
  if (!top.found) {
    errors.push('CHANGELOG.md: no dated release heading found (expected "## [X.Y.Z] - YYYY-MM-DD")');
  } else {
    if (pkgVersion && top.version !== pkgVersion) {
      errors.push(`CHANGELOG.md: top release heading is [${top.version}], expected [${pkgVersion}]`);
    }
    if (!top.date || !isValidIsoDate(top.date)) {
      errors.push(`CHANGELOG.md: top release [${top.version}] has invalid calendar ISO date "${top.date || ''}"`);
    }
    if (!top.body) {
      errors.push(`CHANGELOG.md: top release [${top.version}] section body is empty`);
    }
  }

  const manifests = Array.isArray(input?.wingetManifests) ? input.wingetManifests : [];
  if (manifests.length !== WINGET_MANIFEST_FILES.length) {
    errors.push(`WinGet manifests: expected ${WINGET_MANIFEST_FILES.length} files, got ${manifests.length}`);
  }
  for (const manifest of manifests) {
    const parsed = extractTopLevelYamlScalar(manifest.content || '', 'PackageVersion');
    if (!parsed.found) {
      errors.push(`${manifest.file}: missing top-level PackageVersion field`);
    } else if (parsed.duplicate) {
      errors.push(`${manifest.file}: duplicate top-level PackageVersion field`);
    } else if (pkgVersion && parsed.value !== pkgVersion) {
      errors.push(`${manifest.file}: PackageVersion is "${parsed.value}", expected "${pkgVersion}"`);
    }
  }

  return { ok: errors.length === 0, version: pkgVersion, date: top.date, errors };
}

/**
 * Validate `[Unreleased]` and `[<version>]` bottom compare links in `CHANGELOG.md`
 * using `new URL(...)` (no substring URL matching).
 *
 * @param {string} changelogText
 * @param {string} version
 * @param {string} repoSlug
 * @param {boolean} [allowMissingVersionLink] The caller must resolve a published ancestor if omitted.
 */
export function checkChangelogCompareLinks(changelogText, version, repoSlug, allowMissingVersionLink = false) {
  const errors = [];
  const defs = new Map();
  const counts = new Map();
  const rawLines = String(changelogText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const lines = stripUnfencedHtmlComments(rawLines);
  const fence = { inFence: false, char: '', len: 0 };
  const releaseHeadings = [];
  const versionKey = String(version || '').toLowerCase();

  for (const rawLine of lines) {
    const wasInFence = fence.inFence;
    advanceFenceState(fence, rawLine);
    if (wasInFence || fence.inFence) continue;

    const h2 = H2_BRACKET_RE.exec(rawLine);
    if (h2 && h2[1].toLowerCase() !== 'unreleased' && isValidSemver(h2[1])) {
      releaseHeadings.push(h2[1]);
      continue;
    }

    const def = parseMarkdownLinkDefLine(rawLine);
    const label = /^ {0,3}\[([^\]]+)\]:/.exec(rawLine)?.[1]?.trim().toLowerCase();
    if (label === versionKey && def?.label.toLowerCase() !== versionKey) {
      errors.push(`CHANGELOG.md: invalid [${version}] compare link definition. Put the URL on the same line.`);
    }
    if (def) {
      const key = def.label.toLowerCase();
      counts.set(key, (counts.get(key) || 0) + 1);
      // Keep first definition to match GitHub Markdown and extractPrevTagFromChangelog
      if (!defs.has(key)) {
        defs.set(key, def.target);
      }
    }
  }

  const targetIdx = releaseHeadings.indexOf(version);
  const expectedPrevVersion =
    targetIdx >= 0 && targetIdx + 1 < releaseHeadings.length ? releaseHeadings[targetIdx + 1] : null;

  if ((counts.get('unreleased') || 0) > 1) {
    errors.push('CHANGELOG.md: duplicate [Unreleased] compare link definition');
  }
  if (versionKey && (counts.get(versionKey) || 0) > 1) {
    errors.push(`CHANGELOG.md: duplicate [${version}] compare link definition`);
  }

  const expectedComparePrefix = `/${repoSlug}/compare/`;

  const unreleasedRaw = defs.get('unreleased');
  if (!unreleasedRaw) {
    errors.push('CHANGELOG.md: missing bottom [Unreleased] compare link definition');
  } else {
    let parsed;
    try {
      parsed = new URL(unreleasedRaw);
    } catch {
      parsed = null;
    }
    const expectedPath = `${expectedComparePrefix}v${version}...HEAD`;
    if (
      !parsed ||
      parsed.origin !== 'https://github.com' ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== expectedPath ||
      parsed.search ||
      parsed.hash
    ) {
      errors.push(
        `CHANGELOG.md: [Unreleased] link "${unreleasedRaw}" does not match https://github.com${expectedPath}`
      );
    }
  }

  const versionRaw = defs.get(versionKey);
  if (!versionRaw) {
    if (!allowMissingVersionLink) errors.push(`CHANGELOG.md: missing bottom [${version}] compare link definition`);
  } else {
    let parsed;
    try {
      parsed = new URL(versionRaw);
    } catch {
      parsed = null;
    }
    let validVersionLink = false;
    if (
      parsed &&
      parsed.origin === 'https://github.com' &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      parsed.pathname.startsWith(expectedComparePrefix)
    ) {
      const range = parsed.pathname.slice(expectedComparePrefix.length);
      const sepIdx = range.indexOf('...');
      if (sepIdx > 0) {
        const prevPart = range.slice(0, sepIdx);
        const curPart = range.slice(sepIdx + 3);
        if (
          prevPart.startsWith('v') &&
          isValidSemver(prevPart.slice(1)) &&
          curPart === `v${version}` &&
          prevPart !== curPart
        ) {
          if (expectedPrevVersion && prevPart !== `v${expectedPrevVersion}`) {
            errors.push(
              `CHANGELOG.md: [${version}] compare predecessor "${prevPart}" does not match previous release heading "v${expectedPrevVersion}"`
            );
          }
          validVersionLink = true;
        }
      }
    }
    if (!validVersionLink) {
      errors.push(
        `CHANGELOG.md: [${version}] link "${versionRaw}" must match https://github.com${expectedComparePrefix}v<prev>...v${version}`
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Strip fenced code blocks and mask inline code spans so Markdown link extraction
 * ignores code examples while preserving line numbers.
 *
 * @param {string} markdown
 * @returns {string[]}
 */
function stripCodeFromMarkdownLines(markdown) {
  const rawLines = String(markdown || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let prevWasBlank = true;
  let inIndentedCode = false;
  let inListContext = false;

  for (const line of rawLines) {
    const trimmedStart = line.replace(/^ {0,3}/, '');
    if (!inFence) {
      const openMatch = /^(`{3,}|~{3,})/.exec(trimmedStart);
      if (openMatch) {
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        inIndentedCode = false;
        prevWasBlank = false;
        out.push('');
        continue;
      }
    } else {
      const closeRe = fenceChar === '`' ? /^`{3,}\s*$/ : /^~{3,}\s*$/;
      if (closeRe.test(trimmedStart) && trimmedStart.trim().length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      prevWasBlank = false;
      out.push('');
      continue;
    }

    if (line.trim() === '') {
      prevWasBlank = true;
      out.push('');
      continue;
    }

    const isIndented4 = line.startsWith('    ') || line.startsWith('\t');
    if (inIndentedCode) {
      if (isIndented4) {
        prevWasBlank = false;
        out.push('');
        continue;
      }
      inIndentedCode = false;
    } else if (prevWasBlank && isIndented4 && !inListContext) {
      inIndentedCode = true;
      prevWasBlank = false;
      out.push('');
      continue;
    }

    // Track whether we are inside a Markdown list so indented list continuations are preserved
    if (/^ {0,3}(?:[-*+]|\d+[.)])\s+/.test(line)) {
      inListContext = true;
    } else if (!isIndented4 && !line.startsWith('  ')) {
      inListContext = false;
    }
    prevWasBlank = false;

    // Mask inline code spans on this line with spaces so `[text](./path)` inside backticks is ignored
    // while `[`code`](./real-path)` still resolves its link target.
    let masked = '';
    let i = 0;
    while (i < line.length) {
      if (line[i] === '`') {
        let tickCount = 0;
        while (i + tickCount < line.length && line[i + tickCount] === '`') {
          tickCount++;
        }
        const fence = '`'.repeat(tickCount);
        const closeIdx = line.indexOf(fence, i + tickCount);
        if (closeIdx !== -1) {
          masked += ' '.repeat(closeIdx + tickCount - i);
          i = closeIdx + tickCount;
          continue;
        }
        masked += fence;
        i += tickCount;
        continue;
      }
      masked += line[i];
      i++;
    }
    out.push(masked);
  }

  return out;
}

/**
 * Extract Markdown link destinations (`[text](target)` and `![alt](target)`) from non-code lines.
 *
 * @param {string} markdown
 * @returns {Array<{ target: string, line: number }>}
 */
export function extractMarkdownLinkTargets(markdown) {
  const lines = stripCodeFromMarkdownLines(markdown);
  const targets = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const lineNo = lineIdx + 1;

    // Reference-style link definition: `[id]: target` or `[id]:\n  target`
    const refDef = /^ {0,3}\[[^\]]+\]:[ \t]*(?:(<[^>]+>|\S+))?/.exec(line);
    if (refDef) {
      let dest = refDef[1] || '';
      if (!dest && lineIdx + 1 < lines.length) {
        const nextTrim = lines[lineIdx + 1].trim();
        const contMatch = /^(<[^>]+>|\S+)/.exec(nextTrim);
        if (contMatch) {
          dest = contMatch[1];
          lineIdx++;
        }
      }
      if (dest.startsWith('<') && dest.endsWith('>')) {
        dest = dest.slice(1, -1).trim();
      }
      if (dest) {
        targets.push({ target: dest, line: lineNo });
      }
      continue;
    }

    // Inline links / images: scan `](` pairs linearly (supporting a line break immediately after `](`)
    let i = 0;
    while (i < line.length) {
      const closeBracket = line.indexOf('](', i);
      if (closeBracket === -1) break;
      // Ensure there is an unescaped opening `[` before `]` on this line
      const prevOpen = line.lastIndexOf('[', closeBracket - 1);
      if (prevOpen === -1) {
        i = closeBracket + 2;
        continue;
      }

      let scanLine = line;
      let j = closeBracket + 2;
      while (j < scanLine.length && (scanLine[j] === ' ' || scanLine[j] === '\t')) j++;
      let crossedLine = false;
      if (j >= scanLine.length && lineIdx + 1 < lines.length) {
        scanLine = lines[lineIdx + 1];
        j = 0;
        while (j < scanLine.length && (scanLine[j] === ' ' || scanLine[j] === '\t')) j++;
        crossedLine = true;
      }
      if (j >= scanLine.length) break;

      let dest = '';
      if (scanLine[j] === '<') {
        const endAngle = scanLine.indexOf('>', j + 1);
        if (endAngle === -1) {
          if (crossedLine) break;
          i = closeBracket + 2;
          continue;
        }
        dest = scanLine.slice(j + 1, endAngle).trim();
        const closeParen = scanLine.indexOf(')', endAngle + 1);
        i = crossedLine ? line.length : closeParen !== -1 ? closeParen + 1 : endAngle + 1;
      } else {
        let depth = 0;
        const start = j;
        let end = j;
        while (j < scanLine.length) {
          const ch = scanLine[j];
          if (ch === '\\' && j + 1 < scanLine.length) {
            j += 2;
            end = j;
            continue;
          }
          if (ch === '(') {
            depth++;
            j++;
            end = j;
            continue;
          }
          if (ch === ')') {
            if (depth === 0) break;
            depth--;
            j++;
            end = j;
            continue;
          }
          if (ch === ' ' || ch === '\t') {
            break;
          }
          j++;
          end = j;
        }
        dest = scanLine.slice(start, end).trim();
        const closeParen = scanLine.indexOf(')', j);
        i = crossedLine ? line.length : closeParen !== -1 ? closeParen + 1 : j + 1;
      }

      if (dest) {
        targets.push({ target: dest, line: lineNo });
      }
    }
  }

  return targets;
}

function checkExactCaseInsideRepo(absPath, repoRoot, dirCache) {
  const rel = path.relative(repoRoot, absPath);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { ok: true };
  }
  let cur = repoRoot;
  for (const segment of rel.split(path.sep)) {
    let entries = dirCache.get(cur);
    if (!entries) {
      try {
        entries = new Set(fs.readdirSync(cur));
      } catch {
        return { ok: false, reason: `cannot read directory "${cur}"` };
      }
      dirCache.set(cur, entries);
    }
    if (!entries.has(segment)) {
      return { ok: false, reason: `exact-case mismatch at "${segment}"` };
    }
    cur = path.join(cur, segment);
  }
  return { ok: true };
}

/**
 * Verify every relative Markdown link/image in `README.md` resolves to an existing
 * file inside `repoRoot`.
 *
 * @param {string} readmeText
 * @param {string} [repoRoot]
 */
export function checkReadmeRelativeLinks(readmeText, repoRoot = REPO_ROOT) {
  const errors = [];
  const absRepoRoot = path.resolve(repoRoot);
  let realRepoRoot;
  try {
    realRepoRoot = fs.realpathSync.native(absRepoRoot);
  } catch {
    realRepoRoot = absRepoRoot;
  }

  const dirCache = new Map();
  const targets = extractMarkdownLinkTargets(readmeText);
  let checkedCount = 0;

  for (const { target, line } of targets) {
    if (!target || target.startsWith('#') || SCHEME_RE.test(target) || target.startsWith('//')) {
      continue;
    }
    checkedCount++;

    const withoutFrag = target.split('#')[0].split('?')[0];
    if (!withoutFrag) continue;

    // Decode CommonMark backslash-escaped ASCII punctuation (e.g. `README\.md` -> `README.md`)
    const unescaped = withoutFrag.replace(COMMONMARK_PUNCT_ESCAPE_RE, '$1');

    let decoded;
    try {
      decoded = decodeURIComponent(unescaped);
    } catch {
      errors.push(`README.md:${line}: malformed percent-encoding in relative link "${target}"`);
      continue;
    }

    if (decoded.includes('\0')) {
      errors.push(`README.md:${line}: invalid NUL byte in relative link "${target}"`);
      continue;
    }

    const relPath = decoded.startsWith('/') ? decoded.slice(1) : decoded;
    const absTarget = path.resolve(absRepoRoot, relPath);
    if (!isInsideDir(absTarget, absRepoRoot)) {
      errors.push(`README.md:${line}: relative link "${target}" escapes repository root`);
      continue;
    }

    let realTarget;
    try {
      realTarget = fs.realpathSync.native(absTarget);
    } catch {
      errors.push(`README.md:${line}: broken relative link "${target}" (target not found)`);
      continue;
    }

    if (!isInsideDir(realTarget, realRepoRoot)) {
      errors.push(`README.md:${line}: relative link "${target}" resolves outside repository root`);
      continue;
    }

    let stat;
    try {
      stat = fs.statSync(realTarget);
    } catch {
      errors.push(`README.md:${line}: broken relative link "${target}" (unable to stat target)`);
      continue;
    }

    if (!stat.isFile() && !stat.isDirectory()) {
      errors.push(`README.md:${line}: relative link "${target}" is not a regular file or directory`);
      continue;
    }

    const caseCheck = checkExactCaseInsideRepo(absTarget, absRepoRoot, dirCache);
    if (!caseCheck.ok) {
      errors.push(`README.md:${line}: relative link "${target}" failed exact-case check (${caseCheck.reason})`);
    }
  }

  return { ok: errors.length === 0, count: checkedCount, errors };
}

/**
 * Enumerate runtime JS/MJS modules under `bin/` and `src/` inside `repoRoot`
 * (returned as sorted POSIX relative paths) so dynamically imported commands
 * cannot be silently omitted from the packed npm tarball.
 *
 * @param {string} [repoRoot]
 * @returns {string[]}
 */
export function inspectRuntimeModules(repoRoot = REPO_ROOT) {
  const absRoot = path.resolve(repoRoot);
  const files = [];
  const symlinks = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(absRoot, full).split(path.sep).join('/');
      if (entry.isSymbolicLink()) {
        symlinks.push(rel);
      } else if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
        files.push(rel);
      }
    }
  }

  for (const dirName of ['bin', 'src']) {
    const absDir = path.join(absRoot, dirName);
    let lstat;
    try {
      lstat = fs.lstatSync(absDir);
    } catch {
      continue;
    }
    if (lstat.isSymbolicLink()) {
      symlinks.push(dirName);
    } else if (lstat.isDirectory()) {
      walk(absDir);
    }
  }

  files.sort();
  symlinks.sort();
  return { files, symlinks };
}

export function collectRuntimeModulePaths(repoRoot = REPO_ROOT) {
  return inspectRuntimeModules(repoRoot).files;
}

/**
 * Validate packed npm tarball file paths against required, runtime-module, and disallowed rules.
 *
 * @param {string[]} filePaths
 * @param {{ expectedRuntimeFiles?: string[] }} [options]
 */
export function checkNpmPackAllowlist(filePaths, options = {}) {
  const errors = [];
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return {
      ok: false,
      count: 0,
      errors: ['npm pack allowlist: tarball file list is empty'],
    };
  }

  const normalized = filePaths.map((p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, ''));
  const fileSet = new Set(normalized);

  for (const required of REQUIRED_PACK_FILES) {
    if (!fileSet.has(required)) {
      errors.push(`npm pack: missing required file "${required}"`);
    }
  }

  if (Array.isArray(options.expectedRuntimeFiles)) {
    for (const rawMod of options.expectedRuntimeFiles) {
      const mod = String(rawMod || '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (mod && !fileSet.has(mod)) {
        errors.push(`npm pack: missing runtime module "${mod}"`);
      }
    }
  }

  for (const file of normalized) {
    const lower = file.toLowerCase();
    const segments = lower.split('/');
    const base = segments[segments.length - 1] || '';

    const badPrefix = DISALLOWED_PACK_PREFIXES.find((prefix) => lower.startsWith(prefix));
    if (badPrefix) {
      errors.push(`npm pack: disallowed path "${file}" (matches forbidden prefix "${badPrefix}")`);
      continue;
    }

    const badDir = segments.slice(0, -1).find((seg) => DISALLOWED_PACK_DIR_SEGMENTS.has(seg));
    if (badDir) {
      errors.push(`npm pack: disallowed private/agent directory "${badDir}" in "${file}"`);
      continue;
    }

    if (
      DISALLOWED_PACK_BASENAMES.has(base) ||
      base.startsWith('.env.') ||
      base.startsWith('.aider') ||
      base.endsWith('.local.md') ||
      base.endsWith('.override.md')
    ) {
      errors.push(`npm pack: disallowed file "${file}"`);
      continue;
    }

    const badExt = DISALLOWED_PACK_EXTENSIONS.find((ext) => lower.endsWith(ext));
    if (badExt) {
      errors.push(`npm pack: disallowed secret/key file "${file}" (${badExt})`);
      continue;
    }

    // Strict allowlist: reject any unexpected/unlisted file (e.g. extensionless keys or packaging templates)
    const isAllowed =
      ALLOWED_PACK_FILES.has(file) ||
      ALLOWED_PACK_RUNTIME_RE.test(file) ||
      ALLOWED_SNAPSHOT_FILES.has(file) ||
      ALLOWED_PACK_MAN_RE.test(file) ||
      ALLOWED_PACK_TYPES_RE.test(file);
    if (!isAllowed) {
      errors.push(`npm pack: unexpected non-allowlisted file "${file}"`);
    }
  }

  return { ok: errors.length === 0, count: normalized.length, errors };
}

function isUsableExternalScript(candidatePath, absRepoRoot, realRepoRoot) {
  if (!candidatePath || typeof candidatePath !== 'string') return false;
  const absCandidate = path.resolve(candidatePath);
  if (isInsideDir(absCandidate, absRepoRoot) || isInsideDir(absCandidate, realRepoRoot)) {
    return false;
  }
  let realCandidate;
  try {
    realCandidate = fs.realpathSync.native(absCandidate);
  } catch {
    return false;
  }
  if (isInsideDir(realCandidate, absRepoRoot) || isInsideDir(realCandidate, realRepoRoot)) {
    return false;
  }
  if (!/\.(?:[cm]?js)$/i.test(realCandidate)) return false;
  try {
    return fs.statSync(realCandidate).isFile();
  } catch {
    return false;
  }
}

function isVerifiedNpmCliScript(candidatePath, absRepoRoot, realRepoRoot) {
  if (!isUsableExternalScript(candidatePath, absRepoRoot, realRepoRoot)) return false;
  let realCandidate;
  try {
    realCandidate = fs.realpathSync.native(path.resolve(candidatePath));
  } catch {
    return false;
  }
  if (path.basename(realCandidate).toLowerCase() !== 'npm-cli.js') {
    return false;
  }
  // Confirm the script belongs to an actual `npm` package (not yarn/pnpm/other package managers)
  const pkgJsonPath = path.resolve(path.dirname(realCandidate), '..', 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    return pkg && pkg.name === 'npm';
  } catch {
    return false;
  }
}

/**
 * Resolve `npm` safely across Windows, macOS, and Linux without `shell: true` or `cmd.exe`.
 *
 * @param {string} [repoRoot]
 * @param {{ platform?: string, env?: Record<string, string | undefined>, execPath?: string }} [options]
 */
export function resolveNpmCommand(repoRoot = REPO_ROOT, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;

  const absRepoRoot = path.resolve(repoRoot);
  let realRepoRoot;
  try {
    realRepoRoot = fs.realpathSync.native(absRepoRoot);
  } catch {
    realRepoRoot = absRepoRoot;
  }

  // 1. npm_execpath only when verified to be npm's own npm-cli.js (ignore yarn/pnpm/etc.)
  if (env.npm_execpath && isVerifiedNpmCliScript(env.npm_execpath, absRepoRoot, realRepoRoot)) {
    return {
      found: true,
      command: execPath,
      prefixArgs: [path.resolve(env.npm_execpath)],
      displayPath: path.resolve(env.npm_execpath),
    };
  }

  // 2. npm-cli.js colocated with the running Node.js binary (Windows & POSIX)
  const nodeDir = path.dirname(execPath);
  const colocatedCandidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of colocatedCandidates) {
    if (isUsableExternalScript(candidate, absRepoRoot, realRepoRoot)) {
      return {
        found: true,
        command: execPath,
        prefixArgs: [path.resolve(candidate)],
        displayPath: path.resolve(candidate),
      };
    }
  }

  // 3. Windows PATH fallback: locate npm.cmd outside repo and use its colocated npm-cli.js
  if (platform === 'win32') {
    const pathEnv = getPathEnvValue(env, platform);
    for (const rawDir of pathEnv.split(path.delimiter)) {
      let dir = rawDir.trim();
      if (!dir) continue;
      if (dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
        dir = dir.slice(1, -1).trim();
      }
      if (!dir || !path.isAbsolute(dir)) continue;
      const npmCli = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (isUsableExternalScript(npmCli, absRepoRoot, realRepoRoot)) {
        return {
          found: true,
          command: execPath,
          prefixArgs: [path.resolve(npmCli)],
          displayPath: path.resolve(npmCli),
        };
      }
    }
  }

  // 4. Standard POSIX external binary resolution
  return resolveExternalNodeTool('npm', repoRoot, { platform, env, execPath });
}

/**
 * Execute `npm pack --dry-run --json` and return the packed POSIX file paths.
 *
 * @param {string} [repoRoot]
 * @param {{ env?: Record<string, string | undefined>, spawnSync?: typeof spawnSync }} [options]
 */
export function runNpmPackDryRun(repoRoot = REPO_ROOT, options = {}) {
  const env = options.env ?? process.env;
  const npmTool = resolveNpmCommand(repoRoot, { env });
  if (!npmTool.found) {
    return { ok: false, files: [], errors: ['npm pack: could not locate external npm executable on PATH'] };
  }

  const safeEnv = buildExternalEnv(repoRoot, env);
  const run = options.spawnSync ?? spawnSync;
  const res = run(npmTool.command, [...npmTool.prefixArgs, 'pack', '--dry-run', '--json'], {
    cwd: repoRoot,
    env: safeEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: NPM_PACK_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });

  if (res.error || res.signal || res.status !== 0) {
    let detail = res.signal ? `signal ${res.signal}` : `exit ${res.status}`;
    if (res.error) {
      detail = res.error.code === 'ETIMEDOUT'
        ? `timed out after ${NPM_PACK_TIMEOUT_MS} ms`
        : res.error.code || 'process error';
    }
    return { ok: false, files: [], errors: [`npm pack --dry-run --json failed: ${detail}`] };
  }

  let parsed;
  try {
    parsed = JSON.parse((res.stdout || '').trim());
  } catch {
    return {
      ok: false,
      files: [],
      errors: ['npm pack --dry-run --json returned invalid JSON'],
    };
  }

  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!entry || !Array.isArray(entry.files)) {
    return {
      ok: false,
      files: [],
      errors: ['npm pack --dry-run --json output missing "files" array'],
    };
  }

  const files = entry.files
    .map((f) => (typeof f?.path === 'string' ? f.path : ''))
    .filter(Boolean);
  return { ok: true, files, errors: [] };
}

function isRateLimitAdvisoryError(stderrText) {
  return (
    /rate\s*limit/i.test(stderrText) ||
    /abuse\s+detection/i.test(stderrText) ||
    /retry-after/i.test(stderrText) ||
    /too\s+many\s+requests/i.test(stderrText) ||
    /\bHTTP\s*429\b/i.test(stderrText)
  );
}

function isForbiddenAdvisoryError(stderrText) {
  if (!stderrText || isRateLimitAdvisoryError(stderrText)) {
    return false;
  }
  return (
    /Resource not accessible by integration/i.test(stderrText) ||
    /Must have admin rights/i.test(stderrText) ||
    /\bHTTP\s*403\b/i.test(stderrText) ||
    /\b403\s+Forbidden\b/i.test(stderrText)
  );
}

function createGhInvoker({ repoRoot, env, runGh }) {
  return (ghArgs) => {
    if (typeof runGh === 'function') {
      return runGh(ghArgs);
    }
    const ghTool = resolveExternalNodeTool('gh', repoRoot, { env });
    if (!ghTool.found) {
      return {
        status: null,
        stdout: '',
        stderr: '',
        error: Object.assign(new Error('gh CLI not found on PATH'), { code: 'ENOENT' }),
        missingGh: true,
      };
    }
    const safeEnv = buildExternalEnv(repoRoot, env);
    return spawnSync(ghTool.command, [...ghTool.prefixArgs, ...ghArgs], {
      cwd: repoRoot,
      env: safeEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: SUBPROCESS_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
  };
}

/**
 * Exclude all aliases of the target commit, including annotated tags.
 * @param {string} repoRoot
 * @param {Record<string, string | undefined>} env
 * @returns {Set<string>}
 */
function releaseAncestorTags(repoRoot, env) {
  const git = resolveExternalTool('git', repoRoot, { env }).path;
  if (!git) throw new Error('Cannot check release ancestry: git not found.');
  const safeEnv = buildExternalEnv(repoRoot, env);
  const tags = (filter) => {
    const result = spawnSync(git, ['tag', '--no-column', '--no-color', filter, 'HEAD', '--list', 'v*'], {
      cwd: repoRoot, env: safeEnv, encoding: 'utf8',
      shell: false, windowsHide: true, timeout: SUBPROCESS_TIMEOUT_MS,
    });
    if (result.status !== 0 || result.error) throw new Error('Cannot check release ancestry with git.');
    return result.stdout.split(/\r?\n/).filter(Boolean);
  };
  const ancestors = new Set(tags('--merged'));
  for (const tag of tags('--points-at')) ancestors.delete(tag);
  return ancestors;
}

/**
 * Read one compact JSON array per page. Never expose gh output on failure.
 * @param {{repoSlug: string, version: string, changelogText: string, requireAncestor?: boolean,
 *   repoRoot?: string, env?: Record<string, string | undefined>,
 *   runGh?: (args: string[]) => {status: number|null, stdout?: string, error?: Error, signal?: string|null}
 * }} options
 */
export function resolveReleasePredecessor({
  repoSlug, version, changelogText, requireAncestor = false, repoRoot = REPO_ROOT, env = process.env, runGh,
}) {
  repoSlug = assertValidRepoSlug(repoSlug);
  // The workflow calls this directly, outside runReleaseChecks. Only an
  // omitted version link may use the fallback, never a broken definition.
  if (!checkChangelogCompareLinks(changelogText, version, repoSlug, true).ok) {
    throw new Error('CHANGELOG.md: invalid or duplicate compare link. Run npm run release:check for details.');
  }
  const linkedTag = extractPrevTagFromChangelog(changelogText, version, repoSlug);
  const invokeGh = createGhInvoker({ repoRoot, env, runGh });
  const result = invokeGh([
    'api', '--hostname', 'github.com', '--paginate', '--jq',
    'map({tag_name, draft, prerelease, published_at, name}) | @json',
    `repos/${repoSlug}/releases?per_page=100`,
  ]);
  if (result.status !== 0 || result.error || result.signal) {
    throw new Error('Cannot check published GitHub Releases. Check gh access to the repository.');
  }
  let releases;
  try {
    releases = result.stdout.trim().split(/\r?\n/).flatMap((line) => {
      const page = JSON.parse(line);
      if (!Array.isArray(page)) throw new Error('Expected a release list.');
      return page;
    });
  } catch {
    throw new Error('Cannot check published GitHub Releases: invalid gh response.');
  }
  const ancestors = requireAncestor || !linkedTag ? releaseAncestorTags(repoRoot, env) : undefined;
  return selectPublishedPredecessor(releases, version, linkedTag, ancestors);
}

/**
 * Inspect GitHub repository security advisories via `gh api` and fail if any
 * advisory is in `draft` or `triage` state (unless explicitly acknowledged for
 * the exact target release version via `acknowledgedVersion` / `HM_ACK_ADVISORIES_VERSION`
 * per SECURITY.md). Never requests or prints private advisory summaries or GHSA IDs.
 *
 * @param {{
 *   repoSlug: string,
 *   version?: string,
 *   acknowledgedVersion?: string | null,
 *   repoRoot?: string,
 *   env?: Record<string, string | undefined>,
 *   runGh?: (args: string[]) => { status: number | null, stdout?: string, stderr?: string, error?: Error },
 * }} options
 */
export function checkSecurityAdvisories(options) {
  const repoSlug = options?.repoSlug;
  const targetVersion = typeof options?.version === 'string' ? options.version.trim() : '';
  const rawAck =
    typeof options?.acknowledgedVersion === 'string'
      ? options.acknowledgedVersion.trim()
      : typeof options?.env?.HM_ACK_ADVISORIES_VERSION === 'string'
        ? options.env.HM_ACK_ADVISORIES_VERSION.trim()
        : '';
  const repoRoot = options?.repoRoot || REPO_ROOT;
  const env = options?.env ?? process.env;
  const advisoriesUrl = `https://github.com/${repoSlug}/security/advisories`;
  const isVersionAcked = Boolean(targetVersion && rawAck === targetVersion);

  const invokeGh = createGhInvoker({ repoRoot, env, runGh: options?.runGh });

  // 1. Check whether the active credential directly proves classic repo-admin advisory access
  //    (X-OAuth-Scopes includes `repo` AND `permissions.admin === true` on GET /repos/<repo>).
  //    Pin `--hostname github.com` so GH_HOST pointing at an enterprise host never checks the wrong repo.
  const repoMetaRes = invokeGh(['api', '--hostname', 'github.com', '-i', `repos/${repoSlug}`]);
  if (repoMetaRes.missingGh) {
    if (isVersionAcked) {
      return {
        ok: true,
        checked: 0,
        draftCount: 0,
        triageCount: 0,
        warning: `gh CLI not found on PATH; private security advisory check unverified but acknowledged for v${targetVersion} (${advisoriesUrl})`,
        errors: [],
      };
    }
    return {
      ok: false,
      checked: 0,
      draftCount: 0,
      triageCount: 0,
      warning: null,
      errors: [
        `security advisories check unverified: gh CLI not found on PATH (review manually at ${advisoriesUrl} or acknowledge v${targetVersion || '<version>'} with --allow-advisories-for-version)`,
      ],
    };
  }

  let hasVerifiedPrivateAdvisoryAccess = false;
  if (repoMetaRes.error || repoMetaRes.signal || repoMetaRes.status !== 0) {
    const metaStderr = typeof repoMetaRes.stderr === 'string' ? repoMetaRes.stderr.trim() : '';
    if (isRateLimitAdvisoryError(metaStderr)) {
      return {
        ok: false,
        checked: 0,
        draftCount: 0,
        triageCount: 0,
        warning: null,
        errors: [
          `security advisories check failed: GitHub API rate limit exceeded (HTTP 403/429) (review manually at ${advisoriesUrl})`,
        ],
      };
    }
    // Non-rate-limit errors leave private visibility unverified; proceed to list check or fail cleanly below.
  } else {
    const rawMeta = String(repoMetaRes.stdout || '');
    const sepMatch = /\r?\n\r?\n/.exec(rawMeta);
    if (sepMatch) {
      const headerBlock = rawMeta.slice(0, sepMatch.index);
      const bodyBlock = rawMeta.slice(sepMatch.index + sepMatch[0].length);
      const scopeMatch = /^x-oauth-scopes:\s*(.*)$/im.exec(headerBlock);
      const scopes = scopeMatch
        ? scopeMatch[1]
            .split(',')
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        : [];
      let isAdmin = false;
      try {
        const repoJson = JSON.parse(bodyBlock);
        isAdmin = repoJson?.permissions?.admin === true;
      } catch {
        isAdmin = false;
      }
      if (scopes.includes('repo') && isAdmin) {
        hasVerifiedPrivateAdvisoryAccess = true;
      }
    }
  }

  // 2. Project only `.state` lines via --jq so private titles/summaries/GHSA IDs never enter stdout.
  const args = [
    'api',
    '--hostname',
    'github.com',
    `repos/${repoSlug}/security-advisories`,
    '--paginate',
    '--jq',
    '.[].state',
  ];
  const res = invokeGh(args);

  if (res.error || res.signal || res.status !== 0) {
    // Never inspect or echo res.stdout on failure so partial API payloads can never leak to logs.
    const stderrText = typeof res.stderr === 'string' ? res.stderr.trim() : '';
    if (!res.error && !res.signal && isForbiddenAdvisoryError(stderrText)) {
      if (isVersionAcked) {
        return {
          ok: true,
          checked: 0,
          draftCount: 0,
          triageCount: 0,
          warning: `security-advisories API returned 403/insufficient permissions; unverified but acknowledged for v${targetVersion} (${advisoriesUrl})`,
          errors: [],
        };
      }
      return {
        ok: false,
        checked: 0,
        draftCount: 0,
        triageCount: 0,
        warning: null,
        errors: [
          `security advisories check unverified: security-advisories API returned 403/insufficient permissions (review ${advisoriesUrl} and acknowledge with --allow-advisories-for-version ${targetVersion || '<version>'})`,
        ],
      };
    }
    let reason;
    if (res.error) {
      reason = res.error.code ? `spawn error (${res.error.code})` : 'spawn error';
    } else if (res.signal) {
      reason = `terminated by signal ${res.signal}`;
    } else if (isRateLimitAdvisoryError(stderrText)) {
      reason = 'GitHub API rate limit exceeded (HTTP 403/429)';
    } else {
      reason = `gh api exited with status ${res.status}`;
    }
    return {
      ok: false,
      checked: 0,
      draftCount: 0,
      triageCount: 0,
      warning: null,
      errors: [`security advisories check failed: ${reason} (review manually at ${advisoriesUrl})`],
    };
  }

  const rawLines = String(res.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const VALID_STATE_RE = /^[a-z_-]{1,32}$/i;
  let draftCount = 0;
  let triageCount = 0;
  for (const line of rawLines) {
    if (!VALID_STATE_RE.test(line)) {
      // Fixed diagnostic: never echo unexpected API stdout to logs.
      return {
        ok: false,
        checked: 0,
        draftCount: 0,
        triageCount: 0,
        warning: null,
        errors: [`security advisories API returned unexpected output format (review manually at ${advisoriesUrl})`],
      };
    }
    const state = line.toLowerCase();
    if (state === 'draft') draftCount++;
    else if (state === 'triage') triageCount++;
  }

  const checkedCount = rawLines.length;
  const openCount = draftCount + triageCount;
  if (openCount > 0) {
    const breakdown = [
      draftCount > 0 ? `${draftCount} draft` : null,
      triageCount > 0 ? `${triageCount} triage` : null,
    ]
      .filter(Boolean)
      .join(', ');

    if (isVersionAcked) {
      return {
        ok: true,
        checked: checkedCount,
        draftCount,
        triageCount,
        warning: `${openCount} private advisory(ies) (${breakdown}) acknowledged for v${targetVersion}; review and publish resolved advisories after release at ${advisoriesUrl}`,
        errors: [],
      };
    }

    return {
      ok: false,
      checked: checkedCount,
      draftCount,
      triageCount,
      warning: null,
      errors: [
        `security advisories: ${openCount} open private advisory(ies) (${breakdown}) require maintainer review at ${advisoriesUrl} before release (if shipping the fix or an explicit deferral per SECURITY.md, acknowledge this exact release with --allow-advisories-for-version ${targetVersion || '<version>'} or HM_ACK_ADVISORIES_VERSION=${targetVersion || '<version>'})`,
      ],
    };
  }

  // Zero open drafts seen: only report a clean verified pass when the active credential directly
  // proved repository-wide private advisory visibility (repo scope + admin). Otherwise require
  // exact version-specific maintainer acknowledgment so low-privilege tokens never fake a pass.
  if (!hasVerifiedPrivateAdvisoryAccess) {
    if (isVersionAcked) {
      return {
        ok: true,
        checked: checkedCount,
        draftCount: 0,
        triageCount: 0,
        warning: `private security-advisory visibility could not be proven from token headers; acknowledged for v${targetVersion} (${advisoriesUrl})`,
        errors: [],
      };
    }
    return {
      ok: false,
      checked: checkedCount,
      draftCount: 0,
      triageCount: 0,
      warning: null,
      errors: [
        `security advisories check unverified: active credential cannot prove repository-wide private advisory visibility (requires classic repo-scoped admin token, or manual review at ${advisoriesUrl} with --allow-advisories-for-version ${targetVersion || '<version>'} / HM_ACK_ADVISORIES_VERSION=${targetVersion || '<version>'})`,
      ],
    };
  }

  return {
    ok: true,
    checked: checkedCount,
    draftCount: 0,
    triageCount: 0,
    warning: null,
    errors: [],
  };
}

const DEFAULT_MAX_ALERT_PAGES = 50;
const BLOCKING_ALERT_SEVERITIES = new Set(['medium', 'high', 'critical', 'unknown']);

function parseGhHttpResponse(rawStdout) {
  const text = String(rawStdout || '');
  if (!/^HTTP\/[\d.]+\s+\d{3}\b/i.test(text)) {
    return { statusCode: null, headers: '', body: text };
  }
  let remaining = text;
  let lastHeaders = '';
  let statusCode = null;
  while (/^HTTP\/[\d.]+\s+(\d{3})\b/i.test(remaining)) {
    const statusMatch = /^HTTP\/[\d.]+\s+(\d{3})\b/i.exec(remaining);
    statusCode = statusMatch ? Number.parseInt(statusMatch[1], 10) : null;
    const sepMatch = /\r?\n\r?\n/.exec(remaining);
    if (!sepMatch) {
      return { statusCode, headers: remaining, body: '' };
    }
    lastHeaders = remaining.slice(0, sepMatch.index);
    remaining = remaining.slice(sepMatch.index + sepMatch[0].length);
  }
  return { statusCode, headers: lastHeaders, body: remaining };
}

function splitLinkHeaderEntries(value) {
  const entries = [];
  let start = 0;
  let inAngles = false;
  let inQuotes = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (inAngles) {
      if (ch === '>') inAngles = false;
    } else if (inQuotes) {
      if (ch === '\\' && i + 1 < value.length) {
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      }
    } else if (ch === '<') {
      inAngles = true;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      entries.push(value.slice(start, i));
      start = i + 1;
    }
  }
  entries.push(value.slice(start));
  return entries;
}

function parseNextAlertEndpoint(headerBlock, repoSlug, expectedSuffix) {
  if (!headerBlock) return { next: null, invalid: false };
  const linkLines = headerBlock.split(/\r?\n/).filter((line) => /^link\s*:/i.test(line));
  const repoPath = `/repos/${repoSlug}/${expectedSuffix}`;
  const repoIdRe = new RegExp(`^/repositories/\\d+/${escapeRegExp(expectedSuffix)}$`);
  for (const line of linkLines) {
    const value = line.replace(/^link\s*:/i, '');
    const parts = splitLinkHeaderEntries(value);
    for (const part of parts) {
      if (!/;[^\r\n]*\brel\s*=\s*(?:"next"|'next'|next(?=\s|;|$))/i.test(part)) continue;
      const m = /^\s*<([^>]+)>\s*;/.exec(part);
      if (!m) {
        return { next: null, invalid: true };
      }
      let parsed;
      try {
        parsed = new URL(m[1].trim());
      } catch {
        return { next: null, invalid: true };
      }
      if (
        parsed.origin !== 'https://api.github.com' ||
        parsed.username ||
        parsed.password ||
        (parsed.pathname !== repoPath && !repoIdRe.test(parsed.pathname))
      ) {
        return { next: null, invalid: true };
      }
      return { next: `${parsed.pathname.slice(1)}${parsed.search}`, invalid: false };
    }
  }
  return { next: null, invalid: false };
}

function normalizeAlertSeverity(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const norm = raw.trim().toLowerCase();
  if (norm === 'critical' || norm === 'high' || norm === 'medium' || norm === 'low') {
    return norm;
  }
  if (norm === 'moderate' || norm === 'warning') return 'medium';
  if (norm === 'error') return 'high';
  if (norm === 'note') return 'low';
  return 'unknown';
}

function classifyCodeScanningSeverity(alert) {
  const candidates = [
    alert?.rule?.security_severity_level,
    alert?.security_severity_level,
    alert?.rule?.severity,
    alert?.severity,
  ];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) {
      return normalizeAlertSeverity(cand);
    }
  }
  return 'unknown';
}

function classifyDependabotSeverity(alert) {
  const candidates = [
    alert?.security_advisory?.severity,
    alert?.security_vulnerability?.severity,
    alert?.severity,
  ];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) {
      return normalizeAlertSeverity(cand);
    }
  }
  return 'unknown';
}

function summarizeAlertSeverities(alerts, classifier) {
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
  let blocking = 0;
  let low = 0;
  for (const alert of alerts) {
    const sev = classifier(alert);
    bySeverity[sev] = (bySeverity[sev] || 0) + 1;
    if (BLOCKING_ALERT_SEVERITIES.has(sev)) {
      blocking++;
    } else {
      low++;
    }
  }
  return { total: alerts.length, blocking, low, bySeverity };
}

function formatSeverityBreakdown(bySeverity) {
  const parts = [];
  for (const key of ['critical', 'high', 'medium', 'unknown', 'low']) {
    if (bySeverity[key] > 0) {
      parts.push(`${bySeverity[key]} ${key}`);
    }
  }
  return parts.join(', ');
}

const ALERT_RATE_LIMIT_MSG_RE =
  /rate\s*limit\s*exceeded|secondary\s+rate\s*limit|abuse\s+detection|too\s+many\s+requests|\bHTTP\s*429\b/i;

function isAlertRateLimitResponse(statusCode, headerBlock, bodyText, stderrText) {
  if (statusCode === 429) return true;
  if (statusCode !== null) {
    if (statusCode !== 403) return false;
    if (/^x-ratelimit-remaining:\s*0\b/im.test(headerBlock) || /^retry-after:\s*\S+/im.test(headerBlock)) {
      return true;
    }
    let bodyMsg = bodyText;
    try {
      const parsed = JSON.parse(bodyText);
      if (parsed && typeof parsed.message === 'string') {
        bodyMsg = parsed.message;
      }
    } catch {
      // Non-JSON error body: fall back to raw bodyText.
    }
    return ALERT_RATE_LIMIT_MSG_RE.test(bodyMsg);
  }
  return ALERT_RATE_LIMIT_MSG_RE.test(stderrText);
}

function fetchPaginatedSecurityAlerts({
  invokeGh,
  repoSlug,
  endpointSuffix,
  initialEndpoint,
  sourceLabel,
  maxPages,
  stopWhenNonEmpty = false,
}) {
  const items = [];
  const visited = new Set();
  let nextEndpoint = initialEndpoint;
  let pages = 0;

  while (nextEndpoint) {
    if (visited.has(nextEndpoint)) {
      return {
        ok: false,
        items,
        pages,
        error: `security alerts check failed (${sourceLabel}): pagination loop detected`,
      };
    }
    if (pages >= maxPages) {
      return {
        ok: false,
        items,
        pages,
        error: `security alerts check failed (${sourceLabel}): pagination exceeded ${maxPages} pages`,
      };
    }
    visited.add(nextEndpoint);
    pages++;

    const res = invokeGh(['api', '--hostname', 'github.com', '-i', nextEndpoint]);
    if (res.missingGh) {
      return {
        ok: false,
        items,
        pages,
        missingGh: true,
        error: 'security alerts check failed: gh CLI not found on PATH',
      };
    }

    const parsedResp = parseGhHttpResponse(res.stdout || '');
    const stderrText = typeof res.stderr === 'string' ? res.stderr.trim() : '';
    const statusCode = parsedResp.statusCode;

    if (res.error || res.signal || res.status !== 0 || (statusCode !== null && statusCode !== 200)) {
      const rateLimited = isAlertRateLimitResponse(statusCode, parsedResp.headers, parsedResp.body, stderrText);
      const isExplicitHttp403 =
        statusCode !== null
          ? statusCode === 403
          : /\bHTTP\s*403\b/i.test(stderrText) || /\b403\s+Forbidden\b/i.test(stderrText);
      const forbiddenByIntegration =
        !res.error &&
        !res.signal &&
        !rateLimited &&
        isExplicitHttp403 &&
        (/Resource not accessible by integration/i.test(stderrText) ||
          /Resource not accessible by integration/i.test(parsedResp.body));

      let reason;
      if (res.error) {
        reason = res.error.code ? `spawn error (${res.error.code})` : 'spawn error';
      } else if (res.signal) {
        reason = `terminated by signal ${res.signal}`;
      } else if (rateLimited) {
        reason = 'GitHub API rate limit exceeded (HTTP 403/429)';
      } else if (statusCode !== null) {
        reason = `GitHub API returned HTTP ${statusCode}`;
      } else if (isForbiddenAdvisoryError(stderrText)) {
        reason = 'GitHub API returned HTTP 403/insufficient permissions';
      } else {
        reason = `gh api exited with status ${res.status}`;
      }

      return {
        ok: false,
        items,
        pages,
        rateLimited,
        forbiddenByIntegration,
        error: `security alerts check failed (${sourceLabel}): ${reason}`,
      };
    }

    const trimmedBody = parsedResp.body.trim();
    if (!trimmedBody) {
      return {
        ok: false,
        items,
        pages,
        error: `security alerts check failed (${sourceLabel}): unexpected empty API response`,
      };
    }

    let pageData;
    try {
      pageData = JSON.parse(trimmedBody);
    } catch {
      // Never echo raw API body to logs (especially for secret-scanning responses).
      return {
        ok: false,
        items,
        pages,
        error: `security alerts check failed (${sourceLabel}): unexpected non-JSON API response`,
      };
    }

    if (!Array.isArray(pageData)) {
      return {
        ok: false,
        items,
        pages,
        error: `security alerts check failed (${sourceLabel}): expected JSON array response`,
      };
    }

    items.push(...pageData);
    const linkInfo = parseNextAlertEndpoint(parsedResp.headers, repoSlug, endpointSuffix);
    if (stopWhenNonEmpty && items.length > 0) {
      return { ok: true, items, pages, truncated: Boolean(linkInfo.next || linkInfo.invalid), error: null };
    }
    if (linkInfo.invalid) {
      return {
        ok: false,
        items,
        pages,
        error: `security alerts check failed (${sourceLabel}): invalid pagination Link header`,
      };
    }
    nextEndpoint = linkInfo.next;
  }

  return { ok: true, items, pages, truncated: false, error: null };
}

function fetchSecretScanningAlerts({ invokeGh, repoSlug, maxPages }) {
  const providerRes = fetchPaginatedSecurityAlerts({
    invokeGh,
    repoSlug,
    endpointSuffix: 'secret-scanning/alerts',
    initialEndpoint: `repos/${repoSlug}/secret-scanning/alerts?state=open&hide_secret=true&per_page=100`,
    sourceLabel: 'secret-scanning',
    maxPages,
    stopWhenNonEmpty: true,
  });

  if (
    providerRes.missingGh ||
    (!providerRes.ok && providerRes.forbiddenByIntegration && providerRes.pages === 1 && providerRes.items.length === 0)
  ) {
    return {
      ...providerRes,
      items: dedupeSecretScanningAlerts(providerRes.items),
    };
  }

  // GitHub omits generic/non-provider patterns (e.g. http_bearer_authentication_header,
  // private keys, connection strings, password) unless `secret_type` is queried explicitly (#1006).
  const genericRes = fetchPaginatedSecurityAlerts({
    invokeGh,
    repoSlug,
    endpointSuffix: 'secret-scanning/alerts',
    initialEndpoint: `repos/${repoSlug}/secret-scanning/alerts?state=open&hide_secret=true&secret_type=${GENERIC_SECRET_SCANNING_TYPES_QUERY}&per_page=100`,
    sourceLabel: 'secret-scanning (generic)',
    maxPages,
    stopWhenNonEmpty: true,
  });

  const mergedItems = dedupeSecretScanningAlerts([...providerRes.items, ...genericRes.items]);
  const errors = [];
  if (!providerRes.ok && providerRes.error) errors.push(providerRes.error);
  if (!genericRes.ok && genericRes.error) errors.push(genericRes.error);

  return {
    ok: providerRes.ok && genericRes.ok,
    items: mergedItems,
    pages: providerRes.pages + genericRes.pages,
    truncated: Boolean(
      providerRes.truncated || genericRes.truncated || (mergedItems.length > 0 && (!providerRes.ok || !genericRes.ok))
    ),
    missingGh: Boolean(providerRes.missingGh || genericRes.missingGh),
    rateLimited: Boolean(providerRes.rateLimited || genericRes.rateLimited),
    forbiddenByIntegration: false,
    error: errors.length > 0 ? errors.join('; ') : null,
  };
}

/**
 * Inspect GitHub repository Code Scanning (`refs/heads/main`), Dependabot, and
 * Secret Scanning open alerts via `gh api`.
 *
 * Policy:
 * - Any open Secret Scanning alert (`> 0`) is a hard failure (cannot be bypassed).
 * - Any open Code Scanning or Dependabot alert at `medium`, `high`, or `critical`
 *   severity (including Dependabot `moderate`) fails unless `acknowledgedVersion`
 *   or `RELEASE_ACK_ALERTS_VERSION` matches `version`.
 * - Low-only alerts emit a warning without failing the gate.
 * - Unexpected API errors, rate limits, malformed payloads, and missing `gh` fail closed.
 *
 * @param {{
 *   repoSlug: string,
 *   version?: string,
 *   acknowledgedVersion?: string | null,
 *   repoRoot?: string,
 *   env?: Record<string, string | undefined>,
 *   maxPages?: number,
 *   runGh?: (args: string[]) => { status: number | null, stdout?: string, stderr?: string, error?: Error, signal?: string | null, missingGh?: boolean },
 * }} options
 */
export function checkSecurityAlerts(options) {
  const repoSlug = options?.repoSlug;
  const targetVersion = typeof options?.version === 'string' ? options.version.trim() : '';
  const repoRoot = options?.repoRoot || REPO_ROOT;
  const env = options?.env ?? process.env;
  const rawAck =
    typeof options?.acknowledgedVersion === 'string'
      ? options.acknowledgedVersion.trim()
      : typeof env?.RELEASE_ACK_ALERTS_VERSION === 'string'
        ? env.RELEASE_ACK_ALERTS_VERSION.trim()
        : '';
  const isVersionAcked = Boolean(targetVersion && rawAck === targetVersion);
  const rawVerifiedAlerts =
    typeof env?.RELEASE_VERIFIED_ALERTS_VERSION === 'string'
      ? env.RELEASE_VERIFIED_ALERTS_VERSION.trim()
      : '';
  const hasCiAlertsSignoff = Boolean(targetVersion && rawVerifiedAlerts === targetVersion);
  const isGithubActions = env?.GITHUB_ACTIONS === 'true';
  const maxPages =
    Number.isInteger(options?.maxPages) && options.maxPages > 0 ? options.maxPages : DEFAULT_MAX_ALERT_PAGES;
  const securityBaseUrl = `https://github.com/${repoSlug}/security`;

  const invokeGh = createGhInvoker({ repoRoot, env, runGh: options?.runGh });
  const errors = [];
  const warnings = [];

  const codeScanningRes = fetchPaginatedSecurityAlerts({
    invokeGh,
    repoSlug,
    endpointSuffix: 'code-scanning/alerts',
    initialEndpoint: `repos/${repoSlug}/code-scanning/alerts?state=open&ref=refs/heads/main&per_page=100`,
    sourceLabel: 'code-scanning',
    maxPages,
  });

  if (codeScanningRes.missingGh) {
    return {
      ok: false,
      codeScanning: { ok: false, total: 0, blocking: 0, low: 0, bySeverity: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }, pages: 0 },
      dependabot: { ok: false, total: 0, blocking: 0, low: 0, bySeverity: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }, unverifiedInCi: false, pages: 0 },
      secretScanning: { ok: false, total: 0, truncated: false, unverifiedInCi: false, pages: 0 },
      acknowledged: false,
      warnings: [],
      errors: [`security alerts check failed: gh CLI not found on PATH (review manually at ${securityBaseUrl})`],
    };
  }

  const dependabotRes = fetchPaginatedSecurityAlerts({
    invokeGh,
    repoSlug,
    endpointSuffix: 'dependabot/alerts',
    initialEndpoint: `repos/${repoSlug}/dependabot/alerts?state=open&per_page=100`,
    sourceLabel: 'dependabot',
    maxPages,
  });

  const secretScanningRes = fetchSecretScanningAlerts({
    invokeGh,
    repoSlug,
    maxPages,
  });

  const csSummary = summarizeAlertSeverities(codeScanningRes.items, classifyCodeScanningSeverity);
  const depSummary = summarizeAlertSeverities(dependabotRes.items, classifyDependabotSeverity);
  const secretCount = secretScanningRes.items.length;
  const secretTruncated = Boolean(secretScanningRes.truncated);
  let dependabotUnverifiedInCi = false;
  let secretUnverifiedInCi = false;

  if (!codeScanningRes.ok) {
    errors.push(`${codeScanningRes.error} (review manually at ${securityBaseUrl}/code-scanning)`);
  }
  if (!dependabotRes.ok) {
    if (
      dependabotRes.forbiddenByIntegration &&
      isGithubActions &&
      hasCiAlertsSignoff &&
      dependabotRes.pages === 1 &&
      depSummary.total === 0
    ) {
      // GitHub Actions' built-in GITHUB_TOKEN with `security-events: read` cannot read /dependabot/alerts (HTTP 403);
      // allowed only when version-specific RELEASE_VERIFIED_ALERTS_VERSION attests local `--check-alerts` preflight ran.
      dependabotUnverifiedInCi = true;
      warnings.push(
        `dependabot alerts API returned HTTP 403 under GitHub Actions GITHUB_TOKEN (covered by v${targetVersion} RELEASE_VERIFIED_ALERTS_VERSION sign-off via "npm run release:check -- --check-alerts"; ${securityBaseUrl}/dependabot)`
      );
    } else if (dependabotRes.forbiddenByIntegration && isGithubActions && dependabotRes.pages === 1 && depSummary.total === 0) {
      errors.push(
        `${dependabotRes.error} — run "npm run release:check -- --check-alerts" locally and set RELEASE_VERIFIED_ALERTS_VERSION=${targetVersion || '<version>'} (${securityBaseUrl}/dependabot)`
      );
    } else {
      errors.push(`${dependabotRes.error} (review manually at ${securityBaseUrl}/dependabot)`);
    }
  }
  if (secretCount > 0) {
    const countLabel = secretTruncated ? `at least ${secretCount}` : String(secretCount);
    errors.push(
      `security alerts: ${countLabel} open Secret Scanning alert(s) found — hard failure (cannot be bypassed by RELEASE_ACK_ALERTS_VERSION; resolve at ${securityBaseUrl}/secret-scanning)`
    );
  }
  if (!secretScanningRes.ok) {
    if (
      secretScanningRes.forbiddenByIntegration &&
      isGithubActions &&
      hasCiAlertsSignoff &&
      secretScanningRes.pages === 1 &&
      secretCount === 0
    ) {
      // GitHub Actions' built-in GITHUB_TOKEN cannot read /secret-scanning/alerts (always HTTP 403);
      // allowed only when version-specific RELEASE_VERIFIED_ALERTS_VERSION attests local `--check-alerts` preflight ran.
      secretUnverifiedInCi = true;
      warnings.push(
        `secret-scanning alerts API returned HTTP 403 under GitHub Actions GITHUB_TOKEN (covered by v${targetVersion} RELEASE_VERIFIED_ALERTS_VERSION sign-off via "npm run release:check -- --check-alerts"; ${securityBaseUrl}/secret-scanning)`
      );
    } else if (secretScanningRes.forbiddenByIntegration && isGithubActions && secretScanningRes.pages === 1 && secretCount === 0) {
      errors.push(
        `${secretScanningRes.error} — run "npm run release:check -- --check-alerts" locally and set RELEASE_VERIFIED_ALERTS_VERSION=${targetVersion || '<version>'} (${securityBaseUrl}/secret-scanning)`
      );
    } else {
      errors.push(`${secretScanningRes.error} (review manually at ${securityBaseUrl}/secret-scanning)`);
    }
  }

  let acknowledged = false;
  const totalBlocking = csSummary.blocking + depSummary.blocking;
  const totalLow = csSummary.low + depSummary.low;

  if (totalBlocking > 0) {
    const details = [];
    if (csSummary.blocking > 0) {
      details.push(`code-scanning: ${csSummary.blocking} blocking (${formatSeverityBreakdown(csSummary.bySeverity)})`);
    }
    if (depSummary.blocking > 0) {
      details.push(`dependabot: ${depSummary.blocking} blocking (${formatSeverityBreakdown(depSummary.bySeverity)})`);
    }
    const detailStr = details.join('; ');
    if (isVersionAcked) {
      acknowledged = true;
      warnings.push(
        `${totalBlocking} open medium+ security alert(s) (${detailStr}) acknowledged for v${targetVersion} via RELEASE_ACK_ALERTS_VERSION (${securityBaseUrl})`
      );
    } else {
      errors.push(
        `security alerts: ${totalBlocking} open medium+ alert(s) (${detailStr}) block release — fix or acknowledge this exact version with RELEASE_ACK_ALERTS_VERSION=${targetVersion || '<version>'} or --allow-alerts-for-version ${targetVersion || '<version>'} (${securityBaseUrl})`
      );
    }
  } else if (totalLow > 0) {
    const lowDetails = [];
    if (csSummary.low > 0) lowDetails.push(`${csSummary.low} code-scanning`);
    if (depSummary.low > 0) lowDetails.push(`${depSummary.low} dependabot`);
    warnings.push(
      `${totalLow} open low-severity security alert(s) (${lowDetails.join(', ')}); non-blocking (${securityBaseUrl})`
    );
  }

  return {
    ok: errors.length === 0,
    codeScanning: { ok: codeScanningRes.ok, ...csSummary, pages: codeScanningRes.pages },
    dependabot: { ok: dependabotRes.ok, ...depSummary, unverifiedInCi: dependabotUnverifiedInCi, pages: dependabotRes.pages },
    secretScanning: { ok: secretScanningRes.ok, total: secretCount, truncated: secretTruncated, unverifiedInCi: secretUnverifiedInCi, pages: secretScanningRes.pages },
    acknowledged,
    warnings,
    errors,
  };
}

export const INTERNAL_ONLY_CONFIG_KEYS = Object.freeze([
  'lastSeenVersion',
  'advisorDecisions',
  'advisorLastReviewedVersion',
  'advisorNoticeDismissedVersion',
  'advisorNoticeDismissedHarnesses',
  'advisorSeenHarnesses',
]);

export const PREFS_OR_FILE_ONLY_CONFIG_KEYS = Object.freeze([
  'ui',
  'customHarnesses',
  'updateOverrides',
  'lastSeenVersion',
  'advisorDecisions',
  'advisorLastReviewedVersion',
  'advisorNoticeDismissedVersion',
  'advisorNoticeDismissedHarnesses',
  'advisorSeenHarnesses',
]);

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const REGEX_PREV_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'of',
  'yield',
  'await',
  'else',
  'do',
]);

function canPrecedeRegexLiteral(source, slashIdx) {
  let j = slashIdx - 1;
  while (j >= 0 && /\s/.test(source[j])) j--;
  if (j < 0) return true;
  const ch = source[j];
  if ('([{:;,=!?&|+-*%^~<>'.includes(ch)) return true;
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let start = j;
    while (start > 0 && /[A-Za-z0-9_$]/.test(source[start - 1])) start--;
    const word = source.slice(start, j + 1);
    return REGEX_PREV_KEYWORDS.has(word);
  }
  return false;
}

function advanceStringOrComment(source, i) {
  const ch = source[i];
  const next = source[i + 1];
  if (ch === '/' && next === '/') {
    let j = i + 2;
    while (j < source.length && source[j] !== '\n') j++;
    return { nextIdx: j, kind: 'comment' };
  }
  if (ch === '/' && next === '*') {
    let j = i + 2;
    while (j < source.length - 1 && !(source[j] === '*' && source[j + 1] === '/')) j++;
    return { nextIdx: j < source.length - 1 ? j + 2 : source.length, kind: 'comment' };
  }
  if (ch === '/' && next !== '/' && next !== '*' && canPrecedeRegexLiteral(source, i)) {
    let j = i + 1;
    let inCharClass = false;
    while (j < source.length) {
      const c = source[j];
      if (c === '\n' || c === '\r') break;
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === '[') {
        inCharClass = true;
      } else if (c === ']') {
        inCharClass = false;
      } else if (c === '/' && !inCharClass) {
        j++;
        while (j < source.length && /[a-z]/i.test(source[j])) j++;
        return { nextIdx: j, kind: 'regex' };
      }
      j++;
    }
  }
  if (ch === '\'' || ch === '"' || ch === '`') {
    const quote = ch;
    let j = i + 1;
    while (j < source.length) {
      if (source[j] === '\\') {
        j += 2;
        continue;
      }
      if (quote === '`' && source[j] === '$' && source[j + 1] === '{') {
        let exprDepth = 1;
        j += 2;
        while (j < source.length && exprDepth > 0) {
          const inner = advanceStringOrComment(source, j);
          if (inner) {
            j = inner.nextIdx;
            continue;
          }
          if (source[j] === '{') exprDepth++;
          else if (source[j] === '}') exprDepth--;
          j++;
        }
        continue;
      }
      if (source[j] === quote) {
        return { nextIdx: j + 1, kind: 'string' };
      }
      j++;
    }
    return { nextIdx: source.length, kind: 'string' };
  }
  return null;
}

function stripJsComments(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const tok = advanceStringOrComment(source, i);
    if (tok) {
      out += tok.kind === 'comment' ? ' ' : source.slice(i, tok.nextIdx);
      i = tok.nextIdx;
      continue;
    }
    out += source[i++];
  }
  return out;
}

function extractBraceBlock(source, openBraceIdx) {
  if (openBraceIdx < 0 || source[openBraceIdx] !== '{') return null;
  let depth = 0;
  let i = openBraceIdx;
  while (i < source.length) {
    const tok = advanceStringOrComment(source, i);
    if (tok) {
      i = tok.nextIdx;
      continue;
    }
    if (source[i] === '{') {
      depth++;
    } else if (source[i] === '}') {
      depth--;
      if (depth === 0) {
        return { text: source.slice(openBraceIdx, i + 1), endIdx: i + 1 };
      }
    }
    i++;
  }
  return null;
}

function extractTopLevelObjectKeys(objectBlock) {
  if (typeof objectBlock !== 'string' || !objectBlock.startsWith('{') || !objectBlock.endsWith('}')) {
    return [];
  }
  const inner = objectBlock.slice(1, -1);
  const keys = [];
  let i = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let expectingKey = true;

  const skipWsAndComments = (pos) => {
    let p = pos;
    while (p < inner.length) {
      if (/\s/.test(inner[p])) {
        p++;
        continue;
      }
      const tok = advanceStringOrComment(inner, p);
      if (tok && tok.kind === 'comment') {
        p = tok.nextIdx;
        continue;
      }
      break;
    }
    return p;
  };

  while (i < inner.length) {
    i = skipWsAndComments(i);
    if (i >= inner.length) break;

    if (braceDepth === 0 && bracketDepth === 0 && parenDepth === 0 && expectingKey) {
      const ch = inner[i];
      if (ch === ',') {
        i++;
        continue;
      }
      let candKey = null;
      let afterKey = i;
      if (ch === '\'' || ch === '"') {
        const tok = advanceStringOrComment(inner, i);
        if (tok && tok.nextIdx > i + 1) {
          candKey = inner.slice(i + 1, tok.nextIdx - 1);
          afterKey = tok.nextIdx;
        }
      } else if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < inner.length && /[A-Za-z0-9_$]/.test(inner[j])) j++;
        candKey = inner.slice(i, j);
        afterKey = j;
      }

      if (candKey !== null) {
        const peek = skipWsAndComments(afterKey);
        if (inner[peek] === ':') {
          keys.push(candKey);
          i = peek + 1;
          expectingKey = false;
          continue;
        }
        if (peek >= inner.length || inner[peek] === ',') {
          keys.push(candKey);
          i = peek < inner.length ? peek + 1 : peek;
          expectingKey = true;
          continue;
        }
      }
      expectingKey = false;
    }

    const tok = advanceStringOrComment(inner, i);
    if (tok) {
      i = tok.nextIdx;
      continue;
    }

    const ch = inner[i];
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === ',' && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
      expectingKey = true;
    }
    i++;
  }

  return keys;
}

export const CLI_SHOW_ABBREVIATED_LABELS = Object.freeze({
  keepLatestOldBackup: 'keepLatestOld',
  discoverLimitPerCategory: 'discoverLimit',
});

function extractParenCallArgs(source, openParenIdx) {
  if (openParenIdx < 0 || source[openParenIdx] !== '(') return null;
  let depth = 0;
  let i = openParenIdx;
  while (i < source.length) {
    const tok = advanceStringOrComment(source, i);
    if (tok) {
      i = tok.nextIdx;
      continue;
    }
    if (source[i] === '(') {
      depth++;
    } else if (source[i] === ')') {
      depth--;
      if (depth === 0) {
        return { text: source.slice(openParenIdx, i + 1), endIdx: i + 1 };
      }
    }
    i++;
  }
  return null;
}

function readSettingsSurfaceSources(absRoot) {
  const facadePath = path.join(absRoot, 'src', 'tui', 'settings.js');
  const sources = [];
  try {
    sources.push({ filePath: facadePath, src: fs.readFileSync(facadePath, 'utf8') });
  } catch (err) {
    return { ok: false, sources: [], error: `config-parity: failed to read src/tui/settings.js (${err.message})` };
  }
  const subDir = path.join(absRoot, 'src', 'tui', 'settings');
  let entries = [];
  try {
    entries = fs.readdirSync(subDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, sources: [], error: `config-parity: failed to read src/tui/settings/ (${err.message})` };
    }
  }
  const jsFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => entry.name)
    .sort();
  for (const name of jsFiles) {
    const filePath = path.join(subDir, name);
    try {
      sources.push({ filePath, src: fs.readFileSync(filePath, 'utf8') });
    } catch (err) {
      return { ok: false, sources: [], error: `config-parity: failed to read src/tui/settings/${name} (${err.message})` };
    }
  }
  return { ok: true, sources, error: null };
}

function collectRowKeysFromReturnArrays(cleanedBody, registeredCategories, prefKeys) {
  const returnArrRe = /\breturn\s*\[/g;
  const spreadCalls = [];
  let rm;
  while ((rm = returnArrRe.exec(cleanedBody)) !== null) {
    let idx = rm.index + rm[0].length;
    let arrDepth = 1;
    while (idx < cleanedBody.length && arrDepth > 0) {
      const tok = advanceStringOrComment(cleanedBody, idx);
      if (tok) {
        idx = tok.nextIdx;
        continue;
      }
      const ch = cleanedBody[idx];
      if (ch === '[') {
        arrDepth++;
      } else if (ch === ']') {
        arrDepth--;
      } else if (ch === '{' && arrDepth === 1) {
        const rowObj = extractBraceBlock(cleanedBody, idx);
        if (rowObj) {
          const keyM = /\bkey\s*:\s*['"]([A-Za-z0-9_.-]+)['"]/.exec(rowObj.text);
          const catM = /\bcategoryId\s*:\s*['"]([A-Za-z0-9_-]+)['"]/.exec(rowObj.text);
          const hasKind = /\bkind\s*:\s*['"][A-Za-z0-9_-]+['"]/.test(rowObj.text);
          const validCat = catM && (registeredCategories.size === 0 || registeredCategories.has(catM[1]));
          if (keyM && validCat && hasKind) {
            prefKeys.add(keyM[1]);
          }
          idx = rowObj.endIdx;
          continue;
        }
      } else if (arrDepth === 1 && cleanedBody.startsWith('...', idx)) {
        const spreadM = /^\.\.\.\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(cleanedBody.slice(idx));
        if (spreadM) {
          spreadCalls.push(spreadM[1]);
          idx += spreadM[0].length;
          continue;
        }
      }
      idx++;
    }
    returnArrRe.lastIndex = idx;
  }
  return spreadCalls;
}

function indexSettingsModules(sources) {
  const modules = new Map();
  const fnRe = /(?:export\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{/g;
  const importRe = /import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/g;
  for (const { filePath, src } of sources) {
    const fnBlocks = new Map();
    const imports = new Map();
    let m;
    while ((m = fnRe.exec(src)) !== null) {
      const block = extractBraceBlock(src, m.index + m[0].length - 1);
      if (block) {
        fnBlocks.set(m[1], block.text);
      }
    }
    while ((m = importRe.exec(src)) !== null) {
      const targetPath = path.resolve(path.dirname(filePath), m[2]);
      for (const part of m[1].split(',')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const asM = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(trimmed);
        if (asM) {
          imports.set(asM[2] || asM[1], { filePath: targetPath, exportName: asM[1] });
        }
      }
    }
    modules.set(filePath, { fnBlocks, imports });
  }
  return modules;
}

function extractSettingsCategoryIds(settingsSource) {
  const catMatch = /export\s+const\s+SETTINGS_CATEGORIES\s*=\s*\[/.exec(settingsSource);
  if (!catMatch) return new Set();
  const ids = new Set();
  let idx = catMatch.index + catMatch[0].length;
  let arrDepth = 1;
  while (idx < settingsSource.length && arrDepth > 0) {
    const tok = advanceStringOrComment(settingsSource, idx);
    if (tok) {
      idx = tok.nextIdx;
      continue;
    }
    const ch = settingsSource[idx];
    if (ch === '[') arrDepth++;
    else if (ch === ']') arrDepth--;
    else if (ch === '{' && arrDepth === 1) {
      const obj = extractBraceBlock(settingsSource, idx);
      if (obj) {
        const idM = /\bid\s*:\s*['"]([A-Za-z0-9_-]+)['"]/.exec(stripJsComments(obj.text));
        if (idM) ids.add(idM[1]);
        idx = obj.endIdx;
        continue;
      }
    }
    idx++;
  }
  return ids;
}
function extractDefaultConfigKeysFromSource(configSource) {
  const match = /export\s+const\s+DEFAULT_CONFIG\s*=\s*\{/.exec(configSource);
  if (!match) return null;
  const openIdx = match.index + match[0].length - 1;
  const block = extractBraceBlock(configSource, openIdx);
  if (!block) return null;
  return extractTopLevelObjectKeys(block.text);
}

function stripMarkdownFencesAndComments(markdown) {
  const rawLines = String(markdown || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const lines = stripUnfencedHtmlComments(rawLines);
  const fence = { inFence: false, char: '', len: 0 };
  const out = [];
  for (const line of lines) {
    const wasInFence = fence.inFence;
    advanceFenceState(fence, line);
    if (wasInFence || fence.inFence) continue;
    out.push(line);
  }
  return out.join('\n');
}

/**
 * Verify every top-level key in `DEFAULT_CONFIG` (`src/config.js`) is accounted for
 * across TUI Preferences (`src/tui/settings.js`), CLI `hm config` (`src/cli/config.js`),
 * and configuration documentation (`docs/configuration.md`).
 *
 * @param {string} [repoRoot]
 * @param {{ defaultConfigKeys?: string[], defaultConfig?: Record<string, unknown> }} [options]
 */
export function checkConfigSurfaceParity(repoRoot = REPO_ROOT, options = {}) {
  const absRoot = path.resolve(repoRoot);
  const errors = [];

  let defaultKeys = null;
  if (Array.isArray(options.defaultConfigKeys)) {
    defaultKeys = options.defaultConfigKeys.filter((k) => typeof k === 'string' && k.trim());
  } else if (options.defaultConfig && typeof options.defaultConfig === 'object' && !Array.isArray(options.defaultConfig)) {
    defaultKeys = Object.keys(options.defaultConfig);
  } else {
    const configPath = path.join(absRoot, 'src', 'config.js');
    let configSource = '';
    try {
      configSource = fs.readFileSync(configPath, 'utf8');
    } catch (err) {
      return {
        ok: false,
        count: 0,
        keys: [],
        errors: [`config-parity: failed to read src/config.js (${err.message})`],
      };
    }
    const extracted = extractDefaultConfigKeysFromSource(configSource);
    if (!extracted || extracted.length === 0) {
      return {
        ok: false,
        count: 0,
        keys: [],
        errors: ['config-parity: failed to parse top-level keys from DEFAULT_CONFIG in src/config.js'],
      };
    }
    if (absRoot === REPO_ROOT) {
      const runtimeKeys = Object.keys(DEFAULT_CONFIG);
      const extractedSet = new Set(extracted);
      const runtimeSet = new Set(runtimeKeys);
      for (const k of runtimeKeys) {
        if (!extractedSet.has(k)) {
          errors.push(`config-parity: static parser missed runtime DEFAULT_CONFIG key "${k}"`);
        }
      }
      for (const k of extracted) {
        if (!runtimeSet.has(k)) {
          errors.push(`config-parity: static parser reported unexpected key "${k}" not in runtime DEFAULT_CONFIG`);
        }
      }
      defaultKeys = runtimeKeys;
    } else {
      defaultKeys = extracted;
    }
  }

  const defaultKeySet = new Set(defaultKeys);
  const internalOnlySet = new Set(INTERNAL_ONLY_CONFIG_KEYS);
  const prefsOrFileOnlySet = new Set(PREFS_OR_FILE_ONLY_CONFIG_KEYS);

  for (const k of INTERNAL_ONLY_CONFIG_KEYS) {
    if (!defaultKeySet.has(k)) {
      errors.push(`config-parity: INTERNAL_ONLY_CONFIG_KEYS contains unknown key "${k}" not in DEFAULT_CONFIG`);
    }
  }
  for (const k of PREFS_OR_FILE_ONLY_CONFIG_KEYS) {
    if (!defaultKeySet.has(k)) {
      errors.push(`config-parity: PREFS_OR_FILE_ONLY_CONFIG_KEYS contains unknown key "${k}" not in DEFAULT_CONFIG`);
    }
  }

  // 1. TUI Preferences (src/tui/settings.js and src/tui/settings/*.js)
  const settingsRead = readSettingsSurfaceSources(absRoot);
  if (!settingsRead.ok) {
    errors.push(settingsRead.error);
  } else {
    const settingsSources = settingsRead.sources;
    let rowsEntry = null;
    for (const entry of settingsSources) {
      const rowsMatch = /export\s+function\s+getSettingsRows\s*\([^)]*\)\s*\{/.exec(entry.src);
      if (rowsMatch) {
        const block = extractBraceBlock(entry.src, rowsMatch.index + rowsMatch[0].length - 1);
        if (block) {
          rowsEntry = { filePath: entry.filePath, text: block.text };
          break;
        }
      }
    }
    if (!rowsEntry) {
      errors.push('config-parity: failed to locate getSettingsRows() in src/tui/settings.js');
    } else {
      const registeredCategories = new Set();
      for (const entry of settingsSources) {
        for (const id of extractSettingsCategoryIds(entry.src)) {
          registeredCategories.add(id);
        }
      }
      const modules = indexSettingsModules(settingsSources);
      const prefKeys = new Set();
      const visited = new Set([`${rowsEntry.filePath}::getSettingsRows`]);
      const queue = [rowsEntry];
      while (queue.length > 0) {
        const current = queue.shift();
        const cleaned = stripJsComments(current.text);
        const delegated = collectRowKeysFromReturnArrays(cleaned, registeredCategories, prefKeys);
        const mod = modules.get(current.filePath);
        if (!mod) continue;
        for (const fnName of delegated) {
          let targetFile = current.filePath;
          let targetName = fnName;
          let helperBody = mod.fnBlocks.get(fnName);
          if (!helperBody && mod.imports.has(fnName)) {
            const binding = mod.imports.get(fnName);
            targetFile = binding.filePath;
            targetName = binding.exportName;
            helperBody = modules.get(targetFile)?.fnBlocks.get(targetName);
          }
          const visitKey = `${targetFile}::${targetName}`;
          if (!helperBody || visited.has(visitKey)) continue;
          visited.add(visitKey);
          queue.push({ filePath: targetFile, text: helperBody });
        }
      }
      const hasNestedUi = Array.from(prefKeys).some((pk) => pk.startsWith('ui.'));
      for (const configKey of defaultKeys) {
        if (internalOnlySet.has(configKey)) continue;
        if (prefKeys.has(configKey)) continue;
        if (configKey === 'ui' && hasNestedUi) continue;
        errors.push(`config-parity: DEFAULT_CONFIG key "${configKey}" is missing from TUI Preferences (src/tui/settings.js)`);
      }
    }
  }

  // 2. CLI `hm config` (src/cli/config.js)
  let cliConfigSource = null;
  try {
    cliConfigSource = fs.readFileSync(path.join(absRoot, 'src', 'cli', 'config.js'), 'utf8');
  } catch (err) {
    errors.push(`config-parity: failed to read src/cli/config.js (${err.message})`);
  }
  if (cliConfigSource !== null) {
    const cmdMatch = /export\s+async\s+function\s+cmdConfig\s*\([^)]*\)\s*\{/.exec(cliConfigSource);
    const cmdBlock = cmdMatch ? extractBraceBlock(cliConfigSource, cmdMatch.index + cmdMatch[0].length - 1) : null;
    if (!cmdBlock) {
      errors.push('config-parity: failed to locate cmdConfig() in src/cli/config.js');
    } else {
      const cleanedCmd = stripJsComments(cmdBlock.text);
      const showMatch = /if\s*\(\s*!key\s*\|\|\s*key\s*===\s*['"]show['"]\s*\)\s*\{/.exec(cleanedCmd);
      const showBlock = showMatch ? extractBraceBlock(cleanedCmd, showMatch.index + showMatch[0].length - 1) : null;
      if (!showBlock) {
        errors.push('config-parity: failed to locate "hm config show" block in src/cli/config.js');
      } else {
        // 2a. Every DEFAULT_CONFIG key must be printed via `console.log(...)` in human-readable `hm config show`
        //     (slice past the early `if (flags.has('--json')) { ... }` return and inspect only emitted log statements).
        const jsonBranchMatch = /if\s*\(\s*flags\.has\s*\(\s*['"]--json['"]\s*\)\s*\)\s*\{/.exec(showBlock.text);
        const jsonBranch = jsonBranchMatch
          ? extractBraceBlock(showBlock.text, jsonBranchMatch.index + jsonBranchMatch[0].length - 1)
          : null;
        const humanShowText = jsonBranch ? showBlock.text.slice(jsonBranch.endIdx) : showBlock.text;
        const emittedShowLogs = [];
        const logRe = /\bconsole\.log\s*\(/g;
        let lm;
        while ((lm = logRe.exec(humanShowText)) !== null) {
          const callBlock = extractParenCallArgs(humanShowText, lm.index + lm[0].length - 1);
          if (callBlock) {
            emittedShowLogs.push(callBlock.text);
            logRe.lastIndex = callBlock.endIdx;
          }
        }
        const emittedShowText = emittedShowLogs.join('\n');
        for (const configKey of defaultKeys) {
          const esc = escapeRegExp(configKey);
          const abbrev = CLI_SHOW_ABBREVIATED_LABELS[configKey];
          const hasCfgInLog = new RegExp(`\\bcfg\\.${esc}\\b`).test(emittedShowText);
          const hasLabelInLog = new RegExp(`\\b${esc}\\s*:`).test(emittedShowText);
          const hasAbbrevInLog = abbrev ? new RegExp(`\\b${escapeRegExp(abbrev)}\\s*:`).test(emittedShowText) : false;
          if (!hasCfgInLog && !hasLabelInLog && !hasAbbrevInLog) {
            errors.push(`config-parity: DEFAULT_CONFIG key "${configKey}" is not surfaced in "hm config show" (src/cli/config.js)`);
          }
        }

        // 2b. Every non-allowlisted DEFAULT_CONFIG key must have its own reachable `if (key === ...)`
        //     CLI setter branch persisting a single-key patch for that setting (with at least one lowercase unshadowed alias).
        const settersSection = cleanedCmd.slice(showBlock.endIdx);
        const cliSetterKeys = new Set();
        const seenBranchAliases = new Set();
        const branchRe = /\bif\s*\(([^)]*\bkey\s*===[^)]*)\)\s*\{/g;
        let bm;
        while ((bm = branchRe.exec(settersSection)) !== null) {
          const branchCond = bm[1];
          const branchOpenIdx = bm.index + bm[0].length - 1;
          const branchBlock = extractBraceBlock(settersSection, branchOpenIdx);
          if (!branchBlock) continue;
          const aliasRe = /\bkey\s*===\s*['"]([A-Za-z0-9_-]+)['"]/g;
          const branchAliases = [];
          let am;
          while ((am = aliasRe.exec(branchCond)) !== null) {
            branchAliases.push(am[1]);
          }
          // `cmdConfig` lowercases `key`, so only lowercase unshadowed aliases are reachable
          const reachableAliases = branchAliases.filter((a) => a === a.toLowerCase() && !seenBranchAliases.has(a));
          const hasReachableAlias = reachableAliases.length > 0;
          for (const a of branchAliases) {
            if (a === a.toLowerCase()) seenBranchAliases.add(a);
          }
          if (hasReachableAlias) {
            const persistRe = /\b(?:persistConfigOrFail|saveConfigSafe)\s*\(/g;
            let pm;
            while ((pm = persistRe.exec(branchBlock.text)) !== null) {
              let scanIdx = pm.index + pm[0].length;
              let callParenDepth = 1;
              while (scanIdx < branchBlock.text.length && callParenDepth > 0) {
                const tok = advanceStringOrComment(branchBlock.text, scanIdx);
                if (tok) {
                  scanIdx = tok.nextIdx;
                  continue;
                }
                const ch = branchBlock.text[scanIdx];
                if (ch === '{' && callParenDepth === 1) {
                  const patchBlock = extractBraceBlock(branchBlock.text, scanIdx);
                  if (patchBlock) {
                    const patchKeys = extractTopLevelObjectKeys(patchBlock.text);
                    if (patchKeys.length === 1) {
                      cliSetterKeys.add(patchKeys[0]);
                    }
                    scanIdx = patchBlock.endIdx;
                    continue;
                  }
                } else if (ch === '(') {
                  callParenDepth++;
                } else if (ch === ')') {
                  callParenDepth--;
                }
                scanIdx++;
              }
            }
          }
          branchRe.lastIndex = branchBlock.endIdx;
        }

        for (const configKey of defaultKeys) {
          if (prefsOrFileOnlySet.has(configKey)) continue;
          if (!cliSetterKeys.has(configKey)) {
            errors.push(
              `config-parity: DEFAULT_CONFIG key "${configKey}" is missing a CLI setter in "hm config" (src/cli/config.js)`
            );
          }
        }
      }
    }
  }

  // 3. Documentation (docs/configuration.md)
  let docsSource = null;
  try {
    docsSource = fs.readFileSync(path.join(absRoot, 'docs', 'configuration.md'), 'utf8');
  } catch (err) {
    errors.push(`config-parity: failed to read docs/configuration.md (${err.message})`);
  }
  if (docsSource !== null) {
    const unfencedDocs = stripMarkdownFencesAndComments(docsSource);
    for (const configKey of defaultKeys) {
      if (!unfencedDocs.includes(`\`${configKey}\``)) {
        errors.push(`config-parity: DEFAULT_CONFIG key "${configKey}" is missing from docs/configuration.md`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    count: defaultKeys.length,
    keys: defaultKeys,
    errors,
  };
}

/**
 * Run all pre-release validation checks against `repoRoot`.
 *
 * @param {{
 *   repoRoot?: string,
 *   checkConfigParity?: boolean,
 *   checkTrustIndex?: boolean,
 *   checkScreenshots?: boolean,
 *   checkNarrativeDocs?: boolean,
 *   checkAdvisories?: boolean,
 *   allowAdvisoriesForVersion?: string | null,
 *   checkAlerts?: boolean,
 *   allowAlertsForVersion?: string | null,
 *   env?: Record<string, string | undefined>,
 *   packFiles?: string[],
 *   runGh?: (args: string[]) => { status: number | null, stdout?: string, stderr?: string, error?: Error, signal?: string | null, missingGh?: boolean },
 * }} [options]
 */
export function runReleaseChecks(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const env = options.env ?? process.env;
  const errors = [];
  const warnings = [];
  const summary = [];

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  } catch (err) {
    return {
      ok: false,
      summary: [],
      warnings: [],
      errors: [`package.json: failed to read or parse (${err.message})`],
    };
  }

  const version = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
  const repoSlug = parseRepoSlugFromPackage(pkg);

  let changelogText = '';
  try {
    changelogText = fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8');
  } catch (err) {
    errors.push(`CHANGELOG.md: failed to read (${err.message})`);
  }

  const wingetManifests = [];
  for (const relFile of WINGET_MANIFEST_FILES) {
    try {
      const content = fs.readFileSync(path.join(repoRoot, relFile), 'utf8');
      wingetManifests.push({ file: relFile, content });
    } catch (err) {
      errors.push(`${relFile}: failed to read (${err.message})`);
    }
  }

  const versionRes = checkVersionSync({ pkgVersion: version, changelogText, wingetManifests });
  errors.push(...versionRes.errors);
  summary.push(
    `version-sync: ${versionRes.ok ? 'OK' : 'FAIL'} (v${version || '?'}, ${versionRes.date || 'no date'}, ${wingetManifests.length}/3 WinGet manifests)`
  );

  let publishedTag;
  if (options.checkAlerts || options.checkAdvisories) {
    try {
      publishedTag = resolveReleasePredecessor({ repoSlug, version, changelogText, repoRoot, env, runGh: options.runGh });
      summary.push(`published-predecessor: OK (${publishedTag})`);
    } catch (err) {
      errors.push(err.message);
      summary.push('published-predecessor: FAIL');
    }
  }
  const compareRes = checkChangelogCompareLinks(changelogText, version, repoSlug, Boolean(publishedTag));
  errors.push(...compareRes.errors);
  summary.push(`changelog-links: ${compareRes.ok ? 'OK' : 'FAIL'} (${repoSlug})`);

  let readmeText = '';
  try {
    readmeText = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  } catch (err) {
    errors.push(`README.md: failed to read (${err.message})`);
  }
  const readmeRes = checkReadmeRelativeLinks(readmeText, repoRoot);
  errors.push(...readmeRes.errors);
  summary.push(`readme-links: ${readmeRes.ok ? 'OK' : 'FAIL'} (${readmeRes.count} relative link(s))`);

  const runtimeInventory = inspectRuntimeModules(repoRoot);
  const expectedRuntimeFiles = [...runtimeInventory.files];
  if (needsSnapshot(repoRoot, version)) {
    expectedRuntimeFiles.push(...snapshotFiles);
    try {
      const manifest = verifySnapshot(repoRoot);
      summary.push(`data-snapshot: OK (${manifest.dataVersion})`);
    } catch {
      errors.push('Invalid or missing catalog/manifest.json snapshot. Run npm run data:snapshot before release.');
    }
  }
  for (const sym of runtimeInventory.symlinks) {
    errors.push(`npm pack: symlinked runtime path "${sym}" is omitted by npm pack and not allowed`);
  }
  let packOk = false;
  let packCount = 0;
  if (Array.isArray(options.packFiles)) {
    const allowRes = checkNpmPackAllowlist(options.packFiles, { expectedRuntimeFiles });
    packOk = allowRes.ok && runtimeInventory.symlinks.length === 0;
    packCount = allowRes.count;
    errors.push(...allowRes.errors);
  } else {
    const dryRun = runNpmPackDryRun(repoRoot, { env });
    if (!dryRun.ok) {
      errors.push(...dryRun.errors);
    } else {
      const allowRes = checkNpmPackAllowlist(dryRun.files, { expectedRuntimeFiles });
      packOk = allowRes.ok && runtimeInventory.symlinks.length === 0;
      packCount = allowRes.count;
      errors.push(...allowRes.errors);
    }
  }
  summary.push(`npm-pack: ${packOk ? 'OK' : 'FAIL'} (${packCount} file(s))`);

  if (options.checkConfigParity !== false) {
    const parityRes = checkConfigSurfaceParity(repoRoot);
    errors.push(...parityRes.errors);
    summary.push(`config-parity: ${parityRes.ok ? 'OK' : 'FAIL'} (${parityRes.count} key(s))`);
  }

  if (options.checkTrustIndex !== false) {
    const trustRes = checkTrustIndex({ repoRoot });
    errors.push(...trustRes.errors);
    summary.push(
      `trust-index: ${trustRes.ok ? 'OK' : 'FAIL'} (${trustRes.entryCount} entrypoint(s) across ${trustRes.domainCount} domain(s))`
    );
  }

  if (options.checkScreenshots !== false) {
    const shotRes = checkScreenshotsFreshness(repoRoot, { version });
    errors.push(...shotRes.errors);
    summary.push(`screenshots: ${shotRes.ok ? 'OK' : 'FAIL'} (${shotRes.count} screenshot(s), v${version || '?'})`);
  }

  if (options.checkNarrativeDocs !== false) {
    const docRes = checkNarrativeDocFreshness(repoRoot, { version, changelogText });
    errors.push(...docRes.errors);
    summary.push(
      `narrative-docs: ${docRes.ok ? 'OK' : 'FAIL'} (${docRes.checkedFiles} file(s), ${docRes.countChecks} count check(s))`
    );
  }

  if (options.checkDoctorRuleFreshness !== false) {
    const freshness = evaluateDoctorRuleFreshness({
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.maxRuleAgeDays !== undefined ? { maxAgeDays: options.maxRuleAgeDays } : {}),
    });
    for (const inv of freshness.invalidRules) {
      errors.push(`Doctor rule "${inv.ruleId}" has invalid verifiedAt metadata: ${inv.reason}`);
    }
    if (freshness.staleRules.length > 0) {
      const sample = freshness.staleRules
        .slice(0, 5)
        .map((r) => `${r.ruleId} (${r.verifiedAt}, ${r.ageDays}d)`)
        .join(', ');
      warnings.push(
        `${freshness.staleRules.length} Doctor rule(s) exceed the ${freshness.maxAgeDays}-day verifiedAt review cadence: ${sample}`
      );
    }
    summary.push(formatDoctorRuleFreshnessSummary(freshness));
  }

  if (options.checkAdvisories) {
    const advRes = checkSecurityAdvisories({
      repoSlug,
      version,
      acknowledgedVersion: options.allowAdvisoriesForVersion ?? undefined,
      repoRoot,
      env,
      runGh: options.runGh,
    });
    if (advRes.warning) {
      warnings.push(advRes.warning);
      summary.push(`security-advisories: WARN (${advRes.warning})`);
    } else {
      errors.push(...advRes.errors);
      summary.push(`security-advisories: ${advRes.ok ? 'OK' : 'FAIL'} (${advRes.checked} checked)`);
    }
  }

  if (options.checkAlerts) {
    const alertsRes = checkSecurityAlerts({
      repoSlug,
      version,
      acknowledgedVersion: options.allowAlertsForVersion ?? undefined,
      repoRoot,
      env,
      runGh: options.runGh,
    });
    warnings.push(...alertsRes.warnings);
    errors.push(...alertsRes.errors);
    const formatAlertCount = (entry) => {
      if (entry.unverifiedInCi) return 'unverified-in-ci';
      if (!entry.ok && entry.total === 0) return 'unknown';
      if (entry.truncated || (!entry.ok && entry.total > 0)) return `>=${entry.total}`;
      return String(entry.total);
    };
    const alertCounts = `code-scanning: ${formatAlertCount(alertsRes.codeScanning)}, dependabot: ${formatAlertCount(alertsRes.dependabot)}, secret-scanning: ${formatAlertCount(alertsRes.secretScanning)}`;
    const alertStatus = !alertsRes.ok ? 'FAIL' : alertsRes.warnings.length > 0 ? 'WARN' : 'OK';
    summary.push(`security-alerts: ${alertStatus} (${alertCounts})`);
  }

  return {
    ok: errors.length === 0,
    version,
    repoSlug,
    summary,
    warnings,
    errors,
  };
}

/**
 * Run all deterministic pre-release checks plus optional opt-in advisory Jev (`jev-1.14.0`)
 * prose & freshness pre-filtering (`--jev-prose`).
 *
 * Deterministic checks always run unchanged and remain authoritative; Jev is strictly advisory
 * and fails open with a warning on missing `TYPESAFE_API_KEY` or API/timeout errors.
 *
 * @param {Parameters<typeof runReleaseChecks>[0] & {
 *   jevProse?: boolean,
 *   jevProseNotes?: string | { file: string, text: string } | null,
 *   jevProseOptions?: Parameters<typeof runJevProsePrefilter>[1],
 * }} [options]
 */
export async function runReleaseChecksAsync(options = {}) {
  const res = runReleaseChecks(options);
  if (!options.jevProse) {
    return { ...res, jevProse: null };
  }

  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const env = options.env ?? process.env;
  let jevProse;
  try {
    jevProse = await runJevProsePrefilter(repoRoot, {
      version: res.version || '',
      env,
      ...(options.jevProseNotes !== undefined ? { draftReleaseNotes: options.jevProseNotes } : {}),
      ...options.jevProseOptions,
    });
  } catch (err) {
    const rawKey =
      options.jevProseOptions?.apiKey !== undefined ? options.jevProseOptions.apiKey : env?.[TYPESAFE_API_KEY_ENV];
    const detail = redactJevText(err, typeof rawKey === 'string' ? rawKey : '');
    jevProse = {
      ok: true,
      advisory: true,
      model: 'jev-1.14.0',
      endpoint: '',
      threshold: 0.75,
      checkedFiles: 0,
      files: [],
      skippedFiles: [],
      totalChunks: 0,
      evaluatedChunks: 0,
      batchesAttempted: 0,
      batchesSucceeded: 0,
      apiCalled: false,
      degraded: true,
      degradedReason: 'api_error',
      warning: `jev-prose: unexpected error (${detail}); failing open`,
      usage: null,
      flagged: [],
    };
  }

  if (jevProse.warning) {
    res.warnings.push(jevProse.warning);
  }
  if (jevProse.degraded) {
    res.summary.push(`jev-prose: WARN (${jevProse.warning || jevProse.degradedReason || 'degraded'})`);
  } else {
    res.summary.push(
      `jev-prose: OK (${jevProse.flagged.length} flagged / ${jevProse.evaluatedChunks} chunk(s) across ${jevProse.checkedFiles} file(s), threshold > ${jevProse.threshold.toFixed(2)})`
    );
  }

  return { ...res, jevProse };
}

export function formatUsage() {
  return [
    'Usage:',
    '  node scripts/check-release.mjs [options]',
    '',
    'Both --check-advisories and --check-alerts also check the previous published GitHub Release.',
    '',
    'Options:',
    '  --check-advisories                       Query GitHub security advisories via gh api and fail on draft/triage advisories',
    '  --allow-advisories-for-version <X.Y.Z>   Acknowledge reviewed draft/triage advisories for this exact release version (or set HM_ACK_ADVISORIES_VERSION)',
    '  --check-alerts                           Query GitHub Code Scanning (main), Dependabot, and Secret Scanning open alerts via gh api',
    '  --allow-alerts-for-version <X.Y.Z>       Acknowledge reviewed medium+ Code Scanning/Dependabot alerts for this exact version (or set RELEASE_ACK_ALERTS_VERSION; never bypasses Secret Scanning)',
    '  --jev-prose                              Run opt-in advisory Jev (jev-1.14.0) doc freshness & AI-writing-tell pre-filter over tracked .md files (requires TYPESAFE_API_KEY; fails open)',
    '  --jev-prose-json                         Emit machine-readable JSON shortlist on stdout (requires --jev-prose)',
    '  --jev-prose-notes <path>                 Include an additional draft release-notes Markdown file inside the repo (requires --jev-prose)',
    '  -h, --help                               Show this help message',
  ].join('\n');
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  let checkAdvisories = false;
  let allowAdvisoriesForVersion = null;
  let checkAlerts = false;
  let allowAlertsForVersion = null;
  let jevProse = false;
  let jevProseJson = false;
  let jevProseNotes = null;
  let help = false;

  const fail = (error) => ({
    checkAdvisories: false,
    allowAdvisoriesForVersion: null,
    checkAlerts: false,
    allowAlertsForVersion: null,
    jevProse: false,
    jevProseJson: false,
    jevProseNotes: null,
    help: false,
    error,
  });

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check-advisories') {
      checkAdvisories = true;
      continue;
    }
    if (arg === '--allow-advisories-for-version') {
      const next = argv[++i];
      if (!next || !isValidSemver(next)) {
        return fail('Option "--allow-advisories-for-version" requires a valid semver version (e.g. 2.7.0).');
      }
      allowAdvisoriesForVersion = next.trim();
      continue;
    }
    if (arg.startsWith('--allow-advisories-for-version=')) {
      const val = arg.slice('--allow-advisories-for-version='.length).trim();
      if (!isValidSemver(val)) {
        return fail('Option "--allow-advisories-for-version=" requires a valid semver version (e.g. 2.7.0).');
      }
      allowAdvisoriesForVersion = val;
      continue;
    }
    if (arg === '--check-alerts') {
      checkAlerts = true;
      continue;
    }
    if (arg === '--allow-alerts-for-version') {
      const next = argv[++i];
      if (!next || !isValidSemver(next)) {
        return fail('Option "--allow-alerts-for-version" requires a valid semver version (e.g. 2.12.0).');
      }
      allowAlertsForVersion = next.trim();
      continue;
    }
    if (arg.startsWith('--allow-alerts-for-version=')) {
      const val = arg.slice('--allow-alerts-for-version='.length).trim();
      if (!isValidSemver(val)) {
        return fail('Option "--allow-alerts-for-version=" requires a valid semver version (e.g. 2.12.0).');
      }
      allowAlertsForVersion = val;
      continue;
    }
    if (arg === '--jev-prose') {
      jevProse = true;
      continue;
    }
    if (arg === '--jev-prose-json') {
      jevProseJson = true;
      continue;
    }
    if (arg === '--jev-prose-notes') {
      const next = argv[++i];
      if (!next || !next.trim() || next.startsWith('-')) {
        return fail(
          'Option "--jev-prose-notes" requires a file path (use "--jev-prose-notes=<path>" if the path starts with "-").'
        );
      }
      jevProseNotes = next.trim();
      continue;
    }
    if (arg.startsWith('--jev-prose-notes=')) {
      const val = arg.slice('--jev-prose-notes='.length).trim();
      if (!val) {
        return fail('Option "--jev-prose-notes=" requires a non-empty file path.');
      }
      jevProseNotes = val;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    return fail(`Unknown argument "${arg}". Run "node scripts/check-release.mjs --help" for usage.`);
  }

  if (!help && allowAdvisoriesForVersion && !checkAdvisories) {
    return fail('Option "--allow-advisories-for-version" requires "--check-advisories".');
  }
  if (!help && allowAlertsForVersion && !checkAlerts) {
    return fail('Option "--allow-alerts-for-version" requires "--check-alerts".');
  }
  if (!help && jevProseJson && !jevProse) {
    return fail('Option "--jev-prose-json" requires "--jev-prose".');
  }
  if (!help && jevProseNotes && !jevProse) {
    return fail('Option "--jev-prose-notes" requires "--jev-prose".');
  }

  return {
    checkAdvisories,
    allowAdvisoriesForVersion,
    checkAlerts,
    allowAlertsForVersion,
    jevProse,
    jevProseJson,
    jevProseNotes,
    help,
    error: null,
  };
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.error) {
    console.error(`[release:check] Error: ${cli.error}`);
    process.exitCode = 2;
    return;
  }
  if (cli.help) {
    console.log(formatUsage());
    process.exitCode = 0;
    return;
  }

  const checkOpts = {
    checkAdvisories: cli.checkAdvisories,
    allowAdvisoriesForVersion: cli.allowAdvisoriesForVersion,
    checkAlerts: cli.checkAlerts,
    allowAlertsForVersion: cli.allowAlertsForVersion,
  };

  const res = cli.jevProse
    ? await runReleaseChecksAsync({
        ...checkOpts,
        jevProse: true,
        ...(cli.jevProseNotes ? { jevProseNotes: cli.jevProseNotes } : {}),
      })
    : { ...runReleaseChecks(checkOpts), jevProse: null };

  try {
    const status = await syncKnowledgeSnapshot({ mode: 'release' });
    if (status === 'offline') res.warnings.push('knowledge: offline, bundled snapshot valid but freshness unchecked');
    res.summary.push(`knowledge: ${status}`);
  } catch (err) {
    res.errors.push(`knowledge: ${snapshotErrorMessage(err)}`);
    res.ok = false;
  }

  const logLine = cli.jevProseJson ? console.error : console.log;
  for (const line of res.summary) {
    logLine(`[release:check] ${line}`);
  }
  for (const warn of res.warnings) {
    if (process.env.GITHUB_ACTIONS === 'true' && !cli.jevProseJson) {
      console.log(`::warning::[release:check] ${warn}`);
    } else {
      console.warn(`[release:check] WARN: ${warn}`);
    }
  }

  if (cli.jevProseJson && res.jevProse) {
    console.log(
      JSON.stringify({
        ok: res.ok,
        version: res.version || null,
        jevProse: formatJevProseShortlistJson(res.jevProse),
        warnings: res.warnings,
        errors: res.errors,
      })
    );
  } else if (cli.jevProse && res.jevProse && (res.jevProse.flagged.length > 0 || !res.jevProse.degraded)) {
    console.log(formatJevProseShortlistText(res.jevProse));
  }

  if (!res.ok) {
    console.error(`\n[release:check] Failed with ${res.errors.length} error(s):`);
    for (const err of res.errors) {
      console.error(`  - ${err}`);
    }
    process.exitCode = 1;
    return;
  }

  logLine(`[release:check] PASS (v${res.version})`);
}

export function isDirectRun(argv1 = process.argv[1], moduleFile = __filename) {
  if (!argv1) return false;
  try {
    return fs.realpathSync.native(path.resolve(argv1)) === fs.realpathSync.native(moduleFile);
  } catch {
    return path.resolve(argv1) === path.resolve(moduleFile);
  }
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error(`[release:check] Fatal error: ${redactJevText(err)}`);
    process.exitCode = 1;
  });
}
