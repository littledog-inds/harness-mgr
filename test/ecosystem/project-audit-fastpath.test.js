import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import {
  buildGitCheckArgs,
  buildSafeDirectoryArgs,
  checkGitignoreLeaksAsync,
  checkGitignoreLeaksSync,
  formatProjectAuditGithub,
  formatProjectAuditJson,
  formatProjectAuditText,
  isIgnoredByGitignoreRules,
  parseGitignoreRules,
  runProjectDoctorAudit,
} from '../../src/project-audit.js';
import { stripAnsi, visibleLength } from '../../src/ansi.js';
import { wrapIndentedText } from '../../src/cli/layout.js';
import { generatePwshCompletion, generateBashCompletion, generateZshCompletion } from '../../src/cli/completion.js';
import { buildDoctorMasterPanel } from '../../src/tui/doctor.js';
import { redactDoctorText } from '../../src/doctor-tier3.js';
import { assertSafeProjectPath, syncRules } from '../../src/sync/index.js';
import { createInstallActions } from '../../src/tui/actions/install.js';
import { createPreviewActions } from '../../src/tui/actions/preview.js';
import { describeUpdateUnavailable, handleInstalledTabKeypress } from '../../src/tui/keypress/installed-tab.js';
import { renderDiffModal } from '../../src/tui/modals.js';

describe('v291-cli-project-fastpath-355', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const THEMES_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'themes.js')).href;
const ANSI_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'ansi.js')).href;

function makeSandbox(prefix = 'hm-355-') {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = fs.realpathSync.native(rawRoot);
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'hm-config');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(path.join(configDir, 'themes'), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  // Place a valid custom theme in HM_CONFIG_DIR/themes
  fs.writeFileSync(
    path.join(configDir, 'themes', 'fastpath-canary.json'),
    JSON.stringify({
      id: 'fastpath-canary',
      name: 'Fastpath Canary',
      mode: 'dark',
      palette: { accent: '#38bdf8' },
    }),
    'utf8'
  );
  // Minimal clean repo fixture
  fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Clean Repo\nFollow tests.\n', 'utf8');

  // Create an ESM --import preload spy that logs any fs call touching homeDir or configDir
  const spyPath = path.join(root, 'fs-spy.mjs');
  const spyLogPath = path.join(root, 'fs-spy.jsonl');
  const spySrc = `
import fs from 'node:fs';
import path from 'node:path';

const logPath = process.env.HM_TEST_SPY_LOG;
const watchedRaw = (process.env.HM_TEST_WATCH_ROOTS || '').split(path.delimiter).filter(Boolean);
const watched = watchedRaw.map((p) => {
  const norm = path.resolve(p);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
});

function toPathString(arg) {
  if (typeof arg === 'string') return arg;
  if (arg instanceof URL) return arg.protocol === 'file:' ? decodeURIComponent(arg.pathname) : '';
  if (Buffer.isBuffer(arg)) return arg.toString('utf8');
  return '';
}

function isWatchedPath(p) {
  if (!p) return false;
  const resolved = path.resolve(p);
  const cmp = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return watched.some((root) => cmp === root || cmp.startsWith(root + path.sep));
}

const hits = [];
const realAppendFileSync = fs.appendFileSync.bind(fs);

function wrapSync(obj, name) {
  const orig = obj[name];
  if (typeof orig !== 'function') return;
  obj[name] = function wrappedFs(...args) {
    const p = toPathString(args[0]);
    if (isWatchedPath(p)) {
      hits.push({ op: name, path: path.resolve(p) });
    }
    return orig.apply(this, args);
  };
}

for (const fn of [
  'readdirSync',
  'readFileSync',
  'openSync',
  'statSync',
  'lstatSync',
  'existsSync',
  'accessSync',
  'realpathSync',
  'readdir',
  'readFile',
  'open',
  'stat',
  'lstat',
  'access',
  'realpath',
]) {
  wrapSync(fs, fn);
}
for (const fn of ['readdir', 'readFile', 'open', 'stat', 'lstat', 'access', 'realpath']) {
  wrapSync(fs.promises, fn);
}

process.on('exit', () => {
  if (logPath && hits.length > 0) {
    realAppendFileSync(logPath, hits.map((h) => JSON.stringify(h)).join('\\n') + '\\n', 'utf8');
  }
});
`;
  fs.writeFileSync(spyPath, spySrc, 'utf8');

  return { root, homeDir, configDir, repoDir, spyPath, spyLogPath };
}

