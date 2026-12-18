import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-522-'));
process.env.HM_CONFIG_DIR = path.join(ROOT, 'in-process');
const { cmdRepair } = await import('../src/cli/doctor.js');
const { parseCliArgs, createCliContext } = await import('../src/cli/shared.js');
const { readActivityLog } = await import('../src/activity-log.js');

after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hm.js');
let seq = 0;

/** Isolated HOME with default (non-overridden) config dirs, so legacy migration is observable. */
function sandbox({ legacy = false } = {}) {
  const dir = path.join(ROOT, `sb-${++seq}`);
  const home = path.join(dir, 'home');
  const cfgBase = path.join(dir, 'config');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cfgBase, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: cfgBase,
    XDG_CACHE_HOME: path.join(dir, 'cache'),
    LOCALAPPDATA: cfgBase,
    APPDATA: cfgBase,
    HM_DISABLE_HOST_DISCOVERY: '1',
    NO_COLOR: '1',
  };
  for (const k of ['HM_NO_DEPRECATION', 'HM_CONFIG_DIR', 'HM_BACKUP_DIR', 'HM_THEME', 'HM_TIMEOUT', 'FORCE_COLOR']) delete env[k];
  const legacyDir = path.join(cfgBase, 'harness-manager');
  const currentDir = path.join(cfgBase, 'harness-mgr');
  if (legacy) {
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'config.json'), '{"density":"compact"}\n', { mode: 0o600 });
  }
  return { env, home, legacyDir, currentDir };
}

function hm(args, sb = sandbox()) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: sb.env, timeout: 60_000 });
}

function assertUsage(args, code) {
  const res = hm([...args, '--json']);
  assert.equal(res.status, 2, `hm ${args.join(' ')}: ${res.stdout}${res.stderr}`);
  assert.equal(JSON.parse(res.stdout).code, code, `hm ${args.join(' ')}`);
}

// ── 1. version flags are root-only (-v is now --verbose in v3.0.0 #525) ──────
test('#522/#525 version flags (-V/--version) on a subcommand exit 2 with ROOT_ONLY_OPTION', () => {
  for (const args of [
    ['install', 'nonexistent', '-V'],
    ['update', '--all', '-V'],
    ['status', '-V'],
    ['clean', '--version'],
    ['help', '-V'],
    ['--update', '--version'],
  ]) {
    assertUsage(args, 'ROOT_ONLY_OPTION');
  }
});

test('#522/#525 root --version/-V still works and rejects unknown flags', () => {
  for (const args of [['--version'], ['-V'], ['version'], ['version', '-V']]) {
    const res = hm(args);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^hm v\d/);
  }
  assertUsage(['--version', '--bogus'], 'UNKNOWN_OPTION');
});

test('#522 help describes the version flags as root-only and omits them from subcommand help', () => {
  const rootHelp = hm(['--help']);
  assert.equal(rootHelp.status, 0, rootHelp.stderr);
  assert.match(rootHelp.stdout, /--version\s+Show installed hm version \(bare `hm` only\)/);
  const subHelp = hm(['status', '--help']);
  assert.equal(subHelp.status, 0, subHelp.stderr);
  assert.match(subHelp.stdout, /^\s+-v\s+Enable verbose/m);
  assert.doesNotMatch(subHelp.stdout, /^\s+(?:-V|--version)\b/m);
});

// ── 2. bare repair requires explicit <id|--all> and fix alias is retired ─────
test('#522/#525 bare repair fails with MISSING_ARG and retired fix alias fails with UNKNOWN_COMMAND', () => {
  for (const args of [['repair'], ['repair', '--no-input'], ['repair', '--ci'], ['repair', '-y'], ['repair', '-n']]) {
    assertUsage(args, 'MISSING_ARG');
  }
  assertUsage(['fix'], 'UNKNOWN_COMMAND');
  assertUsage(['fix', '--all'], 'UNKNOWN_COMMAND');
});

