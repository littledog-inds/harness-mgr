import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  extractWindowsNpmNodeShimScript,
  unwrapWindowsNpmCmdShim,
  resolveOxlintCommand,
  checkOxlint,
  parseLintArgs,
  formatLintHelp,
} from '../../scripts/lint.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LINT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'lint.mjs');

function makeTempDir(prefix = 'hm-oxlint-222-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildModernNpmCmdShim(relTarget) {
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${relTarget}" %*`,
    '',
  ].join('\r\n');
}

function buildPathEnv(pathValue) {
  if (process.platform === 'win32') {
    return { Path: pathValue, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  }
  return { PATH: pathValue };
}

test('#222: .oxlintrc.json is valid JSON with required plugins, categories, and critical rules', () => {
  const cfgPath = path.join(REPO_ROOT, '.oxlintrc.json');
  const raw = fs.readFileSync(cfgPath, 'utf8');
  const cfg = JSON.parse(raw);

  assert.equal(cfg.env?.es2024, true);
  assert.equal(cfg.env?.node, true);

  for (const plugin of ['eslint', 'oxc', 'import', 'node', 'unicorn']) {
    assert.ok(Array.isArray(cfg.plugins) && cfg.plugins.includes(plugin), `missing plugin: ${plugin}`);
  }

  assert.equal(cfg.categories?.correctness, 'error');
  assert.equal(cfg.categories?.suspicious, 'error');

  assert.equal(cfg.rules?.['eslint/no-undef'], 'error');
  const unusedVars = cfg.rules?.['eslint/no-unused-vars'];
  assert.ok(
    unusedVars === 'error' || (Array.isArray(unusedVars) && unusedVars[0] === 'error'),
    'eslint/no-unused-vars must be configured as error'
  );
  if (Array.isArray(unusedVars)) {
    assert.equal(unusedVars[1]?.argsIgnorePattern, '^_');
    assert.equal(unusedVars[1]?.varsIgnorePattern, '^_');
    assert.equal(unusedVars[1]?.caughtErrorsIgnorePattern, '^_');
  }

  assert.equal(cfg.rules?.['import/no-cycle'], 'error');
  assert.equal(cfg.rules?.['import/named'], 'error');
  assert.equal(cfg.rules?.['import/default'], 'error');
  const nsRule = cfg.rules?.['import/namespace'];
  assert.ok(
    nsRule === 'error' || (Array.isArray(nsRule) && nsRule[0] === 'error'),
    'import/namespace must be configured as error'
  );

  for (const pattern of ['node_modules/**', '.git/**', 'coverage/**']) {
    assert.ok(Array.isArray(cfg.ignorePatterns) && cfg.ignorePatterns.includes(pattern), `missing ignore: ${pattern}`);
  }
});

test('#222: package.json remains zero-dependency and CI defines pinned static-analysis job', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});
  assert.equal(pkg.devDependencies, undefined);

  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciYml, /^\s*static-analysis:/m);
  assert.match(ciYml, /\.github\/tools\/static-analysis\/package-lock\.json/);
  const tools = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.github', 'tools', 'static-analysis', 'package.json'), 'utf8'));
  assert.match(tools.devDependencies.oxlint, /^\d+\.\d+\.\d+$/);
  assert.match(ciYml, /RUNNER_TEMP/);
  assert.match(ciYml, /HM_REQUIRE_OXLINT:\s*'1'/);
  assert.match(ciYml, /npm run lint/);
});