function buildIsolatedEnv(sb, extra = {}) {
  const env = {
    ...process.env,
    HOME: sb.homeDir,
    USERPROFILE: sb.homeDir,
    APPDATA: path.join(sb.homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(sb.homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(sb.homeDir, '.config'),
    XDG_DATA_HOME: path.join(sb.homeDir, '.local', 'share'),
    XDG_CACHE_HOME: path.join(sb.homeDir, '.cache'),
    HM_CONFIG_DIR: sb.configDir,
    NO_COLOR: '1',
    TERM: 'xterm-256color',
  };
  delete env.FORCE_COLOR;
  delete env.HM_THEME;
  delete env.HM_ICONS;
  delete env.HM_DEBUG;
  return { ...env, ...extra };
}

function readSpyHits(spyLogPath) {
  if (!fs.existsSync(spyLogPath)) return [];
  return fs
    .readFileSync(spyLogPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function assertZeroConfigAndHomeReads(hits, sb, label) {
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const cfgRoot = norm(sb.configDir);
  const homeRoot = norm(sb.homeDir);

  const configHits = hits.filter((h) => {
    const p = norm(h.path);
    return p === cfgRoot || p.startsWith(cfgRoot + path.sep);
  });
  assert.deepEqual(
    configHits,
    [],
    `Expected ZERO HM_CONFIG_DIR filesystem calls for ${label}, got: ${JSON.stringify(configHits)}`
  );

  // Reject any file/directory read, stat, open, readdir, or child-path access under HOME.
  // (Only realpathSync on HOME itself by resolveLocalPathSafe's protected-auth boundary check is allowed.)
  const homeReads = hits.filter((h) => {
    const p = norm(h.path);
    if (p !== homeRoot && !p.startsWith(homeRoot + path.sep)) return false;
    return !(p === homeRoot && h.op === 'realpathSync');
  });
  assert.deepEqual(
    homeReads,
    [],
    `Expected ZERO HOME reads or child-path probes for ${label}, got: ${JSON.stringify(homeReads)}`
  );
}

function runWithSpy(nodeArgs, sb, extraEnv = {}) {
  fs.rmSync(sb.spyLogPath, { force: true });
  const env = buildIsolatedEnv(sb, {
    HM_TEST_SPY_LOG: sb.spyLogPath,
    HM_TEST_WATCH_ROOTS: [sb.configDir, sb.homeDir].join(path.delimiter),
    ...extraEnv,
  });
  const res = spawnSync(process.execPath, ['--import', pathToFileURL(sb.spyPath).href, ...nodeArgs], {
    cwd: sb.repoDir,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
  });
  return { ...res, hits: readSpyHits(sb.spyLogPath) };
}

test('#355: importing src/themes.js and src/ansi.js never reads HM_CONFIG_DIR at module load; explicit reloadCustomThemes() loads custom themes', (t) => {
  const sb = makeSandbox('hm-355-module-');
  t.after(() => rmTemp(sb.root));

  const script = `
    const themesMod = await import(${JSON.stringify(THEMES_URL)});
    const ansiMod = await import(${JSON.stringify(ANSI_URL)});
    const beforeIds = ansiMod.listThemes().map((x) => x.id);
    const hasCustomBefore = beforeIds.includes('fastpath-canary');
    const builtInCount = themesMod.BUILTIN_THEMES.length;
    console.log(JSON.stringify({ phase: 'before', count: beforeIds.length, builtInCount, hasCustomBefore }));
  `;
  const resBefore = runWithSpy(['--input-type=module', '-e', script], sb);
  assert.equal(resBefore.status, 0, resBefore.stderr);
  assert.deepEqual(resBefore.hits, [], `Importing src/themes.js & src/ansi.js must perform ZERO config/home reads, got: ${JSON.stringify(resBefore.hits)}`);
  const parsedBefore = JSON.parse(resBefore.stdout.trim());
  assert.equal(parsedBefore.hasCustomBefore, false, 'Custom themes must NOT be loaded at module import time');
  assert.equal(parsedBefore.count, parsedBefore.builtInCount);

  const reloadScript = `
    const themesMod = await import(${JSON.stringify(THEMES_URL)});
    const ansiMod = await import(${JSON.stringify(ANSI_URL)});
    themesMod.reloadCustomThemes();
    const afterIds = ansiMod.listThemes().map((x) => x.id);
    const active = ansiMod.setTheme('fastpath-canary');
    console.log(JSON.stringify({ hasCustomAfter: afterIds.includes('fastpath-canary'), activeId: active.id }));
  `;
  const resAfter = runWithSpy(['--input-type=module', '-e', reloadScript], sb);
  assert.equal(resAfter.status, 0, resAfter.stderr);
  const parsedAfter = JSON.parse(resAfter.stdout.trim());
  assert.equal(parsedAfter.hasCustomAfter, true, 'Explicit reloadCustomThemes() must expose custom themes via src/ansi.js');
  assert.equal(parsedAfter.activeId, 'fastpath-canary');
  assert.ok(resAfter.hits.length > 0, 'FS spy sanity check: explicit reloadCustomThemes() should record config-dir reads');
});

test('#355: hm doctor --project performs ZERO reads of HM_CONFIG_DIR or HOME while hm config theme list still loads custom themes', (t) => {
  const sb = makeSandbox('hm-355-zero-reads-');
  t.after(() => rmTemp(sb.root));

  const cases = [
    ['doctor', '--project', '--cwd', sb.repoDir],
    ['doctor', '--project', '--ci', '--cwd', sb.repoDir],
    ['doctor', '--project', '--ci', '--theme', 'nord', '--cwd', sb.repoDir],
    ['doctor', '--project', '--ci', '--nerd', '--cwd', sb.repoDir],
    ['doctor', '--project', '--ci', '--unicode', '--cwd', sb.repoDir],
    ['doctor', '--project', '--ci', '--ascii', '--cwd', sb.repoDir],
    ['doctor', '--project', '--ci', '--theme', 'nonexistent-theme-355', '--cwd', sb.repoDir],
    ['doctor', '--project', '--ci', '--theme', 'fastpath-canary', '--cwd', sb.repoDir],
  ];

  for (const args of cases) {
    const res = runWithSpy([BIN_PATH, ...args], sb);
    assertZeroConfigAndHomeReads(res.hits, sb, `hm ${args.join(' ')}`);
  }

  // Sanity-check: normal `hm config theme list` DOES load custom themes from HM_CONFIG_DIR/themes
  const cfgRes = runWithSpy([BIN_PATH, 'config', 'theme', 'list', '--json'], sb);
  assert.equal(cfgRes.status, 0, cfgRes.stderr);
  const cfgJson = JSON.parse(cfgRes.stdout);
  assert.ok(
    cfgJson.themes.some((th) => th.id === 'fastpath-canary' && th.custom === true),
    'Normal `hm config theme list` must still load custom themes'
  );
  assert.ok(cfgRes.hits.length > 0, 'FS spy must detect real HM_CONFIG_DIR reads on non-fast-path commands');
});

test('#355: hm doctor --project validates --theme against built-in themes (exit 2 on unknown/unloaded, exit 0 on built-in)', (t) => {
  const sb = makeSandbox('hm-355-theme-');
  t.after(() => rmTemp(sb.root));

  // Unknown theme -> exit 2 (INVALID_OPTION)
  const badRes = runWithSpy([BIN_PATH, 'doctor', '--project', '--ci', '--theme', 'does-not-exist', '--cwd', sb.repoDir], sb);
  assert.equal(badRes.status, 2, `Expected exit 2 for unknown --theme, got ${badRes.status}:\n${badRes.stdout}\n${badRes.stderr}`);
  assert.match(badRes.stderr, /Unknown theme "does-not-exist" for `--theme`/i);
  assertZeroConfigAndHomeReads(badRes.hits, sb, 'unknown --theme');

  // Unknown theme with --json -> exit 2 with structured JSON error
  const badJsonRes = runWithSpy([BIN_PATH, 'doctor', '--project', '--ci', '--json', '--theme', 'bad-theme', '--cwd', sb.repoDir], sb);
  assert.equal(badJsonRes.status, 2);
  const errPayload = JSON.parse(badJsonRes.stdout);
  assert.equal(errPayload.ok, false);
  assert.equal(errPayload.code, 'INVALID_OPTION');
  assertZeroConfigAndHomeReads(badJsonRes.hits, sb, 'unknown --theme --json');

  // Custom theme file exists in HM_CONFIG_DIR/themes, but fast path validates strictly against built-in themes
  const customOnFastPath = runWithSpy([BIN_PATH, 'doctor', '--project', '--ci', '--theme', 'fastpath-canary', '--cwd', sb.repoDir], sb);
  assert.equal(customOnFastPath.status, 2, 'Custom theme must not be read or accepted on --project fast path');
  assertZeroConfigAndHomeReads(customOnFastPath.hits, sb, 'custom --theme on fast path');

  // Built-in theme (case-insensitive) -> exit 0 and applied
  const okRes = runWithSpy([BIN_PATH, 'doctor', '--project', '--ci', '--theme', 'NORD', '--debug', '--cwd', sb.repoDir], sb);
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.match(okRes.stderr, /"theme":"nord"/);
  assertZeroConfigAndHomeReads(okRes.hits, sb, 'built-in --theme NORD');
});

test('#355: hm doctor --project honors --nerd, --unicode, --no-nerd, --ascii, HM_ICONS, and rejects conflicting icon flags', (t) => {
  const sb = makeSandbox('hm-355-icons-');
  t.after(() => rmTemp(sb.root));

  // Default under --ci (no explicit icon flag) -> ascii divider (`-`)
  const ciDefault = runWithSpy([BIN_PATH, 'doctor', '--project', '--ci', '--debug', '--cwd', sb.repoDir], sb);
  assert.equal(ciDefault.status, 0, ciDefault.stderr);
  assert.match(ciDefault.stderr, /"icons":"ascii"/);
  assert.ok(ciDefault.stdout.includes('----------'), 'Default --ci project audit should emit ASCII divider');
  assert.equal(ciDefault.stdout.includes('──────────'), false, 'Default --ci project audit must not emit Unicode divider');
  assertZeroConfigAndHomeReads(ciDefault.hits, sb, '--ci default');

  // Explicit --unicode overrides --ci / non-TTY ASCII fallback
  const unicodeRes = runWithSpy([BIN_PATH, 'doctor', '--project', '--ci', '--unicode', '--debug', '--cwd', sb.repoDir], sb);
  assert.equal(unicodeRes.status, 0, unicodeRes.stderr);
  assert.match(unicodeRes.stderr, /"icons":"unicode"/);
  assert.ok(unicodeRes.stdout.includes('──────────'), '--unicode must emit Unicode box divider');
  assertZeroConfigAndHomeReads(unicodeRes.hits, sb, '--unicode');

  // Explicit --no-nerd resolves to unicode
  const noNerdRes = runWithSpy([BIN_PATH, 'doctor', '--project', '--ci', '--no-nerd', '--debug', '--cwd', sb.repoDir], sb);
  assert.equal(noNerdRes.status, 0, noNerdRes.stderr);
  assert.match(noNerdRes.stderr, /"icons":"unicode"/);
  assert.ok(noNerdRes.stdout.includes('──────────'));
  assertZeroConfigAndHomeReads(noNerdRes.hits, sb, '--no-nerd');

  // Explicit --nerd is honored WITHOUT probing user font directories
  const nerdRes = runWithSpy([BIN_PATH, 'doctor', '--project', '--ci', '--nerd', '--debug', '--cwd', sb.repoDir], sb);
  assert.equal(nerdRes.status, 0, nerdRes.stderr);
  assert.match(nerdRes.stderr, /"icons":"nerd"/);
  assert.ok(nerdRes.stdout.includes('──────────'), '--nerd uses Unicode box divider');
  assertZeroConfigAndHomeReads(nerdRes.hits, sb, '--nerd');

  // Explicit --ascii is honored
  const asciiRes = runWithSpy([BIN_PATH, 'doctor', '--project', '--ascii', '--debug', '--cwd', sb.repoDir], sb);
  assert.equal(asciiRes.status, 0, asciiRes.stderr);
  assert.match(asciiRes.stderr, /"icons":"ascii"/);
  assert.ok(asciiRes.stdout.includes('----------'));
  assert.equal(asciiRes.stdout.includes('──────────'), false);
  assertZeroConfigAndHomeReads(asciiRes.hits, sb, '--ascii');

  // HM_ICONS env override is honored when no CLI flag is passed
  const envUnicodeRes = runWithSpy(
    [BIN_PATH, 'doctor', '--project', '--ci', '--debug', '--cwd', sb.repoDir],
    sb,
    { HM_ICONS: 'unicode' }
  );
  assert.equal(envUnicodeRes.status, 0, envUnicodeRes.stderr);
  assert.match(envUnicodeRes.stderr, /"icons":"unicode"/);
  assert.ok(envUnicodeRes.stdout.includes('──────────'));
  assertZeroConfigAndHomeReads(envUnicodeRes.hits, sb, 'HM_ICONS=unicode');

  // Conflicting icon flags -> exit 2
  const conflictRes = runWithSpy([BIN_PATH, 'doctor', '--project', '--ascii', '--nerd', '--cwd', sb.repoDir], sb);
  assert.equal(conflictRes.status, 2);
  assertZeroConfigAndHomeReads(conflictRes.hits, sb, 'conflicting --ascii --nerd');
});
});

describe('v291-project-audit-343-345', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempSandbox(prefix = 'hm-v291-audit-') {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = fs.realpathSync.native(rawRoot);
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'hm-config');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  return { root, homeDir, configDir, repoDir };
}

function writeEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function runGit(args, cwd) {
  const env = { ...process.env };
  for (const k of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_COUNT',
    'GIT_PREFIX',
  ]) {
    delete env[k];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  return spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 10_000,
  });
}

