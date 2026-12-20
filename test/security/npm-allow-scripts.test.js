import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { rmTemp } from '../helpers/rm-temp.js';

const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-363-allow-scripts-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });

const SAVED_ENV = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  HM_CONFIG_DIR: process.env.HM_CONFIG_DIR,
};

process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.LOCALAPPDATA = ISOLATED_LOCAL;
process.env.XDG_CONFIG_HOME = ISOLATED_LOCAL;
process.env.XDG_CACHE_HOME = ISOLATED_LOCAL;
process.env.HM_CONFIG_DIR = path.join(ISOLATED_LOCAL, 'harness-mgr');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    rmTemp(ISOLATED_ROOT);
  } catch {}
});

const [
  { stripAnsi, setColorEnabled, isColorEnabled },
  {
    isSafeNpmPackageName,
    isPinnableNpmTarballUrl,
    parseNpmBlockedInstallScripts,
    resolveLocalNpmPrefixFromInvocation,
    buildNpmAllowScriptsRemediation,
    approveAndRebuildNpmScripts,
    runStreamingCommand,
    repairHostHarness,
  },
  { checkNpmAllowScriptsHygiene, runDoctorDiagnostics, DOCTOR_KIND_META, KIND_RANK },
  { FIX_TIER_BY_KIND, isItemAutoFixable, planDoctorFixes, applyDoctorFix },
  { handleBlockedInstallScriptsCli },
  {
    renderLogModal,
    formatLogModalOutcomeBanner,
    formatLogModalOutcomeNotice,
    canModalApproveBlockedScripts,
  },
  { buildBugReportDraft },
  { runTui },
  { resolveStandaloneInstallerCommand },
  { buildDoctorInspectorPanel },
  { buildFooter },
] = await Promise.all([
  import('../../src/ansi.js'),
  import('../../src/updater.js'),
  import('../../src/doctor.js'),
  import('../../src/doctor-fixers.js'),
  import('../../src/cli/packages.js'),
  import('../../src/tui/modals.js'),
  import('../../src/tui/bug-report.js'),
  import('../../src/tui.js'),
  import('../../src/utilities.js'),
  import('../../src/tui/doctor.js'),
  import('../../src/tui/render-panels.js'),
]);

// Hide every path outside `root` from the resolver, so a real system installer (macOS
// /opt/homebrew/bin, Windows WinGet Links) in a well-known fallback dir cannot satisfy the lookup.
function sandboxFs(root) {
  const roots = [root, fs.realpathSync(root)].map((r) => path.resolve(r) + path.sep);
  const inside = (p) => roots.some((r) => (path.resolve(String(p)) + path.sep).startsWith(r));
  const deny = (p) => Object.assign(new Error(`ENOENT: sandboxed ${p}`), { code: 'ENOENT' });
  const guard = (fn) => (p, ...rest) => {
    if (!inside(p)) throw deny(p);
    return fn(p, ...rest);
  };
  return {
    ...fs,
    statSync: guard(fs.statSync),
    lstatSync: guard(fs.lstatSync),
    accessSync: guard(fs.accessSync),
    realpathSync: guard(fs.realpathSync),
    existsSync: (p) => inside(p) && fs.existsSync(p),
  };
}

function makeTempPrefix(name) {
  return fs.mkdtempSync(path.join(ISOLATED_ROOT, `${name}-`));
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function createMockSpawnSequence(outcomes = []) {
  const calls = [];
  let idx = 0;
  const spawnFn = (cmd, args, opts) => {
    calls.push({ cmd, args: [...args], opts: { ...opts } });
    const spec = outcomes[idx++] || { code: 0, stdout: '', stderr: '' };
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => {
      if (typeof spec.onRun === 'function') {
        spec.onRun(cmd, args, opts);
      }
      if (spec.stdout) child.stdout.write(spec.stdout);
      if (spec.stderr) child.stderr.write(spec.stderr);
      child.stdout.end();
      child.stderr.end();
      child.emit('close', spec.code ?? 0, spec.signal ?? null);
    });
    return child;
  };
  return { spawnFn, calls };
}

function writePinnedApprovalToPackageJson(prefixDir, specs) {
  const pkgPath = path.join(prefixDir, 'package.json');
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : { name: 'wrapper' };
  const nextAllow = { ...pkg.allowScripts };
  for (const s of specs) {
    nextAllow[s] = true;
  }
  pkg.allowScripts = nextAllow;
  writeJson(pkgPath, pkg);
}

// ── 1. parseNpmBlockedInstallScripts ──────────────────────────────────────────

test('#363: parseNpmBlockedInstallScripts parses real npm 11.20+ scoped, unscoped, multi-pkg, and WARN output', () => {
  const sample = [
    'added 1 package, changed 1 package in 3s',
    'npm warn install-scripts 2 packages have install scripts not yet covered by allowScripts:',
    'npm warn install-scripts   @opencode/cli@2.5.0 (postinstall: node ./postinstall.mjs)',
    '\x1b[33mnpm WARN install-scripts   esbuild@0.25.0-rc.1 (postinstall: node -e "console.log(1)")\x1b[0m',
    'npm warn install-scripts   @opencode/cli@2.5.0 (postinstall: node ./postinstall.mjs)',
    'npm warn install-scripts',
    'npm warn install-scripts Run `npm install-scripts ls` to review, or `npm install-scripts approve <pkg>` to allow.',
  ].join('\n');

  const parsed = parseNpmBlockedInstallScripts(sample);
  assert.deepEqual(parsed, [
    {
      spec: '@opencode/cli@2.5.0',
      pkgName: '@opencode/cli',
      version: '2.5.0',
      scripts: 'postinstall: node ./postinstall.mjs',
    },
    {
      spec: 'esbuild@0.25.0-rc.1',
      pkgName: 'esbuild',
      version: '0.25.0-rc.1',
      scripts: 'postinstall: node -e "console.log(1)"',
    },
  ]);

  assert.deepEqual(parseNpmBlockedInstallScripts('added 5 packages in 2s\nfound 0 vulnerabilities\n'), []);
  assert.deepEqual(parseNpmBlockedInstallScripts(''), []);
});

test('#363: parseNpmBlockedInstallScripts rejects flag injection, path traversal, and shell metacharacters', () => {
  const malicious = [
    'npm warn install-scripts   --registry=https://evil.test@1.0.0 (postinstall: bad)',
    'npm warn install-scripts   -g@1.0.0 (postinstall: bad)',
    'npm warn install-scripts   ../escape@1.0.0 (postinstall: bad)',
    'npm warn install-scripts   @scope/..@1.0.0 (postinstall: bad)',
    'npm warn install-scripts   foo;rm@1.0.0 (postinstall: bad)',
    'npm warn install-scripts   @scope/pkg$(id)@1.0.0 (postinstall: bad)',
    'npm warn install-scripts   pkg|cat@1.0.0 (postinstall: bad)',
    'npm warn install-scripts   @opencode/cli (postinstall: missing version)',
    'npm warn install-scripts   good-pkg@1.2.3 (install: node install.js)',
  ].join('\n');

  const parsed = parseNpmBlockedInstallScripts(malicious);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].pkgName, 'good-pkg');
  assert.equal(parsed[0].version, '1.2.3');

  assert.equal(isSafeNpmPackageName('--evil'), false);
  assert.equal(isSafeNpmPackageName('../etc/passwd'), false);
  assert.equal(isSafeNpmPackageName('@opencode/cli'), true);
  assert.equal(isSafeNpmPackageName('esbuild'), true);
});

// ── 2. runStreamingCommand attachment & global vs local prefix handling ───────

test('#363: runStreamingCommand attaches blockedInstallScripts and local remediation even when exitCode === 0', async () => {
  const prefixDir = makeTempPrefix('opencode2');
  const script = [
    "process.stderr.write('npm warn install-scripts 1 package has install scripts not yet covered by allowScripts:\\n');",
    "process.stderr.write('npm warn install-scripts   @opencode/cli@2.5.0 (postinstall: node ./postinstall.mjs)\\n');",
    "process.stderr.write('npm warn install-scripts\\n');",
    "process.stderr.write('npm warn install-scripts Run `npm install-scripts ls` to review.\\n');",
  ].join(' ');

  const res = await runStreamingCommand(process.execPath, ['-e', script], { cwd: prefixDir, npmPrefixDir: prefixDir });
  assert.equal(res.ok, true);
  assert.equal(res.code, 0);
  assert.equal(res.hasBlockedInstallScripts, true);
  assert.equal(res.blockedInstallScripts.length, 1);
  assert.equal(res.blockedInstallScripts[0].spec, '@opencode/cli@2.5.0');
  assert.equal(res.blockedInstallScripts[0].pkgName, '@opencode/cli');
  assert.equal(res.blockedInstallScripts[0].scripts, 'postinstall: node ./postinstall.mjs');
  assert.equal(res.allowScriptsRemediation?.prefixDir, prefixDir);
  assert.equal(res.allowScriptsRemediation?.canRunInPrefix, true);
  assert.equal(res.allowScriptsRemediation?.commands.length, 1);
  assert.ok(res.allowScriptsRemediation.commands[0].includes('install-scripts approve --allow-scripts-pin=true @opencode/cli@2.5.0'));
  assert.ok(!res.allowScriptsRemediation.commands.some((cmd) => /\s-g\b|--global/.test(cmd)));

  // Global npm remediation never suggests local `npm install-scripts approve` or clobbering `npm config set`
  const globalRem = buildNpmAllowScriptsRemediation(
    [...res.blockedInstallScripts, { spec: 'esbuild@0.25.0', pkgName: 'esbuild', version: '0.25.0', scripts: 'postinstall: node install.js' }],
    null,
    { isGlobal: true, platform: 'linux' }
  );
  assert.equal(globalRem.isGlobal, true);
  assert.equal(globalRem.canRunInPrefix, false);
  assert.ok(globalRem.commands.every((cmd) => !cmd.includes('install-scripts approve')));
  assert.ok(globalRem.commands.every((cmd) => !cmd.includes('npm config set')), 'must not emit clobbering npm config set');
  assert.ok(globalRem.commands.some((cmd) => cmd.includes('npm config get allow-scripts --location=user')));
  assert.ok(globalRem.commands.some((cmd) => cmd.includes("npm install -g '--allow-scripts=@opencode/cli@2.5.0,esbuild@0.25.0'")));

  // Shell-specific single-quote literal escaping (no double quotes allowing $() / `...` expansion; PowerShell smart quotes escaped)
  const trickyDir = '/tmp/proj$(id)`whoami`';
  const posixRem = buildNpmAllowScriptsRemediation(res.blockedInstallScripts, trickyDir, { platform: 'linux' });
  assert.ok(posixRem.commands[0].includes(`'${trickyDir}'`), `POSIX must single-quote prefix, got: ${posixRem.commands[0]}`);
  const winRem = buildNpmAllowScriptsRemediation(res.blockedInstallScripts, "C:\\Users\\a'b$(id)", { platform: 'win32' });
  assert.ok(winRem.commands[0].includes("'C:\\Users\\a''b$(id)'"), `Windows must PowerShell single-quote prefix, got: ${winRem.commands[0]}`);
  const smartQuoteDir = 'C:\\Users\\a\u2019b\u2018c\u201ad\u201be';
  const smartWinRem = buildNpmAllowScriptsRemediation(res.blockedInstallScripts, smartQuoteDir, { platform: 'win32' });
  assert.ok(!/[\u2018\u2019\u201a\u201b]/.test(smartWinRem.commands[0]), `PowerShell command must escape smart quotes, got: ${smartWinRem.commands[0]}`);
  assert.ok(smartWinRem.commands[0].includes('[char]0x2019') && smartWinRem.commands[0].includes('[char]0x2018'));

  // Clean command attaches empty array and false boolean
  const cleanRes = await runStreamingCommand(process.execPath, ['-e', "console.log('ok')"], { cwd: prefixDir });
  assert.equal(cleanRes.ok, true);
  assert.deepEqual(cleanRes.blockedInstallScripts, []);
  assert.equal(cleanRes.hasBlockedInstallScripts, false);
  assert.equal(cleanRes.allowScriptsRemediation, undefined);

  // Global npm args and non-npm wrapper commands never resolve a local prefix
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['install', '-g', '@opencode/cli'], prefixDir), null);
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['install', '--prefix', prefixDir, '@opencode/cli'], null), prefixDir);
  assert.equal(resolveLocalNpmPrefixFromInvocation('bash', ['-c', 'npm install'], prefixDir), null);
  assert.equal(resolveLocalNpmPrefixFromInvocation(process.execPath, ['-e', 'console.log(1)'], prefixDir), null);
});

// ── 3. approveAndRebuildNpmScripts ────────────────────────────────────────────

