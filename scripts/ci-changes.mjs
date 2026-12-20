#!/usr/bin/env node
// Internal CI changed-files classifier (#834).
// Classifies PR and merge_group diffs into explicit buckets so pure docs PRs skip heavy
// cross-OS runtime suites and non-hostile changes skip the 4-runner hostile-env workflow,
// while failing closed on ambiguous diffs, unrecognized paths, or non-PR/merge_group events.
// Zero runtime dependencies; Node >=22 ESM; shell: false.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ROOT_MARKDOWN_RE = /^[^/]+\.md$/i;
const DOCS_ASSET_RE = /^docs\/.+\.(?:md|markdown|txt|png|jpe?g|gif|svg|webp|avif|ico)$/i;
const MAN_PAGE_RE = /^man\/.+\.(?:[1-9]|md|txt)$/i;
const SHA_RE = /^[0-9a-f]{40,64}$/i;
const ALL_ZERO_SHA_RE = /^0+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Explicit allowlist of non-runtime dev/lint/doc-gen scripts that still run the full
 * unit/OS/chaos test suites (`code_or_scripts: true`), but do not affect runtime code,
 * installers, launchers, or hostile-env execution (`hostile_env_relevant: false`).
 * Any new or unlisted script under `scripts/` fails closed to `hostile_env_relevant: true`.
 */
export const NON_HOSTILE_SCRIPTS = new Set([
  'scripts/adversarial-review.mjs',
  'scripts/capture-screenshot.mjs',
  'scripts/check-contracts.mjs',
  'scripts/check-coverage.mjs',
  'scripts/ci-changes.mjs',
  'scripts/ci-yield-draft-runs.mjs',
  'scripts/discover-radar.mjs',
  'scripts/docs-check.mjs',
  'scripts/docs-generate.mjs',
  'scripts/empty-catch-baseline.json',
  'scripts/external-tool.mjs',
  'scripts/extract-release-notes.mjs',
  'scripts/flake-detector.mjs',
  'scripts/fleet-contact-sheet.mjs',
  'scripts/generate-api-docs.mjs',
  'scripts/generate-api-types.mjs',
  'scripts/generate-man.mjs',
  'scripts/generate-trust-index.mjs',
  'scripts/lint.mjs',
  'scripts/qa-ux-review.mjs',
  'scripts/size-ratchet.mjs',
  'scripts/test-affected.mjs',
  'scripts/test-timing-audit.mjs',
  'scripts/typecheck.mjs',
  'scripts/ux-check.mjs',
  'scripts/ux-gallery-jev.mjs',
  'scripts/ux-gallery.mjs',
  'scripts/lib/ascii-tui-audit.mjs',
  'scripts/lib/bug-filer.mjs',
  'scripts/lib/cobertura.mjs',
  'scripts/lib/codeql-patterns.mjs',
  'scripts/lib/contract-baselines.mjs',
  'scripts/lib/docs-parity.mjs',
  'scripts/lib/empty-catch.mjs',
  'scripts/lib/esm-imports.mjs',
  'scripts/lib/flake-core.mjs',
  'scripts/lib/fleet-core.mjs',
  'scripts/lib/js-tokenize.mjs',
  'scripts/lib/regex-analysis.mjs',
  'scripts/lib/sample-state.mjs',
  'scripts/lib/secret-scanning-types.mjs',
  'scripts/lib/size-ratchet.mjs',
  'scripts/lib/test-budget.mjs',
  'scripts/lib/test-duration-budget.json',
  'scripts/lib/test-timing-core.mjs',
  'scripts/lib/test-timing-reporter.mjs',
  'scripts/lib/ux-budget-baseline.json',
  'scripts/lib/ux-fixtures.mjs',
  'scripts/lib/ux-gallery-child.mjs',
  'scripts/lib/ux-gallery-jev-core.mjs',
  'scripts/lib/ux-gallery-jev-eval.mjs',
  'scripts/lib/ux-invariants.mjs',
  'scripts/lib/ux-surfaces.mjs',
  'scripts/lib/v8-coverage-env.mjs',
  'scripts/lib/workflow-lint.mjs',
]);

/**
 * Explicit allowlist of static repo metadata, type declarations, and linter configs
 * that require unit/static checks (`code_or_scripts: true`) but not `hostile-env`.
 */
