// Zero-dependency test-suite tier discovery and classification (#1137).
// Classifies 100% of test/**/*.test.{js,mjs} files into disjoint tiers:
//   - unit:        fast in-process src/ and bin/ unit tests
//   - integration: subprocess-spawning CLI / TUI / worker / live-probe tests
//   - scripts:     scripts/ and .github/workflows/ tooling, docs, and release tests
// Also provides the `runtime` composite tier (`unit` + `integration`) used by hostile-env.
import fs from 'node:fs';
import path from 'node:path';
import { readRegularFileNoFollowSafe } from '../../src/fs-safe.js';
import { tokenizeJs } from './js-tokenize.mjs';

export const TEST_TIERS = Object.freeze(['unit', 'integration', 'scripts']);
export const HOSTILE_ENV_TIERS = Object.freeze(['unit', 'integration']);
export const VALID_TIER_TARGETS = Object.freeze(['unit', 'integration', 'scripts', 'runtime', 'all']);

// Shared coverage-env helper imported by subprocess tests; does not make a test a scripts-tooling test.
export const TEST_UTILITY_SCRIPTS = Object.freeze(new Set([
  'scripts/lib/v8-coverage-env.mjs',
]));

// Scripts that test or drive runtime/hostile/launcher/lifecycle/distribution/installer execution and stay in hostile-env runs.
export const RUNTIME_SCRIPTS = Object.freeze(new Set([
  'scripts/hostile-env-run.mjs',
  'scripts/lib/hostile-env.mjs',
  'scripts/cli-matrix.mjs',
  'scripts/prepublish-e2e.mjs',
  'scripts/build-windows-launcher.mjs',
  'scripts/build-windows-zip.mjs',
  'scripts/e2e-lifecycle-smoke.mjs',
  'scripts/fuzz-monkey-lifecycle-qa.mjs',
  'scripts/lib/fuzz-monkey-sandbox.mjs',
  'scripts/upstream-harness-acceptance.mjs',
  'scripts/lib/upstream-acceptance-core.mjs',
  'scripts/verify-distribution.mjs',
  'scripts/generate-homebrew-formula.mjs',
  'scripts/fetch-published-tarball.mjs',
  'scripts/update-winget-manifests.mjs',
]));

// Runtime modules that spawn subprocesses, PTYs, workers, or live probes internally.
export const INTEGRATION_IMPORT_MODULES = Object.freeze(new Set([
  'src/tui.js',
  'src/remote/client.js',
  'src/remote/soak-session.js',
  'src/remote/headless.js',
  'src/doctor-worker.js',
  'src/doctor/lsp-live-probe.js',
  'src/doctor/harness-verify.js',
  'src/doctor/mcp-live-probe.js',
  'src/live-probes.js',
  'src/subprocess.js',
  'scripts/smoke-remote.mjs',
  'scripts/cli-matrix.mjs',
]));

// Tooling scripts whose tests belong in `scripts` even when they also import runtime catalog/theme helpers.
export const TOOLING_PRIMARY_SCRIPTS = Object.freeze(new Set([
  'scripts/ux-gallery.mjs',
  'scripts/lib/sample-state.mjs',
]));