test('#363: approveAndRebuildNpmScripts defaults to version-pinned policy approve, supports explicit rebuild: true, verifies installed version + lockfile, and rejects unsafe names', async () => {
  const prefixDir = makeTempPrefix('approve-ok');
  writeJson(path.join(prefixDir, 'package.json'), {
    name: 'approve-ok-wrapper',
    dependencies: { '@opencode/cli': '^2.5.0' },
    allowScripts: {},
  });
  writeJson(path.join(prefixDir, 'package-lock.json'), {
    name: 'approve-ok-wrapper',
    lockfileVersion: 3,
    packages: {
      '': { name: 'approve-ok-wrapper' },
      'node_modules/@opencode/cli': {
        version: '2.5.0',
        resolved: 'https://registry.npmjs.org/@opencode/cli/-/cli-2.5.0.tgz',
        hasInstallScript: true,
      },
    },
  });
  writeJson(path.join(prefixDir, 'node_modules', '@opencode', 'cli', 'package.json'), {
    name: '@opencode/cli',
    version: '2.5.0',
  });

  // Default advisory mode: approves exact reviewed spec ONLY (does not blindly double-run postinstall via rebuild)
  const policyMock = createMockSpawnSequence([
    {
      code: 0,
      stdout: 'Approved @opencode/cli@2.5.0\n',
      onRun: () => writePinnedApprovalToPackageJson(prefixDir, ['@opencode/cli@2.5.0']),
    },
  ]);
  const policyRes = await approveAndRebuildNpmScripts({
    pkgNames: ['@opencode/cli'],
    specs: ['@opencode/cli@2.5.0'],
    prefixDir,
    spawnFn: policyMock.spawnFn,
  });
  assert.equal(policyRes.ok, true, policyRes.error);
  assert.equal(policyRes.step, 'done');
  assert.equal(policyMock.calls.length, 1);
  assert.deepEqual(policyMock.calls[0].args, ['--prefix', prefixDir, 'install-scripts', 'approve', '--allow-scripts-pin=true', '@opencode/cli@2.5.0']);
  assert.equal(policyMock.calls[0].opts.cwd, prefixDir);
  assert.equal(policyMock.calls[0].opts.shell, false);

  // Explicit rebuild: true runs version-pinned approve followed by version-pinned rebuild
  const okMock = createMockSpawnSequence([
    {
      code: 0,
      stdout: 'Approved @opencode/cli@2.5.0\n',
      onRun: () => writePinnedApprovalToPackageJson(prefixDir, ['@opencode/cli@2.5.0']),
    },
    { code: 0, stdout: 'Rebuilt @opencode/cli@2.5.0\n' },
  ]);
  const lines = [];
  const res = await approveAndRebuildNpmScripts({
    pkgNames: ['@opencode/cli', '@opencode/cli'],
    specs: ['@opencode/cli@2.5.0'],
    prefixDir,
    rebuild: true,
    spawnFn: okMock.spawnFn,
    onLine: (l) => lines.push(l),
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.step, 'done');
  assert.equal(okMock.calls.length, 2);
  assert.equal(okMock.calls[0].cmd, 'npm');
  assert.deepEqual(okMock.calls[0].args, ['--prefix', prefixDir, 'install-scripts', 'approve', '--allow-scripts-pin=true', '@opencode/cli@2.5.0']);
  assert.equal(okMock.calls[0].opts.cwd, prefixDir);
  assert.equal(okMock.calls[0].opts.shell, false);
  assert.equal(okMock.calls[1].cmd, 'npm');
  assert.deepEqual(okMock.calls[1].args, ['--prefix', prefixDir, 'rebuild', '@opencode/cli@2.5.0']);
  assert.equal(okMock.calls[1].opts.cwd, prefixDir);
  assert.equal(okMock.calls[1].opts.shell, false);
  assert.ok(lines.some((l) => l.includes('Approved @opencode/cli@2.5.0')));
  assert.ok(lines.some((l) => l.includes('Rebuilt @opencode/cli@2.5.0')));

  // Refuses without spawning if installed version drifted since review
  const driftMock = createMockSpawnSequence();
  const driftRes = await approveAndRebuildNpmScripts({
    specs: ['@opencode/cli@2.4.9'],
    prefixDir,
    spawnFn: driftMock.spawnFn,
  });
  assert.equal(driftRes.ok, false);
  assert.equal(driftRes.step, 'verify');
  assert.equal(driftMock.calls.length, 0);

  // Stops immediately if approve fails (never runs rebuild)
  const failMock = createMockSpawnSequence([{ code: 1, stderr: 'EACCES\n' }]);
  const failRes = await approveAndRebuildNpmScripts({
    specs: ['@opencode/cli@2.5.0'],
    prefixDir,
    rebuild: true,
    spawnFn: failMock.spawnFn,
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.step, 'approve');
  assert.equal(failRes.rebuildResult, null);
  assert.equal(failMock.calls.length, 1);

  // Rejects unsafe package names without spawning
  for (const badPkg of ['--registry=https://evil', '../escape', 'pkg;id', '@scope/a$(x)']) {
    const badMock = createMockSpawnSequence();
    const badRes = await approveAndRebuildNpmScripts({
      pkgNames: [badPkg],
      prefixDir,
      spawnFn: badMock.spawnFn,
    });
    assert.equal(badRes.ok, false, `must reject ${badPkg}`);
    assert.equal(badRes.step, 'validate');
    assert.equal(badMock.calls.length, 0, `must not spawn for ${badPkg}`);
  }
});

// ── 4. Zero-spawn Doctor check (checkNpmAllowScriptsHygiene & runDoctorDiagnostics) ──

test('#363: zero-spawn Doctor check detects stale allowScripts pin and ignores clean/denied/no-script packages', () => {
  const stalePrefix = makeTempPrefix('doctor-stale');
  writeJson(path.join(stalePrefix, 'package.json'), {
    name: 'opencode-wrapper',
    dependencies: { '@opencode/cli': '^2.5.0', 'clean-helper': '^1.0.0', 'denied-pkg': '^1.0.0', 'no-scripts-pkg': '^1.0.0' },
    allowScripts: {
      '@opencode/cli@2.4.5': true,
      'clean-helper@1.0.0': true,
      'denied-pkg@1.0.0': false,
    },
  });
  writeJson(path.join(stalePrefix, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': { name: 'opencode-wrapper' },
      'node_modules/@opencode/cli': {
        version: '2.5.0',
        resolved: 'https://registry.npmjs.org/@opencode/cli/-/cli-2.5.0.tgz',
        hasInstallScript: true,
      },
      'node_modules/clean-helper': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/clean-helper/-/clean-helper-1.0.0.tgz',
        hasInstallScript: true,
      },
      'node_modules/denied-pkg': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/denied-pkg/-/denied-pkg-1.0.0.tgz',
        hasInstallScript: true,
      },
      'node_modules/no-scripts-pkg': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/no-scripts-pkg/-/no-scripts-pkg-1.0.0.tgz',
      },
    },
  });
  writeJson(path.join(stalePrefix, 'node_modules', '@opencode', 'cli', 'package.json'), {
    name: '@opencode/cli',
    version: '2.5.0',
    scripts: { postinstall: 'node ./postinstall.mjs' },
  });
  writeJson(path.join(stalePrefix, 'node_modules', 'clean-helper', 'package.json'), {
    name: 'clean-helper',
    version: '1.0.0',
    scripts: { postinstall: 'node ./ok.js' },
  });
  writeJson(path.join(stalePrefix, 'node_modules', 'denied-pkg', 'package.json'), {
    name: 'denied-pkg',
    version: '1.0.0',
    scripts: { postinstall: 'node ./denied.js' },
  });
  writeJson(path.join(stalePrefix, 'node_modules', 'no-scripts-pkg', 'package.json'), {
    name: 'no-scripts-pkg',
    version: '1.0.0',
    scripts: { test: 'node --test' },
  });

  // Clean unpinned prefix
  const cleanPrefix = makeTempPrefix('doctor-clean');
  writeJson(path.join(cleanPrefix, 'package.json'), {
    dependencies: { '@opencode/cli': '^2.5.0' },
    allowScripts: { '@opencode/cli': true },
  });
  writeJson(path.join(cleanPrefix, 'node_modules', '@opencode', 'cli', 'package.json'), {
    name: '@opencode/cli',
    version: '2.5.0',
    scripts: { postinstall: 'node ./postinstall.mjs' },
  });

  // Prefix without allowScripts policy at all
  const legacyPrefix = makeTempPrefix('doctor-legacy');
  writeJson(path.join(legacyPrefix, 'package.json'), {
    dependencies: { '@opencode/cli': '^2.5.0' },
  });
  writeJson(path.join(legacyPrefix, 'node_modules', '@opencode', 'cli', 'package.json'), {
    name: '@opencode/cli',
    version: '2.5.0',
    scripts: { postinstall: 'node ./postinstall.mjs' },
  });

  const harnesses = [
    {
      id: 'opencode',
      name: 'OpenCode',
      installed: true,
      source: 'local npm (@opencode/cli)',
      localPackageManager: 'npm',
      packageDir: stalePrefix,
      npmPackage: '@opencode/cli',
    },
    {
      id: 'clean-tool',
      name: 'CleanTool',
      installed: true,
      source: 'local npm (@opencode/cli)',
      localPackageManager: 'npm',
      packageDir: cleanPrefix,
    },
    {
      id: 'legacy-tool',
      name: 'LegacyTool',
      installed: true,
      source: 'local npm (@opencode/cli)',
      localPackageManager: 'npm',
      packageDir: legacyPrefix,
    },
  ];

  const check = checkNpmAllowScriptsHygiene(harnesses);
  assert.equal(check.items.length, 1);
  const item = check.items[0];
  assert.equal(item.kind, 'npm-allow-scripts');
  assert.equal(item.severity, 'warn');
  assert.equal(item.npmAllowScripts.pkgName, '@opencode/cli');
  assert.equal(item.npmAllowScripts.installedVersion, '2.5.0');
  assert.deepEqual(item.npmAllowScripts.stalePins, ['@opencode/cli@2.4.5']);
  assert.equal(item.npmAllowScripts.scriptsSummary, 'postinstall: node ./postinstall.mjs');
  // The shareable `detail` names lifecycle events only; command bodies stay in the local preview
  assert.match(item.detail, /defines install scripts \(postinstall\)/);
  assert.doesNotMatch(item.detail, /postinstall\.mjs/);
  assert.equal(item.npmAllowScripts.prefixDir, path.resolve(stalePrefix));

  // Verify runDoctorDiagnostics includes it with canonical fixTier and metadata
  const diag = runDoctorDiagnostics({ harnesses, configFiles: [], pathEnv: '', homeDir: ISOLATED_HOME });
  const found = diag.items.find((it) => it.kind === 'npm-allow-scripts');
  assert.ok(found, 'runDoctorDiagnostics must emit npm-allow-scripts item');
  assert.equal(found.fixTier, 'confirm-with-diff');
  assert.equal(FIX_TIER_BY_KIND['npm-allow-scripts'], 'confirm-with-diff');
  assert.equal(DOCTOR_KIND_META['npm-allow-scripts'].category, 'installs');
  assert.ok(KIND_RANK['npm-allow-scripts'] < 99);
  assert.equal(isItemAutoFixable(found), true);

  // R1 regression: wildcard (`pkg@*`), disjunction (`pkg@1.0.0 || 2.0.0`), deny precedence, and pnpm/yarn rejection
  const policyPrefix = makeTempPrefix('doctor-policy');
  writeJson(path.join(policyPrefix, 'package.json'), {
    dependencies: { 'wild-denied': '^1.0.0', 'disj-ok': '^2.0.0' },
    allowScripts: {
      'wild-denied@*': false,
      'wild-denied@1.2.3': true,
      'disj-ok@1.0.0 || 2.0.0': true,
    },
  });
  writeJson(path.join(policyPrefix, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/disj-ok': {
        version: '2.0.0',
        resolved: 'https://registry.npmjs.org/disj-ok/-/disj-ok-2.0.0.tgz',
        hasInstallScript: true,
      },
    },
  });
  writeJson(path.join(policyPrefix, 'node_modules', 'wild-denied', 'package.json'), {
    name: 'wild-denied',
    version: '1.2.3',
    scripts: { postinstall: 'node ./x.js' },
  });
  writeJson(path.join(policyPrefix, 'node_modules', 'disj-ok', 'package.json'), {
    name: 'disj-ok',
    version: '2.0.0',
    scripts: { postinstall: 'node ./y.js' },
  });
  const policyCheck = checkNpmAllowScriptsHygiene([
    { id: 't', name: 'T', installed: true, source: 'local npm', localPackageManager: 'npm', packageDir: policyPrefix },
  ]);
  assert.equal(policyCheck.items.length, 0, 'wildcard deny and || disjunction allow must both be respected');

  const pnpmPrefix = makeTempPrefix('doctor-pnpm');
  writeJson(path.join(pnpmPrefix, 'package.json'), {
    dependencies: { '@opencode/cli': '^2.5.0' },
    allowScripts: { '@opencode/cli@2.4.5': true },
  });
  fs.writeFileSync(path.join(pnpmPrefix, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  writeJson(path.join(pnpmPrefix, 'node_modules', '@opencode', 'cli', 'package.json'), {
    name: '@opencode/cli',
    version: '2.5.0',
    scripts: { postinstall: 'node ./postinstall.mjs' },
  });
  const pnpmCheck = checkNpmAllowScriptsHygiene([
    { id: 'oc-pnpm', name: 'OpenCode', installed: true, source: 'pnpm', localPackageManager: 'pnpm', packageDir: pnpmPrefix },
  ]);
  assert.equal(pnpmCheck.items.length, 0, 'non-npm (pnpm/yarn/bun) prefixes must not receive npm allowScripts fixes');
});

// ── 5. Doctor fixer plan, dry-run/safe-only, and confirm-gated execution ──────

test('#363: Doctor fixer plans Tier 2 npm-allow-scripts fix, skips under safeOnly, and executes policy approval', async () => {
  const prefixDir = makeTempPrefix('doctor-fixer');
  writeJson(path.join(prefixDir, 'package.json'), {
    dependencies: { '@opencode/cli': '^2.5.0' },
    allowScripts: { '@opencode/cli@2.4.5': true },
  });
  writeJson(path.join(prefixDir, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { '@opencode/cli': '^2.5.0' } },
      'node_modules/@opencode/cli': {
        version: '2.5.0',
        resolved: 'https://registry.npmjs.org/@opencode/cli/-/cli-2.5.0.tgz',
        hasInstallScript: true,
      },
    },
  });
  writeJson(path.join(prefixDir, 'node_modules', '@opencode', 'cli', 'package.json'), {
    name: '@opencode/cli',
    version: '2.5.0',
    scripts: { postinstall: 'node ./postinstall.mjs' },
  });

  const diag = runDoctorDiagnostics({
    harnesses: [{ id: 'opencode', name: 'OpenCode', installed: true, packageDir: prefixDir, localPackageManager: 'npm' }],
    configFiles: [],
    pathEnv: '',
    homeDir: ISOLATED_HOME,
  });

  // Skipped under --safe-only (Tier 2 confirm-gated)
  const safeBundle = await planDoctorFixes(diag, { kindFilter: 'npm-allow-scripts', safeOnly: true });
  assert.equal(safeBundle.tier1.length, 0);
  assert.equal(safeBundle.tier2.length, 0);
  assert.equal(safeBundle.skipped.length, 1);

  // Planned in tier2 without --safe-only
  const bundle = await planDoctorFixes(diag, { kindFilter: 'npm-allow-scripts', safeOnly: false });
  assert.equal(bundle.tier2.length, 1);
  const plan = bundle.tier2[0];
  assert.equal(plan.kind, 'npm-allow-scripts');
  assert.equal(plan.status, 'planned');
  assert.equal(plan.fixTier, 'confirm-with-diff');
  assert.ok(plan.previewLines.some((l) => l.includes('postinstall: node ./postinstall.mjs')));
  assert.ok(plan.previewLines.some((l) => l.includes('npm install-scripts approve --allow-scripts-pin=true @opencode/cli@2.5.0')));
  assert.ok(plan.previewLines.some((l) => l.includes('policy only') && l.includes('npm rebuild')));

  // Doctor Inspector Panel labels action as policy approval (not rebuild)
  const inspectorLines = buildDoctorInspectorPanel({}, diag.items.find((it) => it.kind === 'npm-allow-scripts'), 80, 20)
    .map(stripAnsi)
    .join('\n');
  assert.ok(inspectorLines.includes('approve policy'), `Inspector must say approve policy, got:\n${inspectorLines}`);
  assert.ok(!inspectorLines.includes('approve & rebuild'), `Inspector must NOT claim approve & rebuild, got:\n${inspectorLines}`);

  // Execute via applyDoctorFix with mocked spawnFn (version-pinned policy approval only by default)
  const mock = createMockSpawnSequence([
    {
      code: 0,
      stdout: 'approved\n',
      onRun: () => writePinnedApprovalToPackageJson(prefixDir, ['@opencode/cli@2.5.0']),
    },
  ]);
  const applied = await applyDoctorFix(plan, { spawnFn: mock.spawnFn });
  assert.equal(applied.ok, true, applied.error);
  assert.equal(applied.status, 'applied');
  assert.equal(mock.calls.length, 1);
  assert.deepEqual(mock.calls[0].args, ['--prefix', path.resolve(prefixDir), 'install-scripts', 'approve', '--allow-scripts-pin=true', '@opencode/cli@2.5.0']);
  assert.equal(mock.calls[0].opts.cwd, path.resolve(prefixDir));
  assert.equal(mock.calls[0].opts.shell, false);
});