function initGitRepo(cwd) {
  const initRes = runGit(['init', '-q'], cwd);
  if (initRes.error || initRes.status !== 0) return false;
  runGit(['config', 'user.email', 'test@example.com'], cwd);
  runGit(['config', 'user.name', 'Test User'], cwd);
  return true;
}

function runHm(args, sb, extraEnv = {}, cwdOverride = null) {
  const env = {
    ...process.env,
    HOME: sb.homeDir,
    USERPROFILE: sb.homeDir,
    APPDATA: path.join(sb.homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(sb.homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(sb.homeDir, '.config'),
    XDG_DATA_HOME: path.join(sb.homeDir, '.local', 'share'),
    XDG_CACHE_HOME: path.join(sb.homeDir, '.cache'),
    HM_CONFIG_DIR: sb.configDir,
    NO_COLOR: '1',
    TERM: 'xterm-256color',
    ...extraEnv,
  };
  delete env.FORCE_COLOR;
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: cwdOverride || sb.repoDir,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// #343: safe.directory, git fallback surfacing, import-walk bounds & skipped imports
// ═════════════════════════════════════════════════════════════════════════════

test('#343: git subprocess args include safe.directory for resolved git root and work on paths with spaces', async (t) => {
  const sb = makeTempSandbox('hm-343-safedir-');
  t.after(() => rmTemp(sb.root));

  const spacedRepo = path.join(sb.root, 'shared checkout repo');
  fs.mkdirSync(spacedRepo, { recursive: true });
  const expectedPosix = path.resolve(spacedRepo).replace(/\\/g, '/');

  const safeArgs = buildSafeDirectoryArgs(spacedRepo);
  assert.ok(safeArgs.includes('-c'));
  assert.ok(
    safeArgs.includes(`safe.directory=${expectedPosix}`),
    `Expected safe.directory=${expectedPosix}, got: ${JSON.stringify(safeArgs)}`
  );

  const repoOnlyArgs = buildGitCheckArgs(spacedRepo, {
    repoOnly: true,
    lsSpecs: ['CLAUDE.local.md'],
    ignoreSpecs: ['CLAUDE.local.md'],
  });
  assert.ok(repoOnlyArgs.lsArgs.includes(`safe.directory=${expectedPosix}`));
  assert.ok(repoOnlyArgs.ignoreArgs.includes(`safe.directory=${expectedPosix}`));
  assert.ok(repoOnlyArgs.ignoreArgs.includes('core.excludesFile='), 'repoOnly mode must disable core.excludesFile');

  const localArgs = buildGitCheckArgs(spacedRepo, {
    repoOnly: false,
    lsSpecs: ['CLAUDE.local.md'],
    ignoreSpecs: ['CLAUDE.local.md'],
  });
  assert.ok(localArgs.lsArgs.includes(`safe.directory=${expectedPosix}`));
  assert.ok(localArgs.ignoreArgs.includes(`safe.directory=${expectedPosix}`));
  assert.equal(
    localArgs.ignoreArgs.includes('core.excludesFile='),
    false,
    'local mode must NOT disable core.excludesFile'
  );

  if (!initGitRepo(spacedRepo)) {
    t.skip('git executable unavailable on this host');
    return;
  }

  writeEnsure(path.join(spacedRepo, '.gitignore'), 'CLAUDE.local.md\n');
  writeEnsure(path.join(spacedRepo, 'CLAUDE.local.md'), '# Tracked despite gitignore\n');
  const addRes = runGit(['add', '-f', 'CLAUDE.local.md'], spacedRepo);
  assert.equal(addRes.status, 0, addRes.stderr);

  const res = await checkGitignoreLeaksAsync(spacedRepo);
  assert.equal(res.usedFallback, false, `Expected git to succeed, got fallback: ${res.fallbackReason}`);
  assert.ok(
    res.findings.some((f) => f.relPath === 'CLAUDE.local.md' && f.tracked === true && f.severity === 'error'),
    'Tracked CLAUDE.local.md matching .gitignore must be detected as a tracked error'
  );
});

test('#343: falling back from git to pure-JS matcher is surfaced in text, JSON, GitHub annotations, and strict CI', async (t) => {
  const sb = makeTempSandbox('hm-343-fallback-');
  t.after(() => rmTemp(sb.root));

  // Create a minimal .git directory (even without calling real git) and an ignored CLAUDE.local.md
  fs.mkdirSync(path.join(sb.repoDir, '.git'), { recursive: true });
  writeEnsure(path.join(sb.repoDir, '.gitignore'), 'CLAUDE.local.md\n');
  writeEnsure(path.join(sb.repoDir, 'CLAUDE.local.md'), '# Local notes\n');

  // Case A: git binary unavailable
  const missingGitAudit = await runProjectDoctorAudit({
    cwd: sb.repoDir,
    ci: true,
    failOn: 'warn',
    gitBin: 'hm-nonexistent-git-binary-xyz',
  });
  assert.equal(missingGitAudit.gitignore.usedFallback, true);
  assert.equal(missingGitAudit.gitignore.fallbackReason, 'git binary unavailable');
  assert.equal(missingGitAudit.exitCode, 1, 'Strict CI must fail when git check falls back to pure-JS matcher');
  assert.ok(
    missingGitAudit.items.some((it) => it.key.startsWith('gitignore-leak:fallback:') && it.severity === 'warn'),
    'Must emit a warn item surfacing git fallback'
  );

  const textOut = stripAnsi(formatProjectAuditText(missingGitAudit, { cols: 100 }));
  assert.equal(textOut.includes('All clean!'), false, 'Text output must NOT claim All clean! when git fell back');
  assert.match(textOut, /fell back to (?:the pure-)?JS \.gitignore matcher/i);

  const jsonOut = JSON.parse(formatProjectAuditJson(missingGitAudit));
  assert.equal(jsonOut.gitignore.usedFallback, true);
  assert.equal(jsonOut.gitignore.fallbackReason, 'git binary unavailable');
  assert.ok(jsonOut.items.some((it) => it.key.startsWith('gitignore-leak:fallback:')));

  const ghOut = formatProjectAuditGithub(missingGitAudit.items, { cwd: sb.repoDir });
  assert.match(ghOut, /^::warning title=Git check unavailable; fell back to JS \.gitignore matcher::/m);
  assert.equal(ghOut.includes('file='), false, 'Fallback notice has no file path and must omit file=');

  // Case B: git process exits non-zero (simulate using node executable which rejects git flags)
  const failingGitAudit = await runProjectDoctorAudit({
    cwd: sb.repoDir,
    ci: true,
    failOn: 'warn',
    gitBin: process.execPath,
  });
  assert.equal(failingGitAudit.gitignore.usedFallback, true);
  assert.match(failingGitAudit.gitignore.fallbackReason || '', /git exited with code \d+/);
  assert.equal(failingGitAudit.exitCode, 1);
  assert.ok(failingGitAudit.items.some((it) => it.key.startsWith('gitignore-leak:fallback:')));
});

test('#343: shared @import subtrees are memoized across roots and exceeding visit cap emits truncation warning', async (t) => {
  const sb = makeTempSandbox('hm-343-imports-');
  t.after(() => rmTemp(sb.root));

  // 1) Shared subtree of 60 files imported by 5 roots (60 * 5 = 300 > 256 if unmemoized across roots!)
  const sharedRepo = path.join(sb.root, 'shared-imports');
  fs.mkdirSync(sharedRepo, { recursive: true });
  const sharedLines = ['# Shared hub\n', '@../AGENTS.md\n'];
  for (let i = 0; i < 60; i++) {
    const fileRel = `docs/part-${i}.md`;
    const body =
      i === 59
        ? 'Canary secret: sk-ant-SharedSubtreeSecret9988776655\n'
        : `# Part ${i}\nStandard rule ${i}.\n`;
    writeEnsure(path.join(sharedRepo, fileRel), body);
    sharedLines.push(`@./part-${i}.md\n`);
  }
  writeEnsure(path.join(sharedRepo, 'AGENTS.md'), '# Root Agents\nUse strict tests.\n');
  writeEnsure(path.join(sharedRepo, 'docs', 'shared.md'), sharedLines.join(''));
  writeEnsure(path.join(sharedRepo, 'CLAUDE.md'), '@./docs/shared.md\n');
  writeEnsure(path.join(sharedRepo, 'CLAUDE.local.md'), '@./docs/shared.md\n');
  writeEnsure(path.join(sharedRepo, 'GEMINI.md'), '@./docs/shared.md\n');
  writeEnsure(path.join(sharedRepo, '.claude', 'rules', 'a.md'), '@../../docs/shared.md\n');
  writeEnsure(path.join(sharedRepo, '.claude', 'rules', 'b.md'), '@../../docs/shared.md\n');

  const sharedAudit = await runProjectDoctorAudit({ cwd: sharedRepo, ci: true });
  assert.equal(
    sharedAudit.items.some((it) => it.key === 'instruction-hygiene:import-truncated'),
    false,
    `Shared subtree across 5 roots must not exhaust 256 visit cap: ${JSON.stringify(sharedAudit.items)}`
  );
  assert.ok(
    sharedAudit.items.some((it) => it.kind === 'config-secret' && it.relPath === 'docs/part-59.md'),
    '60th shared imported file must still be secret-scanned'
  );
  assert.equal(
    sharedAudit.items.some((it) => it.kind === 'instruction-shadowing'),
    false,
    'Transitive @../AGENTS.md through memoized docs/shared.md must satisfy sibling drift check for both CLAUDE.md and GEMINI.md'
  );

  // 2) Truly exceeding 256 unique imported files emits an explicit truncation warning
  const capRepo = path.join(sb.root, 'cap-imports');
  fs.mkdirSync(capRepo, { recursive: true });
  const manyLines = ['# Many Imports\n'];
  for (let i = 0; i < 260; i++) {
    writeEnsure(path.join(capRepo, 'docs', `f-${i}.md`), `# F${i}\n`);
    manyLines.push(`@./docs/f-${i}.md\n`);
  }
  writeEnsure(path.join(capRepo, 'CLAUDE.md'), manyLines.join(''));

  const capAudit = await runProjectDoctorAudit({ cwd: capRepo, ci: true, failOn: 'warn' });
  const truncItem = capAudit.items.find((it) => it.key === 'instruction-hygiene:import-truncated');
  assert.ok(truncItem, 'Exceeding 256 unique import visits must emit a truncation item');
  assert.equal(truncItem.severity, 'warn');
  assert.match(truncItem.title, /@import validation truncated after 256 visits/i);
  assert.equal(capAudit.exitCode, 1, 'Strict CI must fail when @import validation is truncated');
});

test('#343: oversized, directory, and unreadable @imports emit warnings instead of silent skips', async (t) => {
  const sb = makeTempSandbox('hm-343-unscanned-');
  t.after(() => rmTemp(sb.root));

  // Oversized imported file (> 512 KiB)
  writeEnsure(path.join(sb.repoDir, 'docs', 'huge.md'), 'x'.repeat(520 * 1024));
  // Directory target imported as @./docs/subdir
  fs.mkdirSync(path.join(sb.repoDir, 'docs', 'subdir'), { recursive: true });
  // Optional unreadable file on POSIX non-root
  const canTestChmod = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
  const unreadablePath = path.join(sb.repoDir, 'docs', 'locked-unreadable.md');
  const claudeLines = ['# Root\n', '@./docs/huge.md\n', '@./docs/subdir\n'];
  if (canTestChmod) {
    writeEnsure(unreadablePath, '# Unreadable\n');
    fs.chmodSync(unreadablePath, 0o000);
    t.after(() => {
      try {
        fs.chmodSync(unreadablePath, 0o600);
      } catch {}
    });
    claudeLines.push('@./docs/locked-unreadable.md\n');
  }
  writeEnsure(path.join(sb.repoDir, 'CLAUDE.md'), claudeLines.join(''));

  const audit = await runProjectDoctorAudit({ cwd: sb.repoDir, ci: true, failOn: 'warn' });
  assert.equal(audit.exitCode, 1);

  const oversizedItem = audit.items.find(
    (it) => it.key.startsWith('instruction-size:import-oversized:') && it.relPath === 'docs/huge.md'
  );
  assert.ok(oversizedItem, `Oversized import must emit warning, got: ${JSON.stringify(audit.items)}`);
  assert.equal(oversizedItem.severity, 'warn');
  assert.match(oversizedItem.title, /oversized.*not scanned/i);

  const dirItem = audit.items.find((it) => it.key.startsWith('instruction-hygiene:import-not-file:'));
  assert.ok(dirItem, `Directory import must emit warning, got: ${JSON.stringify(audit.items)}`);
  assert.equal(dirItem.severity, 'warn');
  assert.match(dirItem.title, /directory.*not scanned/i);

  if (canTestChmod) {
    const unreadableItem = audit.items.find(
      (it) => it.key.startsWith('instruction-hygiene:import-unreadable:') && it.relPath === 'docs/locked-unreadable.md'
    );
    assert.ok(unreadableItem, `Unreadable import must emit warning, got: ${JSON.stringify(audit.items)}`);
    assert.equal(unreadableItem.severity, 'warn');
    assert.match(unreadableItem.title, /unreadable.*not scanned/i);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// #344: global excludes in local path vs repo-only CI + scoped JS .gitignore fallback
// ═════════════════════════════════════════════════════════════════════════════

test('#344: local checkGitignoreLeaksSync honours global excludes while repo-only checkGitignoreLeaksAsync isolates them', async (t) => {
  const sb = makeTempSandbox('hm-344-global-excludes-');
  t.after(() => rmTemp(sb.root));

  if (!initGitRepo(sb.repoDir)) {
    t.skip('git executable unavailable on this host');
    return;
  }

  // Create a custom global gitconfig with core.excludesFile ignoring .claude/settings.local.json and CLAUDE.local.md
  const globalIgnoreFile = path.join(sb.homeDir, '.gitignore_global');
  const globalGitConfig = path.join(sb.homeDir, '.gitconfig');
  writeEnsure(globalIgnoreFile, '.claude/settings.local.json\nCLAUDE.local.md\n');
  writeEnsure(
    globalGitConfig,
    `[core]\n\texcludesFile = ${globalIgnoreFile.replace(/\\/g, '/')}\n`
  );

  // Untracked local files with NO repository .gitignore
  writeEnsure(path.join(sb.repoDir, '.claude', 'settings.local.json'), '{"local":true}\n');
  writeEnsure(path.join(sb.repoDir, 'CLAUDE.local.md'), '# Personal notes\n');

  const testEnv = {
    ...process.env,
    HOME: sb.homeDir,
    USERPROFILE: sb.homeDir,
    XDG_CONFIG_HOME: path.join(sb.homeDir, '.config'),
    GIT_CONFIG_GLOBAL: globalGitConfig,
  };

  // Local path (sync, default repoOnly: false) honours global excludes -> clean!
  const localRes = checkGitignoreLeaksSync(sb.repoDir, { env: testEnv });
  assert.equal(localRes.usedFallback, false);
  assert.equal(
    localRes.findings.length,
    0,
    `Local checkGitignoreLeaksSync should honour global excludes, got: ${JSON.stringify(localRes.findings)}`
  );

  // Project / CI path (async, default repoOnly: true) keeps strict repo-only isolation!
  const ciRes = await checkGitignoreLeaksAsync(sb.repoDir, { env: testEnv });
  assert.equal(ciRes.usedFallback, false);
  assert.equal(ciRes.findings.length, 2, 'Repo-only CI check must ignore global excludes');
  assert.ok(
    ciRes.items.every((it) => /not ignored by the repository \.gitignore/i.test(it.title)),
    `Repo-only findings should specify "repository .gitignore": ${JSON.stringify(ciRes.items)}`
  );
});

test('#344: JS .gitignore fallback scopes each .gitignore to its own directory and loads intermediate files + .git/info/exclude', async (t) => {
  const sb = makeTempSandbox('hm-344-fallback-monorepo-');
  t.after(() => rmTemp(sb.root));

  const pkgApp = path.join(sb.repoDir, 'packages', 'app');
  fs.mkdirSync(path.join(sb.repoDir, '.git', 'info'), { recursive: true });
  fs.mkdirSync(pkgApp, { recursive: true });

  // 1) .git/info/exclude ignores packages/app/GEMINI.local.md
  writeEnsure(path.join(sb.repoDir, '.git', 'info', 'exclude'), 'packages/app/GEMINI.local.md\n');
  // 2) Root .gitignore has anchored /root-only.local.md (must NOT match packages/app/root-only.local.md!)
  writeEnsure(path.join(sb.repoDir, '.gitignore'), '/root-only.local.md\n');
  // 3) Intermediate packages/.gitignore ignores app/CLAUDE.local.md (slash-containing pattern relative to packages/)
  writeEnsure(path.join(sb.repoDir, 'packages', '.gitignore'), 'app/CLAUDE.local.md\n');
  // 4) Subdir packages/app/.gitignore uses anchored /.env, slash-containing .claude/settings.local.json, and anchored /memory-bank/
  writeEnsure(
    path.join(pkgApp, '.gitignore'),
    '/.env\n.claude/settings.local.json\n/memory-bank/\n'
  );
  // 5) Nested dir packages/app/.codex/.gitignore ignores /auth.json
  writeEnsure(path.join(pkgApp, '.codex', '.gitignore'), '/auth.json\n');

  // Create candidates inside packages/app
  writeEnsure(path.join(pkgApp, '.env'), 'OPENAI_API_KEY=sk-proj-TestFallbackCanary9988776655\n');
  writeEnsure(path.join(pkgApp, '.claude', 'settings.local.json'), '{"local":true}\n');
  writeEnsure(path.join(pkgApp, 'CLAUDE.local.md'), '# Ignored by intermediate packages/.gitignore\n');
  writeEnsure(path.join(pkgApp, 'GEMINI.local.md'), '# Ignored by .git/info/exclude\n');
  writeEnsure(path.join(pkgApp, 'memory-bank', 'notes.md'), '# Ignored by packages/app/.gitignore\n');
  writeEnsure(path.join(pkgApp, '.codex', 'auth.json'), '{"token":"canary"}\n');
  writeEnsure(path.join(pkgApp, 'root-only.local.md'), '# NOT ignored because root rule is anchored to repo root\n');

  const res = await checkGitignoreLeaksAsync(pkgApp, { gitBin: 'hm-nonexistent-git-binary-xyz' });
  assert.equal(res.usedFallback, true);

  // .env and .codex/auth.json are secret-class: ignored by fallback, so they must ONLY be warn (trackingUnverified), NEVER unignored error!
  const envFinding = res.findings.find((f) => f.relPath === '.env');
  assert.ok(envFinding && envFinding.ignored === true && envFinding.trackingUnverified === true && envFinding.severity === 'warn',
    `Expected packages/app/.env to match anchored /.env in packages/app/.gitignore, got: ${JSON.stringify(envFinding)}`
  );
  const authFinding = res.findings.find((f) => f.relPath === '.codex/auth.json');
  assert.ok(authFinding && authFinding.ignored === true && authFinding.trackingUnverified === true && authFinding.severity === 'warn',
    `Expected packages/app/.codex/auth.json to match nested .codex/.gitignore, got: ${JSON.stringify(authFinding)}`
  );

  // Non-secret ignored files must have ZERO findings
  assert.equal(res.findings.some((f) => f.relPath === '.claude/settings.local.json'), false);
  assert.equal(res.findings.some((f) => f.relPath === 'CLAUDE.local.md'), false);
  assert.equal(res.findings.some((f) => f.relPath === 'GEMINI.local.md'), false);
  assert.equal(res.findings.some((f) => f.relPath === 'memory-bank'), false);

  // Root-anchored /root-only.local.md must NOT hide packages/app/root-only.local.md
  assert.ok(
    res.findings.some((f) => f.relPath === 'root-only.local.md' && f.ignored === false),
    'Root-anchored /root-only.local.md must not match inside packages/app/'
  );

  // Unit check: negation in subdirectory overrides root rule, and ignored parent dir ignores children
  const scopedRules = [
    ...parseGitignoreRules('*.local.md\nsecrets/\n', ''),
    ...parseGitignoreRules('!keep.local.md\n/.env\n', 'packages/app'),
  ];
  assert.equal(isIgnoredByGitignoreRules('packages/app/other.local.md', false, scopedRules), true);
  assert.equal(isIgnoredByGitignoreRules('packages/app/keep.local.md', false, scopedRules), false);
  assert.equal(isIgnoredByGitignoreRules('packages/app/.env', false, scopedRules), true);
  assert.equal(isIgnoredByGitignoreRules('packages/other/.env', false, scopedRules), false);
  assert.equal(isIgnoredByGitignoreRules('packages/app/secrets/token.json', false, scopedRules), true);
});

// ═════════════════════════════════════════════════════════════════════════════
// #345: --format github emits git-root-relative file= and omits out-of-repo paths
// ═════════════════════════════════════════════════════════════════════════════

test('#345: formatProjectAuditGithub emits git-root-relative paths for --cwd subdirs and omits file= for paths outside repo', async (t) => {
  const sb = makeTempSandbox('hm-345-github-paths-');
  t.after(() => rmTemp(sb.root));

  initGitRepo(sb.repoDir);
  const pkgFoo = path.join(sb.repoDir, 'packages', 'foo');
  fs.mkdirSync(pkgFoo, { recursive: true });

  // 1) Direct unit tests covering repo-subdir, repo-root ancestor, home-dir outside repo, and relPath-only items
  const outsideHomePath = path.join(sb.homeDir, '.claude', 'settings.json');
  const pkgAgentsPath = path.join(pkgFoo, 'AGENTS.md');
  const rootAgentsPath = path.join(sb.repoDir, 'AGENTS.md');

  const out = formatProjectAuditGithub(
    [
      {
        severity: 'warn',
        path: pkgAgentsPath,
        relPath: 'AGENTS.md',
        line: 3,
        title: 'Subdir AGENTS warning',
        detail: 'Issue in packages/foo/AGENTS.md',
      },
      {
        severity: 'warn',
        path: rootAgentsPath,
        relPath: 'AGENTS.md',
        line: 1,
        title: 'Root AGENTS warning',
        detail: 'Issue in root AGENTS.md',
      },
      {
        severity: 'error',
        path: outsideHomePath,
        line: 12,
        title: 'Home settings syntax error',
        detail: 'Invalid JSON in home settings',
      },
      {
        severity: 'error',
        path: outsideHomePath,
        relPath: 'settings.json',
        line: 5,
        title: 'Home settings with stale relPath',
        detail: 'Must still omit annotation file property when path is outside repo',
      },
      {
        severity: 'warn',
        relPath: 'CLAUDE.md',
        line: 2,
        title: 'RelPath-only subdir item',
        detail: 'Should resolve against cwd then relativize to gitRoot',
      },
      {
        severity: 'warn',
        relPath: '../../../outside.md',
        line: 1,
        title: 'Escaping relPath item',
        detail: 'Must omit annotation file property for escaping relPath',
      },
    ],
    { cwd: pkgFoo }
  );

  const lines = out.split('\n');
  assert.equal(lines.length, 6);
  assert.match(lines[0], /^::warning file=packages\/foo\/AGENTS\.md,line=3,title=Subdir AGENTS warning::/);
  assert.match(lines[1], /^::warning file=AGENTS\.md,line=1,title=Root AGENTS warning::/);
  assert.match(lines[2], /^::error title=Home settings syntax error::/);
  assert.equal(lines[2].includes('file='), false, 'Home path outside repo must omit file=');
  assert.equal(lines[2].includes('line='), false, 'Omitted file= must also omit dangling line=');
  assert.match(lines[3], /^::error title=Home settings with stale relPath::/);
  assert.equal(lines[3].includes('file='), false, 'Outside item.path must NOT fall back to item.relPath');
  assert.match(lines[4], /^::warning file=packages\/foo\/CLAUDE\.md,line=2,title=RelPath-only subdir item::/);
  assert.match(lines[5], /^::warning title=Escaping relPath item::/);
  assert.equal(lines[5].includes('file='), false, 'Escaping relPath must omit file=');

  // 2) End-to-end CLI: hm doctor --project --cwd packages/foo --format github
  writeEnsure(path.join(pkgFoo, 'AGENTS.md'), '# Foo\n');
  writeEnsure(path.join(pkgFoo, 'CLAUDE.md'), '# Diverged Foo Claude\n');
  writeEnsure(path.join(pkgFoo, '.mcp.json'), '{ invalid json');
  writeEnsure(path.join(pkgFoo, 'CLAUDE.local.md'), '# Unignored local file\n');

  const cliRes = runHm(['doctor', '--project', '--ci', '--cwd', pkgFoo, '--format', 'github'], sb);
  assert.equal(cliRes.status, 1, `Expected exit 1:\n${cliRes.stdout}\n${cliRes.stderr}`);
  assert.match(cliRes.stdout, /^::error file=packages\/foo\/\.mcp\.json,/m);
  assert.match(cliRes.stdout, /^::warning file=packages\/foo\/CLAUDE\.md,/m);
  assert.match(cliRes.stdout, /^::warning file=packages\/foo\/CLAUDE\.local\.md,/m);
  assert.equal(
    /^::(?:error|warning) file=(?:\.mcp\.json|CLAUDE\.md|CLAUDE\.local\.md),/m.test(cliRes.stdout),
    false,
    `Annotations must NOT emit cwd-relative paths without packages/foo/ prefix:\n${cliRes.stdout}`
  );
});
});

describe('v290-audit-fixes-330', () => {
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(prefix = 'hm-330-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync.native(raw);
}

test('#330: wrapIndentedText sanitizes control/OSC sequences even on single-line fast path', () => {
  const lines = wrapIndentedText('safe\x1b]0;evil-title\x07\x1b[31mpath', 80, { indent: 2 });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].includes('\x1b'), false);
  assert.equal(lines[0].includes('\x07'), false);
  assert.ok(lines[0].includes('safe'));
});

test('#330: formatProjectAuditText wraps cleanly within COLUMNS=60 and sanitizes untrusted repo text', () => {
  const rendered = formatProjectAuditText(
    {
      mode: 'project',
      ci: true,
      cwd: '/tmp/very-long-workspace-path/with/\x1b]0;pwn\x07nested/directories/project-name',
      ok: false,
      items: [
        {
          severity: 'error',
          title: 'Secret leak in \x1b[31mconfig.json',
          relPath: '.cursor/mcp.json',
          line: 12,
          detail: 'Move this secret into an environment variable and rotate the exposed credential immediately.',
        },
      ],
      gitignore: {
        suggestedPatterns: [
          '.claude/settings.local.json',
          'very/deeply/nested/local-agent-directory/memory-bank-cache-notes.local.md',
        ],
      },
      summary: { errors: 1, warnings: 0, info: 0, filesChecked: 4 },
    },
    { cols: 60 }
  );
  assert.equal(rendered.includes('\x1b]0;'), false, 'OSC sequences must be stripped');
  assert.equal(rendered.includes('\x07'), false, 'BEL must be stripped');
  for (const line of rendered.split('\n')) {
    assert.ok(
      visibleLength(line) <= 60,
      `formatProjectAuditText line exceeded 60 cols (${visibleLength(line)}): ${stripAnsi(line)}`
    );
  }
});

test('#330: hm --help surfaces v2.9.0 doctor and rules flags, and completions cover --cwd and --format', () => {
  const helpOut = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  assert.match(helpOut, /hm doctor[^\n]*--live/);
  assert.match(helpOut, /hm doctor[^\n]*--project/);
  assert.match(helpOut, /hm rules[^\n]*--budget/);
  assert.match(helpOut, /hm rules[^\n]*--cwd/);

  const pwsh = generatePwshCompletion();
  assert.ok(pwsh.includes("if ($prevToken -eq '--format')"));
  assert.ok(pwsh.includes("$tok -eq '--cwd'"));
  assert.ok(pwsh.includes("$tok -eq '--format'"));

  const bash = generateBashCompletion();
  assert.ok(bash.includes('"$prev" == "--format"'));
  assert.ok(bash.includes('text json github md'));
  assert.ok(bash.includes('--cwd|--format'));

  const zsh = generateZshCompletion();
  assert.ok(zsh.includes(':format:(text json github md)'));
  assert.ok(zsh.includes(':directory:_directories'));
});

test('#330: hm doctor --project and hm doctor --fix --dry-run respect COLUMNS=60 and ASCII glyphs off-TTY', () => {
  const tmp = makeTempDir('hm-330-cli-');
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  try {
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      HM_CONFIG_DIR: path.join(tmp, 'cfg'),
      COLUMNS: '60',
      NO_COLOR: '1',
    };
    const projOut = execFileSync(process.execPath, [BIN_PATH, 'doctor', '--project', '--cwd', repo], {
      encoding: 'utf8',
      env,
    });
    for (const line of projOut.split(/\r?\n/)) {
      assert.ok(
        visibleLength(line) <= 60,
        `hm doctor --project line exceeded 60 cols (${visibleLength(line)}): ${line}`
      );
    }

    const fixOut = execFileSync(process.execPath, [BIN_PATH, 'doctor', '--fix', '--dry-run', '--ascii'], {
      encoding: 'utf8',
      env,
    });
    assert.equal(fixOut.includes('✓'), false, 'ASCII/piped dry-run must not emit ✓');
    assert.equal(fixOut.includes('✗'), false, 'ASCII/piped dry-run must not emit ✗');
    for (const line of fixOut.split(/\r?\n/)) {
      assert.ok(
        visibleLength(line) <= 60,
        `hm doctor --fix --dry-run line exceeded 60 cols (${visibleLength(line)}): ${line}`
      );
    }
  } finally {
    rmTemp(tmp);
  }
});

test('#330: TUI doctorKindBadge assigns semantic labels for new v2.9.0 diagnostic kinds', () => {
  const lines = buildDoctorMasterPanel(
    {
      tabFilter: { doctor: 'all' },
      selected: [0, 0, 0, 0],
      selectedKey: [null, null, null, null],
      scrollOffset: [0, 0, 0, 0],
      filter: '',
      doctorDiagnostics: {
        items: [
          { key: 'k1', kind: 'hm-shadowed', severity: 'warn', title: 'Shadowed hm' },
          { key: 'k2', kind: 'gitignore-leak', severity: 'warn', title: 'Unignored local file' },
          { key: 'k3', kind: 'mcp-live-error', severity: 'error', title: 'Dead MCP' },
          { key: 'k4', kind: 'live-auth-expired', severity: 'error', title: 'Expired auth' },
        ],
      },
    },
    100,
    20
  );
  const joined = lines.map((l) => stripAnsi(l || '')).join('\n');
  assert.ok(joined.includes('hm'), 'hm-shadowed should render semantic hm badge');
  assert.ok(joined.includes('git'), 'gitignore-leak should render semantic git badge');
  assert.ok(joined.includes('mcp'), 'mcp-live-error should render semantic mcp badge');
  assert.ok(joined.includes('auth'), 'live-auth-expired should render semantic auth badge');
});
});

describe('v211-bugs-441-433-429', () => {
// Regression tests for #441/#442 (u on utilities without an update command), #433 (Doctor diff
// symlink-target redaction), and #429 (--source inside a symlinked project root).


function makeTmp(t, prefix) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTemp(root));
  return root;
}

/** Create a symlink, or skip the test where the platform refuses (Windows without Developer Mode). */
function symlinkOrSkip(t, target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      t.skip(`symlink creation not permitted: ${err.code}`);
      return false;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// #441 / #442
// ---------------------------------------------------------------------------------------------

function makeKeypressCtx(item) {
  const calls = { modal: [], update: 0, repair: 0, render: 0, batch: 0 };
  const state = { tabFilter: {}, batchSelected: new Set(), statusMessage: '' };
  const ctx = {
    state,
    services: {
      updateHostHarness: async () => {
        calls.update += 1;
        return { ok: false, skipped: true };
      },
      repairHostHarness: async () => {
        calls.repair += 1;
        return { ok: true };
      },
    },
    core: {
      setNotice: () => {},
      getActiveItem: () => item,
      render: () => {
        calls.render += 1;
      },
      runInModal: async (title, fn) => {
        calls.modal.push(title);
        return fn(() => {}, new AbortController().signal);
      },
    },
    actions: {
      confirmBatchUpdateInstalled: () => {
        calls.batch += 1;
      },
    },
  };
  return { ctx, state, calls };
}

const utility = (over) => ({
  itemKind: 'utility',
  kind: 'utility',
  installed: true,
  health: 'ok',
  updateAction: null,
  updateWithheldReason: null,
  updateGuidance: null,
  ...over,
});

test('#441 u on a bundled (Pi) / bundled (Hermes) utility shows guidance and opens no modal', async () => {
  const cases = [
    utility({
      id: 'fd',
      name: 'fd',
      source: 'bundled (Pi)',
      bundledByHarnessName: 'Pi',
      updateWithheldReason: 'Bundled with Pi — update Pi or install a standalone copy.',
    }),
    utility({
      id: 'uv',
      name: 'uv',
      source: 'bundled (Hermes)',
      bundledByHarnessName: 'Hermes',
      updateWithheldReason: 'Bundled with Hermes — update Hermes or install a standalone copy.',
    }),
  ];
  for (const item of cases) {
    const { ctx, state, calls } = makeKeypressCtx(item);
    assert.equal(await handleInstalledTabKeypress(ctx, 'u', {}), true);
    assert.deepEqual(calls.modal, [], `${item.name}: no modal`);
    assert.equal(calls.update, 0, `${item.name}: updateHostHarness not called`);
    assert.equal(calls.render, 1, `${item.name}: rendered once`);
    assert.ok(state.statusMessage.includes(item.updateWithheldReason), state.statusMessage);
    assert.match(state.statusMessage, new RegExp(`^${item.name}: `));
    assert.match(state.statusMessage, /Press \[Enter\] for actions\.$/);
    assert.doesNotMatch(state.statusMessage, /No automated update command available/);
  }
});

test('#441 u on an osPackageManager utility surfaces the update command; manual tools get a fallback', async () => {
  const withheld = utility({
    id: 'ripgrep',
    name: 'ripgrep',
    source: 'apt',
    osPackageManager: 'apt',
    osPackageName: 'ripgrep',
    updateGuidance: 'sudo apt install --only-upgrade ripgrep',
    updateWithheldReason: 'Managed by apt (package ripgrep) — update with `sudo apt install --only-upgrade ripgrep`.',
  });
  let run = makeKeypressCtx(withheld);
  await handleInstalledTabKeypress(run.ctx, 'u', {});
  assert.deepEqual(run.calls.modal, []);
  assert.ok(run.state.statusMessage.includes(withheld.updateWithheldReason));

  // Guidance only (no withheld reason): the command itself is shown.
  const guidanceOnly = utility({ id: 'jq', name: 'jq', source: 'brew', osPackageManager: 'brew', updateGuidance: 'brew upgrade jq' });
  run = makeKeypressCtx(guidanceOnly);
  await handleInstalledTabKeypress(run.ctx, 'u', {});
  assert.deepEqual(run.calls.modal, []);
  assert.equal(run.state.statusMessage, 'jq: Update with `brew upgrade jq`. Press [Enter] for actions.');

  // Manual user-bin / PATH tool with neither field.
  run = makeKeypressCtx(utility({ id: 'tool', name: 'tool', source: 'user-bin' }));
  await handleInstalledTabKeypress(run.ctx, 'u', {});
  assert.deepEqual(run.calls.modal, []);
  assert.equal(run.state.statusMessage, 'tool: No automatic update command (user-bin). Press [Enter] for actions.');

  assert.match(describeUpdateUnavailable({ name: 'x', bundledByHarnessId: 'pi' }), /Bundled with pi/);

  // Harnesses keep manual guidance in updateAction.label / .note with cmd: null.
  const harness = { id: 'opencode', name: 'OpenCode', itemKind: 'cli', installed: true, health: 'ok', source: 'npm-global' };
  run = makeKeypressCtx({ ...harness, updateAction: { cmd: null, label: 'Run `brew upgrade` manually' } });
  await handleInstalledTabKeypress(run.ctx, 'u', {});
  assert.deepEqual(run.calls.modal, []);
  assert.equal(run.state.statusMessage, 'OpenCode: Run `brew upgrade` manually. Press [Enter] for actions.');
  assert.equal(
    describeUpdateUnavailable({ ...harness, updateAction: { cmd: null, label: 'Auto-updates via Cursor app', note: 'No CLI updater.' } }),
    'OpenCode: Auto-updates via Cursor app. No CLI updater. Press [Enter] for actions.'
  );
  assert.match(describeUpdateUnavailable({ name: 'x', updateWithheldReason: '  ', updateGuidance: ' ' }), /managed externally/);
});

test('#441 u still runs the update modal with a command, and the repair modal for needs-repair', async () => {
  const updatable = utility({ id: 'rg', name: 'rg', updateAction: { cmd: 'npm', args: ['i', '-g', 'rg'], label: 'npm i -g rg' } });
  let run = makeKeypressCtx(updatable);
  await handleInstalledTabKeypress(run.ctx, 'u', {});
  assert.deepEqual(run.calls.modal, ['Updating rg']);
  assert.equal(run.calls.update, 1);

  const broken = utility({ id: 'fd', name: 'fd', health: 'needs-repair', repairAction: { cmd: 'npm', label: 'repair' } });
  run = makeKeypressCtx(broken);
  await handleInstalledTabKeypress(run.ctx, 'u', {});
  assert.deepEqual(run.calls.modal, ['Repairing fd']);
  assert.equal(run.calls.repair, 1);
  assert.equal(run.calls.update, 0);
});

test('#441 batch update skips items with no runnable command', () => {
  const mk = () => {
    const state = { statusMessage: '', confirm: null, batchSelected: new Set() };
    let renders = 0;
    const actions = createInstallActions({
      state,
      runtime: {},
      services: {},
      core: { setNotice: () => {}, render: () => (renders += 1), runInModal: async () => {} },
      actions: {},
    });
    return { state, actions, renders: () => renders };
  };
  const runnable = utility({ id: 'rg', name: 'rg', updateAction: { cmd: 'npm', label: 'npm i -g rg' } });
  const bundled = utility({ id: 'fd', name: 'fd', repairAction: { cmd: 'npm', label: 'repair' } }); // health ok: repair does not apply

  const mixed = mk();
  mixed.actions.confirmBatchUpdateInstalled([runnable, bundled]);
  assert.equal(mixed.state.confirm.title, 'Update Selected (1)');
  const text = stripAnsi(mixed.state.confirm.lines.join('\n'));
  assert.match(text, /1\. rg/);
  assert.doesNotMatch(text, /2\. /);
  assert.match(text, /Skipped 1 item\(s\) with no automatic update command\./);

  const none = mk();
  none.actions.confirmBatchUpdateInstalled([bundled]);
  assert.equal(none.state.confirm, null, 'no confirm dialog when nothing is runnable');
  assert.match(none.state.statusMessage, /No selected item has an automatic update command/);
  assert.equal(none.renders(), 1);
});

// ---------------------------------------------------------------------------------------------
// #433
// ---------------------------------------------------------------------------------------------

function previewActions() {
  return createPreviewActions({
    state: {},
    runtime: {},
    services: {},
    core: { setNotice: () => {}, render: () => {} },
    actions: {},
  });
}

for (const homeParts of [['Users', 'janedoe'], ['home', 'janedoe']]) {
  test(`#433 Doctor diff redacts a symlink target under /${homeParts.join('/')}`, (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX /Users and /home symlink path test runs on POSIX; Windows C:\\Users\\<name> covered below');
      return;
    }
    const root = makeTmp(t, 'hm-433-');
    // The real copy lives under a personal-home-shaped path; the scanned copy is a linked skill folder.
    const realDir = path.join(root, ...homeParts, 'skills', 'demo');
    const otherDir = path.join(root, 'proj', 'skills', 'demo');
    const linkParent = path.join(root, 'linked');
    fs.mkdirSync(realDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    fs.mkdirSync(linkParent, { recursive: true });
    fs.writeFileSync(path.join(realDir, 'SKILL.md'), 'same\n');
    fs.writeFileSync(path.join(otherDir, 'SKILL.md'), 'same\n');
    const linkDir = path.join(linkParent, 'demo');
    if (!symlinkOrSkip(t, realDir, linkDir, 'dir')) return;

    const item = {
      name: 'demo',
      kind: 'rule',
      paths: [path.join(otherDir, 'SKILL.md'), path.join(linkDir, 'SKILL.md')],
    };
    const { buildDiffModalForItem } = previewActions();

    // Non-Doctor previews are unchanged: the raw target is kept.
    const plain = buildDiffModalForItem(item);
    assert.equal(plain.pairs[0].leftSymlinkTarget, null);
    assert.ok(plain.pairs[0].rightSymlinkTarget.includes('janedoe'), 'fixture resolves through the home-shaped dir');

    const dm = buildDiffModalForItem({ ...item, doctorRedact: true });
    const target = dm.pairs[0].rightSymlinkTarget;
    assert.equal(typeof target, 'string');
    assert.ok(!target.includes('janedoe'), `target is redacted: ${target}`);
    assert.ok(target.includes('~'), `home is replaced with ~: ${target}`);
    assert.match(target, /skills[\\/]demo[\\/]SKILL\.md$/, 'the non-personal tail stays readable');

    const rendered = stripAnsi(renderDiffModal(dm, 160, 20).join('\n'));
    assert.match(rendered, /->/, 'the identical-file callout still shows the target');
    assert.ok(!rendered.includes('janedoe'), 'rendered Doctor diff has no personal home name');
  });
}

test('#433 the Doctor redactor used for symlink targets covers C:\\Users\\<name>', (t) => {
  for (const p of ['C:\\Users\\janedoe\\skills\\demo\\SKILL.md', 'C:/Users/janedoe/skills/demo/SKILL.md']) {
    const out = redactDoctorText(p);
    assert.ok(!out.includes('janedoe'), out);
    assert.match(out, /^~\/skills/);
  }
  // On Windows, also verify end-to-end Doctor diff modal redacts the real host C:\Users\<user> symlink/junction target.
  if (process.platform === 'win32') {
    const home = os.homedir();
    const homeUser = path.basename(home);
    const root = makeTmp(t, 'hm-433-win-');
    if (root.toLowerCase().startsWith(home.toLowerCase()) && homeUser) {
      const realDir = path.join(root, 'skills', 'demo');
      const otherDir = path.join(root, 'proj', 'skills', 'demo');
      const linkParent = path.join(root, 'linked');
      fs.mkdirSync(realDir, { recursive: true });
      fs.mkdirSync(otherDir, { recursive: true });
      fs.mkdirSync(linkParent, { recursive: true });
      fs.writeFileSync(path.join(realDir, 'SKILL.md'), 'same\n');
      fs.writeFileSync(path.join(otherDir, 'SKILL.md'), 'same\n');
      const linkDir = path.join(linkParent, 'demo');
      if (symlinkOrSkip(t, realDir, linkDir, 'junction')) {
        const item = {
          name: 'demo',
          kind: 'rule',
          paths: [path.join(otherDir, 'SKILL.md'), path.join(linkDir, 'SKILL.md')],
        };
        const { buildDiffModalForItem } = previewActions();
        const dm = buildDiffModalForItem({ ...item, doctorRedact: true });
        const target = dm.pairs[0].rightSymlinkTarget;
        assert.equal(typeof target, 'string');
        assert.ok(target.includes('~'), `Windows home is replaced with ~: ${target}`);
        assert.ok(!target.toLowerCase().includes(homeUser.toLowerCase()), `username not in target: ${target}`);
      }
    } else {
      t.skip('temp dir is not under user home; skipping Windows home-redaction E2E');
    }
  }
});

// ---------------------------------------------------------------------------------------------
// #429
// ---------------------------------------------------------------------------------------------

function symlinkedProject(t) {
  const root = makeTmp(t, 'hm-429-');
  const realProject = path.join(root, 'real', 'project');
  const linkProject = path.join(root, 'link-project');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(realProject, 'docs'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(realProject, 'docs', 'RULES.md'), '# Rules\n\n- Be kind.\n');
  fs.writeFileSync(path.join(outside, 'SECRET.md'), '# outside\n');
  if (!symlinkOrSkip(t, realProject, linkProject, 'dir')) return null;
  return { root, realProject, linkProject, outside };
}

test('#429 absolute path inside a symlinked project root is accepted in both spellings', (t) => {
  const sb = symlinkedProject(t);
  if (!sb) return;
  const { realProject, linkProject } = sb;

  // Root via the symlink, candidate via the real path.
  let res = assertSafeProjectPath(linkProject, path.join(realProject, 'docs', 'RULES.md'));
  assert.equal(res.ok, true, res.error);
  assert.equal(res.relPath, 'docs/RULES.md');
  assert.equal(res.absPath, path.join(linkProject, 'docs', 'RULES.md'), 'absPath is anchored under the given root');

  // Root via the real path, candidate via the symlink.
  res = assertSafeProjectPath(realProject, path.join(linkProject, 'docs', 'RULES.md'));
  assert.equal(res.ok, true, res.error);
  assert.equal(res.relPath, 'docs/RULES.md');
  assert.equal(res.absPath, path.join(realProject, 'docs', 'RULES.md'));

  // A leaf that does not exist yet resolves through its real parent directory.
  res = assertSafeProjectPath(linkProject, path.join(realProject, 'docs', 'new', 'NEW.md'));
  assert.equal(res.ok, true, res.error);
  assert.equal(res.relPath, 'docs/new/NEW.md');

  // The root itself.
  res = assertSafeProjectPath(linkProject, realProject);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.relPath, '.');
  res = assertSafeProjectPath(realProject, linkProject);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.relPath, '.');
  assert.equal(res.absPath, realProject);
});

