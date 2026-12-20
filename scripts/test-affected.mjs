#!/usr/bin/env node
// Zero-dependency ESM import-graph affected-test runner (#1141).
// Maps git changes through reverse static, re-export, literal dynamic import(),
// and non-JS contract triggers to run only transitive affected test files,
// failing safe to the full suite on universal changes or parse/graph uncertainty.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRegularFileNoFollowSafe } from '../src/fs-safe.js';
import { isInsideDir } from './external-tool.mjs';
import { appendTestConcurrencyArg } from './lib/test-concurrency.mjs';
import {
  isRelativeSpecifier,
  resolveRelativeSpecifier,
  scanModuleImportsStrict,
  toRepoRelativePosix,
} from './lib/esm-imports.mjs';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(__filename), '..');

export const SOURCE_DIRS = Object.freeze(['bin', 'src', 'scripts', 'test']);
export const DEFAULT_MAX_TESTS = 150;
export const MAX_ARGV_CHARS = 24_000;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
// Node discovers every JS module under test/, including helpers without a .test suffix.
const TEST_FILE_RE = /^test\/.*\.(?:js|mjs)$/;
const JS_FILE_RE = /\.(?:js|mjs)$/;
const SOURCE_CODE_RE = /^(?:bin|src|scripts)\/.*\.(?:js|mjs)$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const COMMIT_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export const PACKAGE_SELF_IMPORTS = Object.freeze({
  'harness-mgr': 'src/api.js',
  'harness-mgr/contracts': 'src/json-contracts.js',
});

/**
 * Core bootstrap, configuration, and universal contract files whose changes
 * always fail safe to running the full test suite.
 */
export const UNIVERSAL_FULL_SUITE_FILES = new Set([
  'package.json',
  'package-lock.json',
  'jsconfig.json',
  'jsconfig.typecheck.json',
  'jsconfig.api-dts.json',
  '.size-ratchet.json',
  '.oxlintrc.json',
  '.gitleaks.toml',
  '.gitignore',
  '.gitattributes',
  'bin/hm.js',
  'src/platform.js',
  'src/fs-safe.js',
  'src/config.js',
  'src/cli/shared.js',
  'src/cli/dispatch.js',
  'src/types.js',
  'src/json-contracts.js',
]);

/**
 * Tests that run scripts in a subprocess or read their source directly.
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const SCRIPT_SUBPROCESS_TESTS = Object.freeze({
  'scripts/build-windows-launcher.mjs': ['test/platform/winget.test.js'],
  'scripts/build-windows-zip.mjs': ['test/platform/winget.test.js'],
  'scripts/docs-check.mjs': ['test/unit/api-dts-docs.test.js', 'test/unit/ci-triage-release.test.js', 'test/security/trust-index.test.js'],
  'scripts/e2e-mcp-smoke.mjs': ['test/ecosystem/mcp-wiring-e2e.test.js', 'test/unit/ci-triage-release.test.js'],
  'scripts/flake-detector.mjs': ['test/unit/nightly-qa.test.js'],
  'scripts/live-mutate-e2e.mjs': ['test/integration/live-mutate-bugs.test.js'],
  'scripts/verify-bare-distro-smoke.mjs': ['test/integration/verify-distribution.test.js'],
  'scripts/verify-distro-pkg-manager.mjs': ['test/integration/verify-distribution.test.js'],
});

/**
 * Explicit non-JS file triggers mapped to contract test selectors.
 * @typedef {{ id: string, match: (relPath: string) => boolean, select: (relPath: string, allTests: string[]) => string[] }} NonJsRule
 */