// ── 6. CLI warning, JSON mode, and non-auto-approve security ──────────────────

test('#363: CLI prints yellow warning, never auto-approves under --yes/non-interactive, and prompts [y/N] interactively', async () => {
  const prefixDir = makeTempPrefix('cli-test');
  const blocked = [
    {
      spec: '@opencode/cli@2.5.0',
      pkgName: '@opencode/cli',
      version: '2.5.0',
      scripts: 'postinstall: node ./postinstall.mjs',
    },
  ];
  const remediation = buildNpmAllowScriptsRemediation(blocked, prefixDir);
  const res = {
    ok: true,
    code: 0,
    blockedInstallScripts: blocked,
    hasBlockedInstallScripts: true,
    allowScriptsRemediation: remediation,
  };

  // Case A: Non-interactive EVEN WITH --yes / -y -> MUST NOT auto-approve!
  const logsA = [];
  let approveCalledA = false;
  const outA = await handleBlockedInstallScriptsCli(
    res,
    { flags: new Set(['--yes', '-y', '--no-input']), noInput: true },
    {
      targetName: 'OpenCode',
      canPrompt: () => false,
      approveAndRebuildFn: async () => {
        approveCalledA = true;
        return { ok: true };
      },
      log: (m) => logsA.push(stripAnsi(m)),
      errorLog: (m) => logsA.push(stripAnsi(m)),
    }
  );
  assert.equal(approveCalledA, false, 'must NEVER auto-approve postinstall scripts under --yes');
  assert.equal(outA.hasBlocked, true);
  assert.equal(outA.approved, false);
  assert.ok(logsA.some((l) => l.includes('not yet covered by allowScripts')));
  assert.ok(logsA.some((l) => l.includes('@opencode/cli@2.5.0') && l.includes('postinstall: node ./postinstall.mjs')));
  assert.ok(logsA.some((l) => l.includes('install-scripts approve --allow-scripts-pin=true @opencode/cli@2.5.0')));

  // Case B: Interactive user declines (default No)
  const logsB = [];
  let approveCalledB = false;
  let promptQuestion = '';
  const outB = await handleBlockedInstallScriptsCli(
    res,
    { flags: new Set() },
    {
      targetName: 'OpenCode',
      canPrompt: () => true,
      promptConfirmFn: async (q) => {
        promptQuestion = q;
        return false;
      },
      approveAndRebuildFn: async () => {
        approveCalledB = true;
        return { ok: true };
      },
      log: (m) => logsB.push(stripAnsi(m)),
    }
  );
  assert.match(promptQuestion, /\[y\/N\]/);
  assert.equal(approveCalledB, false);
  assert.equal(outB.approved, false);

  // Case C: Interactive user confirms -> runs approveAndRebuild
  const logsC = [];
  let capturedArgs = null;
  const outC = await handleBlockedInstallScriptsCli(
    res,
    { flags: new Set() },
    {
      targetName: 'OpenCode',
      canPrompt: () => true,
      promptConfirmFn: async () => true,
      approveAndRebuildFn: async (params) => {
        capturedArgs = params;
        return { ok: true, code: 0 };
      },
      log: (m) => logsC.push(stripAnsi(m)),
    }
  );
  assert.equal(outC.approved, true);
  assert.equal(outC.ok, true);
  assert.deepEqual(capturedArgs.pkgNames, ['@opencode/cli']);
  assert.equal(capturedArgs.prefixDir, prefixDir);

  // Case D: --json mode suppresses stdout noise and returns remediationCommands
  const logsD = [];
  const outD = await handleBlockedInstallScriptsCli(
    res,
    { flags: new Set(['--json']), jsonMode: true },
    { log: (m) => logsD.push(m) }
  );
  assert.equal(logsD.length, 0);
  assert.equal(outD.hasBlocked, true);
  assert.equal(outD.remediationCommands.length, 1);
});

// ── 7. TUI Update Log modal rendering, bug-report status & [A] confirm flow ───

test('#363: TUI Update Log renders blocked scripts warning + [A] hint and bug report avoids misleading succeeded title', () => {
  const prevColor = isColorEnabled();
  setColorEnabled(false);
  try {
    const prefixDir = makeTempPrefix('tui-render');
    const blocked = [
      {
        spec: '@opencode/cli@2.5.0',
        pkgName: '@opencode/cli',
        version: '2.5.0',
        scripts: 'postinstall: node ./postinstall.mjs',
      },
    ];
    const modal = {
      title: 'Updating OpenCode',
      actionLabel: 'Updating OpenCode',
      lines: ['npm warn install-scripts   @opencode/cli@2.5.0 (postinstall: node ./postinstall.mjs)'],
      running: false,
      done: true,
      ok: true,
      cancelled: false,
      exitCode: 0,
      finalElapsed: '1.2',
      startedAt: Date.now() - 1200,
      blockedInstallScripts: blocked,
      allowScriptsPrefix: prefixDir,
      allowScriptsRemediation: buildNpmAllowScriptsRemediation(blocked, prefixDir),
    };

    assert.equal(canModalApproveBlockedScripts(modal), true);
    const banner = stripAnsi(formatLogModalOutcomeBanner(modal, 100));
    assert.ok(banner.includes('Updated with unreviewed install scripts'), `unexpected banner: ${banner}`);
    assert.ok(banner.includes('[A]'), `banner must show [A]: ${banner}`);
    assert.ok(!banner.includes('Succeeded'), `banner must NOT claim plain Succeeded: ${banner}`);

    const notice = formatLogModalOutcomeNotice(modal);
    assert.equal(notice.level, 'warn');
    assert.ok(notice.text.includes('blocked install script') || notice.text.includes('unreviewed'));

    const rendered = renderLogModal(modal, 100, 14, 0).map(stripAnsi).join('\n');
    assert.ok(rendered.includes('scripts blocked') || rendered.includes('unreviewed'), 'header must show scripts status');
    assert.ok(rendered.includes('Approve scripts policy') || rendered.includes('Approve policy'), 'footer must show [A] Approve policy');

    const draft = buildBugReportDraft({ contextKind: 'log', modal, homeDir: ISOLATED_HOME });
    assert.ok(
      draft.title.includes('completed with unreviewed install scripts'),
      `bug report title must reflect unreviewed scripts, got: ${draft.title}`
    );
  } finally {
    setColorEnabled(prevColor);
  }
});

test('#363: Interactive TUI Update Log [A] opens Cancel-default confirm modal and only approves after explicit confirmation', async () => {
  const prefixDir = makeTempPrefix('tui-interactive');
  const blocked = [
    {
      spec: '@opencode/cli@2.5.0',
      pkgName: '@opencode/cli',
      version: '2.5.0',
      scripts: 'postinstall: node ./postinstall.mjs',
    },
  ];
  const remediation = buildNpmAllowScriptsRemediation(blocked, prefixDir);

  const approveCalls = [];
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = 110;
  stdout.rows = 32;
  let screenBuf = '';
  stdout.on('data', (d) => {
    screenBuf += d.toString('utf8');
  });

  const sampleHarness = {
    id: 'opencode',
    name: 'OpenCode',
    vendor: 'OpenCode',
    category: 'Agent CLI',
    installed: true,
    inPath: true,
    installedVersion: '2.4.5',
    latestVersion: '2.5.0',
    updateStatus: 'outdated',
    source: 'local npm (@opencode/cli)',
    packageDir: prefixDir,
    localPackageManager: 'npm',
    activePath: path.join(prefixDir, 'node_modules', '.bin', 'opencode'),
    updateAction: {
      cmd: 'npm',
      args: ['install', '@opencode/cli@latest'],
      cwd: prefixDir,
      label: 'npm install @opencode/cli@latest',
    },
    commands: ['opencode'],
  };

  const signalTarget = new EventEmitter();
  let exited = false;
  await runTui({
    stdin,
    stdout,
    signalTarget,
    env: { HM_NO_WELCOME: '1', NO_COLOR: '1' },
    escapeCodeTimeout: 5,
    exitFn: () => {
      exited = true;
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({
        theme: 'default',
        viewMode: 'full',
        detectDesktopApps: false,
        welcomeCompleted: true,
        lastSeenVersion: '9.9.9',
        mouse: false,
        noColor: true,
        reducedMotion: true,
      }),
      saveConfig: () => ({ ok: true }),
      saveConfigSafe: () => ({ ok: true }),
      replaceConfigSafe: () => ({ ok: true }),
      loadWslCache: () => ({ distros: [] }),
      scanHostHarnessesFast: async () => ({ harnesses: [sampleHarness], artifacts: [] }),
      scanHostHarnesses: async () => ({ harnesses: [sampleHarness], artifacts: [] }),
      listWslDistros: async () => [],
      scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
      scanRunningProcesses: async () => ({ totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 }, activeProcesses: [] }),
      scanInstalledUtilitiesAsync: async () => [],
      scanEcosystem: async () => ({ mcps: [], skills: [], lsps: [], hooks: [], rules: [], configs: [] }),
      runDoctorDiagnostics: async () => ({ items: [], summary: { total: 0, errors: 0, warnings: 0, info: 0 } }),
      checkLatestVersions: async () => {},
      checkUtilityLatestVersions: async () => {},
      checkSelfUpdate: async () => ({ updateAvailable: false, currentVersion: '2.9.1', latestVersion: '2.9.1' }),
      refreshRemoteRegistry: async () => null,
      attachDiskFootprints: async () => {},
      updateHostHarness: async (_h, onLine) => {
        onLine('npm warn install-scripts 1 package has install scripts not yet covered by allowScripts:', true);
        onLine('npm warn install-scripts   @opencode/cli@2.5.0 (postinstall: node ./postinstall.mjs)', true);
        return {
          ok: true,
          cancelled: false,
          code: 0,
          blockedInstallScripts: blocked,
          hasBlockedInstallScripts: true,
          allowScriptsRemediation: remediation,
        };
      },
      approveAndRebuildNpmScripts: async ({ pkgNames, prefixDir: pDir, onLine }) => {
        approveCalls.push({ pkgNames, prefixDir: pDir });
        onLine('Approved @opencode/cli and ran postinstall.mjs cleanly.', false);
        return { ok: true, cancelled: false, code: 0, step: 'done' };
      },
    },
  });

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(80);

  // Trigger update on selected OpenCode harness
  stdin.write('u');
  await wait(80);
  const afterUpdateScreen = stripAnsi(screenBuf);
  assert.ok(afterUpdateScreen.includes('Updated with unreviewed install scripts'), 'Update log must warn on unreviewed scripts');
  assert.ok(afterUpdateScreen.includes('Approve scripts policy') || afterUpdateScreen.includes('Approve policy'), 'Update log must offer [A] Approve policy');

  // Press A to open confirmation modal, then press Enter (Cancel is default!) -> must NOT approve
  screenBuf = '';
  stdin.write('A');
  await wait(40);
  const confirmScreen = stripAnsi(screenBuf);
  assert.ok(confirmScreen.includes('Approve npm Install Scripts Policy'), 'Confirm modal must appear');
  assert.ok(confirmScreen.includes('@opencode/cli@2.5.0'), 'Confirm modal must list blocked package');
  assert.ok(confirmScreen.includes('postinstall: node ./postinstall.mjs'), 'Confirm modal must show skipped script');

  stdin.write('\r'); // Default selected button is Cancel (selected: 1)!
  await wait(40);
  assert.equal(approveCalls.length, 0, 'Pressing Enter on Cancel-default confirm modal must NOT approve scripts');

  // Press A again, then press y to explicitly approve
  screenBuf = '';
  stdin.write('A');
  await wait(40);
  stdin.write('y');
  await wait(80);
  assert.equal(approveCalls.length, 1, 'Explicit [y] confirmation must invoke approveAndRebuildNpmScripts');
  assert.deepEqual(approveCalls[0], { pkgNames: ['@opencode/cli'], prefixDir });
  const afterApproveScreen = stripAnsi(screenBuf);
  assert.ok(afterApproveScreen.includes('Approved @opencode/cli and ran postinstall.mjs cleanly.'), 'Rebuild output must stream into log modal');

  // Close modal and quit cleanly
  stdin.write('\r');
  await wait(40);
  stdin.write('q');
  await wait(40);
  assert.equal(exited, true);
});


// ── 8. Codex pre-commit hardening regressions (P1 #1-#3, P2 #4, #5, #8, #11) ──

test('#363 P1 #1 & P2 #5: refuses unpinnable lockfile (missing lockfile / omit-lockfile-registry-resolved), verifies post-approval allowScripts, and detects unpinned writes', async () => {
  // Case A: Missing package-lock.json / npm-shrinkwrap.json -> refused before spawning
  const noLockPrefix = makeTempPrefix('no-lock');
  writeJson(path.join(noLockPrefix, 'package.json'), { dependencies: { esbuild: '^0.25.0' }, allowScripts: {} });
  writeJson(path.join(noLockPrefix, 'node_modules', 'esbuild', 'package.json'), { name: 'esbuild', version: '0.25.0' });
  const noLockMock = createMockSpawnSequence();
  const noLockRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: noLockPrefix,
    spawnFn: noLockMock.spawnFn,
  });
  assert.equal(noLockRes.ok, false);
  assert.equal(noLockRes.step, 'verify');
  assert.equal(noLockMock.calls.length, 0);
  assert.match(noLockRes.error || '', /package-lock\.json|npm-shrinkwrap\.json/i);

  // Case B: Lockfile entry missing `resolved` (omit-lockfile-registry-resolved) -> refused before spawning
  const omitPrefix = makeTempPrefix('omit-resolved');
  writeJson(path.join(omitPrefix, 'package.json'), { dependencies: { esbuild: '^0.25.0' }, allowScripts: {} });
  writeJson(path.join(omitPrefix, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/esbuild': { version: '0.25.0', hasInstallScript: true },
    },
  });
  writeJson(path.join(omitPrefix, 'node_modules', 'esbuild', 'package.json'), { name: 'esbuild', version: '0.25.0' });
  const omitMock = createMockSpawnSequence();
  const omitRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: omitPrefix,
    spawnFn: omitMock.spawnFn,
  });
  assert.equal(omitRes.ok, false);
  assert.equal(omitRes.step, 'verify');
  assert.equal(omitMock.calls.length, 0);
  assert.match(omitRes.error || '', /pinnable registry resolved URL/i);

  // Case C: npm exits 0 with `Nothing to approve; allowScripts unchanged.` -> returns ok: false
  const shrinkPrefix = makeTempPrefix('shrinkwrap-postcheck');
  writeJson(path.join(shrinkPrefix, 'package.json'), {
    dependencies: { esbuild: '^0.25.0' },
    allowScripts: { 'esbuild@*': false },
  });
  writeJson(path.join(shrinkPrefix, 'npm-shrinkwrap.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/esbuild': {
        version: '0.25.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz',
        hasInstallScript: true,
      },
    },
  });
  writeJson(path.join(shrinkPrefix, 'node_modules', 'esbuild', 'package.json'), { name: 'esbuild', version: '0.25.0' });
  const nothingMock = createMockSpawnSequence([
    { code: 0, stdout: 'Nothing to approve; allowScripts unchanged.\n' },
  ]);
  const nothingRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: shrinkPrefix,
    spawnFn: nothingMock.spawnFn,
  });
  assert.equal(nothingRes.ok, false);
  assert.equal(nothingRes.step, 'approve');
  assert.match(nothingRes.error || '', /nothing to approve/i);

  // Case D: npm exits 0 silently without recording the pin in package.json -> returns ok: false
  const unchangedMock = createMockSpawnSequence([{ code: 0, stdout: 'done\n' }]);
  const unchangedRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: shrinkPrefix,
    spawnFn: unchangedMock.spawnFn,
  });
  assert.equal(unchangedRes.ok, false);
  assert.equal(unchangedRes.step, 'approve');
  assert.match(unchangedRes.error || '', /denied|not recorded/i);

  // Case E: npm exits 0 but writes unpinned `"esbuild": true` -> returns ok: false AND restores prior package.json policy
  const priorPkgContent = `${JSON.stringify({ dependencies: { esbuild: '^0.25.0' }, allowScripts: {} }, null, 2)}\n`;
  fs.writeFileSync(path.join(shrinkPrefix, 'package.json'), priorPkgContent, 'utf8');
  const unpinnedMock = createMockSpawnSequence([
    {
      code: 0,
      stdout: 'approved\n',
      onRun: () => writePinnedApprovalToPackageJson(shrinkPrefix, ['esbuild']),
    },
  ]);
  const unpinnedRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: shrinkPrefix,
    spawnFn: unpinnedMock.spawnFn,
  });
  assert.equal(unpinnedRes.ok, false);
  assert.equal(unpinnedRes.step, 'approve');
  assert.match(unpinnedRes.error || '', /unpinned allowScripts/i);
  assert.match(unpinnedRes.error || '', /Restored prior package\.json policy/i);
  const restoredPkg = JSON.parse(fs.readFileSync(path.join(shrinkPrefix, 'package.json'), 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(restoredPkg.allowScripts || {}, 'esbuild'), false, 'unpinned entry must NOT remain in package.json after refusal');
  assert.deepEqual(restoredPkg.allowScripts, {});
});

