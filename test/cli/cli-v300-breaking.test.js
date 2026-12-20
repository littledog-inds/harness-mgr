import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  parseCliArgs,
  createCliContext,
  findCommandSpec,
  findConflictingFlags,
  validateFlagsForSpec,
  validateLimitValue,
  createUnknownCommandError,
  RETIRED_COMMAND_ALIASES,
} from '../../src/cli/shared.js';
import { validateInvocation, warnDeprecated } from '../../src/cli/safety.js';
import { analyzeStartup } from '../../src/cli/dispatch.js';
import {
  generatePwshCompletion,
  generateBashCompletion,
  generateZshCompletion,
  generateFishCompletion,
} from '../../src/cli/completion.js';
import { isPidAlive } from '../../src/fs-safe.js';
import { readAndParseDoctorBundle } from '../../src/doctor-bundle.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BIN_PATH = path.join(ROOT_DIR, 'bin', 'hm.js');

function makeIsolatedEnv(baseDir, extra = {}) {
  const homeDir = path.join(baseDir, 'home');
  const cfgDir = path.join(baseDir, 'config');
  const cacheDir = path.join(baseDir, 'cache');
  const stateDir = path.join(baseDir, 'state');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  return {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: cfgDir,
    XDG_CACHE_HOME: cacheDir,
    XDG_STATE_HOME: stateDir,
    APPDATA: cfgDir,
    LOCALAPPDATA: cacheDir,
    HM_CONFIG_DIR: path.join(cfgDir, 'harness-mgr'),
    HM_CACHE_DIR: path.join(cacheDir, 'harness-mgr'),
    HM_NO_TELEMETRY: '1',
    NO_COLOR: '1',
    CI: '1',
    ...extra,
  };
}

function runHm(args, opts = {}) {
  const { env, cwd = ROOT_DIR, input } = opts;
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env: env || { ...process.env, HM_NO_TELEMETRY: '1', NO_COLOR: '1', CI: '1' },
    encoding: 'utf8',
    timeout: 20_000,
    ...(input !== undefined ? { input } : {}),
  });
}