/** @type {readonly NonJsRule[]} */
export const NON_JS_TRIGGER_RULES = Object.freeze([
  {
    id: 'catalog-registry',
    match: (relPath) => /^catalog\/[^/]+\.json$/.test(relPath),
    select: (_relPath, allTests) => {
      const fixed = [
        'test/unit/api-json-contracts.test.js',
        'test/tui/appearance-prefs.test.js',
        'test/unit/ci-triage-release.test.js',
        'test/unit/ci-workflows-hardening.test.js',
        'test/cli/cli-ascii-glyphs.test.js',
        'test/cli/cli-error-debug-pager.test.js',
        'test/cli/cli-help-quiet-plain.test.js',
        'test/cli/cli-matrix.test.js',
        'test/cli/cli-term-dumb-sigint.test.js',
        'test/tui/color-icons-policy.test.js',
        'test/unit/config-parity-gate.test.js',
        'test/unit/config-session-overrides.test.js',
        'test/platform/desktop-discovery.test.js',
        'test/integration/dirty-network-clock-skew-qa.test.js',
        'test/ecosystem/discover-compat.test.js',
        'test/ecosystem/discover-env-scope.test.js',
        'test/ecosystem/discover-feeds.test.js',
        'test/ecosystem/discover-hm-core.test.js',
        'test/ecosystem/discover-subcategories.test.js',
        'test/unit/docs-commands-validation.test.js',
        'test/unit/docs-freshness.test.js',
        'test/doctor/doctor-bloat-auth-hooks.test.js',
        'test/integration/e2e-lifecycle-smoke.test.js',
        'test/ecosystem/catalog-fixes.test.js',
        'test/security/gitignore-hardening.test.js',
        'test/platform/homebrew-tap.test.js',
        'test/integration/live-mutate-bugs.test.js',
        'test/ecosystem/lsp-wiring.test.js',
        'test/ecosystem/mcp-codex-xdg-home.test.js',
        'test/ecosystem/mcp-install-harness.test.js',
        'test/ecosystem/mcp-server.test.js',
        'test/security/privacy-transparency.test.js',
        'test/unit/release-automation.test.js',
        'test/unit/rename-migration.test.js',
        'test/security/repo-slug-guard.test.js',
        'test/ecosystem/rex-catalog-detection.test.js',
        'test/ecosystem/skill-categories.test.js',
        'test/unit/telemetry.test.js',
        'test/cli/tty-progress.test.js',
        'test/tui/tui-layout-primitives.test.js',
        'test/cli/uninstall.test.js',
        'test/cli/update-routing.test.js',
        'test/platform/winget.test.js',
      ];
      const pattern = allTests.filter((t) => /^[^/]*(?:catalog|registry)[^/]*\.test\.(?:js|mjs)$/.test(path.posix.basename(t)));
      return [...fixed, ...pattern];
    },
  },
  {
    id: 'package-manifest',
    match: (relPath) => relPath === 'package.json' || relPath === 'package-lock.json',
    select: () => [
      'test/unit/ci-triage-release.test.js',
      'test/unit/ci-docs-sync.test.js',
      'test/unit/release-automation.test.js',
      'test/unit/docs-freshness.test.js',
      'test/unit/api-dts-docs.test.js',
      'test/unit/api-json-contracts.test.js',
    ],
  },
  {
    id: 'github-workflows',
    match: (relPath) =>
      relPath.startsWith('.github/workflows/') ||
      relPath === '.github/actionlint.yaml' ||
      relPath === '.github/dependabot.yml' ||
      relPath === 'renovate.json',
    select: (_relPath, allTests) => [
      ...allTests.filter((t) => /^ci-.*\.test\.(?:js|mjs)$/.test(path.posix.basename(t))),
      'test/unit/api-dts-docs.test.js',
      'test/unit/cobertura-coverage.test.js',
      'test/unit/docs-freshness.test.js',
      'test/integration/e2e-lifecycle-smoke.test.js',
      'test/integration/e2e-upgrades.test.js',
      'test/unit/fetch-published-tarball.test.js',
      'test/integration/fuzz-monkey-downlevel-qa.test.js',
      'test/integration/fuzz-monkey-ledger.test.js',
      'test/integration/fuzz-monkey-runtime-invariants.test.js',
      'test/unit/generated-docs-merge.test.js',
      'test/platform/homebrew-tap.test.js',
      'test/integration/hostile-env.test.js',
      'test/cli/installers.test.js',
      'test/security/lint-codeql-workflow.test.js',
      'test/ecosystem/mcp-wiring-e2e.test.js',
      'test/unit/milestone-rebalance.test.js',
      'test/unit/nightly-qa.test.js',
      'test/unit/pr-ac-gate-pending.test.js',
      'test/unit/pr-operational-labels.test.js',
      'test/unit/architecture-modularization.test.js',
      'test/unit/release-automation.test.js',
      'test/unit/adversarial-review-policy.test.js',
      'test/unit/tooling-oxlint.test.js',
      'test/unit/tooling-typecheck.test.js',
      'test/security/trust-index.test.js',
      'test/security/trust-index-guard.test.js',
      'test/unit/upstream-drift.test.js',
      'test/integration/upstream-harness-acceptance.test.js',
      'test/tui/ux-qa.test.js',
      'test/doctor/doctor-v29-regressions.test.js',
      'test/integration/verify-distribution.test.js',
      'test/platform/winget.test.js',
    ],
  },
  {
    id: 'manpage',
    match: (relPath) => relPath.startsWith('man/'),
    select: (_relPath, allTests) => [
      'test/cli/columns-manpage.test.js',
      'test/unit/docs-commands-extractor.test.js',
      'test/unit/docs-commands-validation.test.js',
      'test/unit/generated-docs-merge.test.js',
      'test/cli/cli-help-quiet-plain.test.js',
      'test/cli/cli-matrix-sandbox.test.js',
      'test/cli/cli-audits-safety.test.js',
      'test/cli/no-input-confirm-guards.test.js',
      'test/platform/homebrew-tap.test.js',
      'test/platform/winget.test.js',
      'test/unit/release-automation.test.js',
      'test/unit/docs-structure.test.js',
      ...allTests.filter((t) => /^[^/]*manpage[^/]*\.test\.(?:js|mjs)$/.test(path.posix.basename(t))),
    ],
  },
  {
    id: 'docs',
    match: (relPath) => relPath.startsWith('docs/') || /^[^/]+\.md$/i.test(relPath),
    select: (relPath, allTests) => {
      const selected = [
        ...allTests.filter((t) => /^docs-.*\.test\.(?:js|mjs)$/.test(path.posix.basename(t))),
        'test/unit/ci-docs-sync.test.js',
        'test/unit/ci-workflows-hardening.test.js',
        'test/unit/generated-docs-merge.test.js',
        'test/security/trust-index.test.js',
        'test/security/trust-index-guard.test.js',
        'test/security/repo-slug-guard.test.js',
      ];
      if (relPath === 'docs/mcp-server.md' || relPath === 'README.md') {
        selected.push('test/ecosystem/mcp-docs-sync.test.js');
      }
      if (relPath === 'docs/api.md' || relPath === 'README.md') {
        selected.push('test/unit/api-dts-docs.test.js');
      }
      if (relPath === 'docs/ci.md') {
        selected.push('test/unit/pr-ac-gate-pending.test.js');
        selected.push(...allTests.filter((t) => /^ci-.*\.test\.(?:js|mjs)$/.test(path.posix.basename(t))));
      }
      if (relPath === 'PRIVACY.md' || relPath === 'README.md') {
        selected.push('test/security/privacy-transparency.test.js');
      }
      if (relPath === 'README.md') {
        selected.push('test/unit/release-automation.test.js');
      }
      return selected;
    },
  },
  {
    id: 'types-dts',
    match: (relPath) => relPath.startsWith('types/') && relPath.endsWith('.d.ts'),
    select: () => [
      'test/unit/api-dts-docs.test.js',
      'test/unit/api-json-contracts.test.js',
      'test/unit/docs-freshness.test.js',
      'test/unit/tooling-typecheck.test.js',
    ],
  },
  {
    id: 'snapshots',
    match: (relPath) => relPath.startsWith('test/snapshots/__snapshots__/'),
    select: (_relPath, allTests) => [
      'test/snapshots/golden-snapshots.test.js',
      ...allTests.filter((t) => /^[^/]*snapshot[^/]*\.test\.(?:js|mjs)$/.test(path.posix.basename(t))),
    ],
  },
  {
    id: 'test-fixtures',
    match: (relPath) =>
      relPath.startsWith('test/fixtures/ci-triage-842/') ||
      relPath.startsWith('test/fixtures/fuzz-monkey-dedupe-843/'),
    select: (relPath, allTests) => {
      if (relPath.startsWith('test/fixtures/ci-triage-842/')) {
        return ['test/unit/ci-triage-release.test.js'];
      }
      return allTests.filter((t) => /fuzz-monkey-dedupe/.test(t));
    },
  },
]);