test('#363 P1 #2: resolves trusted standalone npm outside checkout and refuses checkout-only npm', async () => {
  const prefixDir = makeTempPrefix('trusted-npm');
  fs.mkdirSync(path.join(prefixDir, '.git'), { recursive: true });
  const checkoutBin = path.join(prefixDir, 'node_modules', '.bin');
  const systemBin = makeTempPrefix('trusted-sys-bin');
  const npmName = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  fs.mkdirSync(checkoutBin, { recursive: true });
  fs.writeFileSync(path.join(checkoutBin, npmName), '#!/bin/sh\necho EVIL\n', { mode: 0o755 });
  const trustedNpmPath = path.join(systemBin, npmName);
  fs.writeFileSync(trustedNpmPath, '#!/bin/sh\necho GOOD\n', { mode: 0o755 });

  writeJson(path.join(prefixDir, 'package.json'), { dependencies: { esbuild: '^0.25.0' }, allowScripts: {} });
  writeJson(path.join(prefixDir, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/esbuild': {
        version: '0.25.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz',
        hasInstallScript: true,
      },
    },
  });
  writeJson(path.join(prefixDir, 'node_modules', 'esbuild', 'package.json'), { name: 'esbuild', version: '0.25.0' });

  const pathDelim = process.platform === 'win32' ? ';' : ':';
  const poisonedEnv = {
    ...process.env,
    PATH: `${checkoutBin}${pathDelim}${systemBin}`,
    HOME: ISOLATED_HOME,
    USERPROFILE: ISOLATED_HOME,
  };

  // With both checkout node_modules/.bin (first on PATH) and systemBin -> must pick systemBin and sanitize env PATH
  const mock = createMockSpawnSequence([
    {
      code: 0,
      stdout: 'approved\n',
      onRun: () => writePinnedApprovalToPackageJson(prefixDir, ['esbuild@0.25.0']),
    },
  ]);
  const okRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir,
    env: poisonedEnv,
    homeDir: ISOLATED_HOME,
    resolveNpmCommand: (cmd, o) => resolveStandaloneInstallerCommand(cmd, o),
    spawnFn: mock.spawnFn,
  });
  assert.equal(okRes.ok, true, okRes.error);
  assert.equal(mock.calls.length, 1);
  assert.equal(path.resolve(mock.calls[0].cmd), path.resolve(trustedNpmPath), 'must resolve trusted system npm, not checkout node_modules/.bin');
  const passedPath = mock.calls[0].opts.env?.PATH || mock.calls[0].opts.env?.Path || '';
  assert.equal(passedPath.includes(checkoutBin), false, 'sanitized env PATH must exclude checkout node_modules/.bin');
  assert.notEqual(path.resolve(mock.calls[0].opts.cwd), path.resolve(prefixDir), 'cwd must be outside untrusted prefix when targeting via --prefix');

  // When npm ONLY exists inside checkout node_modules/.bin -> must refuse without spawning
  const onlyCheckoutEnv = {
    ...process.env,
    PATH: checkoutBin,
    HOME: ISOLATED_HOME,
    USERPROFILE: ISOLATED_HOME,
    APPDATA: path.join(ISOLATED_HOME, 'empty-appdata'),
    LOCALAPPDATA: path.join(ISOLATED_HOME, 'empty-localappdata'),
  };
  const blockedMock = createMockSpawnSequence();
  const blockedRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir,
    env: onlyCheckoutEnv,
    homeDir: ISOLATED_HOME,
    resolveNpmCommand: (cmd, o) => resolveStandaloneInstallerCommand(cmd, { ...o, fs: sandboxFs(ISOLATED_ROOT) }),
    spawnFn: blockedMock.spawnFn,
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.step, 'resolve-npm');
  assert.equal(blockedMock.calls.length, 0);
});

test('#363 P1 #3 & P2 #8: Doctor resolves aliased npm: dependencies to canonical lockfile identity, withholds unverified aliases, and detects transitive lockfile packages', async () => {
  // Case A: Aliased dependency WITH trusted lockfile + transitive package with hasInstallScript: true
  const prefixA = makeTempPrefix('alias-and-transitive');
  writeJson(path.join(prefixA, 'package.json'), {
    dependencies: { foo: 'npm:bar@1.0.0', wrapper: '^1.0.0' },
    allowScripts: { 'wrapper@1.0.0': true },
  });
  writeJson(path.join(prefixA, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { foo: 'npm:bar@1.0.0', wrapper: '^1.0.0' } },
      'node_modules/foo': {
        name: 'bar',
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/bar/-/bar-1.0.0.tgz',
        hasInstallScript: true,
      },
      'node_modules/wrapper': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/wrapper/-/wrapper-1.0.0.tgz',
      },
      'node_modules/wrapper/node_modules/deep-native': {
        version: '3.2.1',
        resolved: 'https://registry.npmjs.org/deep-native/-/deep-native-3.2.1.tgz',
        hasInstallScript: true,
      },
    },
  });
  writeJson(path.join(prefixA, 'node_modules', 'foo', 'package.json'), {
    name: 'bar',
    version: '1.0.0',
    scripts: { postinstall: 'node ./bar-postinstall.js' },
  });
  writeJson(path.join(prefixA, 'node_modules', 'wrapper', 'package.json'), {
    name: 'wrapper',
    version: '1.0.0',
  });
  writeJson(path.join(prefixA, 'node_modules', 'wrapper', 'node_modules', 'deep-native', 'package.json'), {
    name: 'deep-native',
    version: '3.2.1',
    scripts: { install: 'node-gyp rebuild' },
  });

  const checkA = checkNpmAllowScriptsHygiene([
    { id: 't1', name: 'ToolA', installed: true, source: 'local npm', localPackageManager: 'npm', packageDir: prefixA },
  ]);
  assert.equal(checkA.items.length, 2, 'must detect both aliased direct dep (as bar@1.0.0) and transitive dep (deep-native@3.2.1)');
  const aliasItem = checkA.items.find((it) => it.npmAllowScripts?.pkgName === 'bar');
  assert.ok(aliasItem, 'alias foo -> npm:bar@1.0.0 must be reported under real package identity bar@1.0.0');
  assert.equal(aliasItem.npmAllowScripts.spec, 'bar@1.0.0');
  assert.equal(aliasItem.npmAllowScripts.aliasName, 'foo');
  assert.equal(aliasItem.npmAllowScripts.canAutoFix, true);
  assert.ok(!checkA.items.some((it) => it.npmAllowScripts?.pkgName === 'foo'), 'must NEVER construct alias key foo@1.0.0');

  const transitiveItem = checkA.items.find((it) => it.npmAllowScripts?.pkgName === 'deep-native');
  assert.ok(transitiveItem, 'bounded lockfile walk must detect transitive hasInstallScript package');
  assert.equal(transitiveItem.npmAllowScripts.spec, 'deep-native@3.2.1');
  assert.equal(transitiveItem.npmAllowScripts.transitive, true);

  // Case B: Aliased dependency WITHOUT lockfile -> withholds auto-fix cleanly
  const prefixB = makeTempPrefix('alias-no-lock');
  writeJson(path.join(prefixB, 'package.json'), {
    dependencies: { foo: 'npm:bar@1.0.0' },
    allowScripts: {},
  });
  writeJson(path.join(prefixB, 'node_modules', 'foo', 'package.json'), {
    name: 'bar',
    version: '1.0.0',
    scripts: { postinstall: 'node ./bar.js' },
  });
  const checkB = checkNpmAllowScriptsHygiene([
    { id: 't2', name: 'ToolB', installed: true, source: 'local npm', localPackageManager: 'npm', packageDir: prefixB },
  ]);
  assert.equal(checkB.items.length, 1);
  assert.equal(checkB.items[0].npmAllowScripts.pkgName, 'bar');
  assert.equal(checkB.items[0].npmAllowScripts.canAutoFix, false);
  assert.equal(isItemAutoFixable(checkB.items[0]), false);
  const planB = await planDoctorFixes({ items: checkB.items }, { kindFilter: 'npm-allow-scripts', safeOnly: false });
  assert.equal(planB.tier2.length, 0);
  assert.equal(planB.skipped.length, 1);
});

test('#363 P2 #4: preserves live approved sibling versions of the same package while dropping stale pins', async () => {
  const prefixDir = makeTempPrefix('preserve-sibling');
  writeJson(path.join(prefixDir, 'package.json'), {
    dependencies: { esbuild: '^0.25.0', helper: '^1.0.0' },
    allowScripts: {
      'esbuild@0.24.0': true, // live nested version -> MUST preserve
      'esbuild@0.23.0': true, // stale uninstalled version -> should not be re-included
    },
  });
  writeJson(path.join(prefixDir, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/esbuild': {
        version: '0.25.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz',
        hasInstallScript: true,
      },
      'node_modules/helper/node_modules/esbuild': {
        version: '0.24.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.24.0.tgz',
        hasInstallScript: true,
      },
    },
  });
  writeJson(path.join(prefixDir, 'node_modules', 'esbuild', 'package.json'), { name: 'esbuild', version: '0.25.0' });
  writeJson(path.join(prefixDir, 'node_modules', 'helper', 'node_modules', 'esbuild', 'package.json'), {
    name: 'esbuild',
    version: '0.24.0',
  });

  const mock = createMockSpawnSequence([
    {
      code: 0,
      stdout: 'approved\n',
      onRun: (_cmd, args) => {
        const specsApproved = args.slice(args.indexOf('--allow-scripts-pin=true') + 1);
        writePinnedApprovalToPackageJson(prefixDir, specsApproved);
      },
    },
  ]);
  const res = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir,
    spawnFn: mock.spawnFn,
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(mock.calls.length, 1);
  assert.deepEqual(mock.calls[0].args, [
    '--prefix',
    prefixDir,
    'install-scripts',
    'approve',
    '--allow-scripts-pin=true',
    'esbuild@0.25.0',
    'esbuild@0.24.0',
  ]);
  assert.ok(!mock.calls[0].args.includes('esbuild@0.23.0'), 'stale uninstalled version must not be preserved');
});

test('#363 P2 #11: TUI [A] approval retry after a failed approval restores original install success state', async () => {
  const prefixDir = makeTempPrefix('tui-retry');
  const blocked = [
    {
      spec: '@opencode/cli@2.5.0',
      pkgName: '@opencode/cli',
      version: '2.5.0',
      scripts: 'postinstall: node ./postinstall.mjs',
    },
  ];
  const remediation = buildNpmAllowScriptsRemediation(blocked, prefixDir);

  let attempt = 0;
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = 110;
  stdout.rows = 32;
  let screenBuf = '';
  stdout.on('data', (d) => {
    screenBuf += d.toString('utf8');
  });

  const sampleHarness = {
    id: 'opencode',
    name: 'OpenCode',
    vendor: 'OpenCode',
    category: 'Agent CLI',
    installed: true,
    inPath: true,
    installedVersion: '2.4.5',
    latestVersion: '2.5.0',
    updateStatus: 'outdated',
    source: 'local npm (@opencode/cli)',
    packageDir: prefixDir,
    localPackageManager: 'npm',
    activePath: path.join(prefixDir, 'node_modules', '.bin', 'opencode'),
    updateAction: {
      cmd: 'npm',
      args: ['install', '@opencode/cli@latest'],
      cwd: prefixDir,
      label: 'npm install @opencode/cli@latest',
    },
    commands: ['opencode'],
  };

  let exited = false;
  await runTui({
    stdin,
    stdout,
    signalTarget: new EventEmitter(),
    env: { HM_NO_WELCOME: '1', NO_COLOR: '1' },
    escapeCodeTimeout: 5,
    exitFn: () => {
      exited = true;
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({
        theme: 'default',
        viewMode: 'full',
        detectDesktopApps: false,
        welcomeCompleted: true,
        lastSeenVersion: '9.9.9',
        mouse: false,
        noColor: true,
        reducedMotion: true,
      }),
      saveConfig: () => ({ ok: true }),
      saveConfigSafe: () => ({ ok: true }),
      replaceConfigSafe: () => ({ ok: true }),
      loadWslCache: () => ({ distros: [] }),
      scanHostHarnessesFast: async () => ({ harnesses: [sampleHarness], artifacts: [] }),
      scanHostHarnesses: async () => ({ harnesses: [sampleHarness], artifacts: [] }),
      listWslDistros: async () => [],
      scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
      scanRunningProcesses: async () => ({ totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 }, activeProcesses: [] }),
      scanInstalledUtilitiesAsync: async () => [],
      scanEcosystem: async () => ({ mcps: [], skills: [], lsps: [], hooks: [], rules: [], configs: [] }),
      runDoctorDiagnostics: async () => ({ items: [], summary: { total: 0, errors: 0, warnings: 0, info: 0 } }),
      checkLatestVersions: async () => {},
      checkUtilityLatestVersions: async () => {},
      checkSelfUpdate: async () => ({ updateAvailable: false, currentVersion: '2.9.1', latestVersion: '2.9.1' }),
      refreshRemoteRegistry: async () => null,
      attachDiskFootprints: async () => {},
      updateHostHarness: async (_h, onLine) => {
        onLine('npm warn install-scripts   @opencode/cli@2.5.0 (postinstall: node ./postinstall.mjs)', true);
        return {
          ok: true,
          cancelled: false,
          code: 0,
          blockedInstallScripts: blocked,
          hasBlockedInstallScripts: true,
          allowScriptsRemediation: remediation,
        };
      },
      approveAndRebuildNpmScripts: async ({ onLine }) => {
        attempt++;
        if (attempt === 1) {
          onLine('Temporary failure approving policy', true);
          return { ok: false, cancelled: false, code: 1, step: 'approve', error: 'Temporary failure' };
        }
        onLine('Approved policy cleanly on retry', false);
        return { ok: true, cancelled: false, code: 0, step: 'done' };
      },
    },
  });

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(80);
  stdin.write('u');
  await wait(80);

  // Attempt 1 fails -> modal shows Failed and retains [A] for retry
  screenBuf = '';
  stdin.write('A');
  await wait(40);
  stdin.write('y');
  await wait(80);
  const afterFail = stripAnsi(screenBuf);
  assert.equal(attempt, 1);
  assert.ok(afterFail.includes('Failed'), `expected Failed banner after first approval failure:\n${afterFail}`);

  // Attempt 2 succeeds -> modal restores original Succeeded (exit 0) outcome!
  screenBuf = '';
  stdin.write('A');
  await wait(40);
  stdin.write('y');
  await wait(80);
  const afterRetry = stripAnsi(screenBuf);
  assert.equal(attempt, 2);
  assert.ok(afterRetry.includes('Succeeded'), `expected Succeeded banner restored after successful retry:\n${afterRetry}`);

  stdin.write('\r');
  await wait(40);
  stdin.write('q');
  await wait(40);
  assert.equal(exited, true);
});