export const NON_HOSTILE_REPO_FILES = new Set([
  '.editorconfig',
  '.gitattributes',
  '.gitignore',
  '.gitleaks.toml',
  '.lychee.toml',
  '.oxlintrc.json',
  '.size-ratchet.json',
  'jsconfig.api-dts.json',
  'jsconfig.json',
  'jsconfig.typecheck.json',
  'renovate.json',
  '.github/CODEOWNERS',
  '.github/PULL_REQUEST_TEMPLATE.md',
  '.github/actionlint.yaml',
  '.github/release.yml',
]);

/**
 * Explicit allowlist of exact files that always warrant the Windows long-path
 * (`MAX_PATH > 260`) hostile-env leg when changed on a pull request.
 */
export const LONG_PATH_EXACT_FILES = new Set([
  '.github/workflows/ci.yml',
  '.github/workflows/hostile-env.yml',
  'scripts/hostile-env-run.mjs',
  'scripts/lib/hostile-env.mjs',
  'scripts/install.ps1',
  'scripts/winget-path.ps1',
  'scripts/build-windows-launcher.mjs',
  'scripts/build-windows-zip.mjs',
  'scripts/verify-winget-install.ps1',
  'src/atomic-stage.js',
  'src/cache-prune.js',
  'src/checked-removal.js',
  'src/config-backup.js',
  'src/config.js',
  'src/discover.js',
  'src/doctor/fix-cache-bloat.js',
  'src/doctor/fixers/cleanup.js',
  'src/doctor/install-cleanup.js',
  'src/doctor/skill-tree.js',
  'src/dotfiles.js',
  'src/ecosystem/shared.js',
  'src/file-lock.js',
  'src/fs-safe.js',
  'src/physical-dir.js',
  'src/platform-dirs.js',
  'src/platform.js',
  'src/publish-no-replace.js',
  'src/remove-verified-entry.js',
  'src/self-update.js',
  'src/skill-drift.js',
  'src/skill-install.js',
  'src/skill-roots.js',
  'src/skill-uninstall.js',
  'src/workspace-layout.js',
]);

const LONG_PATH_SEGMENT_RE =
  /(?:^|[/-])(?:backup|dotfile|dotfiles|fs-safe|atomic-stage|file-lock|physical-dir|checked-removal|remove-verified|publish-no-replace|symlink|symlinks|dangling-links?|skill-link|junction|long-?path|max-?path|hostile-env|hostile|paths?|win|windows|win32|winget)(?:[./-]|$)/i;

/**
 * @typedef {Object} ClassificationResult
 * @property {boolean} docs_only
 * @property {boolean} code_or_scripts
 * @property {boolean} hostile_env_relevant
 * @property {boolean} hostile_long_path_relevant
 * @property {boolean} workflows
 * @property {boolean} fail_closed
 * @property {string} reason
 * @property {number} file_count
 * @property {string[]} unrecognized
 */

/**
 * Validates a full Git commit SHA (40-hex SHA-1 or 64-hex SHA-256, non-zero).
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidCommitSha(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return SHA_RE.test(trimmed) && !ALL_ZERO_SHA_RE.test(trimmed);
}

/**
 * Normalizes a repo-relative path to POSIX forward slashes or returns null if malformed.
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
 * Parses `git diff --no-renames --name-only -z` output into an array of raw paths.
 * @param {string} rawOutput
 * @returns {{ ok: boolean, files: string[], reason?: string }}
 */
export function parseNullDelimitedPaths(rawOutput) {
  if (typeof rawOutput !== 'string') {
    return { ok: false, files: [], reason: 'git diff output is not a string' };
  }
  if (rawOutput.length === 0) {
    return { ok: true, files: [] };
  }
  const parts = rawOutput.endsWith('\0') ? rawOutput.slice(0, -1).split('\0') : rawOutput.split('\0');
  /** @type {Set<string>} */
  const seen = new Set();
  for (const entry of parts) {
    if (entry.length === 0) {
      return { ok: false, files: [], reason: 'malformed empty entry in null-delimited git diff' };
    }
    seen.add(entry);
  }
  return { ok: true, files: [...seen].sort() };
}

/**
 * Pure docs/markdown/image/manpage allowlist (`*.md`, `docs/**`, `man/**`).
 * @param {string} relPath
 * @returns {boolean}
 */
export function isDocsOnlyPath(relPath) {
  if (ROOT_MARKDOWN_RE.test(relPath)) return true;
  if (DOCS_ASSET_RE.test(relPath)) return true;
  if (MAN_PAGE_RE.test(relPath)) return true;
  return false;
}