const SKIP_DIRS = new Set(['node_modules', '.git', 'fixtures', '__snapshots__']);
const TEST_FILE_RE = /\.test\.m?js$/;
const MAX_TEST_SOURCE_BYTES = 8 * 1024 * 1024;
const INSTALLER_REF_RE =
  /path\.(?:join|resolve)\([^)]*(?:REPO_ROOT|ROOT|__dirname)[^)]*['"]scripts['"]\s*,\s*['"](?:install\.sh|install\.ps1)['"]\)/;
const HM_BIN_PATH_RE =
  /path\.(?:join|resolve)\([^)]*(?:REPO_ROOT|ROOT|__dirname|rootDir)[^)]*['"]bin['"]\s*,\s*['"]hm\.js['"]\)/;
const HM_BIN_SLASH_RE =
  /path\.(?:join|resolve)\([^)]*(?:REPO_ROOT|ROOT|__dirname|rootDir)[^)]*['"]bin\/hm\.js['"]\)/;
const HM_BIN_URL_RE = /new URL\(['"](?:\.\.\/)+bin\/hm\.js['"]/;
const INTEGRATION_NAME_RE = /(?:^|\/)(?:integration|smoke|e2e)(?:[.-]|$)/i;

/**
 * Normalize a relative path to POSIX forward slashes without leading `./`.
 *
 * @param {string} relPath
 * @returns {string}
 */
export function normalizeRepoRelPath(relPath) {
  let out = String(relPath || '').replace(/\\/g, '/');
  while (out.startsWith('./')) {
    out = out.slice(2);
  }
  return out;
}

/**
 * Recursively discover all `*.test.js` / `*.test.mjs` files under `test/` (including nested domain subdirs).
 * Ignores symlinks and non-test fixture/snapshot directories.
 *
 * @param {string} rootDir
 * @returns {string[]}
 */
export function discoverTestFiles(rootDir) {
  const testRoot = path.join(rootDir, 'test');
  /** @type {string[]} */
  const out = [];

  /** @param {string} dir */
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      // Dirent flags are lstat-based: symlinks are skipped automatically.
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
        out.push(normalizeRepoRelPath(path.relative(rootDir, full)));
      }
    }
  }

  walk(testRoot);
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

/**
 * Extract resolved repo-relative and built-in import specifiers from JS test source.
 *
 * @param {string} source
 * @param {string} relPath
 * @returns {string[]}
 */
export function extractRelativeImports(source, relPath) {
  const tokens = tokenizeJs(source);
  const specs = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'ident') continue;
    const prev = tokens[i - 1];
    if (prev?.type === 'punct' && prev.value === '.') continue;
    if (t.value === 'from' && tokens[i + 1]?.type === 'string') {
      specs.push(tokens[i + 1].value);
    } else if (
      t.value === 'import' &&
      tokens[i + 1]?.type === 'punct' &&
      tokens[i + 1].value === '(' &&
      tokens[i + 2]?.type === 'string'
    ) {
      specs.push(tokens[i + 2].value);
    } else if (t.value === 'import' && tokens[i + 1]?.type === 'string') {
      specs.push(tokens[i + 1].value);
    }
  }

  const baseDir = path.posix.dirname(normalizeRepoRelPath(relPath));
  /** @type {Set<string>} */
  const resolved = new Set();
  for (const spec of specs) {
    if (spec.startsWith('.')) {
      resolved.add(path.posix.normalize(path.posix.join(baseDir, spec)));
    } else {
      resolved.add(spec);
    }
  }
  return [...resolved];
}

/**
 * Classify a single test file deterministically into `unit`, `integration`, or `scripts`.
 *
 * @param {string} relPath
 * @param {string} source
 * @returns {{ file: string, tier: 'unit' | 'integration' | 'scripts', reason: string }}
 */
export function classifyTestSource(relPath, source) {
  const file = normalizeRepoRelPath(relPath);
  const imports = extractRelativeImports(source, file);
  const runtimeImports = imports.filter((s) => s.startsWith('src/') || s.startsWith('bin/'));
  const scriptImports = imports.filter((s) => s.startsWith('scripts/') && !TEST_UTILITY_SCRIPTS.has(s));
  const runtimeScriptImports = scriptImports.filter((s) => RUNTIME_SCRIPTS.has(s));
  const toolingScriptImports = scriptImports.filter((s) => !RUNTIME_SCRIPTS.has(s));

  const invokesInstallerScript = INSTALLER_REF_RE.test(source);
  const invokesRepoHmBin =
    HM_BIN_PATH_RE.test(source) || HM_BIN_SLASH_RE.test(source) || HM_BIN_URL_RE.test(source);
  const hasChildProcess =
    imports.includes('node:child_process') ||
    imports.includes('child_process') ||
    imports.includes('node:worker_threads') ||
    imports.includes('worker_threads');
  const hasIntegrationModule = imports.some((s) => INTEGRATION_IMPORT_MODULES.has(s));
  const hasToolingPrimaryScript = toolingScriptImports.some((s) => TOOLING_PRIMARY_SCRIPTS.has(s));
  const isHostileRuntime = runtimeScriptImports.length > 0 || invokesInstallerScript;

  if (!isHostileRuntime) {
    if (runtimeImports.length === 0 && !invokesRepoHmBin) {
      return { file, tier: 'scripts', reason: 'no src/bin runtime imports' };
    }
    if (
      !hasChildProcess &&
      !invokesRepoHmBin &&
      !hasIntegrationModule &&
      (hasToolingPrimaryScript ||
        (toolingScriptImports.length > 0 && toolingScriptImports.length > runtimeImports.length))
    ) {
      return { file, tier: 'scripts', reason: 'primarily tests tooling scripts' };
    }
  }

  if (
    hasChildProcess ||
    invokesRepoHmBin ||
    hasIntegrationModule ||
    INTEGRATION_NAME_RE.test(path.posix.basename(file))
  ) {
    return {
      file,
      tier: 'integration',
      reason: isHostileRuntime
        ? 'hostile/installer runtime script test'
        : hasChildProcess || invokesRepoHmBin
          ? 'spawns subprocess/worker or bin/hm.js'
          : 'exercises integration/TUI/remote/worker module',
    };
  }

  return { file, tier: 'unit', reason: 'in-process src/bin unit test' };
}

