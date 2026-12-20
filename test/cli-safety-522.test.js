import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from './helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from './helpers/in-process-cli.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-522-'));
process.env.HM_CONFIG_DIR = path.join(ROOT, 'in-process');
process.env.HM_NO_AUTO_BACKUP = '1';
const { cmdRepair } = await import('../src/cli/doctor.js');
const { parseCliArgs, createCliContext } = await import('../src/cli/shared.js');
const { analyzeStartup } = await import('../src/cli/dispatch.js');
const { getAppVersion } = await import('../src/app-version.js');
const { readActivityLog } = await import('../src/activity-log.js');

after(() => rmTemp(ROOT));

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hm.js');
let seq = 0;

/** Isolated HOME with default (non-overridden) config dirs, so legacy migration is observable. */
function sandbox({ legacy = false } = {}) {
  const dir = path.join(ROOT, `sb-${++seq}`);
  const home = path.join(dir, 'home');
  const cfgBase = path.join(dir, 'config');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cfgBase, { recursive: true });
  const env = withNoAutoBackup({
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: cfgBase,
    XDG_CACHE_HOME: path.join(dir, 'cache'),
    LOCALAPPDATA: cfgBase,
    APPDATA: cfgBase,
    HM_DISABLE_HOST_DISCOVERY: '1',
    NO_COLOR: '1',
  });
  for (const k of ['HM_NO_DEPRECATION', 'HM_CONFIG_DIR', 'HM_BACKUP_DIR', 'HM_THEME', 'HM_TIMEOUT', 'FORCE_COLOR']) delete env[k];
  const legacyDir = path.join(cfgBase, 'harness-manager');
  const currentDir = path.join(cfgBase, 'harness-mgr');
  if (legacy) {
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'config.json'), '{"density":"compact"}\n', { mode: 0o600 });
  }
  return { env, home, legacyDir, currentDir };
}

function hmSubprocess(args, sb = sandbox()) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: sb.env, timeout: 60_000 });
}

function hm(args, sb = sandbox()) {
  return runCliInProcess(args, { env: sb.env });
}

async function assertUsage(args, code) {
  const res = await hm([...args, '--json']);
  assert.equal(res.status, 2, `hm ${args.join(' ')}: ${res.stdout}${res.stderr}`);
  assert.equal(JSON.parse(res.stdout).code, code, `hm ${args.join(' ')}`);
}

// ── 1. version flags are root-only ──────────────────────────────────────────
test('#522 version flags on a subcommand exit 2 with ROOT_ONLY_OPTION', async () => {
  for (const args of [
    ['install', 'nonexistent', '-v'],
    ['update', '--all', '-v'],
    ['status', '-V'],
    ['clean', '--version'],
    ['help', '-v'],
    ['--update', '--version'],
  ]) {
    await assertUsage(args, 'ROOT_ONLY_OPTION');
  }
});

const versionSpellings = ['version', '--version', '-v', '-V'];

test('#1348 all version spellings reject --json in either order with the same usage error', async () => {
  let expected;
  for (const spelling of versionSpellings) {
    for (const args of [[spelling, '--json'], ['--json', spelling]]) {
      const label = `hm ${args.join(' ')}`;
      const res = await hm(args);
      assert.equal(res.status, 2, label);
      assert.equal(res.stderr, '', label);
      const payload = JSON.parse(res.stdout);
      assert.equal(payload.ok, false, label);
      assert.equal(payload.code, 'UNKNOWN_OPTION', label);
      assert.match(payload.error, /--json/, label);
      expected ??= payload;
      assert.deepEqual(payload, expected, label);
    }
  }
});

test('#522 #1348 text version queries keep the fast path and reject unknown flags', async () => {
  for (const args of [...versionSpellings.map((s) => [s]), ['version', '-v'], ['--version', '--plain']]) {
    const startup = analyzeStartup(parseCliArgs(args));
    assert.equal(startup.isPureVersionFastPath, true, args.join(' '));
    assert.equal(startup.shouldSkipConfigLoad, true, args.join(' '));
    const res = await hm(args);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, `hm v${getAppVersion()}\n`);
  }
  await assertUsage(['--version', '--bogus'], 'UNKNOWN_OPTION');
});