test('#222: parseLintArgs handles flags, env vars, precedence, and conflicts', () => {
  assert.deepEqual(parseLintArgs([], {}), {
    help: false,
    requireOxlint: false,
    skipOxlint: false,
    requireWorkflowLint: false,
    skipWorkflowLint: false,
    error: null,
  });

  // CI=true alone must NOT fail the 3-OS test matrix where oxlint is not installed.
  assert.deepEqual(parseLintArgs([], { CI: 'true' }), {
    help: false,
    requireOxlint: false,
    skipOxlint: false,
    requireWorkflowLint: false,
    skipWorkflowLint: false,
    error: null,
  });

  assert.equal(parseLintArgs(['--help'], {}).help, true);
  assert.equal(parseLintArgs(['-h'], {}).help, true);
  assert.equal(parseLintArgs(['--require-oxlint'], {}).requireOxlint, true);
  assert.equal(parseLintArgs([], { HM_REQUIRE_OXLINT: '1' }).requireOxlint, true);
  assert.equal(parseLintArgs(['--skip-oxlint'], {}).skipOxlint, true);
  assert.equal(parseLintArgs([], { SKIP_OXLINT: '1' }).skipOxlint, true);

  // Explicit CLI flag overrides opposite env var.
  const cliSkipWins = parseLintArgs(['--skip-oxlint'], { HM_REQUIRE_OXLINT: '1' });
  assert.equal(cliSkipWins.error, null);
  assert.equal(cliSkipWins.skipOxlint, true);
  assert.equal(cliSkipWins.requireOxlint, false);

  const cliReqWins = parseLintArgs(['--require-oxlint'], { SKIP_OXLINT: '1' });
  assert.equal(cliReqWins.error, null);
  assert.equal(cliReqWins.requireOxlint, true);
  assert.equal(cliReqWins.skipOxlint, false);

  // Conflicting CLI flags or conflicting env vars fail cleanly.
  assert.match(parseLintArgs(['--require-oxlint', '--skip-oxlint'], {}).error || '', /Conflicting flags/i);
  assert.match(parseLintArgs([], { HM_REQUIRE_OXLINT: '1', SKIP_OXLINT: '1' }).error || '', /Conflicting environment/i);
  assert.match(parseLintArgs(['--unknown-flag'], {}).error || '', /Unknown argument/i);

  const helpText = formatLintHelp();
  assert.match(helpText, /--require-oxlint/);
  assert.match(helpText, /--skip-oxlint/);
  assert.match(helpText, /HM_REQUIRE_OXLINT=1/);
});

