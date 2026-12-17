// Documentation parity checks (#1188):
// 1. Bidirectional CLI flag parity: GLOBAL_FLAGS, ROOT_ALLOWED_FLAGS, and COMMAND_SPECS[].allowedFlags
//    vs docs/cli-reference.md (with explicit, tested allowlist support).
// 2. Man page parity: ENVIRONMENT_SPECS and EXIT_STATUS_SPECS in scripts/generate-man.mjs
//    vs docs/configuration.md (user-facing env vars) and docs/cli-reference.md (exit codes).
// 3. Doctor --fix tier parity: Tier 1 (safe-auto) and Tier 2 (confirm-with-diff) kinds from
//    FIX_TIER_BY_KIND (src/doctor/fixers/tiers.js) vs docs/cli-reference.md.
// Zero runtime npm dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMMAND_SPECS,
  FLAG_DESCRIPTIONS,
  GLOBAL_FLAGS,
  ROOT_ALLOWED_FLAGS,
} from '../../src/cli/shared.js';
import { FIX_TIER_BY_KIND } from '../../src/doctor/fixers/tiers.js';
import { ENVIRONMENT_SPECS, EXIT_STATUS_SPECS } from '../generate-man.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Explicit allowlist of intentionally undocumented internal/alias CLI flags (`{ [flag]: reason }`).
 * Every entry must still exist in CLI specs, carry a non-empty reason, and not overlap docs.
 * Empty on main because every user-facing CLI flag is documented in docs/cli-reference.md.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const CLI_FLAG_DOC_ALLOWLIST = Object.freeze({});

/** External tool command prefixes whose inline code flags are not `hm` CLI flags. */
const EXTERNAL_CMD_PREFIX_RE =
  /^(?:brew|winget|scoop|npm|npx|uv|uvx|cargo|rustup|flatpak|kill|git|node|fnm|volta|mise|apt-get|dnf|pacman|apk|sudo|less|man|gh|docker|echo|eval|autoload|compinit|Stop-Process)\b/;

/**
 * Normalize line endings to LF.
 *
 * @param {string} text
 * @returns {string}
 */
function normalizeLf(text) {
  return String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Yield unfenced Markdown lines along with 1-based line numbers.
 *
 * @param {string} markdown
 * @returns {Array<{ lineNo: number, line: string }>}
 */
function unfencedLines(markdown) {
  const lines = normalizeLf(markdown).split('\n');
  /** @type {Array<{ lineNo: number, line: string }>} */
  const out = [];
  /** @type {{ char: string, len: number } | null} */
  let fence = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (m) {
      const char = m[1][0];
      const len = m[1].length;
      if (!fence) {
        if (char === '~' || !line.slice(m[0].length).includes('`')) {
          fence = { char, len };
          continue;
        }
      } else if (char === fence.char && len >= fence.len && /^\s*$/.test(line.slice(m[0].length))) {
        fence = null;
        continue;
      }
    }
    if (fence) continue;
    out.push({ lineNo: i + 1, line });
  }
  return out;
}

/**
 * Extract all inline backtick code spans from a single unfenced Markdown line.
 *
 * @param {string} line
 * @returns {string[]}
 */
function extractInlineCodeSpans(line) {
  /** @type {string[]} */
  const spans = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      i++;
      continue;
    }
    let ticks = 0;
    while (i + ticks < line.length && line[i + ticks] === '`') ticks++;
    const delim = '`'.repeat(ticks);
    let end = line.indexOf(delim, i + ticks);
    while (end !== -1) {
      const beforeOk = end === i + ticks || line[end - 1] !== '`';
      const afterOk = end + ticks >= line.length || line[end + ticks] !== '`';
      if (beforeOk && afterOk) break;
      end = line.indexOf(delim, end + 1);
    }
    if (end !== -1) {
      spans.push(line.slice(i + ticks, end));
      i = end + ticks;
    } else {
      i += ticks;
    }
  }
  return spans;
}

/**
 * Extract the first Markdown table cell from a table row line (respecting `\|` escapes).
 *
 * @param {string} line
 * @returns {string}
 */
function firstTableCell(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return '';
  let cell = '';
  for (let i = 1; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && i + 1 < trimmed.length) {
      cell += trimmed[i] + trimmed[i + 1];
      i++;
      continue;
    }
    if (trimmed[i] === '|') return cell;
    cell += trimmed[i];
  }
  return '';
}