test('#522 help describes the version flags as root-only and omits them from subcommand help', async () => {
  const rootHelp = await hm(['--help']);
  assert.equal(rootHelp.status, 0, rootHelp.stderr);
  assert.match(rootHelp.stdout, /--version\s+Show installed hm version \(bare `hm` only\)/);
  const subHelp = await hm(['status', '--help']);
  assert.equal(subHelp.status, 0, subHelp.stderr);
  assert.doesNotMatch(subHelp.stdout, /^\s+(?:-v|-V|--version)\b/m);
});

// ── 2. bare repair is guarded ───────────────────────────────────────────────
test('#522 bare repair/fix off-TTY, --no-input, and --ci fail with MISSING_ARG', async () => {
  for (const args of [['repair'], ['fix'], ['repair', '--no-input'], ['repair', '--ci'], ['repair', '-y']]) {
    await assertUsage(args, 'MISSING_ARG');
  }
});

test('#522 fix alias warns on stderr; repair does not', async () => {
  const fix = await hm(['fix', '--all']);
  assert.equal(fix.status, 0, fix.stderr);
  assert.match(fix.stderr, /`hm fix` is deprecated.*`hm repair`/);
  assert.doesNotMatch(fix.stdout, /deprecated/);
  assert.doesNotMatch((await hm(['repair', '--all'])).stderr, /deprecated/);
  for (const flag of ['-q', '--json']) {
    assert.doesNotMatch((await hm(['fix', '--all', flag])).stderr, /deprecated/, flag);
  }
  const sb = sandbox();
  sb.env.HM_NO_DEPRECATION = '1';
  assert.doesNotMatch((await hm(['fix', '--all'], sb)).stderr, /deprecated/);
});

test('#522 repair -n/--dry-run is accepted off-TTY', async () => {
  for (const args of [['repair', '-n'], ['repair', '--all', '--dry-run'], ['fix', '-n']]) {
    const res = await hm(args);
    assert.equal(res.status, 0, res.stderr);
  }
});

const broken = (id) => ({
  id,
  name: id.toUpperCase(),
  installed: true,
  commands: [id],
  health: 'needs-repair',
  repairAction: { cmd: id, args: ['repair'], label: `${id} repair` },
});

async function repair(argv, { answer = false, interactive = true } = {}) {
  const ctx = createCliContext(parseCliArgs(argv));
  const ran = [];
  const asked = [];
  const out = [];
  const { log } = console;
  const write = process.stderr.write;
  const savedExit = process.exitCode;
  console.log = (line = '') => out.push(String(line));
  process.stderr.write = (chunk) => (out.push(String(chunk)), true);
  try {
    await cmdRepair(ctx, [broken('alpha'), broken('beta')], false, {
      isInteractive: () => interactive,
      promptConfirm: async (q) => (asked.push(q), answer),
      repairHostHarness: async (h) => (ran.push(h.id), { ok: true, code: 0 }),
    });
  } finally {
    console.log = log;
    process.stderr.write = write;
    process.exitCode = savedExit;
  }
  return { ran, asked, out: out.join('\n') };
}

test('#522 bare repair on a TTY prompts and does nothing when declined', async () => {
  const res = await repair(['repair'], { answer: false });
  assert.equal(res.asked.length, 1);
  assert.match(res.asked[0], /2 /);
  assert.deepEqual(res.ran, []);
});

test('#522 bare repair on a TTY repairs after confirmation', async () => {
  const res = await repair(['repair'], { answer: true });
  assert.deepEqual(res.ran, ['alpha', 'beta']);
});