/**
 * @typedef {{
 *   files: Set<string>,
 *   allTests: string[],
 *   importsByFile: Map<string, Set<string>>,
 *   importersByFile: Map<string, Set<string>>,
 *   parseErrors: string[],
 * }} ImportGraph
 */

/**
 * Normalize a repo-relative path to POSIX forward slashes or return null if malformed.
 * @param {unknown} rawPath
 * @returns {string | null}
 */
export function normalizeChangedPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return null;
  if (CONTROL_CHAR_RE.test(rawPath)) return null;
  let normalized = rawPath.replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  if (!normalized || normalized.startsWith('/') || normalized.endsWith('/')) return null;
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null;
  }
  return normalized;
}

/**
 * Collect all `.js` and `.mjs` files across `sourceDirs` under `repoRoot`.
 * @param {string} repoRoot
 * @param {readonly string[]} [sourceDirs]
 * @returns {{ files: string[], walkErrors: string[] }}
 */
function collectJsFiles(repoRoot, sourceDirs = SOURCE_DIRS) {
  /** @type {string[]} */
  const files = [];
  /** @type {string[]} */
  const walkErrors = [];
  /** @param {string} dirAbs */
  function walk(dirAbs) {
    /** @type {Array<{ name: string, isDirectory: () => boolean, isFile: () => boolean, isSymbolicLink: () => boolean }>} */
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : '';
      if (code !== 'ENOENT') {
        const msg = err instanceof Error ? err.message : String(err);
        walkErrors.push(`${toRepoRelativePosix(repoRoot, dirAbs) || '.'}: unreadable directory (${msg})`);
      }
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dirAbs, entry.name);
      if (entry.isSymbolicLink()) {
        walkErrors.push(`${toRepoRelativePosix(repoRoot, full)}: unexpected symlink in source tree`);
        continue;
      }
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && JS_FILE_RE.test(entry.name)) {
        files.push(full);
      }
    }
  }
  for (const dirName of sourceDirs) {
    walk(path.join(repoRoot, dirName));
  }
  files.sort((a, b) => toRepoRelativePosix(repoRoot, a).localeCompare(toRepoRelativePosix(repoRoot, b)));
  return { files, walkErrors };
}

/**
 * Add an edge `fromRel -> toRel` to forward and reverse adjacency maps.
 * @param {Map<string, Set<string>>} importsByFile
 * @param {Map<string, Set<string>>} importersByFile
 * @param {string} fromRel
 * @param {string} toRel
 */
function addImportEdge(importsByFile, importersByFile, fromRel, toRel) {
  let forward = importsByFile.get(fromRel);
  if (!forward) {
    forward = new Set();
    importsByFile.set(fromRel, forward);
  }
  forward.add(toRel);

  let reverse = importersByFile.get(toRel);
  if (!reverse) {
    reverse = new Set();
    importersByFile.set(toRel, reverse);
  }
  reverse.add(fromRel);
}

/**
 * Build forward and reverse ESM dependency graph for a repository root.
 *
 * @param {string} repoRoot
 * @param {{ sourceDirs?: readonly string[] }} [options]
 * @returns {ImportGraph}
 */
