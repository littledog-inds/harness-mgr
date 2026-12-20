#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const DEFAULT_REPO_SLUG = 'littledog-inds/harness-mgr';
const PRERELEASE_ID = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
export const SEMVER_RE = new RegExp(
  `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*)?$`
);
export const TAG_RE = new RegExp(
  `^v(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*)?$`
);
const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const TARBALL_NAME_RE = /^[A-Za-z0-9._-]+\.tgz$/;
// CommonMark allows at most 3 leading spaces on ATX headings and reference link definitions;
// 4+ spaces or a leading tab begins an indented code block.
const RELEASE_HEADING_RE = /^ {0,3}##\s+\[([^\]]+)\]\s*-\s*(\d{4}-\d{2}-\d{2})\s*$/;
const NEXT_H2_RE = /^ {0,3}##\s+\[/;
const LINK_DEF_WITH_OPTIONAL_TITLE_RE =
  /^ {0,3}\[([^\]]+)\]:\s*(?:<([^>\r\n]+)>|(\S+))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?\s*$/;

/**
 * Parse a CommonMark reference link definition line (at valid 0-3 space indentation,
 * with optional `<...>` destination and optional `"..."`/`'...'`/`(...)` title).
 *
 * @param {string} line
 * @returns {{ label: string, target: string } | null}
 */
export function parseMarkdownLinkDefLine(line) {
  const m = LINK_DEF_WITH_OPTIONAL_TITLE_RE.exec(line);
  if (!m) return null;
  const label = m[1];
  const target = (m[2] ?? m[3] ?? '').trim();
  if (!label || !target) return null;
  return { label, target };
}

/**
 * Return true if `line` (untrimmed) is a Keep a Changelog footer reference definition
 * (`[Unreleased]: https://...` or `[<semver>]: https://...`) at valid CommonMark indentation.
 * Arbitrary reference definitions like `[docs]: https://example.org/` return false so
 * release notes are never truncated mid-section.
 *
 * @param {string} line
 * @returns {boolean}
 */
export function isChangelogFooterDefLine(line) {
  const parsed = parseMarkdownLinkDefLine(line);
  if (!parsed) return false;
  if (!/^https?:\/\//i.test(parsed.target)) return false;
  return parsed.label.toLowerCase() === 'unreleased' || SEMVER_RE.test(parsed.label);
}

function assertValidSemver(raw, label = 'version') {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${label}: expected a string.`);
  }
  const trimmed = raw.trim();
  if (!SEMVER_RE.test(trimmed)) {
    throw new Error(`Invalid ${label} "${raw}": expected semver (e.g. 2.7.0 or 2.8.0-rc.1).`);
  }
  return trimmed;
}

function assertValidTag(raw, label = 'tag') {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${label}: expected a string.`);
  }
  const trimmed = raw.trim();
  if (!TAG_RE.test(trimmed)) {
    throw new Error(`Invalid ${label} "${raw}": expected tag format vX.Y.Z or vX.Y.Z-prerelease.`);
  }
  return trimmed;
}

export function assertValidRepoSlug(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Invalid repo slug: expected "owner/repo".');
  }
  const trimmed = raw.trim();
  if (!REPO_SLUG_RE.test(trimmed)) {
    throw new Error(`Invalid repo slug "${raw}": expected "owner/repo".`);
  }
  const [owner, name] = trimmed.split('/');
  if (owner === '.' || owner === '..' || name === '.' || name === '..') {
    throw new Error(`Invalid repo slug "${raw}": dot segments are not allowed.`);
  }
  return trimmed;
}

function assertValidTarballName(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Invalid tarball name: expected a .tgz filename.');
  }
  const trimmed = raw.trim();
  if (!TARBALL_NAME_RE.test(trimmed) || trimmed.startsWith('.')) {
    throw new Error(`Invalid tarball name "${raw}": expected safe basename ending in .tgz.`);
  }
  return trimmed;
}

/**
 * Parse `owner/repo` from `package.json`'s `repository` field using `new URL(...)`.
 *
 * @param {Record<string, any> | null | undefined} pkg
 * @returns {string}
 */