test('#222: unwrapWindowsNpmCmdShim safely unwraps standard npm shims and rejects unsafe/repo-local shims', () => {
  const tmpRoot = makeTempDir();
  try {
    const fakeRepo = path.join(tmpRoot, 'repo');
    const extBin = path.join(tmpRoot, 'ext-bin');
    const oxlintScript = path.join(extBin, 'node_modules', 'oxlint', 'bin', 'oxlint');
    const repoScript = path.join(fakeRepo, 'evil.js');

    fs.mkdirSync(fakeRepo, { recursive: true });
    fs.mkdirSync(path.dirname(oxlintScript), { recursive: true });
    fs.writeFileSync(oxlintScript, '#!/usr/bin/env node\nconsole.log("ok");\n', 'utf8');
    fs.writeFileSync(repoScript, 'console.log("evil");\n', 'utf8');

    // 1. Valid modern npm .cmd shim pointing to extensionless bin/oxlint outside repo.
    const validShim = path.join(extBin, 'oxlint.cmd');
    fs.writeFileSync(validShim, buildModernNpmCmdShim('node_modules\\oxlint\\bin\\oxlint'), 'utf8');
    const unwrapped = unwrapWindowsNpmCmdShim(validShim, fakeRepo);
    assert.equal(unwrapped, path.resolve(oxlintScript));

    // 2. Classic npm v1 shim extraction.
    const classicContent = [
      '@IF EXIST "%~dp0\\node.exe" (',
      '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\oxlint\\bin\\oxlint" %*',
      ') ELSE (',
      '  @SETLOCAL',
      '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
      '  node  "%~dp0\\node_modules\\oxlint\\bin\\oxlint" %*',
      ')',
    ].join('\r\n');
    assert.equal(extractWindowsNpmNodeShimScript(classicContent), '\\node_modules\\oxlint\\bin\\oxlint');

    // 3. Reject shim with arbitrary injected shell command.
    const maliciousShim = path.join(extBin, 'malicious.cmd');
    fs.writeFileSync(
      maliciousShim,
      '@ECHO off\r\ncalc.exe\r\nnode "%~dp0\\node_modules\\oxlint\\bin\\oxlint" %*\r\n',
      'utf8'
    );
    assert.equal(unwrapWindowsNpmCmdShim(maliciousShim, fakeRepo), null);

    // 4. Reject shim pointing inside repository root.
    const repoEscapeShim = path.join(extBin, 'escape.cmd');
    fs.writeFileSync(repoEscapeShim, buildModernNpmCmdShim('..\\repo\\evil.js'), 'utf8');
    assert.equal(unwrapWindowsNpmCmdShim(repoEscapeShim, fakeRepo), null);

    // 5. Reject shim located inside repository root.
    const inRepoShim = path.join(fakeRepo, 'oxlint.cmd');
    fs.writeFileSync(inRepoShim, buildModernNpmCmdShim('..\\ext-bin\\node_modules\\oxlint\\bin\\oxlint'), 'utf8');
    assert.equal(unwrapWindowsNpmCmdShim(inRepoShim, fakeRepo), null);

    // 6. Reject oversized (>16 KiB) shim file.
    const oversizedShim = path.join(extBin, 'oversized.cmd');
    fs.writeFileSync(oversizedShim, `${buildModernNpmCmdShim('node_modules\\oxlint\\bin\\oxlint')}${' '.repeat(17000)}`, 'utf8');
    assert.equal(unwrapWindowsNpmCmdShim(oversizedShim, fakeRepo), null);

    // 7. Reject shim targeting disallowed executable extension (.exe).
    const fakeExe = path.join(extBin, 'tool.exe');
    fs.writeFileSync(fakeExe, 'MZ', 'utf8');
    const exeShim = path.join(extBin, 'exe-shim.cmd');
    fs.writeFileSync(exeShim, buildModernNpmCmdShim('tool.exe'), 'utf8');
    assert.equal(unwrapWindowsNpmCmdShim(exeShim, fakeRepo), null);
  } finally {
    rmTemp(tmpRoot);
  }
});