/**
 * Matches GitHub Actions workflow files under `.github/workflows/**`.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isWorkflowPath(relPath) {
  return relPath.startsWith('.github/workflows/') && relPath.length > '.github/workflows/'.length;
}

/**
 * Matches workflow-lint configuration files that require workflow lint (`actionlint`/`zizmor`)
 * without requiring the 4-runner `hostile-env` suite.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isWorkflowLintConfigPath(relPath) {
  return relPath === '.github/actionlint.yaml';
}

/**
 * Matches files explicitly known to need runtime/static tests (`code_or_scripts: true`)
 * without needing the 4-runner `hostile-env` suite.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isNonHostileConfigOrScript(relPath) {
  if (NON_HOSTILE_SCRIPTS.has(relPath)) return true;
  if (NON_HOSTILE_REPO_FILES.has(relPath)) return true;
  if (relPath.startsWith('scripts/contracts/') && relPath.endsWith('.json')) return true;
  if (relPath.startsWith('types/') && relPath.endsWith('.d.ts')) return true;
  if (relPath.startsWith('.github/ISSUE_TEMPLATE/')) return true;
  return false;
}

/**
 * Matches known runtime/installer/launcher/test/manifest files that always require
 * both full runtime checks and `hostile-env`.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isKnownHostileRelevantPath(relPath) {
  if (relPath === 'package.json' || relPath === 'package-lock.json') return true;
  if (
    relPath.startsWith('src/') ||
    relPath.startsWith('bin/') ||
    relPath.startsWith('test/') ||
    relPath.startsWith('catalog/') ||
    relPath.startsWith('packaging/') ||
    relPath.startsWith('scripts/') ||
    relPath.startsWith('.github/workflows/')
  ) {
    return true;
  }
  return false;
}

/**
 * Matches path, filesystem, backup, symlink, Windows-path, and hostile-env files
 * that warrant running the four Windows long-path shards on Ready PRs.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isHostileLongPathRelevantPath(relPath) {
  if (LONG_PATH_EXACT_FILES.has(relPath)) return true;
  if (relPath.startsWith('src/self-update/')) return true;
  if (relPath.startsWith('packaging/winget/')) return true;
  if (relPath.startsWith('src/') || relPath.startsWith('test/')) {
    return LONG_PATH_SEGMENT_RE.test(relPath);
  }
  return false;
}

/**
 * Builds a fail-closed classification requiring full runtime and hostile-env checks.
 * @param {string} reason
 * @param {{ workflows?: boolean, fileCount?: number, unrecognized?: string[] }} [extra]
 * @returns {ClassificationResult}
 */
export function buildFailClosedResult(reason, extra = {}) {
  return {
    docs_only: false,
    code_or_scripts: true,
    hostile_env_relevant: true,
    hostile_long_path_relevant: true,
    workflows: Boolean(extra.workflows),
    fail_closed: true,
    reason,
    file_count: extra.fileCount ?? 0,
    unrecognized: extra.unrecognized ?? [],
  };
}

/**
 * Classifies a list of repo-relative changed file paths into CI execution buckets.
 * Fails closed on empty lists, invalid paths, or unrecognized files.
 * @param {readonly string[]} files
 * @returns {ClassificationResult}
 */
export function classifyChangedFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return buildFailClosedResult('empty changed-files list; failing closed');
  }

  let hasCodeOrScripts = false;
  let hasHostileRelevant = false;
  let hasHostileLongPathRelevant = false;
  let hasWorkflows = false;
  /** @type {string[]} */
  const unrecognized = [];

  for (const raw of files) {
    const relPath = normalizeChangedPath(raw);
    if (!relPath) {
      return buildFailClosedResult('malformed changed file path; failing closed', {
        fileCount: files.length,
      });
    }

    if (isDocsOnlyPath(relPath)) {
      continue;
    }

    hasCodeOrScripts = true;

    if (isWorkflowPath(relPath)) {
      hasWorkflows = true;
      hasHostileRelevant = true;
      if (isHostileLongPathRelevantPath(relPath)) {
        hasHostileLongPathRelevant = true;
      }
      continue;
    }

    if (isWorkflowLintConfigPath(relPath)) {
      hasWorkflows = true;
      continue;
    }

    if (isNonHostileConfigOrScript(relPath)) {
      continue;
    }

    if (isKnownHostileRelevantPath(relPath)) {
      hasHostileRelevant = true;
      if (isHostileLongPathRelevantPath(relPath)) {
        hasHostileLongPathRelevant = true;
      }
      continue;
    }

    // Unrecognized file: fail closed to full runtime + hostile-env checks.
    hasHostileRelevant = true;
    hasHostileLongPathRelevant = true;
    unrecognized.push(relPath);
  }

  const docsOnly = !hasCodeOrScripts;
  const failClosed = unrecognized.length > 0;
  let reason = 'docs-only changes';
  if (failClosed) {
    reason = `unrecognized files (${unrecognized.slice(0, 3).join(', ')}); failing closed`;
  } else if (hasWorkflows && hasHostileRelevant) {
    reason = 'workflow changes require full runtime and hostile-env checks';
  } else if (hasWorkflows) {
    reason = 'workflow-lint config changes require workflow lint and runtime tests without hostile-env';
  } else if (hasHostileRelevant) {
    reason = 'runtime, test, installer, or launcher changes require full checks';
  } else if (hasCodeOrScripts) {
    reason = 'non-hostile tooling or config changes require runtime tests without hostile-env';
  }

  return {
    docs_only: docsOnly,
    code_or_scripts: hasCodeOrScripts,
    hostile_env_relevant: hasHostileRelevant,
    hostile_long_path_relevant: hasHostileLongPathRelevant,
    workflows: hasWorkflows,
    fail_closed: failClosed,
    reason,
    file_count: files.length,
    unrecognized,
  };
}