export function parseRepoSlugFromPackage(pkg) {
  const rawUrl =
    typeof pkg?.repository === 'string'
      ? pkg.repository
      : typeof pkg?.repository?.url === 'string'
        ? pkg.repository.url
        : '';
  const cleaned = rawUrl.trim().replace(/^git\+/, '');
  if (!cleaned) return DEFAULT_REPO_SLUG;

  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') {
      return DEFAULT_REPO_SLUG;
    }
    const parts = parsed.pathname
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.git$/i, '')
      .split('/');
    if (parts.length !== 2) return DEFAULT_REPO_SLUG;
    return assertValidRepoSlug(`${parts[0]}/${parts[1]}`);
  } catch {
    return DEFAULT_REPO_SLUG;
  }
}

/**
 * Advance CommonMark fenced code block state across lines so headings or link
 * definitions inside fenced examples never prematurely terminate a section.
 *
 * @param {{ inFence: boolean, char: string, len: number }} state
 * @param {string} line
 */
export function advanceFenceState(state, line) {
  const trimmedStart = line.replace(/^ {0,3}/, '');
  if (!state.inFence) {
    const openMatch = /^(`{3,}|~{3,})/.exec(trimmedStart);
    if (openMatch) {
      state.inFence = true;
      state.char = openMatch[1][0];
      state.len = openMatch[1].length;
    }
    return;
  }
  const closeRe = state.char === '`' ? /^`{3,}\s*$/ : /^~{3,}\s*$/;
  if (closeRe.test(trimmedStart) && trimmedStart.trim().length >= state.len) {
    state.inFence = false;
    state.char = '';
    state.len = 0;
  }
}

/**
 * Strip HTML comments (`<!-- ... -->`) outside fenced code blocks while preserving
 * line indices so commented-out headings or reference definitions are ignored.
 *
 * @param {string[]} lines
 * @returns {string[]}
 */
export function stripUnfencedHtmlComments(lines) {
  const fence = { inFence: false, char: '', len: 0 };
  let inComment = false;
  const out = [];

  for (const line of lines) {
    const wasInFence = fence.inFence;
    if (!inComment) {
      advanceFenceState(fence, line);
    }
    if (wasInFence || fence.inFence) {
      out.push(line);
      continue;
    }

    let result = '';
    let i = 0;
    while (i < line.length) {
      if (inComment) {
        const endIdx = line.indexOf('-->', i);
        if (endIdx === -1) {
          i = line.length;
        } else {
          inComment = false;
          i = endIdx + 3;
        }
      } else {
        const startIdx = line.indexOf('<!--', i);
        if (startIdx === -1) {
          result += line.slice(i);
          i = line.length;
        } else {
          result += line.slice(i, startIdx);
          inComment = true;
          i = startIdx + 4;
        }
      }
    }
    out.push(result);
  }

  return out;
}

/**
 * Extract the exact `## [<version>] - YYYY-MM-DD` section body from Keep a Changelog markdown.
 * Stops at the next unfenced `## [` heading or unfenced bottom reference link definitions (`[...]: https://...`).
 * Throws if the version is invalid, missing, or has an empty body.
 *
 * @param {string} markdown
 * @param {string} version
 * @returns {string}
 */
export function extractChangelogSection(markdown, version) {
  if (typeof markdown !== 'string') {
    throw new Error('CHANGELOG content must be a string.');
  }
  const normalizedVersion = assertValidSemver(
    typeof version === 'string' ? version.trim().replace(/^v/, '') : version,
    'version'
  );

  const lines = markdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const fence = { inFence: false, char: '', len: 0 };
  let startIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const wasInFence = fence.inFence;
    advanceFenceState(fence, lines[i]);
    if (wasInFence || fence.inFence) continue;
    const match = RELEASE_HEADING_RE.exec(lines[i]);
    if (match && match[1] === normalizedVersion) {
      startIdx = i + 1;
      break;
    }
  }

  if (startIdx === -1) {
    throw new Error(`Version "${normalizedVersion}" not found in CHANGELOG.md (expected "## [${normalizedVersion}] - YYYY-MM-DD").`);
  }

  const bodyLines = [];
  const bodyFence = { inFence: false, char: '', len: 0 };
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    const wasInFence = bodyFence.inFence;
    advanceFenceState(bodyFence, line);
    if (!wasInFence && !bodyFence.inFence) {
      if (NEXT_H2_RE.test(line) || isChangelogFooterDefLine(line)) {
        break;
      }
    }
    bodyLines.push(line);
  }

  const body = bodyLines.join('\n').trim();
  if (!body) {
    throw new Error(`CHANGELOG.md section for version "${normalizedVersion}" is empty.`);
  }

  return body;
}

