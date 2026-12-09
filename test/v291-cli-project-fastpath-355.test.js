import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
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
  if (fs.existsSync(sb.spyLogPath)) fs.rmSync(sb.spyLogPath, { force: true });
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
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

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
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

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
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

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
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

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