/**
 * Runs a git command with `shell: false` and returns stdout or `{ ok: false }`.
 * @param {string[]} args
 * @param {string} cwd
 * @returns {{ ok: boolean, stdout: string, error?: string }}
 */
function runGit(args, cwd) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, stdout: '', error: message };
  }
}

/**
 * Resolves changed files for `pull_request` or `merge_group` using local Git history.
 * Never throws; returns `{ ok: false, files: [], reason }` so callers fail closed.
 * @param {{
 *   eventName: string,
 *   cwd?: string,
 *   prBaseSha?: string,
 *   mgBaseSha?: string,
 *   gitRunner?: (args: string[], cwd: string) => { ok: boolean, stdout: string, error?: string },
 * }} options
 * @returns {{ ok: boolean, files: string[], reason?: string }}
 */
export function resolveChangedFilesFromGit(options) {
  const cwd = options.cwd ?? REPO_ROOT;
  const git = options.gitRunner ?? runGit;
  const eventName = options.eventName;

  if (eventName === 'pull_request') {
    const hasSecondParent = git(['rev-parse', '--verify', '--quiet', 'HEAD^2'], cwd);
    if (hasSecondParent.ok) {
      const hasFirstParent = git(['rev-parse', '--verify', '--quiet', 'HEAD^1'], cwd);
      if (!hasFirstParent.ok) {
        return { ok: false, files: [], reason: 'pull_request merge commit missing HEAD^1' };
      }
      const diff = git(['diff', '--no-renames', '--name-only', '-z', 'HEAD^1', 'HEAD'], cwd);
      if (!diff.ok) {
        return { ok: false, files: [], reason: 'pull_request git diff against HEAD^1 failed' };
      }
      return parseNullDelimitedPaths(diff.stdout);
    }

    const baseSha = (options.prBaseSha ?? '').trim();
    if (!isValidCommitSha(baseSha)) {
      return { ok: false, files: [], reason: 'pull_request base SHA missing or invalid' };
    }
    const baseExists = git(['cat-file', '-e', `${baseSha}^{commit}`], cwd);
    if (!baseExists.ok) {
      return { ok: false, files: [], reason: 'pull_request base commit unavailable locally' };
    }
    const diff = git(['diff', '--no-renames', '--name-only', '-z', `${baseSha}...HEAD`], cwd);
    if (!diff.ok) {
      return { ok: false, files: [], reason: 'pull_request git diff against base SHA failed' };
    }
    return parseNullDelimitedPaths(diff.stdout);
  }

  if (eventName === 'merge_group') {
    const baseSha = (options.mgBaseSha ?? '').trim();
    if (!isValidCommitSha(baseSha)) {
      return { ok: false, files: [], reason: 'merge_group base SHA missing or invalid' };
    }
    const baseExists = git(['cat-file', '-e', `${baseSha}^{commit}`], cwd);
    if (!baseExists.ok) {
      return { ok: false, files: [], reason: 'merge_group base commit unavailable locally' };
    }
    const isAncestor = git(['merge-base', '--is-ancestor', baseSha, 'HEAD'], cwd);
    if (!isAncestor.ok) {
      return { ok: false, files: [], reason: 'merge_group base commit is not an ancestor of HEAD' };
    }
    const diff = git(['diff', '--no-renames', '--name-only', '-z', baseSha, 'HEAD'], cwd);
    if (!diff.ok) {
      return { ok: false, files: [], reason: 'merge_group git diff against base SHA failed' };
    }
    return parseNullDelimitedPaths(diff.stdout);
  }

  return { ok: false, files: [], reason: `unsupported diff event "${eventName}"` };
}