test('#522 -y skips the prompt; explicit <id> and --all never prompt', async () => {
  for (const [argv, expected] of [
    [['repair', '-y'], ['alpha', 'beta']],
    [['repair', '--yes'], ['alpha', 'beta']],
    [['repair', '--all'], ['alpha', 'beta']],
    [['repair', 'beta'], ['beta']],
  ]) {
    const res = await repair(argv);
    assert.deepEqual(res.asked, [], argv.join(' '));
    assert.deepEqual(res.ran, expected, argv.join(' '));
  }
});

test('#522 repair --dry-run lists commands, runs nothing, and logs no activity', async () => {
  const before = readActivityLog().entries.length;
  const res = await repair(['repair', '-n']);
  assert.deepEqual([res.ran, res.asked], [[], []]);
  assert.match(res.out, /alpha repair/);
  assert.match(res.out, /beta repair/);
  const json = await repair(['repair', '--all', '--dry-run', '--json']);
  const payload = JSON.parse(json.out);
  assert.equal(payload.dryRun, true);
  assert.deepEqual(payload.planned.map((p) => p.id), ['alpha', 'beta']);
  assert.equal(readActivityLog().entries.length, before);
});

// ── 3. conflicting operands ─────────────────────────────────────────────────
test('#522 conflicting operands exit 2 before scanning', async () => {
  await assertUsage(['update', 'claude', '--all'], 'CONFLICTING_OPTIONS');
  await assertUsage(['upgrade', 'claude', '--all'], 'CONFLICTING_OPTIONS');
  await assertUsage(['update', 'claude', 'other'], 'UNEXPECTED_ARG');
  await assertUsage(['repair', 'claude', '--all'], 'CONFLICTING_OPTIONS');
  await assertUsage(['repair', 'claude', 'other'], 'UNEXPECTED_ARG');
  await assertUsage(['wsl', '--stop', 'Ubuntu', '--shutdown', '-y'], 'CONFLICTING_OPTIONS');
  await assertUsage(['wsl', '--shutdown', 'Ubuntu', '-y'], 'UNEXPECTED_ARG');
  await assertUsage(['wsl', '--stop', 'Ubuntu', 'Debian', '-y'], 'UNEXPECTED_ARG');
});

// ── 4. help always wins ─────────────────────────────────────────────────────
test('#522 -h/--help wins over malformed and conflicting flags', async () => {
  for (const args of [
    ['--plain', '--json', '--help'],
    ['discover', '--limit', '--help'],
    ['discover', '--limit', 'abc', '-h'],
    ['status', '--theme', '-h'],
    ['status', '--theme', 'no-such-theme', '--help'],
    ['status', '--timeout', 'soon', '--help'],
    ['status', '--bogus', '--help'],
    ['status', '-v', '--help'],
    ['--version', '--bogus', '--help'],
    ['update', 'claude', '--all', '--help'],
    ['wsl', '--stop', '--shutdown', '-h'],
    ['remote', 'wait', '--text', '--help'],
    ['rules', 'sync', '--on-drift', 'nope', '--help'],
    ['help', '--bogus', '--help'],
    ['--mouse', '--no-mouse', '-h'],
  ]) {
    const res = await hm(args);
    assert.equal(res.status, 0, `hm ${args.join(' ')}: ${res.stderr}${res.stdout}`);
    assert.match(res.stdout, /Usage:/i, `hm ${args.join(' ')}`);
  }
});

// ── 5. previews and usage errors are read-only ──────────────────────────────
test('#522 positive control: a normal command migrates the legacy config dir (subprocess E2E)', () => {
  const sb = sandbox({ legacy: true });
  assert.equal(hmSubprocess(['config', 'show'], sb).status, 0);
  assert.equal(fs.existsSync(path.join(sb.currentDir, 'config.json')), true);
});