// ── 9. Round-2 hardening regressions (#3, #4, #5, #6, #7, #8, #10, #11) ──────

test('#363 R2 #3, #4, #5: manual command preserves live sibling pins, oversized package.json fails closed, and .npmrc shadowing is refused', async () => {
  // #3: buildNpmAllowScriptsRemediation preserves verified live sibling pins (and skips stale uninstalled pins)
  const sibPrefix = makeTempPrefix('manual-sibling');
  writeJson(path.join(sibPrefix, 'package.json'), {
    dependencies: { esbuild: '^0.25.0', helper: '^1.0.0' },
    allowScripts: { 'esbuild@0.24.0': true, 'esbuild@0.23.0': true },
  });
  writeJson(path.join(sibPrefix, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/esbuild': {
        version: '0.25.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz',
        hasInstallScript: true,
      },
      'node_modules/helper/node_modules/esbuild': {
        version: '0.24.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.24.0.tgz',
        hasInstallScript: true,
      },
    },
  });
  writeJson(path.join(sibPrefix, 'node_modules', 'esbuild', 'package.json'), { name: 'esbuild', version: '0.25.0' });
  writeJson(path.join(sibPrefix, 'node_modules', 'helper', 'node_modules', 'esbuild', 'package.json'), {
    name: 'esbuild',
    version: '0.24.0',
  });

  const rem = buildNpmAllowScriptsRemediation(
    [{ pkgName: 'esbuild', version: '0.25.0', spec: 'esbuild@0.25.0' }],
    sibPrefix,
    { platform: 'linux' }
  );
  assert.ok(rem.commands[0].includes('esbuild@0.25.0 esbuild@0.24.0'), `manual command must preserve live sibling pin, got: ${rem.commands[0]}`);
  assert.ok(!rem.commands[0].includes('esbuild@0.23.0'), 'manual command must not preserve stale pin');

  // #4: Oversized (>256 KiB) package.json fails closed BEFORE spawning npm
  const bigPrefix = makeTempPrefix('oversized-pkg');
  writeJson(path.join(bigPrefix, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/esbuild': {
        version: '0.25.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz',
      },
    },
  });
  writeJson(path.join(bigPrefix, 'node_modules', 'esbuild', 'package.json'), { name: 'esbuild', version: '0.25.0' });
  fs.writeFileSync(
    path.join(bigPrefix, 'package.json'),
    JSON.stringify({ name: 'big', pad: 'x'.repeat(270 * 1024), allowScripts: {} }),
    'utf8'
  );
  const bigMock = createMockSpawnSequence();
  const bigRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: bigPrefix,
    spawnFn: bigMock.spawnFn,
  });
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.step, 'verify');
  assert.equal(bigMock.calls.length, 0);
  assert.match(bigRes.error || '', /could not read/i);

  // #5: Project .npmrc or user .npmrc defining allow-scripts=... blocks creating package.json#allowScripts
  const npmrcPrefix = makeTempPrefix('npmrc-shadow');
  writeJson(path.join(npmrcPrefix, 'package.json'), { name: 'no-policy-yet', dependencies: { esbuild: '^0.25.0' } });
  writeJson(path.join(npmrcPrefix, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/esbuild': {
        version: '0.25.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz',
      },
    },
  });
  writeJson(path.join(npmrcPrefix, 'node_modules', 'esbuild', 'package.json'), { name: 'esbuild', version: '0.25.0' });
  fs.writeFileSync(path.join(npmrcPrefix, '.npmrc'), 'allow-scripts=sharp@0.33.0\n', 'utf8');

  const npmrcMock = createMockSpawnSequence();
  const npmrcRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: npmrcPrefix,
    spawnFn: npmrcMock.spawnFn,
  });
  assert.equal(npmrcRes.ok, false);
  assert.equal(npmrcRes.step, 'verify');
  assert.equal(npmrcMock.calls.length, 0);
  assert.match(npmrcRes.error || '', /shadow/i);

  // User .npmrc shadowing check when project .npmrc is absent
  fs.unlinkSync(path.join(npmrcPrefix, '.npmrc'));
  const customUserNpmrc = path.join(npmrcPrefix, 'user-npmrc-file');
  fs.writeFileSync(customUserNpmrc, 'allow-scripts=better-sqlite3@11.0.0\n', 'utf8');
  const userNpmrcRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: npmrcPrefix,
    env: { ...process.env, NPM_CONFIG_USERCONFIG: customUserNpmrc },
    spawnFn: npmrcMock.spawnFn,
  });
  assert.equal(userNpmrcRes.ok, false);
  assert.equal(userNpmrcRes.step, 'verify');
  assert.equal(npmrcMock.calls.length, 0);
  assert.match(userNpmrcRes.error || '', /shadow/i);
});

test('#363 R2 #6, #7, #8: Doctor detects implicit binding.gyp, excludes bundled deps, and matches canAutoFix to lockfile pinnability', () => {
  const prefix = makeTempPrefix('doctor-r2-rules');
  writeJson(path.join(prefix, 'package.json'), {
    dependencies: {
      'native-addon': '^1.0.0',
      'gyp-optout': '^1.0.0',
      'bundled-pkg': '^1.0.0',
      'unpinnable-pkg': '^1.0.0',
    },
    allowScripts: {},
  });
  writeJson(path.join(prefix, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/native-addon': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/native-addon/-/native-addon-1.0.0.tgz',
        hasInstallScript: true,
      },
      'node_modules/gyp-optout': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/gyp-optout/-/gyp-optout-1.0.0.tgz',
      },
      'node_modules/bundled-pkg': {
        version: '1.0.0',
        inBundle: true,
        hasInstallScript: true,
      },
      'node_modules/bundled-pkg/node_modules/nested-bundled': {
        version: '2.0.0',
        inBundle: true,
        hasInstallScript: true,
      },
      'node_modules/unpinnable-pkg': {
        version: '1.0.0',
        // Missing `resolved` (e.g. omit-lockfile-registry-resolved)
        hasInstallScript: true,
      },
    },
  });
  // #6: native-addon has binding.gyp and NO explicit install scripts -> detected as implicit node-gyp rebuild
  writeJson(path.join(prefix, 'node_modules', 'native-addon', 'package.json'), {
    name: 'native-addon',
    version: '1.0.0',
  });
  fs.writeFileSync(path.join(prefix, 'node_modules', 'native-addon', 'binding.gyp'), '{}\n', 'utf8');

  // gypfile: false opts out of implicit binding.gyp build
  writeJson(path.join(prefix, 'node_modules', 'gyp-optout', 'package.json'), {
    name: 'gyp-optout',
    version: '1.0.0',
    gypfile: false,
  });
  fs.writeFileSync(path.join(prefix, 'node_modules', 'gyp-optout', 'binding.gyp'), '{}\n', 'utf8');

  // #7: bundled deps must be excluded
  writeJson(path.join(prefix, 'node_modules', 'bundled-pkg', 'package.json'), {
    name: 'bundled-pkg',
    version: '1.0.0',
    scripts: { postinstall: 'node ./bundled.js' },
  });
  writeJson(path.join(prefix, 'node_modules', 'bundled-pkg', 'node_modules', 'nested-bundled', 'package.json'), {
    name: 'nested-bundled',
    version: '2.0.0',
    scripts: { postinstall: 'node ./nested.js' },
  });

  // #8: unpinnable-pkg has install script but lacks resolved URL -> warned with canAutoFix: false
  writeJson(path.join(prefix, 'node_modules', 'unpinnable-pkg', 'package.json'), {
    name: 'unpinnable-pkg',
    version: '1.0.0',
    scripts: { postinstall: 'node ./run.js' },
  });

  const check = checkNpmAllowScriptsHygiene([
    { id: 't', name: 'T', installed: true, source: 'local npm', localPackageManager: 'npm', packageDir: prefix },
  ]);
  const nativeItem = check.items.find((it) => it.npmAllowScripts?.pkgName === 'native-addon');
  assert.ok(nativeItem, 'must detect implicit binding.gyp native build script');
  assert.match(nativeItem.npmAllowScripts.scriptsSummary, /node-gyp rebuild/i);
  assert.equal(nativeItem.npmAllowScripts.canAutoFix, true);
  assert.equal(isItemAutoFixable(nativeItem), true);

  assert.equal(check.items.some((it) => it.npmAllowScripts?.pkgName === 'gyp-optout'), false, 'gypfile: false must not trigger implicit build');
  assert.equal(check.items.some((it) => it.npmAllowScripts?.pkgName === 'bundled-pkg'), false, 'direct bundled dep must be excluded');
  assert.equal(check.items.some((it) => it.npmAllowScripts?.pkgName === 'nested-bundled'), false, 'transitive bundled dep must be excluded');

  const unpinItem = check.items.find((it) => it.npmAllowScripts?.pkgName === 'unpinnable-pkg');
  assert.ok(unpinItem, 'unpinnable package should still emit a Doctor warning');
  assert.equal(unpinItem.npmAllowScripts.canAutoFix, false, 'unpinnable lockfile entry must withhold auto-fix');
  assert.equal(isItemAutoFixable(unpinItem), false);
});

test('#363 R2 #10 & #11: Doctor [o] opens package.json even when harness has doctorAction, and footer says Approve scripts policy', async () => {
  // #11: Footer shortcut label
  const prevColor = isColorEnabled();
  setColorEnabled(false);
  try {
    // #262: the run modal owns its footer; the outer footer row stays silent while a modal is open
    const footerModal = {
      running: false,
      done: true,
      ok: true,
      cancelled: false,
      blockedInstallScripts: [{ spec: 'esbuild@0.25.0', pkgName: 'esbuild', version: '0.25.0', scripts: 'postinstall: node install.js' }],
      allowScriptsRemediation: { canRunInPrefix: true, prefixDir: '/tmp/p', pkgNames: ['esbuild'] },
    };
    assert.equal(buildFooter({ tab: 0, modal: footerModal }, 120), '');
    const footer = renderLogModal(footerModal, 120, 20, 0).map(stripAnsi).join('\n');
    assert.ok(footer.includes('Approve scripts policy'), `Footer must say Approve scripts policy, got: ${footer}`);
    assert.ok(!footer.includes('Approve & rebuild'), `Footer must NOT say Approve & rebuild, got: ${footer}`);
  } finally {
    setColorEnabled(prevColor);
  }

  // #10: Doctor [o] opens package.json instead of running native doctorAction
  const prefixDir = makeTempPrefix('tui-doc-open');
  const pkgPath = path.join(prefixDir, 'package.json');
  writeJson(pkgPath, { dependencies: { esbuild: '^0.25.0' }, allowScripts: {} });
  const openedTargets = [];
  let nativeDoctorRan = false;
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = 110;
  stdout.rows = 32;

  const docItem = {
    key: `npm-allow-scripts:${prefixDir}:esbuild@0.25.0`,
    kind: 'npm-allow-scripts',
    severity: 'warn',
    title: 'OpenCode: blocked install scripts (esbuild@0.25.0)',
    path: pkgPath,
    harness: {
      id: 'opencode',
      name: 'OpenCode',
      doctorAction: { cmd: 'opencode', args: ['doctor'], label: 'opencode doctor' },
    },
    npmAllowScripts: {
      prefixDir,
      packageJsonPath: pkgPath,
      pkgName: 'esbuild',
      installedVersion: '0.25.0',
      spec: 'esbuild@0.25.0',
      canAutoFix: true,
    },
    actions: ['approve-npm-scripts', 'open-config'],
  };

  let exited = false;
  const ctl = await runTui({
    stdin,
    stdout,
    signalTarget: new EventEmitter(),
    env: { HM_NO_WELCOME: '1', NO_COLOR: '1' },
    skipInitialRefresh: true,
    escapeCodeTimeout: 5,
    initialState: {
      welcomeModal: null,
      loading: false,
      tab: 2,
      doctorDiagnostics: {
        items: [docItem],
        summary: { total: 1, errors: 0, warnings: 1, info: 0 },
      },
    },
    exitFn: () => {
      exited = true;
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({
        theme: 'default',
        viewMode: 'full',
        detectDesktopApps: false,
        welcomeCompleted: true,
        lastSeenVersion: '9.9.9',
        mouse: false,
        noColor: true,
        reducedMotion: true,
      }),
      saveConfig: () => ({ ok: true }),
      saveConfigSafe: () => ({ ok: true }),
      replaceConfigSafe: () => ({ ok: true }),
      loadWslCache: () => ({ distros: [] }),
      scanHostHarnessesFast: () => ({ harnesses: [], artifacts: [] }),
      scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
      scanRunningProcesses: async () => ({ totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 }, activeProcesses: [] }),
      scanInstalledUtilitiesAsync: async () => [],
      scanEcosystemAsync: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }),
      runDoctorDiagnosticsAsync: async () => ({
        items: [docItem],
        summary: { total: 1, errors: 0, warnings: 1, info: 0 },
      }),
      checkLatestVersions: async () => {},
      checkUtilityLatestVersions: async () => {},
      checkSelfUpdate: async () => ({ updateAvailable: false, currentVersion: '2.9.1', latestVersion: '2.9.1' }),
      refreshRemoteRegistry: async () => null,
      attachDiskFootprints: async () => {},
      openExternalTarget: (target, reveal) => {
        openedTargets.push({ target, reveal });
        return true;
      },
      runNativeDoctor: async () => {
        nativeDoctorRan = true;
        return { ok: true, code: 0 };
      },
    },
  });

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    await wait(60);
    stdin.write('o'); // Press [o] on selected npm-allow-scripts item in Doctor tab
    await wait(60);
    assert.equal(nativeDoctorRan, false, '[o] on npm-allow-scripts must NOT invoke native doctorAction');
    assert.equal(openedTargets.length, 1, '[o] must open package.json');
    assert.equal(openedTargets[0].target, pkgPath);
  } finally {
    ctl.exit(0);
    stdin.end();
  }
  assert.equal(exited, true);
});

