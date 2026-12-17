import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';

import {
  countLines,
  expandTsconfigPattern,
  listFilesRecursive,
  matchesTsconfigPattern,
  readTypecheckConfig,
  srcTypecheckCoverage,
  typecheckedFiles,
} from '../helpers/typecheck-coverage.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { loadBundledRegistry } from '../../src/registry.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { runTui } from '../../src/tui.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// The modules issue #484 names: Tier A, `tui/state.js`, and Tier B.
const REQUIRED_FILES = [
  'src/backup.js',
  'src/self-update.js',
  'src/net.js',
  'src/scanner.js',
  'src/updater.js',
  'src/tui/state.js',
  'src/utilities.js',
  'src/desktop.js',
  'src/tui.js',
];
const REQUIRED_DIRS = ['src/remote', 'src/cli', 'src/ecosystem', 'src/tui'];

test('#484: jsconfig.typecheck.json covers more than 85% of src/ LOC', () => {
  const cov = srcTypecheckCoverage(REPO_ROOT);
  assert.ok(cov.files > 100, `expected the real src/ tree, saw ${cov.files} files`);
  assert.ok(
    cov.pct > 85,
    `typecheck covers ${cov.pct.toFixed(1)}% of src/ LOC (${cov.coveredLoc}/${cov.totalLoc}); unchecked: ${cov.uncovered.join(', ')}`
  );
});

test('#484: every module the issue names is type-checked, including whole remote/cli/ecosystem/tui trees', () => {
  const checked = typecheckedFiles(REPO_ROOT);
  for (const rel of REQUIRED_FILES) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `${rel} must exist`);
    assert.ok(checked.has(rel), `jsconfig.typecheck.json must cover ${rel}`);
  }
  for (const dir of REQUIRED_DIRS) {
    const files = listFilesRecursive(REPO_ROOT, dir).filter((rel) => rel.endsWith('.js'));
    assert.ok(files.length > 0, `${dir} must contain modules`);
    const missing = files.filter((rel) => !checked.has(rel));
    assert.deepEqual(missing, [], `jsconfig.typecheck.json must cover every module under ${dir}/`);
  }
});

test('#484: every include entry resolves to files, and scripts/ entries stay explicit', () => {
  const config = readTypecheckConfig(REPO_ROOT);
  for (const pattern of config.include) {
    assert.ok(expandTsconfigPattern(REPO_ROOT, pattern).length > 0, `include entry matches nothing: ${pattern}`);
  }
  assert.ok(config.include.includes('src/**/*.js'), 'new src/ modules are type-checked without a manual entry');
  assert.ok(config.include.includes('types/node-runtime.d.ts'));
  assert.deepEqual(
    config.include.filter((p) => p.startsWith('scripts/')),
    [
      'scripts/check-contracts.mjs',
      'scripts/ci-changes.mjs',
      'scripts/ci-failure-triage.mjs',
      'scripts/classify-worker-failure-jev.mjs',
      'scripts/discover-live-install-qa.mjs',
      'scripts/discover-live-upgrade-qa.mjs',
      'scripts/docs-generate.mjs',
      'scripts/external-tool.mjs',
      'scripts/fuzz-monkey-dedupe.mjs',
      'scripts/issue-duplicate-link.mjs',
      'scripts/run-test-tier.mjs',
      'scripts/test-timing-audit.mjs',
      'scripts/lib/ci-triage-core.mjs',
      'scripts/lib/codeql-patterns.mjs',
      'scripts/lib/contract-baselines.mjs',
      'scripts/lib/discover-downlevel-versions.mjs',
      'scripts/lib/discover-live-core.mjs',
      'scripts/lib/discover-live-issues.mjs',
      'scripts/lib/docs-parity.mjs',
      'scripts/lib/esm-imports.mjs',
      'scripts/lib/fuzz-monkey-dedupe-core.mjs',
      'scripts/lib/jev-entity-align.mjs',
      'scripts/lib/js-tokenize.mjs',
      'scripts/lib/regex-analysis.mjs',
      'scripts/lib/secret-scanning-types.mjs',
      'scripts/lib/test-budget.mjs',
      'scripts/lib/test-tiers.mjs',
      'scripts/lib/test-timing-core.mjs',
      'scripts/lib/test-timing-reporter.mjs',
      'scripts/lib/ux-gallery-jev-core.mjs',
      'scripts/lib/ux-gallery-jev-eval.mjs',
      'scripts/lib/workflow-lint.mjs',
      'scripts/lib/worker-watchdog-core.mjs',
      'scripts/pr-ac-gate-pending.mjs',
      'scripts/test-affected.mjs',
      'scripts/typecheck.mjs',
      'scripts/ux-gallery-jev.mjs',
      'scripts/worker-watchdog.mjs',
    ]
  );
  assert.deepEqual(config.exclude, ['node_modules']);
});