/**
 * Escape closing `</details>` tags inside auto-generated PR lists so PR titles
 * cannot prematurely close the surrounding collapsible block.
 *
 * @param {string} raw
 * @returns {string}
 */
function sanitizePrListBody(raw) {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/<\/details\s*>/gi, '&lt;/details&gt;')
    .replace(/\n*\*\*Full Changelog\*\*:[^\n]*\s*$/i, '')
    .trim();
}

/**
 * Extract the predecessor tag (`vX.Y.Z`) from the target version's bottom
 * `[<version>]: https://github.com/<repo>/compare/v<prev>...v<version>` link.
 *
 * @param {string} changelogMarkdown
 * @param {string} version
 * @param {string} [repoSlug]
 * @returns {string | null}
 */
export function extractPrevTagFromChangelog(changelogMarkdown, version, repoSlug = DEFAULT_REPO_SLUG) {
  if (typeof changelogMarkdown !== 'string') return null;
  let normalizedVersion;
  let safeRepo;
  try {
    normalizedVersion = assertValidSemver(
      typeof version === 'string' ? version.trim().replace(/^v/, '') : version,
      'version'
    );
    safeRepo = assertValidRepoSlug(repoSlug);
  } catch {
    return null;
  }

  const rawLines = changelogMarkdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const lines = stripUnfencedHtmlComments(rawLines);
  const expectedPrefix = `/${safeRepo}/compare/`;
  const targetLabelKey = normalizedVersion.toLowerCase();
  const fence = { inFence: false, char: '', len: 0 };

  for (const rawLine of lines) {
    const wasInFence = fence.inFence;
    advanceFenceState(fence, rawLine);
    if (wasInFence || fence.inFence) continue;
    const def = parseMarkdownLinkDefLine(rawLine);
    if (!def || def.label.toLowerCase() !== targetLabelKey) continue;
    let parsed;
    try {
      parsed = new URL(def.target);
    } catch {
      return null;
    }
    if (
      parsed.origin !== 'https://github.com' ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      !parsed.pathname.startsWith(expectedPrefix)
    ) {
      return null;
    }
    const range = parsed.pathname.slice(expectedPrefix.length);
    const sepIdx = range.indexOf('...');
    if (sepIdx <= 0) return null;
    const prevPart = range.slice(0, sepIdx);
    const curPart = range.slice(sepIdx + 3);
    if (curPart === `v${normalizedVersion}` && TAG_RE.test(prevPart) && prevPart !== curPart) {
      return prevPart;
    }
    return null;
  }

  return null;
}

/**
 * Select by publication time, independent of API page order and raw Git tags.
 * A bad explicit link must stop publication, even when a replacement exists.
 *
 * @param {Array<{tag_name: string, draft: boolean, prerelease: boolean, published_at: string|null, name?: string|null}>} releases
 * @param {string} version
 * @param {string|null} linkedTag
 * @param {Set<string>} [ancestors] Required for fallback and release builds.
 */
export function selectPublishedPredecessor(releases, version, linkedTag, ancestors) {
  const current = `v${assertValidSemver(version)}`;
  let latest = null;
  let latestTime = -Infinity;
  for (const release of releases) {
    const tag = release?.tag_name;
    if (typeof tag !== 'string' || !TAG_RE.test(tag) || tag.includes('-') || tag === current ||
        release.draft !== false || release.prerelease !== false ||
        typeof release.published_at !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(release.published_at)) continue;
    // Historical halted tags have GitHub notices but no published artifacts.
    if (typeof release.name === 'string' && release.name.toLowerCase().includes('no binaries published')) continue;
    const time = Date.parse(release.published_at);
    if (!Number.isFinite(time)) continue;
    if (tag === linkedTag) {
      if (ancestors && !ancestors.has(tag)) {
        throw new Error(`CHANGELOG.md: ${tag} is not an ancestor tag of ${current}.`);
      }
      return tag;
    }
    if (ancestors?.has(tag) && time > latestTime) {
      latest = tag;
      latestTime = time;
    }
  }
  if (linkedTag) {
    const hint = latest ? ` Compare ${latest}...${current} instead.` : '';
    throw new Error(`CHANGELOG.md: ${linkedTag} has no published stable GitHub Release.${hint}`);
  }
  if (!latest) throw new Error(`No published stable GitHub Release ancestor found for ${current}.`);
  return latest;
}