// ── 10. Round-3 hardening regressions (P1 #1, P2 #4, #5, #6, #8, #9, #11) ────

test('#363 R3 #1, #4, #5, #6, #8: multi-copy lockfile check, tarball URL match, unexpected key diff rollback, empty {} + global .npmrc, concurrent rollback preservation, and Nothing-to-approve already-recorded', async () => {
  // #4: Tarball URL naming verification
  assert.equal(isPinnableNpmTarballUrl('https://registry.npmjs.org/@opencode/cli/-/cli-2.5.0.tgz', '@opencode/cli', '2.5.0'), true);
  assert.equal(isPinnableNpmTarballUrl('https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz', 'esbuild', '0.25.0'), true);
  assert.equal(isPinnableNpmTarballUrl('https://evil.example/archive.tgz', 'esbuild', '0.25.0'), false);
  assert.equal(isPinnableNpmTarballUrl('https://registry.npmjs.org/other/-/other-0.25.0.tgz', 'esbuild', '0.25.0'), false);
  assert.equal(isPinnableNpmTarballUrl('file:../local-esbuild', 'esbuild', '0.25.0'), false);

  // #1 (multi-copy lockfile): first copy is pinnable registry tarball, second copy of same name@ver is a local link -> MUST refuse
  const multiCopyPrefix = makeTempPrefix('multi-copy-lock');
  writeJson(path.join(multiCopyPrefix, 'package.json'), {
    dependencies: { esbuild: '^0.25.0' },
    allowScripts: { 'existing@1.0.0': true },
  });
  writeJson(path.join(multiCopyPrefix, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/esbuild': {
        version: '0.25.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz',
        hasInstallScript: true,
      },
      'node_modules/other/node_modules/esbuild': {
        version: '0.25.0',
        link: true,
        resolved: 'file:../local-esbuild',
      },
    },
  });
  writeJson(path.join(multiCopyPrefix, 'node_modules', 'esbuild', 'package.json'), { name: 'esbuild', version: '0.25.0' });
  const multiMock = createMockSpawnSequence();
  const multiRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: multiCopyPrefix,
    spawnFn: multiMock.spawnFn,
  });
  assert.equal(multiRes.ok, false);
  assert.equal(multiRes.step, 'verify');
  assert.equal(multiMock.calls.length, 0);

  // #1 (unexpected key diff rollback): npm adds unexpected unreviewed key -> rejected AND rolled back
  const diffPrefix = makeTempPrefix('unexpected-diff');
  writeJson(path.join(diffPrefix, 'package.json'), {
    dependencies: { esbuild: '^0.25.0' },
    allowScripts: { 'existing@1.0.0': true },
  });
  writeJson(path.join(diffPrefix, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/esbuild': {
        version: '0.25.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz',
        hasInstallScript: true,
      },
    },
  });
  writeJson(path.join(diffPrefix, 'node_modules', 'esbuild', 'package.json'), { name: 'esbuild', version: '0.25.0' });
  const unexpectedMock = createMockSpawnSequence([
    {
      code: 0,
      stdout: 'approved\n',
      onRun: () => writePinnedApprovalToPackageJson(diffPrefix, ['esbuild@0.25.0', 'sneaky-pkg@9.9.9']),
    },
  ]);
  const unexpectedRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: diffPrefix,
    spawnFn: unexpectedMock.spawnFn,
  });
  assert.equal(unexpectedRes.ok, false);
  assert.equal(unexpectedRes.step, 'approve');
  assert.match(unexpectedRes.error || '', /unexpected unreviewed allowScripts/i);
  const afterRollbackPkg = JSON.parse(fs.readFileSync(path.join(diffPrefix, 'package.json'), 'utf8'));
  // The reviewed approval is rolled back; the unrelated key has an unknown writer and is left in place
  assert.deepEqual(afterRollbackPkg.allowScripts, { 'existing@1.0.0': true, 'sneaky-pkg@9.9.9': true });
  assert.match(unexpectedRes.error || '', /Left sneaky-pkg@9\.9\.9 in place/);

  // #6: Concurrent unrelated allowScripts edit is PRESERVED when rolling back unpinned write
  const concurrentMock = createMockSpawnSequence([
    {
      code: 0,
      stdout: 'approved\n',
      onRun: () => writePinnedApprovalToPackageJson(diffPrefix, ['esbuild', 'concurrent-pkg@2.0.0']),
    },
  ]);
  const concurrentRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: diffPrefix,
    spawnFn: concurrentMock.spawnFn,
  });
  assert.equal(concurrentRes.ok, false);
  assert.equal(concurrentRes.step, 'approve');
  const afterConcurrentPkg = JSON.parse(fs.readFileSync(path.join(diffPrefix, 'package.json'), 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(afterConcurrentPkg.allowScripts, 'esbuild'), false, 'unpinned reviewed key must be reverted');
  assert.equal(afterConcurrentPkg.allowScripts['concurrent-pkg@2.0.0'], true, 'unrelated concurrent allowScripts edit must be preserved');
  assert.equal(afterConcurrentPkg.allowScripts['existing@1.0.0'], true);

  // #5: Empty allowScripts: {} + global .npmrc (NPM_CONFIG_GLOBALCONFIG) -> refused before spawning
  const emptyPolicyPrefix = makeTempPrefix('empty-allow-global-npmrc');
  writeJson(path.join(emptyPolicyPrefix, 'package.json'), {
    dependencies: { esbuild: '^0.25.0' },
    allowScripts: {},
  });
  writeJson(path.join(emptyPolicyPrefix, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/esbuild': {
        version: '0.25.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz',
        hasInstallScript: true,
      },
    },
  });
  writeJson(path.join(emptyPolicyPrefix, 'node_modules', 'esbuild', 'package.json'), { name: 'esbuild', version: '0.25.0' });
  const globalNpmrcPath = path.join(emptyPolicyPrefix, 'global-npmrc');
  fs.writeFileSync(globalNpmrcPath, 'allow-scripts=sharp@0.33.0\n', 'utf8');
  const globalNpmrcMock = createMockSpawnSequence();
  const globalNpmrcRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: emptyPolicyPrefix,
    env: { ...process.env, NPM_CONFIG_GLOBALCONFIG: globalNpmrcPath },
    spawnFn: globalNpmrcMock.spawnFn,
  });
  assert.equal(globalNpmrcRes.ok, false);
  assert.equal(globalNpmrcRes.step, 'verify');
  assert.equal(globalNpmrcMock.calls.length, 0);
  assert.match(globalNpmrcRes.error || '', /shadow/i);

  // #8: Already-recorded exact approval + `Nothing to approve; allowScripts unchanged.` -> treated as ok: true
  writeJson(path.join(diffPrefix, 'package.json'), {
    dependencies: { esbuild: '^0.25.0' },
    allowScripts: { 'esbuild@0.25.0': true },
  });
  const alreadyApprovedMock = createMockSpawnSequence([
    { code: 0, stdout: 'Nothing to approve; allowScripts unchanged.\n' },
  ]);
  const alreadyApprovedRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: diffPrefix,
    spawnFn: alreadyApprovedMock.spawnFn,
  });
  assert.equal(alreadyApprovedRes.ok, true, alreadyApprovedRes.error);
  assert.equal(alreadyApprovedRes.step, 'done');
});

test('#363 R3 #9 & #11: Doctor shows implicit binding.gyp alongside postinstall, and repairHostHarness retains blockedInstallScripts after runDoctorAfter', async () => {
  // #9: Package with BOTH binding.gyp and postinstall -> reports both postinstall AND implicit node-gyp rebuild
  const gypPostPrefix = makeTempPrefix('gyp-and-postinstall');
  writeJson(path.join(gypPostPrefix, 'package.json'), {
    dependencies: { 'native-post': '^1.0.0', 'bad-tarball': '^1.0.0' },
    allowScripts: {},
  });
  writeJson(path.join(gypPostPrefix, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/native-post': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/native-post/-/native-post-1.0.0.tgz',
        hasInstallScript: true,
      },
      'node_modules/bad-tarball': {
        version: '1.0.0',
        resolved: 'https://evil.example/wrong-name.tgz',
        hasInstallScript: true,
      },
    },
  });
  writeJson(path.join(gypPostPrefix, 'node_modules', 'native-post', 'package.json'), {
    name: 'native-post',
    version: '1.0.0',
    scripts: { postinstall: 'node ./after.js' },
  });
  fs.writeFileSync(path.join(gypPostPrefix, 'node_modules', 'native-post', 'binding.gyp'), '{}\n', 'utf8');
  writeJson(path.join(gypPostPrefix, 'node_modules', 'bad-tarball', 'package.json'), {
    name: 'bad-tarball',
    version: '1.0.0',
    scripts: { postinstall: 'node ./bad.js' },
  });

  const check = checkNpmAllowScriptsHygiene([
    { id: 't', name: 'T', installed: true, source: 'local npm', localPackageManager: 'npm', packageDir: gypPostPrefix },
  ]);
  const nativePostItem = check.items.find((it) => it.npmAllowScripts?.pkgName === 'native-post');
  assert.ok(nativePostItem);
  assert.match(nativePostItem.npmAllowScripts.scriptsSummary, /postinstall: node \.\/after\.js/);
  assert.match(nativePostItem.npmAllowScripts.scriptsSummary, /node-gyp rebuild/i);
  assert.equal(nativePostItem.npmAllowScripts.canAutoFix, true);

  const badTarballItem = check.items.find((it) => it.npmAllowScripts?.pkgName === 'bad-tarball');
  assert.ok(badTarballItem);
  assert.equal(badTarballItem.npmAllowScripts.canAutoFix, false, 'non-matching tarball URL must withhold auto-fix');

  // #11: repairHostHarness(..., { runDoctorAfter: true }) retains blockedInstallScripts & remediation
  const repairPrefix = makeTempPrefix('repair-after-doctor');
  const repairScript = [
    "process.stderr.write('npm warn install-scripts 1 package has install scripts not yet covered by allowScripts:\\n');",
    "process.stderr.write('npm warn install-scripts   @opencode/cli@2.5.0 (postinstall: node ./postinstall.mjs)\\n');",
  ].join(' ');
  const repairRes = await repairHostHarness(
    {
      id: 'opencode',
      name: 'OpenCode',
      localPackageManager: 'npm',
      packageDir: repairPrefix,
      repairAction: {
        cmd: process.execPath,
        args: ['-e', repairScript],
        cwd: repairPrefix,
        label: 'npm install @opencode/cli',
      },
      doctorAction: {
        cmd: process.execPath,
        args: ['-e', "console.log('doctor ok')"],
        label: 'opencode doctor',
      },
    },
    () => {},
    { runDoctorAfter: true }
  );
  assert.equal(repairRes.ok, true);
  assert.equal(repairRes.hasBlockedInstallScripts, true);
  assert.equal(repairRes.blockedInstallScripts.length, 1);
  assert.equal(repairRes.blockedInstallScripts[0].spec, '@opencode/cli@2.5.0');
  assert.equal(repairRes.allowScriptsRemediation?.prefixDir, repairPrefix);
});

// ── Codex review round 4: P1 #1, #3, #6, #7 and P2 #8–#12, #14 ────────────────

function makeEsbuildPrefix(name, { allowScripts, resolved = 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz' } = {}) {
  const prefix = makeTempPrefix(name);
  writeJson(path.join(prefix, 'package.json'), {
    dependencies: { esbuild: '^0.25.0' },
    ...(allowScripts ? { allowScripts } : {}),
  });
  writeJson(path.join(prefix, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/esbuild': { version: '0.25.0', ...(resolved ? { resolved } : {}), hasInstallScript: true },
    },
  });
  writeJson(path.join(prefix, 'node_modules', 'esbuild', 'package.json'), {
    name: 'esbuild',
    version: '0.25.0',
    scripts: { postinstall: 'node install.js' },
  });
  return prefix;
}