export function buildImportGraph(repoRoot, { sourceDirs = SOURCE_DIRS } = {}) {
  const absRoot = path.resolve(repoRoot);
  let realRepoRoot = absRoot;
  try {
    realRepoRoot = fs.realpathSync.native(absRoot);
  } catch {
    // Fall back to resolved path when realpath is unavailable.
  }

  const { files: absFiles, walkErrors } = collectJsFiles(absRoot, sourceDirs);
  /** @type {Set<string>} */
  const files = new Set();
  /** @type {Map<string, string>} */
  const relToAbs = new Map();
  for (const absFile of absFiles) {
    const rel = toRepoRelativePosix(absRoot, absFile);
    files.add(rel);
    relToAbs.set(rel, absFile);
  }

  /** @type {Map<string, Set<string>>} */
  const importsByFile = new Map();
  /** @type {Map<string, Set<string>>} */
  const importersByFile = new Map();
  /** @type {string[]} */
  const parseErrors = [...walkErrors];

  for (const [relFile, absFile] of relToAbs) {
    const readRes = readRegularFileNoFollowSafe(absFile, { maxBytes: MAX_SOURCE_BYTES });
    if (readRes.status !== 'ok' || readRes.truncated) {
      parseErrors.push(`${relFile}: unreadable or oversized source file (${readRes.status})`);
      continue;
    }

    const scan = scanModuleImportsStrict(readRes.raw);
    if (relFile.startsWith('test/')) {
      // Contract tests often use read('docs', 'ci.md') or path.join(root, '.github', 'workflows', ...).
      // Keep the explicit rules too: computed paths may have no literal reference.
      const joined = readRes.raw.replace(/(\.github|workflows|docs|catalog|man|scripts|types|src|bin)['"]\s*,\s*['"]/g, '$1/');
      for (const [target] of joined.matchAll(/(?:\.github\/workflows|docs|catalog|man|scripts|types|src|bin)\/[\w./-]+|[\w-]+\.md\b/g)) {
        addImportEdge(importsByFile, importersByFile, relFile, target);
      }
    }
    if (!scan.ok) {
      for (const err of scan.errors) {
        parseErrors.push(`${relFile}:${err.line}: ${err.message}`);
      }
    }

    for (const { specifier, line } of scan.specifiers) {
      if (isRelativeSpecifier(specifier)) {
        const resolvedRes = resolveRelativeSpecifier(absFile, specifier);
        if (!('path' in resolvedRes)) {
          parseErrors.push(`${relFile}:${line}: relative specifier "${specifier}" failed (${resolvedRes.reason})`);
          continue;
        }
        const resolvedPath = resolvedRes.path;
        if (!isInsideDir(resolvedPath, absRoot)) {
          parseErrors.push(`${relFile}:${line}: relative specifier "${specifier}" resolves outside repository`);
          continue;
        }
        let realResolved;
        try {
          realResolved = fs.realpathSync.native(resolvedPath);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          parseErrors.push(`${relFile}:${line}: relative specifier "${specifier}" missing (${msg})`);
          continue;
        }
        if (!isInsideDir(realResolved, realRepoRoot)) {
          parseErrors.push(`${relFile}:${line}: relative specifier "${specifier}" resolves outside repository`);
          continue;
        }
        const targetRel = toRepoRelativePosix(absRoot, resolvedPath);
        if (!files.has(targetRel)) {
          parseErrors.push(`${relFile}:${line}: relative specifier "${specifier}" target "${targetRel}" not in graph`);
          continue;
        }
        addImportEdge(importsByFile, importersByFile, relFile, targetRel);
      } else if (Object.hasOwn(PACKAGE_SELF_IMPORTS, specifier)) {
        const targetRel = PACKAGE_SELF_IMPORTS[specifier];
        if (files.has(targetRel)) {
          addImportEdge(importsByFile, importersByFile, relFile, targetRel);
        }
      }
    }

    // Best-effort `new URL('./mod.js', import.meta.url)` edges (never trigger parse errors).
    for (const { specifier } of scan.urlRefs) {
      const resolvedRes = resolveRelativeSpecifier(absFile, specifier);
      if (!('path' in resolvedRes) || !isInsideDir(resolvedRes.path, absRoot)) continue;
      const targetRel = toRepoRelativePosix(absRoot, resolvedRes.path);
      // Keep asset references even though only JS modules are scanned.
      addImportEdge(importsByFile, importersByFile, relFile, targetRel);
    }
  }

  const allTests = [...files].filter((f) => TEST_FILE_RE.test(f)).sort();
  return { files, allTests, importsByFile, importersByFile, parseErrors };
}

/**
 * Add a reason tag to a test selection map when the test exists in `allTestSet`.
 * @param {Map<string, Set<string>>} reasonsByTest
 * @param {Set<string>} allTestSet
 * @param {string} testRel
 * @param {string} reason
 */
function addTestReason(reasonsByTest, allTestSet, testRel, reason) {
  if (!allTestSet.has(testRel)) return;
  let reasons = reasonsByTest.get(testRel);
  if (!reasons) {
    reasons = new Set();
    reasonsByTest.set(testRel, reasons);
  }
  reasons.add(reason);
}

/**
 * Resolve affected `test/**\/*.test.js` files from changed repository paths and an ESM import graph.
 *
 * @param {{
 *   changedFiles: string[],
 *   graph: ImportGraph,
 *   maxTests?: number,
 *   forceAll?: boolean,
 * }} options
 * @returns {{
 *   selectedTests: string[],
 *   fallbackToAll: boolean,
 *   fallbackReason: string | null,
 *   matchedRules: string[],
 *   reasons: Record<string, string[]>,
 * }}
 */
export function selectAffectedTests({
  changedFiles,
  graph,
  maxTests = DEFAULT_MAX_TESTS,
  forceAll = false,
}) {
  const allTests = [...graph.allTests].sort();
  const allTestSet = new Set(allTests);
  /** @type {Set<string>} */
  const matchedRules = new Set();
  /** @type {Map<string, Set<string>>} */
  const reasonsByTest = new Map();

  /** @param {string} fallbackReason */
  const failSafeAll = (fallbackReason) => ({
    selectedTests: allTests,
    fallbackToAll: true,
    fallbackReason,
    matchedRules: [...matchedRules].sort(),
    reasons: Object.fromEntries(
      [...reasonsByTest.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, [...v].sort()])
    ),
  });

  if (forceAll) {
    return failSafeAll('explicit --all flag');
  }

  if (graph.parseErrors.length > 0) {
    return failSafeAll(`import graph parse error: ${graph.parseErrors[0]}`);
  }

  /** @type {string[]} */
  const normalizedChanges = [];
  for (const raw of changedFiles) {
    const norm = normalizeChangedPath(raw);
    if (!norm) {
      return failSafeAll(`malformed changed path: ${String(raw)}`);
    }
    normalizedChanges.push(norm);
  }

  if (normalizedChanges.length === 0) {
    return {
      selectedTests: [],
      fallbackToAll: false,
      fallbackReason: null,
      matchedRules: [],
      reasons: {},
    };
  }

  /** @type {string | null} */
  let pendingFallbackReason = null;
  let hasCodeChange = false;
  let hasEnvDocTrigger = false;
  let hasCiDocsSyncTrigger = false;

  for (const rel of normalizedChanges) {
    if (rel.startsWith('bin/') || rel.startsWith('src/')) {
      hasCodeChange = true;
      hasEnvDocTrigger = true;
    }
    if (rel.startsWith('docs/')) {
      hasEnvDocTrigger = true;
      hasCiDocsSyncTrigger = true;
    }
    if (
      rel.startsWith('.github/workflows/') ||
      rel === 'package.json' ||
      rel === 'README.md' ||
      rel === 'CONTRIBUTING.md'
    ) {
      hasCiDocsSyncTrigger = true;
    }

    // Apply non-JS contract triggers even for universal files (e.g. package.json) so callers see matchedRules.
    let matchedAnyRule = false;
    for (const rule of NON_JS_TRIGGER_RULES) {
      if (rule.match(rel)) {
        matchedAnyRule = true;
        matchedRules.add(rule.id);
        for (const testRel of rule.select(rel, allTests)) {
          addTestReason(reasonsByTest, allTestSet, testRel, `rule:${rule.id}:${rel}`);
        }
      }
    }

    if (UNIVERSAL_FULL_SUITE_FILES.has(rel)) {
      pendingFallbackReason ??= `universal file changed: ${rel}`;
      continue;
    }

    const isJs = JS_FILE_RE.test(rel);
    if (isJs && !SOURCE_CODE_RE.test(rel) && !TEST_FILE_RE.test(rel)) {
      // A test outside the graph roots may still be discovered by Node.
      pendingFallbackReason ??= `unclassified JavaScript file: ${rel}`;
      continue;
    }
    if (isJs || matchedAnyRule) {
      if (graph.files.has(rel) || (!isJs && graph.importersByFile.has(rel))) {
        // Reverse BFS over static, re-export, and dynamic import edges.
        /** @type {Set<string>} */
        const visited = new Set([rel]);
        /** @type {string[]} */
        const queue = [rel];
        let reachedTestCount = 0;
        for (let q = 0; q < queue.length; q++) {
          const cur = queue[q];
          if (cur.startsWith('test/') && JS_FILE_RE.test(cur) && !allTestSet.has(cur)) {
            pendingFallbackReason ??= `unclassified JavaScript file: ${cur}`;
          }
          if (allTestSet.has(cur)) {
            reachedTestCount++;
            const label = cur === rel ? `direct:${rel}` : `transitive:${rel}`;
            addTestReason(reasonsByTest, allTestSet, cur, label);
          }
          if (Object.hasOwn(SCRIPT_SUBPROCESS_TESTS, cur)) {
            for (const subTest of SCRIPT_SUBPROCESS_TESTS[cur]) {
              if (allTestSet.has(subTest)) {
                reachedTestCount++;
                addTestReason(reasonsByTest, allTestSet, subTest, `subprocess:${cur}`);
              }
            }
          }
          const importers = graph.importersByFile.get(cur);
          if (!importers) continue;
          for (const importer of importers) {
            if (!visited.has(importer)) {
              visited.add(importer);
              queue.push(importer);
            }
          }
        }
        if (reachedTestCount === 0 && SOURCE_CODE_RE.test(rel)) {
          pendingFallbackReason ??= `unreached source module: ${rel}`;
        }
      } else if (isJs) {
        pendingFallbackReason ??= `deleted source module: ${rel}`;
      }
      continue;
    }

    pendingFallbackReason ??= `unmapped non-JS file changed: ${rel}`;
  }

  if (pendingFallbackReason) {
    return failSafeAll(pendingFallbackReason);
  }

  // These checks walk the repository without importing the files they check.
  addTestReason(reasonsByTest, allTestSet, 'test/security/repo-slug-guard.test.js', 'invariant:repo-slug');
  if (normalizedChanges.some(rel => JS_FILE_RE.test(rel))) {
    addTestReason(reasonsByTest, allTestSet, 'test/security/lint-codeql-workflow.test.js', 'invariant:codeql-patterns');
  }
  if (hasCodeChange) {
    addTestReason(reasonsByTest, allTestSet, 'test/unit/perf-startup.test.js', 'invariant:perf-startup');
  }
  if (hasEnvDocTrigger) {
    addTestReason(reasonsByTest, allTestSet, 'test/unit/docs-env-vars.test.js', 'invariant:docs-env-vars');
  }
  if (hasCiDocsSyncTrigger) {
    addTestReason(reasonsByTest, allTestSet, 'test/unit/ci-docs-sync.test.js', 'invariant:ci-docs-sync');
  }

  const selectedTests = [...reasonsByTest.keys()].sort();
  if (selectedTests.length > maxTests) {
    return failSafeAll(`affected test count (${selectedTests.length}) exceeds threshold (${maxTests})`);
  }

  const argvChars = selectedTests.reduce((sum, t) => sum + t.length + 1, 0);
  if (argvChars > MAX_ARGV_CHARS) {
    return failSafeAll(`affected test argv length (${argvChars}) exceeds safety budget (${MAX_ARGV_CHARS})`);
  }

  return {
    selectedTests,
    fallbackToAll: false,
    fallbackReason: null,
    matchedRules: [...matchedRules].sort(),
    reasons: Object.fromEntries(
      selectedTests.map((t) => [t, [...(reasonsByTest.get(t) ?? [])].sort()])
    ),
  };
}

/**
 * @param {string} stdout
 * @returns {string[]}
 */
function parseNullDelimitedPaths(stdout) {
  if (!stdout) return [];
  const rawEntries = stdout.endsWith('\0') ? stdout.slice(0, -1).split('\0') : stdout.split('\0');
  /** @type {Set<string>} */
  const out = new Set();
  for (const entry of rawEntries) {
    if (!entry) continue;
    const norm = normalizeChangedPath(entry);
    out.add(norm ?? entry);
  }
  return [...out].sort();
}

/**
 * Validate a git revision string against injection/control characters and resolve its commit OID.
 *
 * @param {string} ref
 * @param {(...args: string[]) => { status: number | null, stdout: string, stderr: string, error?: Error }} git
 * @returns {string | null}
 */
function resolveCommitOid(ref, git) {
  if (typeof ref !== 'string' || !ref.trim() || ref.startsWith('-') || CONTROL_CHAR_RE.test(ref)) {
    return null;
  }
  const res = git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`);
  if (res.error || res.status !== 0) return null;
  const oid = res.stdout.trim();
  return COMMIT_OID_RE.test(oid) ? oid : null;
}

/**
 * Collect changed files from Git using `base` (working-tree vs merge-base, or `A...B` range)
 * or default working-tree changes with automatic fallback to `origin/main` / `main`.
 *
 * @param {{
 *   repoRoot: string,
 *   base?: string | null,
 *   gitImpl?: (...args: string[]) => { status: number | null, stdout: string, stderr: string, error?: Error },
 * }} options
 * @returns {{
 *   ok: boolean,
 *   usageError?: boolean,
 *   fallbackReason?: string,
 *   error?: string,
 *   mode: 'working-tree' | 'base-diff' | 'range-diff' | 'fallback-branch' | 'unavailable',
 *   baseRef: string | null,
 *   files: string[],
 * }}
 */
export function collectChangedFiles({ repoRoot, base = null, gitImpl } = { repoRoot: process.cwd() }) {
  const git =
    gitImpl ??
    ((...args) =>
      spawnSync('git', args, {
        cwd: repoRoot,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      }));

  const collectWorkingTree = () => {
    const staged = git('-c', 'core.quotepath=false', 'diff', '--cached', '--no-renames', '--name-only', '-z', '--');
    const unstaged = git('-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', '-z', '--');
    const untracked = git('-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z');
    if (
      staged.error ||
      unstaged.error ||
      untracked.error ||
      staged.status !== 0 ||
      unstaged.status !== 0 ||
      untracked.status !== 0
    ) {
      return { ok: false, files: [] };
    }
    const merged = new Set([
      ...parseNullDelimitedPaths(staged.stdout),
      ...parseNullDelimitedPaths(unstaged.stdout),
      ...parseNullDelimitedPaths(untracked.stdout),
    ]);
    return { ok: true, files: [...merged].sort() };
  };

  if (base !== null && base !== undefined) {
    if (typeof base !== 'string' || !base.trim() || base.startsWith('-') || CONTROL_CHAR_RE.test(base)) {
      return {
        ok: false,
        usageError: true,
        error: `Invalid --base revision "${String(base)}".`,
        mode: 'unavailable',
        baseRef: null,
        files: [],
      };
    }

    if (base.includes('...')) {
      const parts = base.split('...');
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return {
          ok: false,
          usageError: true,
          error: `Invalid --base range "${base}".`,
          mode: 'unavailable',
          baseRef: null,
          files: [],
        };
      }
      const leftOid = resolveCommitOid(parts[0], git);
      const rightOid = resolveCommitOid(parts[1], git);
      if (!leftOid || !rightOid) {
        return {
          ok: false,
          usageError: true,
          error: `Could not resolve --base range "${base}".`,
          mode: 'unavailable',
          baseRef: null,
          files: [],
        };
      }
      const diff = git(
        '-c',
        'core.quotepath=false',
        'diff',
        '--no-renames',
        '--name-only',
        '-z',
        `${leftOid}...${rightOid}`,
        '--'
      );
      if (diff.error || diff.status !== 0) {
        return {
          ok: false,
          usageError: false,
          fallbackReason: `git diff failed for range "${base}"`,
          mode: 'unavailable',
          baseRef: base,
          files: [],
        };
      }
      return {
        ok: true,
        mode: 'range-diff',
        baseRef: base,
        files: parseNullDelimitedPaths(diff.stdout),
      };
    }

    const refOid = resolveCommitOid(base, git);
    if (!refOid) {
      return {
        ok: false,
        usageError: true,
        error: `Could not resolve --base revision "${base}".`,
        mode: 'unavailable',
        baseRef: null,
        files: [],
      };
    }

    if (base === 'HEAD') {
      const wt = collectWorkingTree();
      if (!wt.ok) {
        return {
          ok: false,
          fallbackReason: 'git diff unavailable',
          mode: 'unavailable',
          baseRef: 'HEAD',
          files: [],
        };
      }
      return { ok: true, mode: 'working-tree', baseRef: 'HEAD', files: wt.files };
    }

    const headOid = resolveCommitOid('HEAD', git);
    if (!headOid) {
      return {
        ok: false,
        fallbackReason: `HEAD unavailable for base comparison "${base}"`,
        mode: 'unavailable',
        baseRef: base,
        files: [],
      };
    }
    const mb = git('merge-base', '--', refOid, headOid);
    if (mb.error || mb.status !== 0 || !COMMIT_OID_RE.test(mb.stdout.trim())) {
      return {
        ok: false,
        fallbackReason: `merge-base unavailable for "${base}" and HEAD`,
        mode: 'unavailable',
        baseRef: base,
        files: [],
      };
    }
    const diffBaseOid = mb.stdout.trim();

    const diff = git('-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', '-z', diffBaseOid, '--');
    const untracked = git('-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z');
    if (diff.error || diff.status !== 0 || untracked.error || untracked.status !== 0) {
      return {
        ok: false,
        fallbackReason: `git diff failed for base "${base}"`,
        mode: 'unavailable',
        baseRef: base,
        files: [],
      };
    }
    const merged = new Set([
      ...parseNullDelimitedPaths(diff.stdout),
      ...parseNullDelimitedPaths(untracked.stdout),
    ]);
    return {
      ok: true,
      mode: 'base-diff',
      baseRef: base,
      files: [...merged].sort(),
    };
  }

  // Default mode: working tree (staged + unstaged + untracked); if clean, fall back to origin/main or main vs HEAD.
  const wt = collectWorkingTree();
  if (!wt.ok) {
    return {
      ok: false,
      fallbackReason: 'git diff unavailable',
      mode: 'unavailable',
      baseRef: null,
      files: [],
    };
  }
  if (wt.files.length > 0) {
    return { ok: true, mode: 'working-tree', baseRef: 'HEAD', files: wt.files };
  }

  const headOid = resolveCommitOid('HEAD', git);
  let sawFailedCandidate = false;
  if (headOid) {
    for (const candidate of ['origin/main', 'main']) {
      const candOid = resolveCommitOid(candidate, git);
      if (!candOid) continue;
      const diff = git(
        '-c',
        'core.quotepath=false',
        'diff',
        '--no-renames',
        '--name-only',
        '-z',
        `${candOid}...${headOid}`,
        '--'
      );
      if (!diff.error && diff.status === 0) {
        return {
          ok: true,
          mode: 'fallback-branch',
          baseRef: candidate,
          files: parseNullDelimitedPaths(diff.stdout),
        };
      }
      sawFailedCandidate = true;
    }
  }

  if (sawFailedCandidate || headOid) {
    return {
      ok: false,
      fallbackReason: sawFailedCandidate
        ? 'branch comparison unavailable (shallow history or missing merge-base)'
        : 'no base branch (origin/main or main) resolved for clean working tree',
      mode: 'unavailable',
      baseRef: null,
      files: [],
    };
  }

  return { ok: false, mode: 'unavailable', baseRef: null, files: [], fallbackReason: 'HEAD unavailable for branch comparison' };
}

/**
 * @returns {string}
 */
export function formatAffectedHelp() {
  return [
    'Usage:',
    '  npm run test:affected -- [options]',
    '  node scripts/test-affected.mjs [options]',
    '',
    'Options:',
    '  -h, --help             Show this help message',
    '  --base <ref>           Diff against <ref> (or <left>...<right> range); default: working tree, else origin/main/main',
    '  --dry-run              Print selected tests without executing node --test',
    '  --json                 Emit machine-readable JSON summary',
    '  --concurrency <N>      Pass --test-concurrency=N to node --test',
    `  --threshold <N>        Fail safe to full suite if affected count exceeds N (default: ${DEFAULT_MAX_TESTS})`,
    '  --all                  Force full suite execution',
  ].join('\n');
}

/**
 * Parse positive integer CLI argument in [min, max].
 * @param {string} flag
 * @param {string | undefined} raw
 * @param {number} min
 * @param {number} max
 * @returns {{ value: number } | { error: string }}
 */
function parsePositiveIntArg(flag, raw, min, max) {
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) {
    return { error: `Invalid ${flag} value "${String(raw ?? '')}"; expected an integer between ${min} and ${max}.` };
  }
  const num = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    return { error: `Invalid ${flag} value "${raw}"; expected an integer between ${min} and ${max}.` };
  }
  return { value: num };
}

/**
 * @param {string[]} [argv]
 * @returns {{
 *   help: boolean,
 *   base: string | null,
 *   dryRun: boolean,
 *   json: boolean,
 *   concurrency: number | null,
 *   threshold: number,
 *   all: boolean,
 *   error: string | null,
 * }}
 */
export function parseAffectedArgs(argv = process.argv.slice(2)) {
  const result = {
    help: false,
    base: /** @type {string | null} */ (null),
    dryRun: false,
    json: false,
    concurrency: /** @type {number | null} */ (null),
    threshold: DEFAULT_MAX_TESTS,
    all: false,
    error: /** @type {string | null} */ (null),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      result.help = true;
      continue;
    }
    if (arg === '--dry-run') {
      result.dryRun = true;
      continue;
    }
    if (arg === '--json') {
      result.json = true;
      continue;
    }
    if (arg === '--all') {
      result.all = true;
      continue;
    }
    if (arg === '--base' || arg.startsWith('--base=')) {
      const val = arg === '--base' ? argv[++i] : arg.slice('--base='.length);
      if (val === undefined || !val.trim() || val.startsWith('-') || CONTROL_CHAR_RE.test(val)) {
        return { ...result, error: `Invalid --base value "${String(val ?? '')}".` };
      }
      result.base = val;
      continue;
    }
    if (arg === '--concurrency' || arg.startsWith('--concurrency=')) {
      const val = arg === '--concurrency' ? argv[++i] : arg.slice('--concurrency='.length);
      const parsed = parsePositiveIntArg('--concurrency', val, 1, 64);
      if ('error' in parsed) return { ...result, error: parsed.error };
      result.concurrency = parsed.value;
      continue;
    }
    if (arg === '--threshold' || arg.startsWith('--threshold=')) {
      const val = arg === '--threshold' ? argv[++i] : arg.slice('--threshold='.length);
      const parsed = parsePositiveIntArg('--threshold', val, 1, 10_000);
      if ('error' in parsed) return { ...result, error: parsed.error };
      result.threshold = parsed.value;
      continue;
    }
    return { ...result, error: `Unknown argument "${arg}". Run with --help for usage.` };
  }

  return result;
}

/**
 * Execute the affected-test CLI flow.
 *
 * @param {string[]} [argv]
 * @param {{
 *   repoRoot?: string,
 *   log?: (line: string) => void,
 *   warn?: (line: string) => void,
 *   gitImpl?: (...args: string[]) => { status: number | null, stdout: string, stderr: string, error?: Error },
 *   runTests?: (args: string[], opts: { cwd: string, stdio: any }) => { status: number | null, error?: Error, signal?: string | null },
 * }} [deps]
 * @returns {number}
 */
export function runAffectedCli(
  argv = process.argv.slice(2),
  {
    repoRoot = DEFAULT_REPO_ROOT,
    log = console.log,
    warn = console.error,
    gitImpl,
    runTests = (args, opts) =>
      spawnSync(process.execPath, args, {
        ...opts,
        shell: false,
        windowsHide: true,
      }),
  } = {}
) {
  const opts = parseAffectedArgs(argv);
  if (opts.error) {
    warn(`[test:affected] Error: ${opts.error}`);
    return 2;
  }
  if (opts.help) {
    log(formatAffectedHelp());
    return 0;
  }

  const graph = buildImportGraph(repoRoot);
  const diffRes = collectChangedFiles({ repoRoot, base: opts.base, gitImpl });
  if (!diffRes.ok && diffRes.usageError) {
    warn(`[test:affected] Error: ${diffRes.error || 'Invalid git base.'}`);
    return 2;
  }

  const selection = diffRes.ok
    ? selectAffectedTests({
        changedFiles: diffRes.files,
        graph,
        maxTests: opts.threshold,
        forceAll: opts.all,
      })
    : {
        selectedTests: [...graph.allTests].sort(),
        fallbackToAll: true,
        fallbackReason: diffRes.fallbackReason || 'git diff unavailable',
        matchedRules: [],
        reasons: {},
      };

  const payload = {
    mode: diffRes.mode,
    baseRef: diffRes.baseRef,
    dryRun: opts.dryRun,
    changedFiles: diffRes.files,
    totalTests: graph.allTests.length,
    selectedCount: selection.selectedTests.length,
    selectedTests: selection.selectedTests,
    fallbackToAll: selection.fallbackToAll,
    fallbackReason: selection.fallbackReason,
    matchedRules: selection.matchedRules,
    parseErrors: graph.parseErrors,
    reasons: selection.reasons,
  };

  const printReport = () => {
    if (opts.json) {
      log(JSON.stringify(payload, null, 2));
      return;
    }
    const baseLabel = diffRes.baseRef ? ` (${diffRes.mode}: ${diffRes.baseRef})` : ` (${diffRes.mode})`;
    log(
      `[test:affected] ${diffRes.files.length} changed file(s)${baseLabel} -> ${selection.selectedTests.length}/${graph.allTests.length} test file(s)${selection.fallbackToAll ? ` [FULL SUITE FALLBACK: ${selection.fallbackReason}]` : ''}`
    );
    if (opts.dryRun) {
      for (const testFile of selection.selectedTests) {
        log(`  - ${testFile}`);
      }
    }
  };

  if (opts.dryRun) {
    printReport();
    return 0;
  }

  if (selection.selectedTests.length === 0 && !selection.fallbackToAll) {
    printReport();
    return 0;
  }

  if (!opts.json) {
    printReport();
  }

  const nodeArgs = ['--test'];
  if (opts.concurrency !== null) {
    nodeArgs.push(`--test-concurrency=${opts.concurrency}`);
  }
  if (!selection.fallbackToAll) {
    nodeArgs.push(...selection.selectedTests);
  }

  const res = runTests(appendTestConcurrencyArg(nodeArgs), {
    cwd: repoRoot,
    stdio: opts.json ? ['inherit', 2, 2] : 'inherit',
  });

  if (opts.json) {
    printReport();
  }

  if (res.error || res.signal) {
    return 1;
  }
  return typeof res.status === 'number' ? res.status : 1;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectExecution() && !process.env.NODE_TEST_CONTEXT) {
  process.exitCode = runAffectedCli(process.argv.slice(2));
}