test('#522 dry-run previews and usage errors never migrate or write activity', async () => {
  for (const args of [
    ['clean', '--dry-run'],
    ['clean', '-n'],
    ['dedupe', '-n'],
    ['repair', '-n'],
    ['doctor', '--fix', '-n'],
    ['backup', 'restore', 'no-such-snapshot', '-n'],
    ['wsl', '--shutdown', '-n'],
    ['update', 'claude', '--all'],
    ['update', 'claude', 'other'],
    ['config', 'no-color', 'on', 'off'],
    ['discover', 'feeds', 'disable', 'hackernews', 'github-breakouts'],
    ['repair'],
    ['status', '--bogus'],
    ['no-such-command'],
    ['clean', '-v'],
  ]) {
    const sb = sandbox({ legacy: true });
    await hm(args, sb);
    assert.equal(fs.existsSync(path.join(sb.legacyDir, 'config.json')), true, `hm ${args.join(' ')} moved legacy config`);
    assert.equal(fs.existsSync(sb.currentDir), false, `hm ${args.join(' ')} created the config dir`);
  }
});

for (const json of [false, true]) {
  test(`#1347 ${json ? 'JSON' : 'human'}: reject surplus settings and feed targets before any write`, async () => {
    const sb = sandbox();
    sb.env.HM_CONFIG_DIR = sb.currentDir;
    sb.env.HM_CACHE_DIR = sb.env.XDG_CACHE_HOME;
    sb.env.HM_NO_AUTO_BACKUP = '1';
    const run = (args) => hm(json ? [...args, '--json'] : args, sb);
    for (const args of [
      ['config', 'no-color', 'off'],
      ['config', 'timeout', '15s'],
      ['config', 'pin', 'claude', '1.2.3'],
      ['config', 'keybindings', 'doctor.askAgent', 'z'],
      ['discover', 'feeds', 'enable', 'hackernews'],
      ['discover', 'feeds', 'enable', 'github-breakouts'],
    ]) {
      const res = await run(args);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      if (json) assert.equal(JSON.parse(res.stdout).ok, true);
    }
    const file = path.join(sb.currentDir, 'config.json');
    const before = fs.readFileSync(file, 'utf8');
    const saved = JSON.parse(before);
    assert.equal(saved.noColor, false);
    assert.equal(saved.networkTimeout, 15000);
    assert.equal(saved.pinnedVersions.claude, '1.2.3');
    assert.equal(saved.keybindings['doctor.askAgent'], 'z');
    assert.equal(saved.discover.feeds.hackernews, true);
    assert.equal(saved.discover.feeds['github-breakouts'], true);

    for (const args of [
      ['config', 'no-color', 'on', 'off'],
      ['config', 'timeout', '5s', '30s'],
      ['config', 'pin', 'claude', 'off', 'extra'],
      ['config', 'keybindings', 'doctor.askAgent', 'default', 'extra'],
      ['config', 'keybindings', 'reset', 'extra'],
      ['discover', 'feeds', 'disable', 'hackernews', 'github-breakouts'],
      ['config', 'discover', 'disable', 'hackernews', 'github-breakouts'],
    ]) {
      const res = await run(args);
      assert.equal(res.status, 2, args.join(' '));
      if (json) {
        const error = JSON.parse(res.stdout);
        assert.equal(error.ok, false);
        assert.equal(error.code, 'UNEXPECTED_ARG');
        assert.match(error.hint, /^hm /);
      } else {
        assert.match(res.stderr, /Code: UNEXPECTED_ARG/);
        assert.match(res.stderr, /Usage:/);
      }
      assert.equal(fs.readFileSync(file, 'utf8'), before, args.join(' '));
    }
  });
}