test('#525: -v/--verbose maps to verbose mode while -V/--version stay root-only version flags', () => {
  const parsedShort = parseCliArgs(['status', '-v', '--json']);
  assert.equal(parsedShort.flags.has('-v'), true);
  assert.equal(createCliContext(parsedShort).verboseMode, true);

  const parsedLong = parseCliArgs(['status', '--verbose']);
  assert.equal(parsedLong.flags.has('--verbose'), true);
  assert.equal(createCliContext(parsedLong).verboseMode, true);

  const verShort = runHm(['-V']);
  assert.equal(verShort.status, 0, verShort.stderr);
  assert.match(verShort.stdout.trim(), /^hm v\d+\.\d+\.\d+/);

  const verLong = runHm(['--version']);
  assert.equal(verLong.status, 0, verLong.stderr);
  assert.equal(verLong.stdout.trim(), verShort.stdout.trim());

  const subVerShort = runHm(['status', '-V']);
  assert.equal(subVerShort.status, 2);
  assert.match(subVerShort.stderr, /ROOT_ONLY_OPTION/);

  const subVerLong = runHm(['doctor', '--version']);
  assert.equal(subVerLong.status, 2);
  assert.match(subVerLong.stderr, /ROOT_ONLY_OPTION/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-525-verbose-'));
  try {
    const env = makeIsolatedEnv(tmp);
    const res = runHm(['log', '-v', '--json'], { env });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(Array.isArray(parsed.entries), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#525: retired aliases (fix, sync, upgrade, diagnostics) fail with exit 2 and v3.0.0 migration hints', () => {
  assert.deepEqual(Object.keys(RETIRED_COMMAND_ALIASES).sort(), ['diagnostics', 'fix', 'sync', 'upgrade']);
  for (const [alias, expectedHintRe] of [
    ['fix', /hm repair <id\|--all>.*hm doctor fix/i],
    ['sync', /hm refresh/i],
    ['upgrade', /hm update/i],
    ['diagnostics', /hm bug-report/i],
  ]) {
    assert.equal(findCommandSpec(alias), null, `retired alias ${alias} must not resolve`);
    const err = createUnknownCommandError(alias);
    assert.equal(err.exitCode, 2);
    assert.equal(err.code, 'UNKNOWN_COMMAND');
    assert.match(err.hint || '', expectedHintRe);

    const cli = runHm([alias]);
    assert.equal(cli.status, 2, `hm ${alias} should exit 2`);
    assert.match(cli.stderr, expectedHintRe);
  }

  // #518 removed self-update with its own migration hint.
  assert.equal(findCommandSpec('self-update'), null);
  assert.equal(createUnknownCommandError('self-update').details.suggestion, 'hm update');
});

test('#525: bare `hm repair` requires explicit <id|--all> unconditionally', () => {
  for (const args of [
    ['repair'],
    ['repair', '--dry-run'],
    ['repair', '--yes'],
    ['repair', '--json'],
  ]) {
    const res = runHm(args);
    assert.equal(res.status, 2, `expected exit 2 for hm ${args.join(' ')}`);
    assert.match(`${res.stdout}\n${res.stderr}`, /<id\|--all>|--all/i);
  }

  const parsedAll = parseCliArgs(['repair', '--all', '--dry-run']);
  const spec = findCommandSpec('repair');
  assert.doesNotThrow(() => validateInvocation(spec, parsedAll.flags, parsedAll.positional, parsedAll.cliFormat));
});

test('#525: promoted noun-verb subcommands (`doctor fix`, `log clear`, `wsl stop/shutdown`) and deprecation notices', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-525-subactions-'));
  try {
    const env = makeIsolatedEnv(tmp);

    // 1. hm log clear (clean, no deprecation) vs hm log --clear (deprecated) vs conflict
    const logClear = runHm(['log', 'clear', '--yes'], { env });
    assert.equal(logClear.status, 0, logClear.stderr);
    assert.doesNotMatch(logClear.stderr, /deprecated/i);

    const logClearLegacy = runHm(['log', '--clear', '--yes'], { env });
    assert.equal(logClearLegacy.status, 0, logClearLegacy.stderr);
    assert.match(logClearLegacy.stderr, /deprecated.*hm log clear/i);

    const logClearQuiet = runHm(['log', '--clear', '--yes', '-q'], { env });
    assert.equal(logClearQuiet.status, 0, logClearQuiet.stderr);
    assert.equal(logClearQuiet.stderr.trim(), '');

    const logClearNoDep = runHm(['log', '--clear', '--yes'], {
      env: { ...env, HM_NO_DEPRECATION: '1' },
    });
    assert.equal(logClearNoDep.status, 0, logClearNoDep.stderr);
    assert.equal(logClearNoDep.stderr.trim(), '');

    const logClearConflict = runHm(['log', 'clear', '--clear', '--yes'], { env });
    assert.equal(logClearConflict.status, 2);
    assert.match(logClearConflict.stderr, /cannot be combined/i);

    // 2. hm doctor fix conflict & validation
    const docFixConflict = runHm(['doctor', 'fix', '--fix', '--dry-run'], { env });
    assert.equal(docFixConflict.status, 2);
    assert.match(docFixConflict.stderr, /cannot be combined/i);

    const docFixPathConflict = runHm(['doctor', 'fix', '--fix-path', '--dry-run'], { env });
    assert.equal(docFixPathConflict.status, 2);
    assert.match(docFixPathConflict.stderr, /cannot be combined/i);

    // 3. hm wsl stop <distro> & hm wsl shutdown validation
    const wslSpec = findCommandSpec('wsl');
    const parsedStop = parseCliArgs(['wsl', 'stop', 'Ubuntu']);
    assert.doesNotThrow(() => validateInvocation(wslSpec, parsedStop.flags, parsedStop.positional, parsedStop.cliFormat));

    const parsedShutdown = parseCliArgs(['wsl', 'shutdown']);
    assert.doesNotThrow(() =>
      validateInvocation(wslSpec, parsedShutdown.flags, parsedShutdown.positional, parsedShutdown.cliFormat)
    );

    const parsedStopMissing = parseCliArgs(['wsl', 'stop']);
    assert.throws(
      () => validateInvocation(wslSpec, parsedStopMissing.flags, parsedStopMissing.positional, parsedStopMissing.cliFormat),
      (err) => err.exitCode === 2 && err.code === 'MISSING_ARG'
    );

    const parsedShutdownExtra = parseCliArgs(['wsl', 'shutdown', 'Ubuntu']);
    assert.throws(
      () => validateInvocation(wslSpec, parsedShutdownExtra.flags, parsedShutdownExtra.positional, parsedShutdownExtra.cliFormat),
      (err) => err.exitCode === 2 && err.code === 'UNEXPECTED_ARG'
    );

    for (const conflictArgs of [
      ['wsl', 'stop', 'Ubuntu', '--stop'],
      ['wsl', 'shutdown', '--stop'],
      ['wsl', 'stop', 'Ubuntu', '--scan'],
      ['wsl', 'shutdown', '--scan'],
      ['wsl', '--stop', 'Ubuntu', '--scan'],
    ]) {
      const p = parseCliArgs(conflictArgs);
      assert.throws(
        () => validateInvocation(wslSpec, p.flags, p.positional, p.cliFormat),
        (err) => err.exitCode === 2 && err.code === 'CONFLICTING_OPTIONS',
        `expected CONFLICTING_OPTIONS for: hm ${conflictArgs.join(' ')}`
      );
    }

    // warnDeprecated helper respects --json, --plain, --format json|plain, -q/--quiet, HM_NO_DEPRECATION=1
    const origWrite = process.stderr.write.bind(process.stderr);
    const captured = [];
    process.stderr.write = (chunk) => {
      captured.push(String(chunk));
      return true;
    };
    try {
      warnDeprecated(new Set(), 'use `hm wsl stop <distro>`');
      assert.equal(captured.length, 1);
      assert.match(captured[0], /use `hm wsl stop <distro>`/);

      warnDeprecated(new Set(['--json']), 'muted');
      warnDeprecated(new Set(['--plain']), 'muted');
      warnDeprecated(new Set(['-q']), 'muted');
      warnDeprecated(new Set(['--quiet']), 'muted');
      warnDeprecated(new Set(), 'muted', 'json');
      warnDeprecated(new Set(), 'muted', 'plain');
      assert.equal(captured.length, 1);
    } finally {
      process.stderr.write = origWrite;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#525: --limit 0 is retired with migration hint to --limit all across commands', () => {
  for (const zero of ['0', '-0', '00']) {
    const res = validateLimitValue(zero, 'hm log --limit all');
    assert.equal(res.ok, false);
    assert.equal(res.error?.exitCode, 2);
    assert.equal(res.error?.code, 'INVALID_OPTION');
    assert.match(res.error?.hint || '', /--limit all/);
  }
  const allRes = validateLimitValue('all');
  assert.equal(allRes.ok, true);
  assert.equal(allRes.all, true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-525-limit-'));
  try {
    const env = makeIsolatedEnv(tmp);
    for (const args of [
      ['log', '--limit', '0'],
      ['log', '--limit=0'],
      ['discover', '--limit', '0', '--offline'],
      ['backup', 'log', '--limit', '0'],
    ]) {
      const cli = runHm(args, { env });
      assert.equal(cli.status, 2, `hm ${args.join(' ')} should exit 2`);
      assert.match(cli.stderr, /--limit all/i);
    }

    const logAll = runHm(['log', '--limit', 'all', '--json'], { env });
    assert.equal(logAll.status, 0, logAll.stderr);
    assert.equal(Array.isArray(JSON.parse(logAll.stdout).entries), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#525: launch --session is renamed to --new-session with migration hint', () => {
  const launchSpec = findCommandSpec('launch');
  const pOld = parseCliArgs(['launch', 'claude', '--session']);
  assert.throws(
    () => validateFlagsForSpec(launchSpec, pOld.flags, pOld.positional),
    (err) => err.exitCode === 2 && err.code === 'UNKNOWN_OPTION' && /--new-session/.test(err.hint || '')
  );

  const cliOld = runHm(['launch', 'claude', '--session']);
  assert.equal(cliOld.status, 2);
  assert.match(cliOld.stderr, /--new-session/);

  // Prefix flag order (`hm --session launch claude`) preserves the --new-session migration hint
  const cliPrefix = runHm(['--session', 'launch', 'claude']);
  assert.equal(cliPrefix.status, 2);
  assert.match(cliPrefix.stderr, /--new-session/);

  const pNew = parseCliArgs(['launch', 'claude', '--new-session']);
  assert.doesNotThrow(() => validateFlagsForSpec(launchSpec, pNew.flags, pNew.positional));
});

test('#525: --format unifies text/json/plain and rejects conflicts with exit 2', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-525-format-'));
  try {
    const env = makeIsolatedEnv(tmp);
    const asJson = runHm(['log', '--format', 'json'], { env });
    assert.equal(asJson.status, 0, asJson.stderr);
    assert.equal(Array.isArray(JSON.parse(asJson.stdout).entries), true);

    const asPlain = runHm(['sessions', '--format', 'plain'], { env });
    assert.equal(asPlain.status, 0, asPlain.stderr);
    assert.doesNotMatch(asPlain.stdout, /\x1b\[/);

    // backup verify accepts normalized --format json and --format text
    const bvJson = runHm(['backup', 'verify', '--format', 'json'], { env });
    assert.equal(bvJson.status, 0, bvJson.stderr);
    assert.equal(JSON.parse(bvJson.stdout).healthy, true);

    const bvText = runHm(['backup', 'verify', '--format', 'text'], { env });
    assert.equal(bvText.status, 0, bvText.stderr);

    // Startup read-only classification skips config migration for read-only/error invocations
    for (const argv of [
      ['setup', '--format', 'json'],
      ['--format', 'yaml'],
      ['--format', 'json', '--plain'],
      ['doctor', 'fix', '--fix'],
      ['log', 'clear', '--clear'],
      ['remote', 'spawn', '--dry-run'],
      ['remote', 'animate', '-', '--dry-run', '-o', 'out.svg'],
      ['remote', 'replay', '-', '--yes', '-n'],
    ]) {
      const startup = analyzeStartup(parseCliArgs(argv));
      assert.equal(startup.shouldSkipConfigLoad, true, `expected shouldSkipConfigLoad for: hm ${argv.join(' ')}`);
    }

    for (const bad of [
      ['log', '--format', 'plain'],
      ['sessions', '--format', 'json', '--plain'],
      ['sessions', '--format', 'plain', '--json'],
      ['log', '--format', 'text', '--json'],
      ['sessions', '--format', 'text', '--plain'],
      ['log', '--format', 'yaml'],
      ['doctor', '--format', 'md', '--json'],
      ['doctor', '--format', 'github', '--json'],
      ['--format', 'yaml'],
      ['--format', 'json', '--plain'],
    ]) {
      const cli = runHm(bad, { env });
      assert.equal(cli.status, 2, `hm ${bad.join(' ')} should exit 2`);
    }

    // Registration accepts output flags, but the stdio server reserves stdout for MCP.
    for (const argv of [['install', 'mcp-hm'], ['uninstall', 'mcp-hm'], ['mcp-server', 'verify']]) {
      const p = parseCliArgs([...argv, '--all-harnesses', '--format', 'json']);
      assert.doesNotThrow(() => validateInvocation(findCommandSpec(p.cmd), p.flags, p.positional, p.cliScope, p.cliFormat));
    }
    const server = parseCliArgs(['mcp-server', '--format', 'json']);
    assert.throws(() => validateInvocation(findCommandSpec(server.cmd), server.flags, server.positional, server.cliScope, server.cliFormat), { exitCode: 2 });

    // doctor retains text|json|github|md and repro retains ps1|sh|dockerfile
    const docSpec = findCommandSpec('doctor');
    for (const fmt of ['text', 'json', 'github', 'md']) {
      const p = parseCliArgs(['doctor', '--format', fmt]);
      assert.doesNotThrow(() => validateInvocation(docSpec, p.flags, p.positional, p.cliFormat));
    }
    const reproSpec = findCommandSpec('repro');
    for (const fmt of ['ps1', 'sh', 'dockerfile']) {
      const p = parseCliArgs(['repro', 'apply', 'bundle.json', '--format', fmt]);
      assert.doesNotThrow(() => validateInvocation(reproSpec, p.flags, p.positional, p.cliFormat));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#525: -o/--output handles `-` (stdout/stdin) and `./-` (literal file `-`) consistently', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-525-dash-'));
  try {
    const env = makeIsolatedEnv(tmp);

    // 1. repro capture --single-file -o - -> stdout JSON (and --ascii preserves JSON quotes)
    const reproStdout = runHm(['repro', 'capture', '--single-file', '-o', '-', '--ascii', '--note', '\u201ctest\u201d'], {
      env,
      cwd: tmp,
    });
    assert.equal(reproStdout.status, 0, reproStdout.stderr);
    const reproBundle = JSON.parse(reproStdout.stdout);
    assert.ok(reproBundle.schemaVersion >= 1);
    assert.equal(reproStdout.stdout.includes('\u201ctest\u201d'), true, 'UTF-8 note bytes must survive --ascii mode');

    // repro capture -o - without --single-file -> exit 2
    const reproDirDash = runHm(['repro', 'capture', '-o', '-'], { env, cwd: tmp });
    assert.equal(reproDirDash.status, 2);
    assert.match(reproDirDash.stderr, /--single-file/i);

    // repro capture --single-file -o ./- -> literal file named `-` in cwd
    const reproLiteral = runHm(['repro', 'capture', '--single-file', '-o', './-'], { env, cwd: tmp });
    assert.equal(reproLiteral.status, 0, reproLiteral.stderr);
    const literalPath = path.join(tmp, '-');
    assert.equal(fs.existsSync(literalPath), true, 'literal ./- file must be written');
    assert.ok(JSON.parse(fs.readFileSync(literalPath, 'utf8')).schemaVersion >= 1);
    fs.rmSync(literalPath, { force: true });

    // 2. doctor export -o - -> stdout JSON, then doctor import - -> reads stdin
    const exportRes = runHm(['doctor', 'export', '-o', '-'], { env, cwd: tmp });
    assert.equal(exportRes.status, 0, exportRes.stderr);
    const exportedJson = JSON.parse(exportRes.stdout);
    assert.equal(typeof exportedJson, 'object');
    assert.ok(exportedJson && !Array.isArray(exportedJson));

    const importRes = runHm(['doctor', 'import', '-', '--json'], {
      env,
      cwd: tmp,
      input: exportRes.stdout,
    });
    assert.equal(importRes.status, 0, importRes.stderr);
    const imported = JSON.parse(importRes.stdout);
    assert.equal(typeof imported, 'object');

    // readAndParseDoctorBundle unit check for ./- (not treated as stdin)
    const missingLiteral = readAndParseDoctorBundle(path.join(tmp, 'nonexistent-literal-dash', './-'));
    assert.equal(missingLiteral.ok, false);

    // 3. bug-report -o - -> stdout; -o ./- -> literal file `-`
    const bugStdout = runHm(['bug-report', '--offline', '-o', '-'], { env, cwd: tmp });
    assert.equal(bugStdout.status, 0, bugStdout.stderr);
    assert.match(bugStdout.stdout, /Diagnostic|Harness Manager/i);

    const bugLiteral = runHm(['bug-report', '--offline', '-o', './-'], { env, cwd: tmp });
    assert.equal(bugLiteral.status, 0, bugLiteral.stderr);
    assert.equal(fs.existsSync(literalPath), true, 'bug-report -o ./- must write literal file `-`');
    fs.rmSync(literalPath, { force: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#525: contradictory boolean pairs and remote selector conflicts exit 2 with CONFLICTING_OPTIONS', () => {
  const booleanConflictPairs = [
    ['--color', '--no-color'],
    ['--mouse', '--no-mouse'],
    ['--nerd', '--no-nerd'],
    ['--desktop', '--no-desktop'],
    ['--diagnostics', '--no-diagnostics'],
    ['--online', '--offline'],
    ['--plain', '--json'],
    ['--simple', '--full'],
    ['-v', '-q'],
    ['--verbose', '--quiet'],
    ['-v', '--quiet'],
    ['--verbose', '-q'],
    ['--readonly', '--remote-allow-mutations'],
    ['--remote-readonly', '--remote-allow-mutations'],
    ['--nerd', '--ascii'],
    ['--unicode', '--ascii'],
    ['--nerd', '--unicode'],
  ];

  for (const pair of booleanConflictPairs) {
    const parsed = parseCliArgs(['status', ...pair]);
    const conflict = findConflictingFlags(parsed.flags);
    assert.ok(conflict, `expected conflict for ${pair.join(' ')}`);
    assert.equal(Array.isArray(conflict.pair), true);
    assert.match(conflict.message, /Conflicting options/);
  }

  // End-to-end CLI exit 2 check for representative boolean conflicts
  for (const args of [
    ['status', '--color', '--no-color'],
    ['status', '--online', '--offline'],
    ['status', '-v', '-q'],
    ['status', '--plain', '--json'],
    ['--mouse', '--no-mouse'],
  ]) {
    const cli = runHm(args);
    assert.equal(cli.status, 2, `hm ${args.join(' ')} should exit 2`);
  }

  // Remote selector conflicts (unit + CLI)
  const remoteConflictCases = [
    ['remote', '--url', 'https://127.0.0.1:45821', '--pid', '12345', 'info'],
    ['remote', '--url', 'https://127.0.0.1:45821', '--session', '/tmp/s.json', 'info'],
    ['remote', '--pid', '12345', '--session-file', '/tmp/s.json', 'info'],
    ['remote', '--session', '/tmp/a.json', '--session-file', '/tmp/b.json', 'info'],
    ['remote', 'compare', '--wsl', 'Ubuntu', '--url', 'https://127.0.0.1:45821'],
    ['remote', 'compare', '--wsl', 'Ubuntu', '--pid', '12345'],
    ['remote', 'compare', '--wsl', 'Ubuntu', '--session-file', '/tmp/s.json'],
  ];
  const remoteSpec = findCommandSpec('remote');
  for (const args of remoteConflictCases) {
    const p = parseCliArgs(args);
    const conflict = findConflictingFlags(p.flags);
    if (!conflict) {
      assert.throws(
        () => validateInvocation(remoteSpec, p.flags, p.positional, p.cliFormat),
        (err) => err.exitCode === 2 && err.code === 'CONFLICTING_OPTIONS',
        `expected CONFLICTING_OPTIONS for: hm ${args.join(' ')}`
      );
    } else {
      assert.equal(Array.isArray(conflict.pair), true);
      assert.match(conflict.message, /Conflicting.*options/i);
    }

    const cli = runHm(args);
    assert.equal(cli.status, 2, `hm ${args.join(' ')} should exit 2`);
  }
});

test('#525: hm remote spawn omits bearer token by default and writes 0600 --token-file atomically', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-525-remote-tok-'));
  let spawnedPid = null;
  let quitAccepted = false;
  try {
    const env = makeIsolatedEnv(tmp);

    // Validation rejections before any spawn occurs
    const dashTok = runHm(['remote', 'spawn', '--token-file', '-'], { env });
    assert.equal(dashTok.status, 2);
    assert.match(dashTok.stderr, /INVALID_OPTION/);

    const dashEqTok = runHm(['remote', 'spawn', '--token-file=-'], { env });
    assert.equal(dashEqTok.status, 2);
    assert.match(dashEqTok.stderr, /disallowed|stdout/i);

    const fgTok = runHm(['remote', 'spawn', '--foreground', '--token-file', path.join(tmp, 'fg.tok')], { env });
    assert.equal(fgTok.status, 2);
    assert.match(fgTok.stderr, /--foreground/i);

    const existingTok = path.join(tmp, 'existing.tok');
    fs.writeFileSync(existingTok, 'keep-me\n', { mode: 0o600 });
    for (const flag of ['--dry-run', '-n']) {
      const dryTok = runHm(['remote', 'spawn', flag, '--token-file', existingTok], { env });
      assert.equal(dryTok.status, 2, `hm remote spawn ${flag} must exit 2`);
      assert.match(dryTok.stderr, /--dry-run/);
      assert.equal(fs.readFileSync(existingTok, 'utf8'), 'keep-me\n', 'existing token file must remain untouched');
    }

    const existingSvg = path.join(tmp, 'existing.svg');
    fs.writeFileSync(existingSvg, '<svg>keep</svg>\n', 'utf8');
    const validTape = JSON.stringify({ version: 1, events: [{ type: 'frame', t: 0, cols: 80, rows: 24, ansi: 'hi' }] });
    const dryAnim = runHm(['remote', 'animate', '-', '--dry-run', '-o', existingSvg], { env, input: validTape });
    assert.equal(dryAnim.status, 2, 'hm remote animate - --dry-run must exit 2');
    assert.match(dryAnim.stderr, /--dry-run/);
    assert.equal(fs.readFileSync(existingSvg, 'utf8'), '<svg>keep</svg>\n', 'existing SVG must remain untouched');

    const dryReplay = runHm(['remote', 'replay', '-', '--yes', '-n'], { env, input: validTape });
    assert.equal(dryReplay.status, 2, 'hm remote replay - --yes -n must exit 2');
    assert.match(dryReplay.stderr, /--dry-run/);

    const dirTok = runHm(['remote', 'spawn', '--token-file', tmp], { env });
    assert.equal(dirTok.status, 2);
    assert.match(dirTok.stderr, /directory/i);

    const uncTok = runHm(['remote', 'spawn', '--token-file', '\\\\evil-host\\share\\tok.txt'], { env });
    assert.equal(uncTok.status, 2);
    assert.match(uncTok.stderr, /UNC|disallowed/i);

    if (process.platform !== 'win32') {
      const target = path.join(tmp, 'real.tok');
      const link = path.join(tmp, 'link.tok');
      fs.writeFileSync(target, 'old\n', { mode: 0o600 });
      fs.symlinkSync(target, link);
      const symTok = runHm(['remote', 'spawn', '--token-file', link], { env });
      assert.equal(symTok.status, 2);
      assert.match(symTok.stderr, /symlink/i);
      assert.equal(fs.readFileSync(target, 'utf8'), 'old\n');
    }

    // Real headless spawn with --http --token-file
    const tokenPath = path.join(tmp, 'nested', 'remote.token');
    const spawnRes = runHm(['remote', 'spawn', '--http', '--skip-refresh', '--token-file', tokenPath, '--json'], { env });
    assert.equal(spawnRes.status, 0, spawnRes.stderr);
    const body = JSON.parse(spawnRes.stdout);
    assert.ok(Number.isInteger(body.session.pid) && body.session.pid > 0);
    spawnedPid = body.session.pid;
    assert.equal(body.ok, true);
    assert.equal(body.session.token, undefined, 'bearer token must be omitted from default JSON output');
    assert.equal(body.tokenFile, tokenPath);
    assert.ok(body.session.httpUrl);

    assert.equal(fs.existsSync(tokenPath), true);
    const tokenContent = fs.readFileSync(tokenPath, 'utf8').trim();
    assert.ok(tokenContent.length >= 16, 'written token must be non-empty');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(tokenPath).mode & 0o777;
      assert.equal(mode, 0o600, `expected 0600 token file, got 0${mode.toString(8)}`);
    }

    // Round-trip authentication using the written --token-file
    const infoRes = runHm(
      ['remote', '--url', body.session.httpUrl, '--token-file', tokenPath, 'info', '--json'],
      { env }
    );
    assert.equal(infoRes.status, 0, infoRes.stderr);
    const info = JSON.parse(infoRes.stdout);
    assert.equal(info.pid, body.session.pid);

    // Cleanly stop the spawned session
    const quitRes = runHm(['remote', '--pid', String(body.session.pid), 'quit', '--json'], { env });
    assert.equal(quitRes.status, 0, quitRes.stderr);
    quitAccepted = true;
  } finally {
    if (spawnedPid && !quitAccepted) {
      try {
        process.kill(spawnedPid, 'SIGTERM');
      } catch {
        // Process already exited.
      }
    }
    // The quit reply can precede the detached TUI's final activity log write.
    const deadline = Date.now() + 5000;
    while (isPidAlive(spawnedPid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test('#525: shell completions (pwsh, bash, zsh, fish) reflect v3.0.0 flags, subactions, and retired aliases', () => {
  const scripts = {
    pwsh: generatePwshCompletion(),
    bash: generateBashCompletion(),
    zsh: generateZshCompletion(),
    fish: generateFishCompletion(),
  };

  for (const [shell, script] of Object.entries(scripts)) {
    const flagRe = (name) => (shell === 'fish' ? new RegExp(`-l ${name}\\b`) : new RegExp(`--${name}\\b`));
    assert.match(script, flagRe('verbose'), `${shell} completion must include --verbose`);
    assert.match(script, flagRe('format'), `${shell} completion must include --format`);
    assert.match(script, flagRe('new-session'), `${shell} completion must include --new-session`);
    assert.match(script, flagRe('token-file'), `${shell} completion must include --token-file`);

    // Retired top-level aliases must not appear as registered subcommands
    if (shell === 'pwsh') {
      assert.doesNotMatch(script, /'sync'\s*=/);
      assert.doesNotMatch(script, /'upgrade'\s*=/);
      assert.match(script, /'doctor'\s*=\s*@\('fix'/);
      assert.match(script, /'log'\s*=\s*@\('clear'\)/);
      assert.match(script, /'wsl'\s*=\s*@\('stop', 'shutdown'\)/);
      assert.doesNotMatch(script, /'launch'\s*=\s*@[^)]*'--session'/);
    } else if (shell === 'bash') {
      assert.match(script, /doctor\)\s+.*fix/);
      assert.match(script, /log\|activity\)\s+.*clear/);
      assert.match(script, /wsl\)\s+.*stop shutdown/);
    } else if (shell === 'fish') {
      assert.match(script, /__hm_needs_subaction doctor.*-a '[^']*\bfix\b/);
      assert.match(script, /__hm_needs_subaction log.*-a '[^']*\bclear\b/);
      assert.match(script, /__hm_needs_subaction wsl.*-a '[^']*\bstop\b/);
      assert.match(script, /__hm_needs_subaction wsl.*-a '[^']*\bshutdown\b/);
      assert.match(script, /__hm_using_command log activity' -l format -x -a 'text json'/);
      assert.match(script, /__hm_using_command status ls list' -l format -x -a 'text json plain'/);
    }
  }
});

test('#525: hm remote replay - --yes cancels promptly on SIGINT while stdin stays open', { skip: process.platform === 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-525-stdin-sigint-'));
  try {
    const env = makeIsolatedEnv(tmp);
    const child = spawn(process.execPath, [BIN_PATH, 'remote', 'replay', '-', '--yes'], {
      cwd: ROOT_DIR,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    await new Promise((r) => setTimeout(r, 250));
    child.kill('SIGINT');
    const result = await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('hm remote replay - did not abort on SIGINT')), 4000)),
    ]);
    child.stdin.end();
    assert.ok(result.code === 130 || result.signal === 'SIGINT', `expected SIGINT exit, got ${JSON.stringify(result)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