/**
 * Extract all CLI flags documented in column 1 of `## Global options` in `docs/cli-reference.md`.
 *
 * @param {string} cliRefText
 * @returns {Set<string>}
 */
export function extractDocumentedGlobalFlags(cliRefText) {
  /** @type {Set<string>} */
  const flags = new Set();
  let inGlobal = false;

  for (const { line } of unfencedLines(cliRefText)) {
    if (/^##\s+Global options\b/i.test(line)) {
      inGlobal = true;
      continue;
    }
    if (inGlobal && /^##\s+/.test(line)) break;
    if (!inGlobal || !line.trim().startsWith('|')) continue;

    const col1 = firstTableCell(line);
    for (const span of extractInlineCodeSpans(col1)) {
      for (const m of span.matchAll(/(?<![A-Za-z0-9_-])(--[a-z][a-z0-9-]*|-[A-Za-z])(?![A-Za-z0-9_-])/g)) {
        flags.add(m[1]);
      }
    }
  }
  return flags;
}

/**
 * Check whether an inline code span describes an `hm` CLI invocation or standalone CLI flag(s).
 *
 * @param {string} rawSpan
 * @returns {boolean}
 */
function isHmFlagSpan(rawSpan) {
  const s = rawSpan.replace(/\\\|/g, '|').trim();
  if (!s || EXTERNAL_CMD_PREFIX_RE.test(s)) return false;
  if (/^hm(?:\s|$)/.test(s)) return true;
  if (/^\[?--[a-z][a-z0-9-]*/.test(s)) return true;
  if (/^\[?-[A-Za-z](?:[\s|/=,\]<]|$)/.test(s)) return true;
  return false;
}

/**
 * Extract all `hm` CLI flags documented across `docs/cli-reference.md` (outside fenced code blocks).
 * - `allFlags`: every short (`-x`) or long (`--flag`) flag referenced in non-external inline code spans.
 * - `longFlags`: every long (`--flag`) flag appearing in `hm ...` or standalone flag code spans (for reverse drift checks).
 *
 * @param {string} cliRefText
 * @returns {{ allFlags: Set<string>, longFlags: Set<string>, globalTableFlags: Set<string> }}
 */
export function extractDocumentedCliFlags(cliRefText) {
  /** @type {Set<string>} */
  const allFlags = new Set();
  /** @type {Set<string>} */
  const longFlags = new Set();

  for (const { line } of unfencedLines(cliRefText)) {
    for (const rawSpan of extractInlineCodeSpans(line)) {
      const span = rawSpan.replace(/\\\|/g, '|').trim();
      if (!span || EXTERNAL_CMD_PREFIX_RE.test(span)) continue;
      // Ignore wildcard templates like `--remote-*`
      const cleaned = span.replace(/--[a-z0-9-]*\*[a-z0-9-]*/gi, '');
      for (const m of cleaned.matchAll(/(?<![A-Za-z0-9_-])(--[a-z][a-z0-9-]*|-[A-Za-z])(?![A-Za-z0-9_-])/g)) {
        allFlags.add(m[1]);
      }
      if (isHmFlagSpan(span)) {
        for (const m of cleaned.matchAll(/(?<![A-Za-z0-9_-])(--[a-z][a-z0-9-]*)(?![A-Za-z0-9_-])/g)) {
          longFlags.add(m[1]);
        }
      }
    }
  }

  return {
    allFlags,
    longFlags,
    globalTableFlags: extractDocumentedGlobalFlags(cliRefText),
  };
}

/**
 * Verify bidirectional CLI flag parity between `src/cli/shared.js` (`GLOBAL_FLAGS`,
 * `ROOT_ALLOWED_FLAGS`, `COMMAND_SPECS[].allowedFlags`) and `docs/cli-reference.md`.
 *
 * @param {{
 *   repoRoot?: string,
 *   cliRefText?: string,
 *   globalFlags?: readonly string[],
 *   rootAllowedFlags?: Iterable<string>,
 *   commandSpecs?: ReadonlyArray<{ name: string, summary?: string, deprecated?: boolean, allowedFlags?: readonly string[], deprecatedFlags?: readonly string[] }>,
 *   flagDescriptions?: Readonly<Record<string, string>>,
 *   allowlist?: Readonly<Record<string, string>>,
 * }} [options]
 */
export function checkCliFlagParity(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const globalFlags = options.globalFlags ? [...options.globalFlags] : [...GLOBAL_FLAGS];
  const rootAllowedFlags = options.rootAllowedFlags ? [...options.rootAllowedFlags] : [...ROOT_ALLOWED_FLAGS];
  const commandSpecs = options.commandSpecs ? [...options.commandSpecs] : [...COMMAND_SPECS];
  const flagDescriptions = options.flagDescriptions ?? FLAG_DESCRIPTIONS;
  const allowlist = options.allowlist ?? CLI_FLAG_DOC_ALLOWLIST;
  /** @type {string[]} */
  const errors = [];

  let cliRefText = typeof options.cliRefText === 'string' ? options.cliRefText : '';
  if (!cliRefText) {
    try {
      cliRefText = fs.readFileSync(path.join(repoRoot, 'docs', 'cli-reference.md'), 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        globalCount: globalFlags.length,
        subcommandFlagCount: 0,
        documentedLongFlagCount: 0,
        errors: [`cli-flag-parity: failed to read docs/cli-reference.md (${msg})`],
      };
    }
  }

  const { allFlags, longFlags, globalTableFlags } = extractDocumentedCliFlags(cliRefText);
  const allowlistSet = new Set(Object.keys(allowlist));

  // Build map of every known non-deprecated flag -> owners, and full known set (including deprecated)
  /** @type {Map<string, Set<string>>} */
  const requiredSubFlags = new Map();
  /** @type {Set<string>} */
  const allKnownFlags = new Set([...globalFlags, ...rootAllowedFlags]);

  const isDeprecatedFlag = (flag, spec) => {
    if (Array.isArray(spec?.deprecatedFlags) && spec.deprecatedFlags.includes(flag)) return true;
    const desc = flagDescriptions[flag];
    return typeof desc === 'string' && /^\s*deprecated\b/i.test(desc);
  };

  for (const flag of rootAllowedFlags) {
    if (globalFlags.includes(flag)) continue;
    if (isDeprecatedFlag(flag, null)) continue;
    if (!requiredSubFlags.has(flag)) requiredSubFlags.set(flag, new Set());
    requiredSubFlags.get(flag).add('(root)');
  }

  for (const spec of commandSpecs) {
    const flags = Array.isArray(spec?.allowedFlags) ? spec.allowedFlags : [];
    for (const flag of flags) {
      allKnownFlags.add(flag);
      if (globalFlags.includes(flag)) continue;
      if (isDeprecatedFlag(flag, spec)) continue;
      if (!requiredSubFlags.has(flag)) requiredSubFlags.set(flag, new Set());
      requiredSubFlags.get(flag).add(spec.name);
    }
  }

  // 1. Validate allowlist entries: must carry a reason, exist in CLI specs, and not overlap docs
  for (const [flag, reason] of Object.entries(allowlist)) {
    if (typeof reason !== 'string' || reason.trim().length < 5) {
      errors.push(`cli-flag-parity: allowlist entry "${flag}" requires a descriptive reason`);
    }
    if (!allKnownFlags.has(flag)) {
      errors.push(`cli-flag-parity: stale allowlist entry "${flag}" is not defined in CLI specs`);
    } else if (allFlags.has(flag)) {
      errors.push(`cli-flag-parity: allowlist entry "${flag}" is already documented in docs/cli-reference.md`);
    }
  }

  // 2. Code -> Docs: every GLOBAL_FLAGS entry must appear in `## Global options`
  for (const flag of globalFlags) {
    if (allowlistSet.has(flag)) continue;
    if (!globalTableFlags.has(flag)) {
      errors.push(`cli-flag-parity: global flag "${flag}" is missing from "## Global options" in docs/cli-reference.md`);
    }
  }

  // 3. Code -> Docs: every non-deprecated subcommand/root flag must appear in docs/cli-reference.md
  for (const [flag, owners] of [...requiredSubFlags.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    if (allowlistSet.has(flag)) continue;
    if (!allFlags.has(flag)) {
      const ownerList = [...owners].sort().join(', ');
      errors.push(`cli-flag-parity: CLI flag "${flag}" (used by ${ownerList}) is missing from docs/cli-reference.md`);
    }
  }

  // 4. Docs -> Code: every documented `--flag` in `hm` / standalone flag spans must exist in CLI specs
  for (const flag of [...longFlags].sort()) {
    if (!allKnownFlags.has(flag)) {
      errors.push(`cli-flag-parity: documented flag "${flag}" in docs/cli-reference.md is not in GLOBAL_FLAGS, ROOT_ALLOWED_FLAGS, or COMMAND_SPECS`);
    }
  }

  return {
    ok: errors.length === 0,
    globalCount: globalFlags.length,
    subcommandFlagCount: requiredSubFlags.size,
    documentedLongFlagCount: longFlags.size,
    errors,
  };
}

/**
 * Extract all documented user-facing env var names from column 1 of
 * `## Environment variables` in `docs/configuration.md`.
 *
 * @param {string} configDocText
 * @returns {Set<string>}
 */
export function extractConfigDocEnvVars(configDocText) {
  /** @type {Set<string>} */
  const vars = new Set();
  let inEnvSection = false;

  for (const { line } of unfencedLines(configDocText)) {
    if (/^##\s+Environment variables\b/i.test(line)) {
      inEnvSection = true;
      continue;
    }
    if (inEnvSection && /^##\s+/.test(line)) break;
    if (!inEnvSection || !line.trim().startsWith('|')) continue;

    const col1 = firstTableCell(line);
    for (const span of extractInlineCodeSpans(col1)) {
      const m = /^([A-Z][A-Z0-9_]+)(?:=|$)/.exec(span.trim());
      if (m) vars.add(m[1]);
    }
  }
  return vars;
}

/**
 * Extract all documented exit code strings from column 1 of `## Exit codes` in `docs/cli-reference.md`.
 *
 * @param {string} cliRefText
 * @returns {Set<string>}
 */
export function extractCliDocExitCodes(cliRefText) {
  /** @type {Set<string>} */
  const codes = new Set();
  let inExitSection = false;

  for (const { line } of unfencedLines(cliRefText)) {
    if (/^##\s+Exit codes\b/i.test(line)) {
      inExitSection = true;
      continue;
    }
    if (inExitSection && /^##\s+/.test(line)) break;
    if (!inExitSection || !line.trim().startsWith('|')) continue;

    const col1 = firstTableCell(line);
    for (const span of extractInlineCodeSpans(col1)) {
      const m = /^(\d+)$/.exec(span.trim());
      if (m) codes.add(m[1]);
    }
  }
  return codes;
}

/**
 * Verify `ENVIRONMENT_SPECS` and `EXIT_STATUS_SPECS` in `scripts/generate-man.mjs` stay in
 * bidirectional sync with `docs/configuration.md` and `docs/cli-reference.md`.
 *
 * @param {{
 *   repoRoot?: string,
 *   configDocText?: string,
 *   cliRefText?: string,
 *   environmentSpecs?: ReadonlyArray<{ name: string, description: string }>,
 *   exitStatusSpecs?: ReadonlyArray<{ code: string, description: string }>,
 * }} [options]
 */
export function checkManParity(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const environmentSpecs = options.environmentSpecs ?? ENVIRONMENT_SPECS;
  const exitStatusSpecs = options.exitStatusSpecs ?? EXIT_STATUS_SPECS;
  /** @type {string[]} */
  const errors = [];

  let configDocText = typeof options.configDocText === 'string' ? options.configDocText : '';
  if (!configDocText) {
    try {
      configDocText = fs.readFileSync(path.join(repoRoot, 'docs', 'configuration.md'), 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`man-parity: failed to read docs/configuration.md (${msg})`);
    }
  }

  let cliRefText = typeof options.cliRefText === 'string' ? options.cliRefText : '';
  if (!cliRefText) {
    try {
      cliRefText = fs.readFileSync(path.join(repoRoot, 'docs', 'cli-reference.md'), 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`man-parity: failed to read docs/cli-reference.md (${msg})`);
    }
  }

  const docEnvVars = extractConfigDocEnvVars(configDocText);
  const docExitCodes = extractCliDocExitCodes(cliRefText);

  if (configDocText && docEnvVars.size === 0) {
    errors.push('man-parity: failed to extract environment variables from docs/configuration.md');
  }
  if (cliRefText && docExitCodes.size === 0) {
    errors.push('man-parity: failed to extract exit codes from docs/cli-reference.md');
  }

  /** @type {Set<string>} */
  const manEnvVars = new Set();
  for (const spec of environmentSpecs) {
    const name = typeof spec?.name === 'string' ? spec.name.trim() : '';
    const desc = typeof spec?.description === 'string' ? spec.description.trim() : '';
    if (!name) {
      errors.push('man-parity: ENVIRONMENT_SPECS contains an entry with an empty name');
      continue;
    }
    if (manEnvVars.has(name)) {
      errors.push(`man-parity: duplicate ENVIRONMENT_SPECS entry "${name}"`);
    }
    manEnvVars.add(name);
    if (!desc) {
      errors.push(`man-parity: ENVIRONMENT_SPECS entry "${name}" is missing a description`);
    }
  }

  if (docEnvVars.size > 0) {
    for (const name of [...docEnvVars].sort()) {
      if (!manEnvVars.has(name)) {
        errors.push(`man-parity: env var "${name}" in docs/configuration.md is missing from ENVIRONMENT_SPECS in scripts/generate-man.mjs`);
      }
    }
    for (const name of [...manEnvVars].sort()) {
      if (!docEnvVars.has(name)) {
        errors.push(`man-parity: env var "${name}" in ENVIRONMENT_SPECS is not documented in docs/configuration.md`);
      }
    }
  }

  /** @type {Set<string>} */
  const manExitCodes = new Set();
  for (const spec of exitStatusSpecs) {
    const code = typeof spec?.code === 'string' ? spec.code.trim() : '';
    const desc = typeof spec?.description === 'string' ? spec.description.trim() : '';
    if (!code) {
      errors.push('man-parity: EXIT_STATUS_SPECS contains an entry with an empty code');
      continue;
    }
    if (manExitCodes.has(code)) {
      errors.push(`man-parity: duplicate EXIT_STATUS_SPECS entry "${code}"`);
    }
    manExitCodes.add(code);
    if (!desc) {
      errors.push(`man-parity: EXIT_STATUS_SPECS entry "${code}" is missing a description`);
    }
  }

  if (docExitCodes.size > 0) {
    for (const code of [...docExitCodes].sort((a, b) => Number(a) - Number(b))) {
      if (!manExitCodes.has(code)) {
        errors.push(`man-parity: exit code "${code}" in docs/cli-reference.md is missing from EXIT_STATUS_SPECS in scripts/generate-man.mjs`);
      }
    }
    for (const code of [...manExitCodes].sort((a, b) => Number(a) - Number(b))) {
      if (!docExitCodes.has(code)) {
        errors.push(`man-parity: exit code "${code}" in EXIT_STATUS_SPECS is not documented in docs/cli-reference.md`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    envCount: manEnvVars.size,
    exitCodeCount: manExitCodes.size,
    errors,
  };
}

/**
 * Extract Tier 1 (`safe-auto`) and Tier 2 (`confirm-with-diff`) Doctor fixer kinds documented
 * in `docs/cli-reference.md`.
 *
 * @param {string} cliRefText
 * @returns {{ tier1: Set<string>, tier2: Set<string>, foundTier1: boolean, foundTier2: boolean }}
 */
export function extractDocumentedDoctorFixKinds(cliRefText) {
  const unfencedText = unfencedLines(cliRefText)
    .map((entry) => entry.line)
    .join('\n');

  /** @type {Set<string>} */
  const tier1 = new Set();
  /** @type {Set<string>} */
  const tier2 = new Set();

  const tier1Prefix = 'Tier 1 safe-auto fixes (';
  const t1Start = unfencedText.indexOf(tier1Prefix);
  let foundTier1 = false;
  if (t1Start >= 0) {
    const bodyStart = t1Start + tier1Prefix.length;
    const t1End = unfencedText.indexOf(')', bodyStart);
    if (t1End > bodyStart) {
      foundTier1 = true;
      const slice = unfencedText.slice(bodyStart, t1End);
      for (const span of extractInlineCodeSpans(slice)) {
        const trimmed = span.trim();
        if (/^[a-z][a-z0-9-]*$/.test(trimmed)) tier1.add(trimmed);
      }
    }
  }

  const tier2Prefix = 'Confirmed Tier 2 fixes include ';
  const t2Start = unfencedText.indexOf(tier2Prefix);
  let foundTier2 = false;
  if (t2Start >= 0) {
    const bodyStart = t2Start + tier2Prefix.length;
    const lineEnd = unfencedText.indexOf('\n', bodyStart);
    const tail = lineEnd >= 0 ? unfencedText.slice(bodyStart, lineEnd) : unfencedText.slice(bodyStart);
    // Stop before trailing prose clause (`with redacted previews`, `;`, or `.`)
    const stopMatch = /,\s+with\b|[.;]/.exec(tail);
    const slice = stopMatch ? tail.slice(0, stopMatch.index) : tail;
    if (slice.trim().length > 0) {
      foundTier2 = true;
      for (const span of extractInlineCodeSpans(slice)) {
        const trimmed = span.trim();
        if (/^[a-z][a-z0-9-]*$/.test(trimmed)) tier2.add(trimmed);
      }
    }
  }

  return { tier1, tier2, foundTier1, foundTier2 };
}

/**
 * Verify Tier 1 (`safe-auto`) and Tier 2 (`confirm-with-diff`) fixer kinds in
 * `FIX_TIER_BY_KIND` (`src/doctor/fixers/tiers.js`) match `docs/cli-reference.md` bidirectionally.
 *
 * @param {{
 *   repoRoot?: string,
 *   cliRefText?: string,
 *   fixTierByKind?: Readonly<Record<string, string>>,
 * }} [options]
 */
export function checkDoctorFixTierParity(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const fixTierByKind = options.fixTierByKind ?? FIX_TIER_BY_KIND;
  /** @type {string[]} */
  const errors = [];

  let cliRefText = typeof options.cliRefText === 'string' ? options.cliRefText : '';
  if (!cliRefText) {
    try {
      cliRefText = fs.readFileSync(path.join(repoRoot, 'docs', 'cli-reference.md'), 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        tier1Count: 0,
        tier2Count: 0,
        errors: [`doctor-fix-tier-parity: failed to read docs/cli-reference.md (${msg})`],
      };
    }
  }

  const expectedTier1 = new Set(
    Object.entries(fixTierByKind)
      .filter(([, tier]) => tier === 'safe-auto')
      .map(([kind]) => kind)
  );
  const expectedTier2 = new Set(
    Object.entries(fixTierByKind)
      .filter(([, tier]) => tier === 'confirm-with-diff')
      .map(([kind]) => kind)
  );

  const { tier1: docTier1, tier2: docTier2, foundTier1, foundTier2 } = extractDocumentedDoctorFixKinds(cliRefText);

  if (!foundTier1) {
    errors.push('doctor-fix-tier-parity: could not locate "Tier 1 safe-auto fixes (...)" list in docs/cli-reference.md');
  } else {
    for (const kind of [...expectedTier1].sort()) {
      if (!docTier1.has(kind)) {
        errors.push(`doctor-fix-tier-parity: Tier 1 (safe-auto) kind "${kind}" from FIX_TIER_BY_KIND is missing from docs/cli-reference.md`);
      }
    }
    for (const kind of [...docTier1].sort()) {
      if (!expectedTier1.has(kind)) {
        errors.push(`doctor-fix-tier-parity: documented Tier 1 kind "${kind}" in docs/cli-reference.md is not a safe-auto kind in FIX_TIER_BY_KIND`);
      }
    }
  }

  if (!foundTier2) {
    errors.push('doctor-fix-tier-parity: could not locate "Confirmed Tier 2 fixes include ..." list in docs/cli-reference.md');
  } else {
    for (const kind of [...expectedTier2].sort()) {
      if (!docTier2.has(kind)) {
        errors.push(`doctor-fix-tier-parity: Tier 2 (confirm-with-diff) kind "${kind}" from FIX_TIER_BY_KIND is missing from docs/cli-reference.md`);
      }
    }
    for (const kind of [...docTier2].sort()) {
      if (!expectedTier2.has(kind)) {
        errors.push(`doctor-fix-tier-parity: documented Tier 2 kind "${kind}" in docs/cli-reference.md is not a confirm-with-diff kind in FIX_TIER_BY_KIND`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    tier1Count: expectedTier1.size,
    tier2Count: expectedTier2.size,
    errors,
  };
}

/**
 * Run all #1188 documentation parity checks together.
 *
 * @param {{ repoRoot?: string }} [options]
 */
export function runAllDocsParityChecks(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const cliFlags = checkCliFlagParity({ repoRoot });
  const man = checkManParity({ repoRoot });
  const doctorFixTiers = checkDoctorFixTierParity({ repoRoot });
  const errors = [...cliFlags.errors, ...man.errors, ...doctorFixTiers.errors];
  return {
    ok: errors.length === 0,
    cliFlags,
    man,
    doctorFixTiers,
    errors,
  };
}
