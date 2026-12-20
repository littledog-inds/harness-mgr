import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { TYPE_CONTRACT_VERSION, CORE_TYPE_NAMES } from '../../src/types.js';
import { buildExternalEnv } from '../../scripts/external-tool.mjs';
import {
  DEFAULT_TYPECHECK_PROJECT,
  resolveTscCommand,
  parseTypecheckArgs,
  formatTypecheckHelp,
  runTypecheck,
} from '../../scripts/typecheck.mjs';
import { rmTemp } from '../helpers/rm-temp.js';
import { typecheckedFiles } from '../helpers/typecheck-coverage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TYPECHECK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'typecheck.mjs');
const skipTsc = process.env.SKIP_TSC === '1' || process.env.SKIP_TSC === 'true'
  ? 'tsc skipped via SKIP_TSC' : false;

function makeTempDir(prefix = 'hm-typecheck-149-') {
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

test('#149: src/types.js exports frozen contract metadata and defines core @typedef shapes', () => {
  assert.equal(TYPE_CONTRACT_VERSION, 1);
  assert.ok(Object.isFrozen(CORE_TYPE_NAMES));
  assert.ok(Array.isArray(CORE_TYPE_NAMES) && CORE_TYPE_NAMES.length >= 20);

  const srcText = fs.readFileSync(path.join(REPO_ROOT, 'src', 'types.js'), 'utf8');
  for (const name of [
    'HarnessItem',
    'DesktopApp',
    'ArchEval',
    'SkillRecord',
    'McpGroup',
    'LspRecord',
    'DoctorDiagnostic',
    'TuiState',
    'CliContext',
    'HmConfig',
  ]) {
    assert.ok(CORE_TYPE_NAMES.includes(name), `CORE_TYPE_NAMES missing ${name}`);
    assert.match(srcText, new RegExp(`@typedef\\b[\\s\\S]*?\\b${name}\\b`), `src/types.js missing @typedef ${name}`);
  }
});

test('#149: jsconfig.json and jsconfig.typecheck.json are valid and package.json stays zero-dep', () => {
  const jsconfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'jsconfig.json'), 'utf8'));
  assert.equal(jsconfig.compilerOptions.target, 'ESNext');
  assert.equal(jsconfig.compilerOptions?.allowJs, true);
  assert.equal(jsconfig.compilerOptions?.noEmit, true);
  assert.equal(jsconfig.compilerOptions?.types, undefined);
  assert.ok(Array.isArray(jsconfig.include) && !jsconfig.include.includes('types/**/*.d.ts'));

  const tcConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, DEFAULT_TYPECHECK_PROJECT), 'utf8'));
  assert.equal(tcConfig.extends, './jsconfig.json');
  const options = { ...jsconfig.compilerOptions, ...tcConfig.compilerOptions };
  assert.equal(options.target, 'ESNext');
  assert.ok(options.lib.includes('ESNext'));
  assert.equal(options.noEmit, true);
  assert.equal(options.noCheck, undefined);
  assert.equal(tcConfig.compilerOptions?.checkJs, true);
  assert.deepEqual(tcConfig.compilerOptions?.types, []);
  assert.ok(Array.isArray(tcConfig.include) && tcConfig.include.includes('types/node-runtime.d.ts'));
  assert.ok(typecheckedFiles(REPO_ROOT, tcConfig).has('src/types.js'));
  assert.ok(tcConfig.include.includes('scripts/typecheck.mjs'));

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.scripts?.typecheck, 'node ./scripts/typecheck.mjs');

  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciYml, /\.github\/tools\/static-analysis\/package-lock\.json/);
  const tools = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.github', 'tools', 'static-analysis', 'package.json'), 'utf8'));
  assert.equal(tools.devDependencies.typescript, '7.0.2');
  assert.match(ciYml, /HM_REQUIRE_TSC:\s*'1'/);
  assert.match(ciYml, /npm run typecheck/);
});