/**
 * Assemble curated GitHub Release notes from `CHANGELOG.md` plus concise
 * install/upgrade, provenance verification, and optional full PR list blocks.
 *
 * @param {{
 *   changelogMarkdown: string,
 *   version: string,
 *   tag?: string,
 *   repo?: string,
 *   tarballName?: string,
 *   prevTag?: string,
 *   generatedPrList?: string,
 * }} options
 * @returns {string}
 */
export function buildReleaseNotes(options) {
  if (!options || typeof options !== 'object') {
    throw new Error('buildReleaseNotes requires an options object.');
  }

  const version = assertValidSemver(
    typeof options.version === 'string' ? options.version.trim().replace(/^v/, '') : options.version,
    'version'
  );
  const tag = assertValidTag(options.tag ?? `v${version}`, 'tag');
  if (tag !== `v${version}`) {
    throw new Error(`Tag "${tag}" does not match version "${version}" (expected "v${version}").`);
  }
  const repo = assertValidRepoSlug(options.repo ?? DEFAULT_REPO_SLUG);
  const tarballName = assertValidTarballName(options.tarballName ?? `harness-mgr-${version}.tgz`);
  const isPrerelease = version.includes('-');

  let prevTag = null;
  if (typeof options.prevTag === 'string' && options.prevTag.trim()) {
    const candidate = assertValidTag(options.prevTag, 'prevTag');
    if (candidate !== tag) {
      prevTag = candidate;
    }
  }

  const sectionBody = extractChangelogSection(options.changelogMarkdown, version);

  const installBlock = isPrerelease
    ? [
        '### Install or Upgrade (Prerelease)',
        '',
        'Prereleases are not served by `hm update` (`releases/latest`). Pin this prerelease tag directly:',
        '',
        '```bash',
        '# Linux / macOS / WSL',
        `(s="$(mktemp)" && trap 'rm -f "$s"' EXIT && curl -fsSL https://raw.githubusercontent.com/${repo}/${tag}/scripts/install.sh -o "$s" && bash "$s" --version ${tag})`,
        '',
        '# npm (from GitHub Release tag archive)',
        `npm install -g https://github.com/${repo}/archive/refs/tags/${tag}.tar.gz`,
        '```',
        '',
        `Windows PowerShell and additional options: [Quick install](https://github.com/${repo}#quick-install) (pass \`-Version ${tag}\`)`,
      ].join('\n')
    : [
        '### Install or Upgrade',
        '',
        '```bash',
        'hm update',
        '```',
        '',
        `Upgrading from \`v2.7.0\`–\`v2.11.x\`? Run \`hm self-update\`. Upgrading a release-archive or global \`npm\` install from \`< v2.7.0\`? Rerun the platform installer or reinstall via \`npm\`. Fresh install instructions for Windows, macOS, Linux, WSL, and \`npm\`: [Quick install](https://github.com/${repo}#quick-install)`,
      ].join('\n');

  const blocks = [
    sectionBody,
    '---',
    installBlock,
    [
      '<details>',
      '<summary>Verify release provenance & checksums</summary>',
      '',
      '```bash',
      `gh attestation verify "${tarballName}" --repo "${repo}"`,
      'sha256sum -c SHA256SUMS.txt',
      '```',
      '',
      '</details>',
    ].join('\n'),
  ];

  const cleanedPrList =
    typeof options.generatedPrList === 'string' ? sanitizePrListBody(options.generatedPrList) : '';
  if (cleanedPrList) {
    const summaryLabel = prevTag ? `Full PR list (${prevTag}...${tag})` : `Full PR list (${tag})`;
    blocks.push(
      [
        '<details>',
        `<summary>${summaryLabel}</summary>`,
        '',
        cleanedPrList,
        '',
        '</details>',
      ].join('\n')
    );
  }

  if (prevTag) {
    blocks.push(`**Full Changelog**: https://github.com/${repo}/compare/${prevTag}...${tag}`);
  }

  return `${blocks.join('\n\n')}\n`;
}