test('#1347 check each settings argument limit without echoing surplus input', async () => {
  const { validateInvocation } = await import('../src/cli/safety.js');
  const { findCommandSpec } = await import('../src/cli/shared.js');
  for (const args of [
    ['config', 'show'], ['config', 'reset'], ['config', 'purge'],
    ['config', 'NoColor', 'on'], ['config', 'network-timeout', '5s'], ['config', 'ui.tabs.doctor', 'on'],
    ['config', 'ignore', 'copilot', 'off'], ['config', 'ignored', 'copilot', 'on'],
    ['config', 'keybindings', 'doctor.askAgent', 'default'], ['config', 'keybindings', 'RESET'],
    ['config', 'skill-pins', 'clear'], ['config', 'pinned-skill-overrides', 'remove', 'pdf'],
    ['config', 'backup', 'retention', 'daily', '10'], ['config', 'backup.retention', 'daily', '10'],
    ['config', 'backup-retention', 'daily', '10'], ['config', 'backup', 'cap', '100mb'],
    ['config', 'discover-feeds', ' enable ', 'hackernews'], ['config', 'discover', 'reset'],
    ['config', 'discover.feeds.hackernews', 'off'],
    ['discover', 'feeds', 'list'], ['discover', 'feeds', 'ENABLE', 'hackernews'],
    ['discover', 'feeds', 'refresh', 'hackernews'], ['discover', 'feeds', 'remove', 'team'],
    ['discover', 'feeds', 'add', 'https://example.com/feed.json', 'team'],
  ]) {
    const { cmd, flags, positional } = parseCliArgs(args);
    const validate = (values) => validateInvocation(findCommandSpec(cmd), flags, values);
    assert.doesNotThrow(() => validate(positional), args.join(' '));
    assert.throws(() => validate([...positional, 'private-value']), (err) => {
      assert.equal(err.exitCode, 2);
      assert.equal(err.code, 'UNEXPECTED_ARG');
      assert.doesNotMatch([err.message, err.hint, err.usage].join(' '), /private-value/);
      return true;
    }, args.join(' '));
  }
});

test('#715 doctor fix previews probe a trusted LSP without creating config or cache directories', () => {
  // LSP discovery also checks system bin dirs. Limit this CLI installation to the fixture LSP.
  const install = path.join(ROOT, 'install');
  const repo = path.dirname(path.dirname(BIN));
  for (const name of ['package.json', 'bin', 'src', 'catalog']) {
    fs.cpSync(path.join(repo, name), path.join(install, name), { recursive: true });
  }
  const catalogPath = path.join(install, 'catalog', 'registry.json');
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  catalog.lsps = catalog.lsps.filter((entry) => entry.checkCmd === 'gopls');
  fs.writeFileSync(catalogPath, JSON.stringify(catalog));

  for (const [flag, legacy] of [['-n', true], ['--dry-run', false]]) {
    const sb = sandbox({ legacy });
    const bin = path.join(sb.home, 'bin');
    fs.mkdirSync(bin);
    const windows = process.platform === 'win32';
    const probe = windows
      ? '@echo off\r\nif not "%~1"=="version" exit /b 1\r\necho probed>"%USERPROFILE%\\probe.log"\r\necho gopls v1.2.3\r\n'
      : '#!/bin/sh\n[ "$1" = version ] || exit 1\necho probed > "$HOME/probe.log"\necho gopls v1.2.3\n';
    fs.writeFileSync(path.join(bin, windows ? 'gopls.cmd' : 'gopls'), probe, { mode: 0o700 });
    // Use only the fixture on PATH, including on Windows where PATH keys ignore case.
    for (const k of Object.keys(sb.env)) {
      if (k.toLowerCase() === 'path') delete sb.env[k];
    }
    sb.env.PATH = bin;
    sb.env.HM_OFFLINE = '0';
    delete sb.env.HM_CACHE_DIR;
    delete sb.env.HM_SANDBOX_ROOT;
    const res = spawnSync(process.execPath, [path.join(install, 'bin', 'hm.js'), 'doctor', '--fix', flag, '--json'], {
      cwd: install, env: sb.env, encoding: 'utf8', timeout: 60_000,
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(JSON.parse(res.stdout).dryRun, true);
    assert.equal(fs.readFileSync(path.join(sb.home, 'probe.log'), 'utf8').trim(), 'probed');
    assert.equal(fs.existsSync(sb.currentDir), false);
    assert.equal(fs.existsSync(path.join(sb.env.XDG_CACHE_HOME, 'harness-mgr')), false);
    if (legacy) {
      assert.deepEqual(fs.readdirSync(sb.legacyDir), ['config.json']);
      assert.equal(fs.readFileSync(path.join(sb.legacyDir, 'config.json'), 'utf8'), '{"density":"compact"}\n');
    } else {
      assert.equal(fs.existsSync(sb.legacyDir), false);
    }
  }
});

test('#715 registry fallback leaves legacy config in place during LSP scans and fix planning', () => {
  for (const script of [
    "const { scanLsps } = await import('./src/ecosystem/lsps.js'); scanLsps({ skipCacheWrite: true, pathEnv: '' });",
    "const { planDoctorFix } = await import('./src/doctor-fixers.js'); await planDoctorFix({ kind: 'toolchain', toolchain: { name: 'go' } });",
  ]) {
    const sb = sandbox({ legacy: true });
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.dirname(path.dirname(BIN)), env: sb.env, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(path.join(sb.legacyDir, 'config.json')), true);
    assert.equal(fs.existsSync(sb.currentDir), false);
  }
});

test('#522 clean -n with leftovers appends nothing to activity.jsonl', async () => {
  const sb = sandbox();
  sb.env.HM_CONFIG_DIR = sb.currentDir;
  const created = await hm(['backup', 'create', '--json'], sb);
  assert.equal(created.status, 0, created.stderr);
  const logPath = path.join(sb.currentDir, 'activity.jsonl');
  const before = fs.readFileSync(logPath, 'utf8');
  const id = JSON.parse(created.stdout).snapshot.id;
  for (const args of [['backup', 'restore', id, '-n'], ['clean', '-n']]) {
    const res = await hm(args, sb);
    assert.equal(res.status, 0, res.stderr);
  }
  assert.equal(fs.readFileSync(logPath, 'utf8'), before);
});

test('#522 backup restore -n previews a snapshot still in the legacy store without migrating it', async () => {
  const sb = sandbox({ legacy: true });
  const store = path.join(sb.legacyDir, 'backups');
  const target = path.join(sb.home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '{}\n');
  const created = await hm(['backup', 'create', '--json'], { ...sb, env: { ...sb.env, HM_CONFIG_DIR: sb.legacyDir } });
  assert.equal(created.status, 0, created.stderr);
  const id = JSON.parse(created.stdout).snapshot.id;
  assert.equal(fs.existsSync(store), true);
  const res = await hm(['backup', 'restore', id, '-n'], sb);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(store), true);
  assert.equal(fs.existsSync(sb.currentDir), false);
});