test('#1339: checkJs resolves using, DisposableStack, RegExp.escape and Set methods', { skip: skipTsc }, (t) => {
  const tsc = resolveTscCommand(REPO_ROOT);
  if (!tsc.found) return t.skip('tsc not on PATH');
  // Compile only. The minimum supported Node version need not parse or run the probe.
  const dir = makeTempDir('hm typecheck 1339 ');
  t.after(() => rmTemp(dir));
  fs.writeFileSync(path.join(dir, DEFAULT_TYPECHECK_PROJECT), JSON.stringify({
    extends: path.join(REPO_ROOT, DEFAULT_TYPECHECK_PROJECT),
    include: [path.join(REPO_ROOT, 'types', 'node-runtime.d.ts'), 'probe.mjs'],
  }));
  fs.writeFileSync(path.join(dir, 'probe.mjs'), `
    using stack = new DisposableStack();
    stack.defer(() => {});
    const escaped = RegExp.escape('a+b');
    new Set([escaped]).union(new Set(['c'])).has('c');
    // @ts-expect-error RegExp.escape requires a string
    RegExp.escape(42);
    // @ts-expect-error using requires a disposable resource
    using invalid = {};
  `);
  const result = spawnSync(tsc.command, [...tsc.prefixArgs, '-p', DEFAULT_TYPECHECK_PROJECT], {
    cwd: dir, env: buildExternalEnv(REPO_ROOT), encoding: 'utf8', shell: false, windowsHide: true, timeout: 120_000,
  });
  assert.equal(result.status, 0, result.error?.message || result.stdout || result.stderr);
});

test('#149: parseTypecheckArgs handles flags, env vars, precedence, --project, and conflicts', () => {
  assert.deepEqual(parseTypecheckArgs([], {}), {
    help: false,
    requireTsc: false,
    skipTsc: false,
    project: DEFAULT_TYPECHECK_PROJECT,
    error: null,
  });

  // CI=true alone must not fail environments where tsc is not installed
  assert.equal(parseTypecheckArgs([], { CI: 'true' }).requireTsc, false);

  assert.equal(parseTypecheckArgs(['--help'], {}).help, true);
  assert.equal(parseTypecheckArgs(['-h'], {}).help, true);
  assert.equal(parseTypecheckArgs(['--require-tsc'], {}).requireTsc, true);
  assert.equal(parseTypecheckArgs([], { HM_REQUIRE_TSC: '1' }).requireTsc, true);
  assert.equal(parseTypecheckArgs(['--skip-tsc'], {}).skipTsc, true);
  assert.equal(parseTypecheckArgs([], { SKIP_TSC: '1' }).skipTsc, true);
  assert.equal(parseTypecheckArgs(['--project', 'jsconfig.json'], {}).project, 'jsconfig.json');
  assert.equal(parseTypecheckArgs(['-p', 'jsconfig.json'], {}).project, 'jsconfig.json');
  assert.equal(parseTypecheckArgs(['--project=jsconfig.json'], {}).project, 'jsconfig.json');

  // CLI overrides env
  const skipWins = parseTypecheckArgs(['--skip-tsc'], { HM_REQUIRE_TSC: '1' });
  assert.equal(skipWins.error, null);
  assert.equal(skipWins.skipTsc, true);
  assert.equal(skipWins.requireTsc, false);

  const reqWins = parseTypecheckArgs(['--require-tsc'], { SKIP_TSC: '1' });
  assert.equal(reqWins.error, null);
  assert.equal(reqWins.requireTsc, true);
  assert.equal(reqWins.skipTsc, false);

  // Conflicts and bad args
  assert.match(parseTypecheckArgs(['--require-tsc', '--skip-tsc'], {}).error || '', /Conflicting flags/i);
  assert.match(parseTypecheckArgs([], { HM_REQUIRE_TSC: '1', SKIP_TSC: '1' }).error || '', /Conflicting environment/i);
  assert.match(parseTypecheckArgs(['--project'], {}).error || '', /requires a path/i);
  assert.match(parseTypecheckArgs(['--unknown'], {}).error || '', /Unknown argument/i);

  const helpText = formatTypecheckHelp();
  assert.match(helpText, /--require-tsc/);
  assert.match(helpText, /--skip-tsc/);
  assert.match(helpText, /HM_REQUIRE_TSC=1/);
});