/**
 * Discover and classify 100% of test files under `rootDir/test`.
 *
 * @param {string} rootDir
 * @returns {{
 *   files: string[],
 *   byTier: { unit: string[], integration: string[], scripts: string[] },
 *   fileToTier: Map<string, 'unit' | 'integration' | 'scripts'>,
 *   reasons: Map<string, string>,
 *   orphans: string[],
 * }}
 */
export function classifyTestSuite(rootDir) {
  const files = discoverTestFiles(rootDir);
  /** @type {{ unit: string[], integration: string[], scripts: string[] }} */
  const byTier = { unit: [], integration: [], scripts: [] };
  /** @type {Map<string, 'unit' | 'integration' | 'scripts'>} */
  const fileToTier = new Map();
  /** @type {Map<string, string>} */
  const reasons = new Map();

  for (const rel of files) {
    const abs = path.join(rootDir, rel);
    const readRes = readRegularFileNoFollowSafe(abs, {
      maxBytes: MAX_TEST_SOURCE_BYTES,
      skipTruncated: false,
    });
    if (readRes.status !== 'ok') {
      throw new Error(`test-tiers: cannot read ${rel} (${readRes.status})`);
    }
    const { tier, reason } = classifyTestSource(rel, readRes.raw);
    byTier[tier].push(rel);
    fileToTier.set(rel, tier);
    reasons.set(rel, reason);
  }

  const orphans = files.filter((f) => !fileToTier.has(f));
  return { files, byTier, fileToTier, reasons, orphans };
}

/**
 * Resolve the sorted list of test files for a tier target (`unit`, `integration`, `scripts`, `runtime`, `all`).
 *
 * @param {string} rootDir
 * @param {'unit' | 'integration' | 'scripts' | 'runtime' | 'all'} target
 * @returns {{
 *   target: string,
 *   files: string[],
 *   skipped: string[],
 *   classification: ReturnType<typeof classifyTestSuite>,
 * }}
 */
export function getTierFiles(rootDir, target) {
  if (!VALID_TIER_TARGETS.includes(target)) {
    throw new Error(`Unknown test tier "${target}". Expected one of: ${VALID_TIER_TARGETS.join(', ')}`);
  }
  const classification = classifyTestSuite(rootDir);
  if (target === 'all') {
    return { target, files: [...classification.files], skipped: [], classification };
  }
  if (target === 'runtime') {
    const runtimeSet = new Set([...classification.byTier.unit, ...classification.byTier.integration]);
    const files = classification.files.filter((f) => runtimeSet.has(f));
    const skipped = [...classification.byTier.scripts];
    return { target, files, skipped, classification };
  }
  const files = [...classification.byTier[target]];
  const skipped = classification.files.filter((f) => classification.fileToTier.get(f) !== target);
  return { target, files, skipped, classification };
}

/**
 * Split file arguments into command-line batches bounded by `maxChars` (protects Windows CreateProcessW 32 KiB limit).
 *
 * @param {readonly string[]} files
 * @param {number} [maxChars]
 * @returns {string[][]}
 */
export function batchFileArgs(files, maxChars = 24_000) {
  if (!Array.isArray(files) || files.length === 0) return [];
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : 24_000;
  /** @type {string[][]} */
  const batches = [];
  /** @type {string[]} */
  let current = [];
  let currentChars = 0;

  for (const file of files) {
    const argCost = String(file).length + 1;
    if (current.length > 0 && currentChars + argCost > limit) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(file);
    currentChars += argCost;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