test('#222: resolveOxlintCommand and checkOxlint handle missing, required, skipped, and fake external oxlint', () => {
  const tmpRoot = makeTempDir();
  try {
    const emptyBin = path.join(tmpRoot, 'empty-bin');
    const fakeRepo = path.join(tmpRoot, 'fake-repo');
    const extBin = path.join(tmpRoot, 'ext-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    fs.mkdirSync(fakeRepo, { recursive: true });
    fs.mkdirSync(extBin, { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, '.oxlintrc.json'), '{}\n', 'utf8');

    const emptyEnv = buildPathEnv(emptyBin);

    // Missing oxlint: skip cleanly when not required, fail closed when required.
    assert.equal(resolveOxlintCommand(fakeRepo, { env: emptyEnv }).found, false);

    const skippedRes = checkOxlint({ repoRoot: fakeRepo, env: emptyEnv, requireOxlint: false });
    assert.equal(skippedRes.ok, true);
    assert.equal(skippedRes.skipped, true);
    assert.equal(skippedRes.skipReason, 'not-found');

    const requiredRes = checkOxlint({ repoRoot: fakeRepo, env: emptyEnv, requireOxlint: true });
    assert.equal(requiredRes.ok, false);
    assert.equal(requiredRes.skipped, false);
    assert.match(requiredRes.errors[0], /oxlint not found on PATH/);
    assert.match(requiredRes.errors[0], /HM_REQUIRE_OXLINT=1/);

    const disabledRes = checkOxlint({ repoRoot: fakeRepo, env: emptyEnv, skipOxlint: true });
    assert.equal(disabledRes.ok, true);
    assert.equal(disabledRes.skipped, true);
    assert.equal(disabledRes.skipReason, 'disabled');

    // Fake external oxlint (Windows .cmd shim on win32, executable node script on POSIX).
    const fakeBinScript = path.join(extBin, 'node_modules', 'oxlint', 'bin', 'oxlint');
    fs.mkdirSync(path.dirname(fakeBinScript), { recursive: true });
    const fakeScriptBody = [
      '#!/usr/bin/env node',
      'const args = process.argv.slice(2);',
      'if (args.includes("--version")) {',
      '  console.log("Version: 1.97.0");',
      '  process.exit(0);',
      '}',
      'if (process.env.FAKE_OXLINT_FAIL === "1") {',
      '  console.log("src/foo.js:1:1: error eslint(no-undef): Boom");',
      '  process.exit(1);',
      '}',
      'if (!args.includes("-c") || !args.includes(".oxlintrc.json") || !args.includes("--deny-warnings")) {',
      '  console.error("missing expected flags: " + args.join(" "));',
      '  process.exit(2);',
      '}',
      'process.exit(0);',
      '',
    ].join('\n');

    let extEnv;
    if (process.platform === 'win32') {
      fs.writeFileSync(fakeBinScript, fakeScriptBody, 'utf8');
      fs.writeFileSync(path.join(extBin, 'oxlint.cmd'), buildModernNpmCmdShim('node_modules\\oxlint\\bin\\oxlint'), 'utf8');
      extEnv = buildPathEnv(extBin);
    } else {
      const posixBin = path.join(extBin, 'oxlint');
      fs.writeFileSync(posixBin, fakeScriptBody, { encoding: 'utf8', mode: 0o755 });
      fs.chmodSync(posixBin, 0o755);
      extEnv = buildPathEnv(`${extBin}${path.delimiter}${path.dirname(process.execPath)}`);
    }

    const resolved = resolveOxlintCommand(fakeRepo, { env: extEnv });
    assert.equal(resolved.found, true);
    if (process.platform === 'win32') {
      assert.equal(resolved.command, process.execPath);
      assert.deepEqual(resolved.prefixArgs, [path.resolve(fakeBinScript)]);
    }

    const passRes = checkOxlint({ repoRoot: fakeRepo, env: extEnv, requireOxlint: true });
    assert.equal(passRes.ok, true, `expected pass, got errors: ${passRes.errors.join('; ')}`);
    assert.equal(passRes.skipped, false);
    assert.equal(passRes.version, 'v1.97.0');

    const failRes = checkOxlint({
      repoRoot: fakeRepo,
      env: { ...extEnv, FAKE_OXLINT_FAIL: '1' },
      requireOxlint: true,
    });
    assert.equal(failRes.ok, false);
    assert.match(failRes.errors[0], /eslint\(no-undef\)/);
  } finally {
    rmTemp(tmpRoot);
  }
});

test('#222: scripts/lint.mjs CLI supports --help and returns exit code 2 for invalid/conflicting flags', () => {
  const helpRun = spawnSync(process.execPath, [LINT_SCRIPT, '--help'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /--require-oxlint/);

  const badFlag = spawnSync(process.execPath, [LINT_SCRIPT, '--no-such-flag'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /Unknown argument/);

  const conflict = spawnSync(process.execPath, [LINT_SCRIPT, '--require-oxlint', '--skip-oxlint'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /Conflicting flags/);
});

test('#222: checkOxlint passes on real repository when oxlint is installed on PATH', (t) => {
  if (process.env.SKIP_OXLINT === '1' || process.env.SKIP_OXLINT === 'true') {
    t.skip('oxlint skipped via SKIP_OXLINT');
    return;
  }
  const resolved = resolveOxlintCommand(REPO_ROOT, { env: process.env });
  if (!resolved.found) {
    t.skip('oxlint not installed on host PATH');
    return;
  }
  const res = checkOxlint({ repoRoot: REPO_ROOT, env: process.env, requireOxlint: true });
  assert.equal(res.ok, true, `oxlint failed on repository: ${res.errors.join('\n')}`);
  assert.equal(res.skipped, false);
  assert.ok(res.version, 'expected detected oxlint version');
});