test('#522/#525 repair --all -n/--dry-run is accepted off-TTY', () => {
  for (const args of [['repair', '--all', '-n'], ['repair', '--all', '--dry-run']]) {
    const res = hm(args);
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

test('#522/#525 bare repair throws MISSING_ARG even on a TTY', async () => {
  await assert.rejects(
    () => repair(['repair'], { answer: true, interactive: true }),
    (err) => err?.exitCode === 2 && err?.code === 'MISSING_ARG'
  );
  await assert.rejects(
    () => repair(['repair', '-y'], { answer: true, interactive: true }),
    (err) => err?.exitCode === 2 && err?.code === 'MISSING_ARG'
  );
});

test('#522/#525 explicit <id> and --all repair without prompting', async () => {
  for (const [argv, expected] of [
    [['repair', '--all'], ['alpha', 'beta']],
    [['repair', '--all', '-y'], ['alpha', 'beta']],
    [['repair', 'beta'], ['beta']],
  ]) {
    const res = await repair(argv);
    assert.deepEqual(res.asked, [], argv.join(' '));
    assert.deepEqual(res.ran, expected, argv.join(' '));
  }
});

test('#522/#525 repair --all --dry-run lists commands, runs nothing, and logs no activity', async () => {
  const before = readActivityLog().entries.length;
  const res = await repair(['repair', '--all', '-n']);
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
test('#522/#525 conflicting operands exit 2 before scanning', () => {
  assertUsage(['update', 'claude', '--all'], 'CONFLICTING_OPTIONS');
  assertUsage(['upgrade', 'claude', '--all'], 'UNKNOWN_COMMAND');
  assertUsage(['update', 'claude', 'other'], 'UNEXPECTED_ARG');
  assertUsage(['repair', 'claude', '--all'], 'CONFLICTING_OPTIONS');
  assertUsage(['repair', 'claude', 'other'], 'UNEXPECTED_ARG');
  assertUsage(['wsl', '--stop', 'Ubuntu', '--shutdown', '-y'], 'CONFLICTING_OPTIONS');
  assertUsage(['wsl', '--shutdown', 'Ubuntu', '-y'], 'UNEXPECTED_ARG');
  assertUsage(['wsl', '--stop', 'Ubuntu', 'Debian', '-y'], 'UNEXPECTED_ARG');
});

// ── 4. help always wins ─────────────────────────────────────────────────────
test('#522 -h/--help wins over malformed and conflicting flags', () => {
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
    const res = hm(args);
    assert.equal(res.status, 0, `hm ${args.join(' ')}: ${res.stderr}${res.stdout}`);
    assert.match(res.stdout, /Usage:/i, `hm ${args.join(' ')}`);
  }
});

// ── 5. previews and usage errors are read-only ──────────────────────────────
test('#522 positive control: a normal command migrates the legacy config dir', () => {
  const sb = sandbox({ legacy: true });
  assert.equal(hm(['config', 'show'], sb).status, 0);
  assert.equal(fs.existsSync(path.join(sb.currentDir, 'config.json')), true);
});

test('#522 dry-run previews and usage errors never migrate or write activity', () => {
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
    ['repair'],
    ['status', '--bogus'],
    ['no-such-command'],
    ['clean', '-V'],
  ]) {
    const sb = sandbox({ legacy: true });
    hm(args, sb);
    assert.equal(fs.existsSync(path.join(sb.legacyDir, 'config.json')), true, `hm ${args.join(' ')} moved legacy config`);
    assert.equal(fs.existsSync(sb.currentDir), false, `hm ${args.join(' ')} created the config dir`);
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

test('#522 clean -n with leftovers appends nothing to activity.jsonl', () => {
  const sb = sandbox();
  sb.env.HM_CONFIG_DIR = sb.currentDir;
  const created = hm(['backup', 'create', '--json'], sb);
  assert.equal(created.status, 0, created.stderr);
  const logPath = path.join(sb.currentDir, 'activity.jsonl');
  const before = fs.readFileSync(logPath, 'utf8');
  const id = JSON.parse(created.stdout).snapshot.id;
  for (const args of [['backup', 'restore', id, '-n'], ['clean', '-n']]) {
    const res = hm(args, sb);
    assert.equal(res.status, 0, res.stderr);
  }
  assert.equal(fs.readFileSync(logPath, 'utf8'), before);
});

test('#522 backup restore -n previews a snapshot still in the legacy store without migrating it', () => {
  const sb = sandbox({ legacy: true });
  const store = path.join(sb.legacyDir, 'backups');
  const target = path.join(sb.home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '{}\n');
  const created = hm(['backup', 'create', '--json'], { ...sb, env: { ...sb.env, HM_CONFIG_DIR: sb.legacyDir } });
  assert.equal(created.status, 0, created.stderr);
  const id = JSON.parse(created.stdout).snapshot.id;
  assert.equal(fs.existsSync(store), true);
  const res = hm(['backup', 'restore', id, '-n'], sb);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(store), true);
  assert.equal(fs.existsSync(sb.currentDir), false);
});

test('#522/#525 on a TTY, bare repair is always a read-only usage error', async () => {
  const { isUsageErrorInvocation } = await import('../src/cli/safety.js');
  const streams = [process.stdin, process.stdout, process.stderr];
  const saved = streams.map((s) => Object.getOwnPropertyDescriptor(s, 'isTTY'));
  const savedCi = process.env.CI;
  delete process.env.CI;
  try {
    for (const s of streams) Object.defineProperty(s, 'isTTY', { value: true, configurable: true });
    const probe = (...argv) => isUsageErrorInvocation(parseCliArgs(argv));
    for (const args of [['repair'], ['repair', '--no-input'], ['repair', '--ci'], ['repair', '--json'], ['repair', '--json', '-y'], ['repair', '-n']]) {
      assert.equal(probe(...args), true, args.join(' '));
    }
    assert.equal(probe('repair', '--all'), false);
    assert.equal(probe('repair', 'hermes'), false);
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