test('#484 helper: expandTsconfigPattern handles literals, deep globs, directories, and Windows separators', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-484-glob-'));
  t.after(() => rmTemp(root));
  for (const rel of ['src/a.js', 'src/b.mjs', 'src/sub/c.js', 'src/sub/deeper/d.js', 'src/sub/e.json', 'other/f.js']) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), 'x\n');
  }

  assert.deepEqual(expandTsconfigPattern(root, 'src/**/*.js'), ['src/a.js', 'src/sub/c.js', 'src/sub/deeper/d.js']);
  assert.deepEqual(expandTsconfigPattern(root, './src/**/*.mjs'), ['src/b.mjs']);
  assert.deepEqual(expandTsconfigPattern(root, 'src\\sub\\**\\*.js'), ['src/sub/c.js', 'src/sub/deeper/d.js']);
  assert.deepEqual(expandTsconfigPattern(root, 'src/a.js'), ['src/a.js']);
  assert.deepEqual(expandTsconfigPattern(root, 'src/missing.js'), []);
  assert.deepEqual(expandTsconfigPattern(root, 'missing/**/*.js'), []);
  assert.deepEqual(expandTsconfigPattern(root, 'src/sub'), ['src/sub/c.js', 'src/sub/deeper/d.js', 'src/sub/e.json']);
  assert.throws(() => expandTsconfigPattern(root, 'src/*.js'), /Unsupported tsconfig pattern/);
  assert.throws(() => expandTsconfigPattern(root, 'src/?.js'), /Unsupported tsconfig pattern/);

  const checked = typecheckedFiles(root, { include: ['src/**/*.js', 'other/f.js'], exclude: ['src/sub/deeper'] });
  assert.deepEqual([...checked].sort(), ['other/f.js', 'src/a.js', 'src/sub/c.js']);
  const globExcluded = typecheckedFiles(root, { include: ['src/**/*.js'], exclude: ['src/sub/**/*.js'] });
  assert.deepEqual([...globExcluded].sort(), ['src/a.js']);

  // Excludes are matched by path: an unreadable excluded tree is never walked.
  const walled = path.join(root, 'node_modules');
  fs.mkdirSync(path.join(walled, 'pkg'), { recursive: true });
  const realReaddir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...rest) => {
    if (String(dir).startsWith(walled)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return realReaddir(dir, ...rest);
  });
  const skipped = typecheckedFiles(root, { include: ['src/a.js'], exclude: ['node_modules'] });
  assert.deepEqual([...skipped], ['src/a.js']);
  t.mock.restoreAll();
});

test('#484 helper: matchesTsconfigPattern matches by path without touching the filesystem', () => {
  assert.equal(matchesTsconfigPattern('src/a.js', 'src/**/*.js'), true);
  assert.equal(matchesTsconfigPattern('src/x/y/z.js', 'src/**/*.js'), true);
  assert.equal(matchesTsconfigPattern('src/a.mjs', 'src/**/*.js'), false);
  assert.equal(matchesTsconfigPattern('srcx/a.js', 'src/**/*.js'), false);
  assert.equal(matchesTsconfigPattern('node_modules/p/i.js', 'node_modules'), true);
  assert.equal(matchesTsconfigPattern('node_modules/p/i.js', './node_modules/'), true);
  assert.equal(matchesTsconfigPattern('node_modulesx/i.js', 'node_modules'), false);
  assert.equal(matchesTsconfigPattern('src/sub/c.js', 'src\\sub'), true);
  assert.equal(matchesTsconfigPattern('src/a.js', 'src/a.js'), true);
  assert.throws(() => matchesTsconfigPattern('src/a.js', 'src/*.js'), /Unsupported tsconfig pattern/);
});