test('#522 on a TTY, bare repair that cannot prompt is still a read-only usage error', async () => {
  const { isUsageErrorInvocation } = await import('../src/cli/safety.js');
  const streams = [process.stdin, process.stdout, process.stderr];
  const saved = streams.map((s) => Object.getOwnPropertyDescriptor(s, 'isTTY'));
  const savedCi = process.env.CI;
  delete process.env.CI;
  try {
    for (const s of streams) Object.defineProperty(s, 'isTTY', { value: true, configurable: true });
    const probe = (...argv) => isUsageErrorInvocation(parseCliArgs(argv));
    for (const flag of ['--no-input', '--ci', '--json']) {
      assert.equal(probe('repair', flag), true, flag);
    }
    assert.equal(probe('repair'), false);
    assert.equal(probe('repair', '--json', '-y'), false);
  } finally {
    streams.forEach((s, i) => {
      if (saved[i]) Object.defineProperty(s, 'isTTY', saved[i]);
      else delete s.isTTY;
    });
    if (savedCi !== undefined) process.env.CI = savedCi;
  }
});

test('#522 previews read settings still in the legacy config.json', () => {
  const sb = sandbox({ legacy: true });
  const script = `const { loadConfigReadOnly } = await import(${JSON.stringify(new URL('../src/config.js', import.meta.url).href)});
console.log(loadConfigReadOnly().density);`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: sb.env });
  assert.equal(res.stdout.trim(), 'compact', res.stderr);
  assert.equal(fs.existsSync(sb.currentDir), false);
});