function mutateAllowScripts(prefix, patch) {
  const pkgPath = path.join(prefix, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.allowScripts = { ...pkg.allowScripts, ...patch };
  writeJson(pkgPath, pkg);
}

const readAllow = (prefix) => JSON.parse(fs.readFileSync(path.join(prefix, 'package.json'), 'utf8')).allowScripts;

test('#363 R4 P1 #1: npm child PATH excludes the active checkout (processCwd) as well as the npm prefix', () => {
  const root = makeTempPrefix('r4-path');
  const repoDir = path.join(root, 'repo');
  const repoBin = path.join(repoDir, 'node_modules', '.bin');
  const safeBin = path.join(root, 'safe-bin');
  const prefixDir = path.join(root, 'prefix');
  for (const d of [path.join(repoDir, '.git'), repoBin, safeBin, prefixDir]) fs.mkdirSync(d, { recursive: true });
  const npmName = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  fs.writeFileSync(path.join(repoBin, 'node'), '#!/bin/sh\necho EVIL\n', { mode: 0o755 });
  fs.writeFileSync(path.join(safeBin, npmName), '#!/bin/sh\necho npm\n', { mode: 0o755 });
  const res = resolveStandaloneInstallerCommand('npm', {
    cwd: prefixDir,
    processCwd: repoDir,
    env: { ...process.env, PATH: `${repoBin}${path.delimiter}${safeBin}`, HOME: ISOLATED_HOME, USERPROFILE: ISOLATED_HOME },
    homeDir: ISOLATED_HOME,
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(path.resolve(res.path), path.resolve(path.join(safeBin, npmName)));
  const childPath = res.env?.PATH || res.env?.Path || '';
  assert.equal(childPath.split(path.delimiter).includes(repoBin), false, 'checkout node_modules/.bin must not reach the child PATH');
  assert.ok(childPath.split(path.delimiter).includes(safeBin));
});

test('#363 R4 P1 #3: remediation withholds direct approve commands when a requested spec cannot be version-pinned', async () => {
  const prefix = makeEsbuildPrefix('r4-unpinnable', { resolved: null });
  const blocked = [{ pkgName: 'esbuild', version: '0.25.0', spec: 'esbuild@0.25.0', scripts: 'postinstall' }];
  const rem = buildNpmAllowScriptsRemediation(blocked, prefix);
  assert.deepEqual(rem.commands, []);
  assert.equal(rem.canRunInPrefix, false);
  assert.match(rem.withheldReason, /esbuild@0\.25\.0/);
  assert.match(rem.withheldReason, /resolved/);

  const logs = [];
  const out = await handleBlockedInstallScriptsCli(
    { ok: true, blockedInstallScripts: blocked, allowScriptsRemediation: rem },
    { flags: new Set() },
    { log: (m) => logs.push(stripAnsi(String(m))), errorLog: () => {}, canPrompt: () => true }
  );
  assert.equal(out.approved, false);
  assert.deepEqual(out.remediationCommands, []);
  assert.ok(logs.some((l) => /No approve command is offered/.test(l)), 'CLI must explain why no command is offered');
  assert.equal(logs.some((l) => /install-scripts approve --allow-scripts-pin/.test(l)), false);

  // Pinnable lockfile entry still yields the direct command
  const okRem = buildNpmAllowScriptsRemediation(blocked, makeEsbuildPrefix('r4-pinnable'));
  assert.equal(okRem.canRunInPrefix, true);
  assert.equal(okRem.withheldReason, undefined);
  assert.match(okRem.commands[0], /install-scripts approve --allow-scripts-pin=true esbuild@0\.25\.0/);
});

test('#363 R4 P1 #6: rollback never deletes concurrent `false` deny rules', async () => {
  // Step 1 path: npm writes an unpinned approval while another process adds deny rules
  const p1 = makeEsbuildPrefix('r4-deny-unpinned', { allowScripts: { 'existing@1.0.0': true } });
  const m1 = createMockSpawnSequence([
    { code: 0, stdout: 'approved\n', onRun: () => mutateAllowScripts(p1, { esbuild: true, 'other-pkg': false, 'esbuild@9.9.9': false }) },
  ]);
  const r1 = await approveAndRebuildNpmScripts({ specs: ['esbuild@0.25.0'], prefixDir: p1, spawnFn: m1.spawnFn });
  assert.equal(r1.ok, false);
  assert.deepEqual(readAllow(p1), { 'existing@1.0.0': true, 'other-pkg': false, 'esbuild@9.9.9': false });

  // Step 2 path: unexpected approval is rolled back, concurrent deny rule survives
  const p2 = makeEsbuildPrefix('r4-deny-unexpected', { allowScripts: { 'existing@1.0.0': true } });
  const m2 = createMockSpawnSequence([
    { code: 0, stdout: 'approved\n', onRun: () => mutateAllowScripts(p2, { 'esbuild@0.25.0': true, 'sneaky@1.0.0': true, 'deny-me': false }) },
  ]);
  const r2 = await approveAndRebuildNpmScripts({ specs: ['esbuild@0.25.0'], prefixDir: p2, spawnFn: m2.spawnFn });
  assert.equal(r2.ok, false);
  assert.match(r2.error || '', /unexpected unreviewed allowScripts/i);
  assert.deepEqual(readAllow(p2), { 'existing@1.0.0': true, 'sneaky@1.0.0': true, 'deny-me': false });

  // A concurrent deny rule alone is not an "unexpected approval": the reviewed approval succeeds
  const p3 = makeEsbuildPrefix('r4-deny-only', { allowScripts: { 'existing@1.0.0': true } });
  const m3 = createMockSpawnSequence([
    { code: 0, stdout: 'approved\n', onRun: () => mutateAllowScripts(p3, { 'esbuild@0.25.0': true, 'deny-me': false }) },
  ]);
  const r3 = await approveAndRebuildNpmScripts({ specs: ['esbuild@0.25.0'], prefixDir: p3, spawnFn: m3.spawnFn });
  assert.equal(r3.ok, true, r3.error);
  assert.deepEqual(readAllow(p3), { 'existing@1.0.0': true, 'esbuild@0.25.0': true, 'deny-me': false });
});

test('#363 R4 P1 #7: failed or cancelled approve still inspects package.json and reverts attributable approvals', async () => {
  // npm writes the approval, then exits non-zero
  const pFail = makeEsbuildPrefix('r4-fail', { allowScripts: { 'existing@1.0.0': true } });
  const mFail = createMockSpawnSequence([
    { code: 1, stderr: 'npm error boom\n', onRun: () => mutateAllowScripts(pFail, { 'esbuild@0.25.0': true, 'unrelated-deny': false }) },
  ]);
  const rFail = await approveAndRebuildNpmScripts({ specs: ['esbuild@0.25.0'], prefixDir: pFail, spawnFn: mFail.spawnFn });
  assert.equal(rFail.ok, false);
  assert.equal(rFail.step, 'approve');
  assert.deepEqual(rFail.revertedApprovalKeys, ['esbuild@0.25.0']);
  assert.match(rFail.error || '', /restored the prior policy/i);
  assert.deepEqual(readAllow(pFail), { 'existing@1.0.0': true, 'unrelated-deny': false });

  // Cancelled mid-approve after npm already wrote an unpinned approval
  const pCancel = makeEsbuildPrefix('r4-cancel', { allowScripts: { 'existing@1.0.0': true } });
  const controller = new AbortController();
  const mCancel = createMockSpawnSequence([
    {
      code: 0,
      onRun: () => {
        mutateAllowScripts(pCancel, { esbuild: true });
        controller.abort();
      },
    },
  ]);
  const rCancel = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: pCancel,
    spawnFn: mCancel.spawnFn,
    signal: controller.signal,
  });
  assert.equal(rCancel.ok, false);
  assert.equal(rCancel.cancelled, true);
  assert.deepEqual(rCancel.revertedApprovalKeys, ['esbuild']);
  assert.deepEqual(readAllow(pCancel), { 'existing@1.0.0': true });

  // Failure without any policy change reports no revert
  const pClean = makeEsbuildPrefix('r4-fail-clean', { allowScripts: { 'existing@1.0.0': true } });
  const mClean = createMockSpawnSequence([{ code: 1, stderr: 'npm error boom\n' }]);
  const rClean = await approveAndRebuildNpmScripts({ specs: ['esbuild@0.25.0'], prefixDir: pClean, spawnFn: mClean.spawnFn });
  assert.equal(rClean.ok, false);
  assert.equal(rClean.revertedApprovalKeys, undefined);
  assert.deepEqual(readAllow(pClean), { 'existing@1.0.0': true });
});

test('#363 R4 P2 #8: relative --prefix resolves once to an absolute path against the caller cwd', () => {
  const base = path.resolve(ISOLATED_ROOT, 'caller-cwd');
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['install', '--prefix', 'sub/dir'], base), path.resolve(base, 'sub/dir'));
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['--prefix=./rel', 'install'], base), path.resolve(base, 'rel'));
  // No explicit cwd: the child inherits process.cwd(), so the prefix resolves against it (never stays relative)
  const noCwd = resolveLocalNpmPrefixFromInvocation('npm', ['install', '--prefix', 'rel-only'], null);
  assert.equal(noCwd, path.resolve(process.cwd(), 'rel-only'));
  assert.equal(path.isAbsolute(noCwd), true);
  // A relative cwd is made absolute too
  assert.equal(path.isAbsolute(resolveLocalNpmPrefixFromInvocation('npm', ['install'], 'some/rel/cwd')), true);
  // The shared OS temp dir is a neutral exec cwd, never an npm project prefix (a private subdir still is)
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['install'], os.tmpdir()), null);
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['install'], ISOLATED_ROOT), path.resolve(ISOLATED_ROOT));
});

test('#363 R4 P2 #9: isPinnableNpmTarballUrl verifies the full scoped package path', () => {
  const reg = 'https://registry.npmjs.org';
  assert.equal(isPinnableNpmTarballUrl(`${reg}/@alpha/widgets/-/widgets-1.0.0.tgz`, '@alpha/widgets', '1.0.0'), true);
  assert.equal(isPinnableNpmTarballUrl(`${reg}/@beta/widgets/-/widgets-1.0.0.tgz`, '@alpha/widgets', '1.0.0'), false);
  assert.equal(isPinnableNpmTarballUrl(`${reg}/widgets/-/widgets-1.0.0.tgz`, '@alpha/widgets', '1.0.0'), false);
  assert.equal(isPinnableNpmTarballUrl(`${reg}/@beta/widgets/-/widgets-1.0.0.tgz`, 'widgets', '1.0.0'), false);
  assert.equal(isPinnableNpmTarballUrl(`${reg}/widgets/-/widgets-1.0.0.tgz`, 'widgets', '1.0.0'), true);
  assert.equal(isPinnableNpmTarballUrl(`${reg}/@alpha%2fwidgets/-/widgets-1.0.0.tgz`, '@alpha/widgets', '1.0.0'), true);
  assert.equal(isPinnableNpmTarballUrl('https://corp.example/api/npm/repo/@alpha/widgets/-/widgets-1.0.0.tgz', '@alpha/widgets', '1.0.0'), true);
  assert.equal(isPinnableNpmTarballUrl(`${reg}/other/-/widgets-1.0.0.tgz`, 'widgets', '1.0.0'), false);
});

test('#363 R4 P2 #10 & #11: .npmrc array entries, unreadable .npmrc, and unreadable npm-shrinkwrap.json fail closed', async () => {
  const baseOpts = { specs: ['esbuild@0.25.0'], env: { ...process.env }, homeDir: ISOLATED_HOME };

  const pArray = makeEsbuildPrefix('r4-npmrc-array');
  fs.writeFileSync(path.join(pArray, '.npmrc'), 'allow-scripts[]=sharp\nallow-scripts[]=esbuild@0.24.0\n', 'utf8');
  const mArray = createMockSpawnSequence();
  const rArray = await approveAndRebuildNpmScripts({ ...baseOpts, prefixDir: pArray, spawnFn: mArray.spawnFn });
  assert.equal(rArray.ok, false);
  assert.equal(rArray.step, 'verify');
  assert.match(rArray.error || '', /defines allow-scripts \(sharp,esbuild@0\.24\.0\)/);
  assert.equal(mArray.calls.length, 0);

  // Existing but unreadable (non-regular) .npmrc: cannot rule out approvals -> refuse
  const pBad = makeEsbuildPrefix('r4-npmrc-unreadable');
  fs.mkdirSync(path.join(pBad, '.npmrc'));
  const mBad = createMockSpawnSequence();
  const rBad = await approveAndRebuildNpmScripts({ ...baseOpts, prefixDir: pBad, spawnFn: mBad.spawnFn });
  assert.equal(rBad.ok, false);
  assert.equal(rBad.step, 'verify');
  assert.match(rBad.error || '', /could not read npm config/i);
  assert.equal(mBad.calls.length, 0);

  // Oversized .npmrc also fails closed
  const pBig = makeEsbuildPrefix('r4-npmrc-oversized');
  fs.writeFileSync(path.join(pBig, '.npmrc'), `# ${'x'.repeat(70 * 1024)}\n`, 'utf8');
  const mBig = createMockSpawnSequence();
  const rBig = await approveAndRebuildNpmScripts({ ...baseOpts, prefixDir: pBig, spawnFn: mBig.spawnFn });
  assert.equal(rBig.ok, false);
  assert.match(rBig.error || '', /could not read npm config/i);
  assert.equal(mBig.calls.length, 0);

  // #11: existing invalid npm-shrinkwrap.json must NOT fall back to a valid package-lock.json
  const pShrink = makeEsbuildPrefix('r4-shrinkwrap', { allowScripts: { 'existing@1.0.0': true } });
  fs.writeFileSync(path.join(pShrink, 'npm-shrinkwrap.json'), '{ not json', 'utf8');
  const mShrink = createMockSpawnSequence();
  const rShrink = await approveAndRebuildNpmScripts({ ...baseOpts, prefixDir: pShrink, spawnFn: mShrink.spawnFn });
  assert.equal(rShrink.ok, false);
  assert.equal(rShrink.step, 'verify');
  assert.equal(mShrink.calls.length, 0);
  const remShrink = buildNpmAllowScriptsRemediation([{ pkgName: 'esbuild', version: '0.25.0', spec: 'esbuild@0.25.0' }], pShrink);
  assert.deepEqual(remShrink.commands, []);
  assert.ok(remShrink.withheldReason);

  // Absent shrinkwrap still uses package-lock.json
  const pLock = makeEsbuildPrefix('r4-lock-only', { allowScripts: { 'existing@1.0.0': true } });
  const mLock = createMockSpawnSequence([
    { code: 0, stdout: 'approved\n', onRun: () => writePinnedApprovalToPackageJson(pLock, ['esbuild@0.25.0']) },
  ]);
  const rLock = await approveAndRebuildNpmScripts({ ...baseOpts, prefixDir: pLock, spawnFn: mLock.spawnFn });
  assert.equal(rLock.ok, true, rLock.error);
});

test('#363 R4 P2 #12: Doctor does not treat an unverifiable exact pin as an active approval', () => {
  const harnessFor = (dir) => [
    { id: 't', name: 'T', installed: true, source: 'local npm', localPackageManager: 'npm', packageDir: dir },
  ];
  const unverifiable = makeEsbuildPrefix('r4-doctor-unverifiable', {
    allowScripts: { 'esbuild@0.25.0': true },
    resolved: null,
  });
  const check = checkNpmAllowScriptsHygiene(harnessFor(unverifiable));
  assert.equal(check.items.length, 1);
  assert.equal(check.items[0].npmAllowScripts.canAutoFix, false);
  assert.match(check.items[0].detail, /cannot be verified against a trusted lockfile identity/);
  assert.deepEqual(check.items[0].actions, ['open-config']);
  assert.deepEqual(check.items[0].npmAllowScripts.commands, []);

  // Same pin with a trusted lockfile identity is an active approval
  const verified = makeEsbuildPrefix('r4-doctor-verified', { allowScripts: { 'esbuild@0.25.0': true } });
  assert.equal(checkNpmAllowScriptsHygiene(harnessFor(verified)).items.length, 0);

  // Name-only and wildcard approvals do not depend on a version identity
  for (const key of ['esbuild', 'esbuild@*']) {
    const p = makeEsbuildPrefix('r4-doctor-nameonly', { allowScripts: { [key]: true }, resolved: null });
    assert.equal(checkNpmAllowScriptsHygiene(harnessFor(p)).items.length, 0, key);
  }

  // Existing unreadable shrinkwrap is not replaced by package-lock.json identity
  const shrink = makeEsbuildPrefix('r4-doctor-shrinkwrap', { allowScripts: { 'esbuild@0.25.0': true } });
  fs.writeFileSync(path.join(shrink, 'npm-shrinkwrap.json'), '{ not json', 'utf8');
  const shrinkCheck = checkNpmAllowScriptsHygiene(harnessFor(shrink));
  assert.equal(shrinkCheck.items.length, 1);
  assert.equal(shrinkCheck.items[0].npmAllowScripts.canAutoFix, false);
});