test('#484 helper: srcTypecheckCoverage weights by lines and lists unchecked modules', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-484-cov-'));
  t.after(() => rmTemp(root));
  fs.mkdirSync(path.join(root, 'src', 'tui'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'big.js'), 'a\nb\nc\nd\ne\nf\ng\nh\ni\n');
  fs.writeFileSync(path.join(root, 'src', 'tui', 'small.js'), 'a\r\nb\r\nc');
  fs.writeFileSync(path.join(root, 'src', 'notes.md'), 'ignored\n');

  const partial = srcTypecheckCoverage(root, { include: ['src/big.js'] });
  assert.equal(partial.files, 2);
  assert.equal(partial.totalLoc, 12);
  assert.equal(partial.coveredLoc, 9);
  assert.equal(partial.pct, 75);
  assert.deepEqual(partial.uncovered, ['src/tui/small.js']);

  const full = srcTypecheckCoverage(root, { include: ['src/**/*.js'] });
  assert.equal(full.pct, 100);
  assert.deepEqual(full.uncovered, []);

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-484-empty-'));
  t.after(() => rmTemp(empty));
  assert.deepEqual(srcTypecheckCoverage(empty, { include: ['src/**/*.js'] }), {
    files: 0,
    totalLoc: 0,
    coveredLoc: 0,
    pct: 0,
    uncovered: [],
  });
});

test('#484 helper: countLines handles empty text, trailing newlines, and CRLF', () => {
  assert.equal(countLines(''), 0);
  assert.equal(countLines('a'), 1);
  assert.equal(countLines('a\n'), 1);
  assert.equal(countLines('a\nb'), 2);
  assert.equal(countLines('a\r\nb\r\n'), 2);
  assert.equal(countLines('a\n\n'), 2);
});

test('#484: initial TUI state declares helpScroll, so help-modal scroll state is typed', () => {
  const state = createInitialTuiState({});
  assert.equal(state.helpScroll, 0);
  assert.equal(state.showHelp, false);
});

test('#484: the TUI bug-report modal resolves gh from the fetched remote registry', async () => {
  const bundled = loadBundledRegistry();
  const remoteName = 'GitHub CLI (remote registry #484)';
  const remoteRegistry = {
    ...bundled,
    utilities: bundled.utilities.map((u) => (u.id === 'util-gh' ? { ...u, name: remoteName } : u)),
  };
  assert.ok(remoteRegistry.utilities.some((u) => u.name === remoteName), 'bundled registry must list util-gh');

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  Object.defineProperty(stdin, 'isTTY', { value: true });
  Object.defineProperty(stdout, 'isTTY', { value: true });
  stdout.columns = 100;
  stdout.rows = 28;
  stdin.setRawMode = () => {};

  const ctl = await runTui({
    stdin,
    stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    skipInitialRefresh: true,
    escapeCodeTimeout: 20,
    initialState: { welcomeModal: null, loading: false, harnesses: [], latestRemoteRegistry: remoteRegistry },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, lastSeenVersion: '9.9.9', bugReportEnabled: true }),
      saveConfigSafe: () => ({ ok: true, config: DEFAULT_CONFIG }),
      scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
      scanHostHarnessesFast: () => ({ harnesses: [], artifacts: [] }),
      scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
      scanEcosystemAsync: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }),
      scanInstalledUtilitiesAsync: async () => [],
      checkLatestVersions: async () => {},
      checkSelfUpdate: async () => ({ updateAvailable: false, currentVersion: '2.9.1' }),
      refreshRemoteRegistry: async () => ({ ok: false, registry: bundled }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      platform: 'win32',
      checkGhCliAvailability: async () => ({ available: false, authenticated: false, ghCmd: null, reason: 'gh CLI not found on PATH' }),
    },
  });

  try {
    stdin.write('!');
    const start = Date.now();
    while (!ctl.state.bugReportModal && Date.now() - start < 8000) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(ctl.state.bugReportModal, 'bug report modal opened');
    assert.equal(ctl.state.bugReportModal.ghCatalogEntry?.name, remoteName);
  } finally {
    ctl.exit(0);
    stdin.end();
  }
});