test('#149: resolveTscCommand and runTypecheck handle missing, required, skipped, traversal, and fake external tsc', () => {
  const tmpRoot = makeTempDir();
  try {
    const emptyBin = path.join(tmpRoot, 'empty-bin');
    const fakeRepo = path.join(tmpRoot, 'fake-repo');
    const extBin = path.join(tmpRoot, 'ext-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    fs.mkdirSync(fakeRepo, { recursive: true });
    fs.mkdirSync(extBin, { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, DEFAULT_TYPECHECK_PROJECT), '{}\n', 'utf8');

    const emptyEnv = buildPathEnv(emptyBin);

    assert.equal(resolveTscCommand(fakeRepo, { env: emptyEnv }).found, false);

    const skippedRes = runTypecheck({ repoRoot: fakeRepo, env: emptyEnv, requireTsc: false });
    assert.equal(skippedRes.ok, true);
    assert.equal(skippedRes.skipped, true);
    assert.equal(skippedRes.skipReason, 'not-found');

    const requiredRes = runTypecheck({ repoRoot: fakeRepo, env: emptyEnv, requireTsc: true });
    assert.equal(requiredRes.ok, false);
    assert.match(requiredRes.errors[0], /tsc not found on PATH/);
    assert.match(requiredRes.errors[0], /HM_REQUIRE_TSC=1/);

    const disabledRes = runTypecheck({ repoRoot: fakeRepo, env: emptyEnv, skipTsc: true });
    assert.equal(disabledRes.ok, true);
    assert.equal(disabledRes.skipped, true);
    assert.equal(disabledRes.skipReason, 'disabled');

    // Reject project config escaping repo root
    const outsideFile = path.join(tmpRoot, 'outside.json');
    fs.writeFileSync(outsideFile, '{}\n', 'utf8');
    const escapeRes = runTypecheck({
      repoRoot: fakeRepo,
      project: '../outside.json',
      env: emptyEnv,
      requireTsc: false,
    });
    assert.equal(escapeRes.ok, false);
    assert.match(escapeRes.errors[0], /inside repository root/i);

    // Fake external tsc (Windows .cmd shim on win32, executable node script on POSIX)
    const fakeBinScript = path.join(extBin, 'node_modules', 'typescript', 'bin', 'tsc');
    fs.mkdirSync(path.dirname(fakeBinScript), { recursive: true });
    const fakeScriptBody = [
      '#!/usr/bin/env node',
      'const args = process.argv.slice(2);',
      'if (args.includes("--version")) {',
      '  console.log("Version 7.0.2");',
      '  process.exit(0);',
      '}',
      'if (process.env.FAKE_TSC_FAIL === "1") {',
      '  console.log("src/foo.js(1,1): error TS2322: Type mismatch");',
      '  process.exit(2);',
      '}',
      'if (!args.includes("-p") || !args.includes("--noEmit")) {',
      '  console.error("missing expected flags: " + args.join(" "));',
      '  process.exit(2);',
      '}',
      'process.exit(0);',
      '',
    ].join('\n');

    let extEnv;
    if (process.platform === 'win32') {
      fs.writeFileSync(fakeBinScript, fakeScriptBody, 'utf8');
      fs.writeFileSync(path.join(extBin, 'tsc.cmd'), buildModernNpmCmdShim('node_modules\\typescript\\bin\\tsc'), 'utf8');
      extEnv = buildPathEnv(extBin);
    } else {
      const posixBin = path.join(extBin, 'tsc');
      fs.writeFileSync(posixBin, fakeScriptBody, { encoding: 'utf8', mode: 0o755 });
      fs.chmodSync(posixBin, 0o755);
      extEnv = buildPathEnv(`${extBin}${path.delimiter}${path.dirname(process.execPath)}`);
    }

    const resolved = resolveTscCommand(fakeRepo, { env: extEnv });
    assert.equal(resolved.found, true);
    if (process.platform === 'win32') {
      assert.equal(resolved.command, process.execPath);
      assert.deepEqual(resolved.prefixArgs, [path.resolve(fakeBinScript)]);
    }

    const passRes = runTypecheck({ repoRoot: fakeRepo, env: extEnv, requireTsc: true });
    assert.equal(passRes.ok, true, `expected pass, got errors: ${passRes.errors.join('; ')}`);
    assert.equal(passRes.skipped, false);
    assert.equal(passRes.version, 'v7.0.2');

    const failRes = runTypecheck({
      repoRoot: fakeRepo,
      env: { ...extEnv, FAKE_TSC_FAIL: '1' },
      requireTsc: true,
    });
    assert.equal(failRes.ok, false);
    assert.match(failRes.errors[0], /TS2322/);
  } finally {
    rmTemp(tmpRoot);
  }
});

test('#149: scripts/typecheck.mjs CLI supports --help and exits 2 on bad/conflicting flags', () => {
  const helpRun = spawnSync(process.execPath, [TYPECHECK_SCRIPT, '--help'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /--require-tsc/);

  const badFlag = spawnSync(process.execPath, [TYPECHECK_SCRIPT, '--bogus'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /Unknown argument/);

  const conflict = spawnSync(process.execPath, [TYPECHECK_SCRIPT, '--require-tsc', '--skip-tsc'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /Conflicting flags/);
});

test('#149: runTypecheck passes on real repository when tsc is installed on PATH', { skip: skipTsc }, (t) => {
  const resolved = resolveTscCommand(REPO_ROOT, { env: process.env });
  if (!resolved.found) {
    t.skip('tsc not installed on host PATH');
    return;
  }
  const res = runTypecheck({ repoRoot: REPO_ROOT, env: process.env, requireTsc: true });
  assert.equal(res.ok, true, `typecheck failed on repository: ${res.errors.join('\n')}`);
  assert.equal(res.skipped, false);
  assert.ok(res.version, 'expected detected tsc version');
});