/**
 * Evaluates the full CI classification policy for a GitHub Actions event.
 * Non-PR/non-merge_group events (`push`, `workflow_dispatch`) always run full checks.
 * Missing/ambiguous diffs on `pull_request` or `merge_group` fail closed.
 * @param {{
 *   eventName: string,
 *   cwd?: string,
 *   prBaseSha?: string,
 *   mgBaseSha?: string,
 *   files?: readonly string[],
 *   gitRunner?: (args: string[], cwd: string) => { ok: boolean, stdout: string, error?: string },
 * }} options
 * @returns {ClassificationResult}
 */
export function evaluateCiChanges(options) {
  const eventName = (options.eventName ?? '').trim();
  if (eventName === 'push' || eventName === 'workflow_dispatch') {
    return {
      docs_only: false,
      code_or_scripts: true,
      hostile_env_relevant: true,
      hostile_long_path_relevant: true,
      workflows: false,
      fail_closed: false,
      reason: `event ${eventName} always runs full CI matrix`,
      file_count: 0,
      unrecognized: [],
    };
  }

  if (eventName !== 'pull_request' && eventName !== 'merge_group') {
    return buildFailClosedResult(`unrecognized event "${eventName || 'empty'}"; failing closed`);
  }

  if (Array.isArray(options.files)) {
    return classifyChangedFiles(options.files);
  }

  const resolved = resolveChangedFilesFromGit({
    eventName,
    cwd: options.cwd,
    prBaseSha: options.prBaseSha,
    mgBaseSha: options.mgBaseSha,
    gitRunner: options.gitRunner,
  });

  if (!resolved.ok) {
    return buildFailClosedResult(resolved.reason ?? `${eventName} diff unavailable; failing closed`);
  }

  return classifyChangedFiles(resolved.files);
}

/**
 * Sanitizes a single-line output value so it cannot inject extra GITHUB_OUTPUT keys.
 * @param {string} value
 * @returns {string}
 */
function sanitizeOutputValue(value) {
  return String(value).replace(/[\r\n\x00]+/g, ' ').trim();
}

/**
 * Formats classification outputs for `$GITHUB_OUTPUT`.
 * @param {ClassificationResult} result
 * @returns {string}
 */
export function formatGithubOutputs(result) {
  const lines = [
    `docs_only=${result.docs_only ? 'true' : 'false'}`,
    `code_or_scripts=${result.code_or_scripts ? 'true' : 'false'}`,
    `hostile_env_relevant=${result.hostile_env_relevant ? 'true' : 'false'}`,
    `hostile_long_path_relevant=${result.hostile_long_path_relevant ? 'true' : 'false'}`,
    `workflows=${result.workflows ? 'true' : 'false'}`,
    `fail_closed=${result.fail_closed ? 'true' : 'false'}`,
    `reason=${sanitizeOutputValue(result.reason)}`,
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * CLI entrypoint.
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function main(argv = process.argv.slice(2), env = process.env) {
  let json = false;
  let cwd = REPO_ROOT;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--cwd' && argv[i + 1]) {
      cwd = path.resolve(argv[++i]);
    } else if (arg === '-h' || arg === '--help') {
      process.stdout.write('Usage: node scripts/ci-changes.mjs [--json] [--cwd <dir>]\n');
      return 0;
    } else {
      process.stderr.write(`Unknown argument: ${arg}\n`);
      return 2;
    }
  }

  const result = evaluateCiChanges({
    eventName: env.EVENT_NAME ?? '',
    cwd,
    prBaseSha: env.PR_BASE_SHA ?? '',
    mgBaseSha: env.MG_BASE_SHA ?? '',
  });

  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(env.GITHUB_OUTPUT, formatGithubOutputs(result), 'utf8');
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      `CI changes (${env.EVENT_NAME || 'unknown'}): ` +
      `docs_only=${result.docs_only} ` +
      `code_or_scripts=${result.code_or_scripts} ` +
      `hostile_env_relevant=${result.hostile_env_relevant} ` +
      `hostile_long_path_relevant=${result.hostile_long_path_relevant} ` +
      `workflows=${result.workflows} ` +
      `fail_closed=${result.fail_closed} ` +
      `files=${result.file_count} ` +
      `reason=${sanitizeOutputValue(result.reason)}\n`
    );
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