test('#429 escapes outside the real project root are still refused', (t) => {
  const sb = symlinkedProject(t);
  if (!sb) return;
  const { root, realProject, linkProject, outside } = sb;

  // Plain absolute path outside, in both root spellings.
  for (const projectRoot of [linkProject, realProject]) {
    const res = assertSafeProjectPath(projectRoot, path.join(outside, 'SECRET.md'));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'outside-root');
  }
  // Sibling whose name shares the root as a prefix.
  fs.mkdirSync(path.join(root, 'real', 'project-evil'));
  assert.equal(assertSafeProjectPath(linkProject, path.join(root, 'real', 'project-evil', 'X.md')).reason, 'outside-root');
  // `..` traversal spelled through the symlinked root.
  assert.equal(assertSafeProjectPath(realProject, path.join(linkProject, '..', 'outside', 'SECRET.md')).ok, false);

  // A directory symlink inside the project that points outside.
  fs.symlinkSync(outside, path.join(realProject, 'escape'), 'dir');
  for (const projectRoot of [linkProject, realProject]) {
    for (const base of [linkProject, realProject]) {
      const res = assertSafeProjectPath(projectRoot, path.join(base, 'escape', 'SECRET.md'));
      assert.equal(res.ok, false, `${projectRoot} <- ${base}`);
      assert.ok(['symlink-escape', 'outside-root'].includes(res.reason), res.reason);
    }
  }
  assert.equal(assertSafeProjectPath(linkProject, 'escape/SECRET.md').reason, 'symlink-escape');

  // A leaf symlink is refused even when the cross-spelling path is otherwise inside the root.
  fs.symlinkSync(path.join(outside, 'SECRET.md'), path.join(realProject, 'docs', 'LEAK.md'), 'file');
  let res = assertSafeProjectPath(linkProject, path.join(realProject, 'docs', 'LEAK.md'));
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'symlink-escape');
  fs.symlinkSync(path.join(realProject, 'docs', 'RULES.md'), path.join(realProject, 'docs', 'ALIAS.md'), 'file');
  res = assertSafeProjectPath(linkProject, path.join(realProject, 'docs', 'ALIAS.md'));
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'symlink-target');
});

test('#429 hm rules sync accepts --source <absolute real path> under a symlinked project root and refuses an escape', async (t) => {
  const sb = symlinkedProject(t);
  if (!sb) return;
  const { root, realProject, linkProject, outside } = sb;
  const configDir = path.join(root, 'hm-config');
  fs.mkdirSync(configDir);

  const ok = await syncRules({
    projectRoot: linkProject,
    sourcePath: path.join(realProject, 'docs', 'RULES.md'),
    dryRun: true,
    noInput: true,
    configDir,
  });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.sourceRelPath, 'docs/RULES.md');

  const refused = await syncRules({
    projectRoot: linkProject,
    sourcePath: path.join(outside, 'SECRET.md'),
    dryRun: true,
    noInput: true,
    configDir,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'UNSAFE_PATH');
  assert.match(refused.error, /outside project root/);
});
});