export function formatUsage() {
  return [
    'Usage:',
    '  node scripts/extract-release-notes.mjs [options]',
    '',
    'Options:',
    '  --version <X.Y.Z>        Release version to extract (default: package.json version)',
    '  --tag <vX.Y.Z>           Git release tag (default: v<version>)',
    '  --changelog <path>       Path to CHANGELOG.md (default: ./CHANGELOG.md)',
    '  --repo <owner/repo>      GitHub repository slug (default: from package.json)',
    '  --tarball <name>         Packed tarball filename (default: harness-mgr-<version>.tgz)',
    '  --prev-tag <vPrev>       Previous release tag for compare link and PR list heading',
    '  --pr-notes-file <path>   Optional path to GitHub auto-generated PR notes markdown',
    '  --out <path>             Write output markdown to file instead of stdout',
    '  -h, --help               Show this help message',
  ].join('\n');
}

/**
 * Parse CLI arguments for `extract-release-notes.mjs`.
 *
 * @param {string[]} [argv]
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    version: null,
    tag: null,
    changelog: null,
    repo: null,
    tarball: null,
    prevTag: null,
    prNotesFile: null,
    out: null,
    help: false,
  };

  const valueFlags = new Map([
    ['--version', 'version'],
    ['--tag', 'tag'],
    ['--changelog', 'changelog'],
    ['--repo', 'repo'],
    ['--tarball', 'tarball'],
    ['--prev-tag', 'prevTag'],
    ['--pr-notes-file', 'prNotesFile'],
    ['--out', 'out'],
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : null;

    if (valueFlags.has(flag)) {
      const val = inlineVal !== null ? inlineVal : argv[++i];
      if (typeof val !== 'string' || !val.trim() || (inlineVal === null && val.startsWith('-'))) {
        return { ...opts, error: `Option "${flag}" requires a value.` };
      }
      opts[valueFlags.get(flag)] = val.trim();
      continue;
    }

    return { ...opts, error: `Unknown argument "${arg}". Run with --help for usage.` };
  }

  return { ...opts, error: null };
}

function readPackageJson(repoRoot) {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.error) {
    console.error(`[extract-release-notes] Error: ${cli.error}`);
    process.exit(2);
  }
  if (cli.help) {
    console.log(formatUsage());
    process.exit(0);
  }

  const pkg = readPackageJson(REPO_ROOT);
  const version = cli.version || pkg?.version;
  if (!version) {
    console.error('[extract-release-notes] Error: --version was not provided and package.json version could not be read.');
    process.exit(1);
  }

  const changelogPath = cli.changelog
    ? path.resolve(cli.changelog)
    : path.join(REPO_ROOT, 'CHANGELOG.md');

  let changelogMarkdown;
  try {
    changelogMarkdown = fs.readFileSync(changelogPath, 'utf8');
  } catch (err) {
    console.error(`[extract-release-notes] Error: failed to read changelog "${changelogPath}": ${err.message}`);
    process.exit(1);
  }

  let generatedPrList = '';
  if (cli.prNotesFile) {
    const prNotesPath = path.resolve(cli.prNotesFile);
    try {
      generatedPrList = fs.readFileSync(prNotesPath, 'utf8');
    } catch (err) {
      console.error(`[extract-release-notes] Error: failed to read --pr-notes-file "${prNotesPath}": ${err.message}`);
      process.exit(1);
    }
  }

  const repo = cli.repo || parseRepoSlugFromPackage(pkg);
  let notes;
  try {
    notes = buildReleaseNotes({
      changelogMarkdown,
      version,
      tag: cli.tag || undefined,
      repo,
      tarballName: cli.tarball || undefined,
      prevTag: cli.prevTag || undefined,
      generatedPrList: generatedPrList || undefined,
    });
  } catch (err) {
    console.error(`[extract-release-notes] Error: ${err.message}`);
    process.exit(1);
  }

  if (cli.out) {
    const outPath = path.resolve(cli.out);
    try {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, notes, 'utf8');
    } catch (err) {
      console.error(`[extract-release-notes] Error: failed to write "${outPath}": ${err.message}`);
      process.exit(1);
    }
  } else {
    process.stdout.write(notes);
  }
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
  main();
}