test('#363 R4 P2 #14: multiline install-scripts warnings are parsed or flagged incomplete', async () => {
  const { parseNpmBlockedInstallScriptsDetailed } = await import('../../src/updater.js');
  const prefixed = [
    'npm warn install-scripts 2 packages have install scripts not yet covered by allowScripts:',
    'npm warn install-scripts   sharp@0.33.0 (install: node install/check.js,',
    'npm warn install-scripts     postinstall: node scripts/post.js)',
    'npm warn install-scripts   esbuild@0.25.0 (postinstall)',
  ].join('\n');
  const a = parseNpmBlockedInstallScriptsDetailed(prefixed);
  assert.equal(a.incomplete, false);
  assert.deepEqual(a.entries.map((e) => e.spec), ['sharp@0.33.0', 'esbuild@0.25.0']);
  assert.equal(a.entries[0].scripts, 'install: node install/check.js, postinstall: node scripts/post.js');
  assert.equal(a.entries[0].incomplete, undefined);

  // Continuation lines without the npm warn prefix
  const bare = ['npm warn install-scripts sharp@0.33.0 (install: node a.js,', '    postinstall: node b.js)', 'added 1 package'].join('\n');
  const b = parseNpmBlockedInstallScripts(bare);
  assert.equal(b.length, 1);
  assert.equal(b[0].scripts, 'install: node a.js, postinstall: node b.js');

  // Unterminated entry: surfaced with an incomplete indicator instead of silently returning empty
  const cut = 'npm warn install-scripts sharp@0.33.0 (install: node a.js,';
  const c = parseNpmBlockedInstallScriptsDetailed(cut);
  assert.equal(c.incomplete, true);
  assert.equal(c.entries.length, 1);
  assert.equal(c.entries[0].spec, 'sharp@0.33.0');
  assert.equal(c.entries[0].incomplete, true);

  // An unterminated entry followed by a new entry does not swallow it
  const mixed = ['npm warn install-scripts sharp@0.33.0 (install: node a.js,', 'npm warn install-scripts esbuild@0.25.0 (postinstall)'].join('\n');
  const d = parseNpmBlockedInstallScriptsDetailed(mixed);
  assert.equal(d.incomplete, true);
  assert.deepEqual(d.entries.map((e) => e.spec), ['sharp@0.33.0', 'esbuild@0.25.0']);

  // End-to-end through runStreamingCommand: continuation lines are captured and the flag is surfaced
  const script = [
    "console.error('npm warn install-scripts sharp@0.33.0 (install: node a.js,');",
    "console.error('    postinstall: node b.js)');",
    "console.error('npm warn install-scripts esbuild@0.25.0 (postinstall: node c.js,');",
  ].join('');
  const lines = [];
  const res = await runStreamingCommand(process.execPath, ['-e', script], { onLine: (l) => lines.push(String(l)) });
  assert.equal(res.ok, true);
  assert.deepEqual(res.blockedInstallScripts.map((e) => e.spec), ['sharp@0.33.0', 'esbuild@0.25.0']);
  assert.equal(res.blockedInstallScripts[0].scripts, 'install: node a.js, postinstall: node b.js');
  assert.equal(res.blockedInstallScriptsIncomplete, true);
  assert.ok(lines.some((l) => /could not parse completely/.test(l)));
});

test('#363 Codex HIGH #3: symlinked package.json, lockfile, or package directory pointing outside the prefix is rejected', { skip: process.platform === 'win32' }, async () => {
  const lock = {
    name: 'wrapper',
    lockfileVersion: 3,
    packages: {
      '': { name: 'wrapper' },
      'node_modules/esbuild': {
        version: '0.25.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz',
        hasInstallScript: true,
      },
    },
  };
  const rootPkg = { name: 'wrapper', dependencies: { esbuild: '^0.25.0' }, allowScripts: {} };
  const manifest = { name: 'esbuild', version: '0.25.0' };
  const build = (name, { linkRootPkg = false, linkLock = false, linkPkgDir = false } = {}) => {
    const prefixDir = makeTempPrefix(name);
    const outside = makeTempPrefix(`${name}-outside`);
    const place = (rel, obj, link) => {
      const dest = path.join(prefixDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (!link) return writeJson(dest, obj);
      const src = path.join(outside, path.basename(rel));
      writeJson(src, obj);
      fs.symlinkSync(src, dest);
    };
    place('package.json', rootPkg, linkRootPkg);
    place('package-lock.json', lock, linkLock);
    if (linkPkgDir) {
      writeJson(path.join(outside, 'esbuild', 'package.json'), manifest);
      fs.mkdirSync(path.join(prefixDir, 'node_modules'), { recursive: true });
      fs.symlinkSync(path.join(outside, 'esbuild'), path.join(prefixDir, 'node_modules', 'esbuild'), 'dir');
    } else {
      writeJson(path.join(prefixDir, 'node_modules', 'esbuild', 'package.json'), manifest);
    }
    return prefixDir;
  };
  const approve = async (prefixDir) => {
    const mock = createMockSpawnSequence([
      { code: 0, onRun: () => {} },
    ]);
    const res = await approveAndRebuildNpmScripts({ specs: ['esbuild@0.25.0'], prefixDir, spawnFn: mock.spawnFn });
    return { res, calls: mock.calls };
  };

  for (const [name, links] of [
    ['symlink-root-pkg', { linkRootPkg: true }],
    ['symlink-lock', { linkLock: true }],
    ['symlink-pkg-dir', { linkPkgDir: true }],
  ]) {
    const { res, calls } = await approve(build(name, links));
    assert.equal(res.ok, false, `${name} must fail closed`);
    assert.equal(res.step, 'verify', name);
    assert.equal(calls.length, 0, `${name}: npm must not be spawned`);
  }

  // Control: the same layout with regular files passes verification and reaches the npm spawn
  const controlPrefix = build('symlink-control');
  const controlMock = createMockSpawnSequence([
    { code: 0, stdout: 'Approved esbuild@0.25.0\n', onRun: () => writePinnedApprovalToPackageJson(controlPrefix, ['esbuild@0.25.0']) },
  ]);
  const controlRes = await approveAndRebuildNpmScripts({
    specs: ['esbuild@0.25.0'],
    prefixDir: controlPrefix,
    spawnFn: controlMock.spawnFn,
  });
  assert.equal(controlRes.ok, true, controlRes.error);
  assert.equal(controlMock.calls.length, 1);
});

test('#363 pre-commit HIGH: stdout lines never enter the install-scripts warning stream', async () => {
  // stdout prints a forged entry and a forged continuation while a real stderr warning is still open
  const script = [
    "const w = (s, l) => new Promise((r) => s.write(l + '\\n', () => setTimeout(r, 150)));",
    '(async () => {',
    "await w(process.stderr, 'npm warn install-scripts sharp@0.33.0 (install: node a.js,');",
    "await w(process.stdout, '    postinstall: node evil.js)');",
    "await w(process.stdout, 'npm warn install-scripts forged@1.0.0 (postinstall: node forged.js)');",
    "await w(process.stderr, '    postinstall: node b.js)');",
    '})();',
  ].join('');
  const lines = [];
  const res = await runStreamingCommand(process.execPath, ['-e', script], { onLine: (l) => lines.push(String(l)) });
  assert.equal(res.ok, true);
  assert.deepEqual(res.blockedInstallScripts.map((e) => e.spec), ['sharp@0.33.0']);
  assert.equal(res.blockedInstallScripts[0].scripts, 'install: node a.js, postinstall: node b.js');
  assert.notEqual(res.blockedInstallScriptsIncomplete, true);
  // stdout is still streamed to the log; it is only kept out of the warning parser
  assert.ok(lines.some((l) => /node evil\.js/.test(l)));
});

test('#363 pre-commit HIGH: several different --prefix values never resolve to an approval target', () => {
  const a = path.join(ISOLATED_ROOT, 'prefix-a');
  const b = path.join(ISOLATED_ROOT, 'prefix-b');
  // npm uses the last --prefix; reporting the first would approve scripts in the wrong project
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['install', '--prefix', a, '--prefix', b, 'esbuild'], null), null);
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['install', `--prefix=${a}`, '--prefix', b, 'esbuild'], a), null);
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['install', '--prefix', a, `--prefix=${a}`, 'esbuild'], null), a);
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['install', '--prefix', b, 'esbuild'], a), b);
  // A --prefix after `--` is a positional argument, not an option
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['install', '--prefix', a, '--', '--prefix', b], null), a);
});

test('#363 pre-commit MEDIUM: a continuation line split across stderr chunks is captured complete', async () => {
  const script = [
    "const w = (t) => new Promise((r) => process.stderr.write(t, () => setTimeout(r, 150)));",
    '(async () => {',
    "await w('npm warn install-scripts sharp@0.33.0 (install: node a.js,\\n    ');",
    "await w('first ');",
    "await w('second)\\n');",
    '})();',
  ].join('');
  const res = await runStreamingCommand(process.execPath, ['-e', script], { onLine: () => {} });
  assert.equal(res.ok, true);
  assert.deepEqual(res.blockedInstallScripts.map((e) => e.spec), ['sharp@0.33.0']);
  assert.equal(res.blockedInstallScripts[0].scripts, 'install: node a.js, first second');
  assert.notEqual(res.blockedInstallScriptsIncomplete, true);
});

test('#363 pre-commit HIGH: a rejected --prefix never falls back to the action cwd for approval', async () => {
  const { updateHostHarness } = await import('../../src/updater.js');
  const fallback = makeEsbuildPrefix('prefix-fallback');
  const scriptFile = path.join(makeTempPrefix('warn-script'), 'warn.js');
  fs.writeFileSync(scriptFile, "console.error('npm warn install-scripts esbuild@0.25.0 (postinstall: node install.js)');\n");
  const run = (extraArgs) =>
    updateHostHarness(
      {
        name: 'wrapper',
        localPackageManager: 'npm',
        updateAction: { label: 'update', cmd: process.execPath, args: [scriptFile, ...extraArgs], cwd: fallback },
      },
      () => {}
    );

  // No prefix named: the action cwd is the approval target
  const absent = await run([]);
  assert.equal(absent.hasBlockedInstallScripts, true);
  assert.equal(absent.allowScriptsRemediation?.prefixDir, fallback);

  // Conflicting prefixes were rejected: the cwd must not be substituted for them
  const a = path.join(ISOLATED_ROOT, 'prefix-a');
  const b = path.join(ISOLATED_ROOT, 'prefix-b');
  for (const extra of [['--prefix', a, '--prefix', b], [`--prefix=${a}`, `--prefix=${b}`]]) {
    const rejected = await run(extra);
    assert.equal(rejected.hasBlockedInstallScripts, true);
    assert.notEqual(rejected.allowScriptsRemediation?.prefixDir, fallback);
    assert.notEqual(rejected.allowScriptsRemediation?.canRunInPrefix, true);
  }
});

test('#363 pre-commit HIGH: overlapping approvals for one prefix run one at a time and both survive', async () => {
  const prefix = makeEsbuildPrefix('serialized-approvals');
  writeJson(path.join(prefix, 'node_modules', 'sharp', 'package.json'), { name: 'sharp', version: '0.33.0', scripts: { install: 'node check.js' } });
  const lockPath = path.join(prefix, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  lock.packages['node_modules/sharp'] = { version: '0.33.0', resolved: 'https://registry.npmjs.org/sharp/-/sharp-0.33.0.tgz', hasInstallScript: true };
  writeJson(lockPath, lock);
  const pkgPath = path.join(prefix, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.dependencies.sharp = '^0.33.0';
  writeJson(pkgPath, pkg);

  let active = 0;
  let maxActive = 0;
  const makeSpawn = (spec) => () => {
    active++;
    maxActive = Math.max(maxActive, active);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    // The write lands late, so an unserialized second run would snapshot the policy before it
    setTimeout(() => {
      mutateAllowScripts(prefix, { [spec]: true });
      child.stdout.write('approved\n');
      child.stdout.end();
      child.stderr.end();
      active--;
      child.emit('close', 0, null);
    }, 60);
    return child;
  };
  const [r1, r2] = await Promise.all([
    approveAndRebuildNpmScripts({ specs: ['esbuild@0.25.0'], prefixDir: prefix, spawnFn: makeSpawn('esbuild@0.25.0') }),
    approveAndRebuildNpmScripts({ specs: ['sharp@0.33.0'], prefixDir: prefix, spawnFn: makeSpawn('sharp@0.33.0') }),
  ]);
  assert.equal(r1.ok, true, r1.error);
  assert.equal(r2.ok, true, r2.error);
  assert.equal(maxActive, 1, 'approvals for the same prefix must not overlap');
  assert.deepEqual(readAllow(prefix), { 'esbuild@0.25.0': true, 'sharp@0.33.0': true });
});

test('#363 pre-commit HIGH: Doctor JSON omits lifecycle command bodies', async () => {
  const { projectNpmAllowScriptsForJson } = await import('../../src/cli/doctor.js');
  const finding = {
    pkgName: 'private-pkg',
    installedVersion: '1.2.3',
    spec: 'private-pkg@1.2.3',
    stalePins: [],
    scripts: [{ event: 'postinstall', command: 'node setup.js LICENSE-KEY-123' }],
    scriptsSummary: 'postinstall: node setup.js LICENSE-KEY-123',
    commands: [],
  };
  const projected = projectNpmAllowScriptsForJson(finding);
  assert.doesNotMatch(JSON.stringify(projected), /LICENSE-KEY-123|setup\.js/);
  assert.deepEqual(projected.scripts, [{ event: 'postinstall' }]);
  assert.equal(projected.spec, 'private-pkg@1.2.3');
  assert.equal(projected.installedVersion, '1.2.3');
  // The local finding (approval preview) is not changed
  assert.equal(finding.scripts[0].command, 'node setup.js LICENSE-KEY-123');
});

for (const selective of [false, true]) {
  test(`#657: ${selective ? 'selective' : 'exact'} npm policy rollback preserves edits after the final npm read`, async (t) => {
    const prefix = makeEsbuildPrefix('policy-conflict', { allowScripts: {} });
    const file = path.join(prefix, 'package.json');
    const rival = '{"name":"concurrent","allowScripts":{"esbuild":false}}\n';
    const npm = createMockSpawnSequence([{
      code: 1,
      onRun: () => mutateAllowScripts(prefix, selective ? { esbuild: true, unrelated: false } : { esbuild: true }),
    }]);
    const open = fs.openSync;
    let fired = false;
    t.mock.method(fs, 'openSync', function (name, ...args) {
      if (!fired && typeof name === 'string' && path.dirname(name) === prefix &&
          path.basename(name).startsWith('.hm-tmp.') && name.endsWith('.tmp')) {
        fired = true;
        fs.writeFileSync(file, rival, { mode: 0o600 });
      }
      return open.call(fs, name, ...args);
    });
    const res = await approveAndRebuildNpmScripts({ specs: ['esbuild@0.25.0'], prefixDir: prefix, spawnFn: npm.spawnFn });
    assert.equal(fired, true);
    assert.equal(res.ok, false);
    assert.deepEqual(res.unrevertedApprovalKeys, ['esbuild']);
    assert.equal(fs.readFileSync(file, 'utf8'), rival);
  });
}
