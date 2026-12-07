import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Isolate home/config/cache BEFORE importing app modules so in-process scans never touch live user config/caches.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w7-lsp-skill-env-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_ROAMING = path.join(ISOLATED_HOME, 'AppData', 'Roaming');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
const ISOLATED_CONFIG = path.join(ISOLATED_HOME, '.config');
const ISOLATED_CACHE = path.join(ISOLATED_HOME, '.cache');
fs.mkdirSync(ISOLATED_ROAMING, { recursive: true });
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });
fs.mkdirSync(ISOLATED_CONFIG, { recursive: true });
fs.mkdirSync(ISOLATED_CACHE, { recursive: true });

const SAVED_ENV = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  APPDATA: process.env.APPDATA,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  HM_CONFIG_DIR: process.env.HM_CONFIG_DIR,
};

process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.APPDATA = ISOLATED_ROAMING;
process.env.LOCALAPPDATA = ISOLATED_LOCAL;
process.env.XDG_CONFIG_HOME = ISOLATED_CONFIG;
process.env.XDG_CACHE_HOME = ISOLATED_CACHE;
process.env.HM_CONFIG_DIR = path.join(ISOLATED_LOCAL, 'harness-manager');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(ISOLATED_ROOT, { recursive: true, force: true });
});

const [
  {
    scanEcosystem,
    scanLsps,
    probeLspVersionsAsync,
    resolveSkillByQuery,
    previewEcosystemItem,
  },
  { loadBundledRegistry, validateVersionArgs, validateRegistryPayload },
  {
    getEcosystemItems,
    buildEcosystemMasterPanel,
    buildEcosystemInspectorPanel,
    buildEcosystemActionMenu,
  },
  { stripAnsi, visibleLength },
  { IS_WIN },
] = await Promise.all([
  import('../src/ecosystem.js'),
  import('../src/registry.js'),
  import('../src/tui/ecosystem.js'),
  import('../src/ansi.js'),
  import('../src/platform.js'),
]);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempSandbox(prefix = 'hm-w7-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, homeDir, cwd };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createFakeBinary(dir, name, content = 'stub\n') {
  fs.mkdirSync(dir, { recursive: true });
  const fileName = IS_WIN && !/\.(?:exe|cmd|bat|ps1)$/i.test(name) ? `${name}.cmd` : name;
  const fullPath = path.join(dir, fileName);
  fs.writeFileSync(fullPath, IS_WIN ? `@echo off\r\n${content}` : `#!/bin/sh\n${content}`, 'utf8');
  if (!IS_WIN) fs.chmodSync(fullPath, 0o755);
  return fullPath;
}

function createMockSpawnEmitter(stdoutText, exitCode = 0) {
  const ee = new EventEmitter();
  ee.pid = 99999;
  ee.stdout = new EventEmitter();
  ee.stderr = new EventEmitter();
  ee.kill = () => true;
  setImmediate(() => {
    if (stdoutText) ee.stdout.emit('data', Buffer.from(stdoutText, 'utf8'));
    ee.emit('close', exitCode, null);
  });
  return ee;
}

function makeSandboxEnv(homeDir, extraPath = '') {
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    HM_CONFIG_DIR: path.join(homeDir, 'AppData', 'Local', 'harness-manager'),
    NO_COLOR: '1',
  };
  if (extraPath !== undefined) {
    if (IS_WIN) {
      env.Path = extraPath;
      delete env.PATH;
    } else {
      env.PATH = extraPath;
    }
  }
  delete env.HERMES_HOME;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  return env;
}

// ── 1. Registry versionArgs validation & bundled catalog ──

test('#113 registry: validateVersionArgs allowlist & bundled catalog versionArgs', () => {
  assert.deepEqual(validateVersionArgs(['version']), ['version']);
  assert.deepEqual(validateVersionArgs(['--version']), ['--version']);
  assert.deepEqual(validateVersionArgs(['-V']), ['-V']);
  assert.deepEqual(validateVersionArgs(['-v']), ['-v']);
  assert.deepEqual(validateVersionArgs(['-version']), ['-version']);

  // Security: reject arbitrary flags/subcommands or injection attempts from untrusted remote registries
  assert.equal(validateVersionArgs([]), null);
  assert.equal(validateVersionArgs(['--eval', 'process.exit(1)']), null);
  assert.equal(validateVersionArgs(['-e', 'evil']), null);
  assert.equal(validateVersionArgs(['--version', '--extra', 'third']), null);
  assert.equal(validateVersionArgs(['--version\n']), null);
  assert.equal(validateVersionArgs('version'), null);

  const bundled = loadBundledRegistry();
  const gopls = bundled.lsps.find((l) => l.id === 'lsp-gopls');
  const tf = bundled.lsps.find((l) => l.id === 'lsp-terraform');
  assert.ok(gopls, 'Bundled registry must contain lsp-gopls');
  assert.deepEqual(gopls.versionArgs, ['version']);
  assert.ok(tf, 'Bundled registry must contain lsp-terraform');
  assert.deepEqual(tf.versionArgs, ['version']);

  // validateRegistryPayload preserves valid versionArgs and strips malicious ones
  const payload = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-07',
    lsps: [
      {
        id: 'lsp-custom-ok',
        name: 'Custom OK',
        checkCmd: 'custom-lsp',
        versionArgs: ['version'],
        worksWith: ['lsp-editors'],
        description: 'test',
      },
      {
        id: 'lsp-custom-bad',
        name: 'Custom Bad',
        checkCmd: 'custom-lsp-2',
        versionArgs: ['--eval', 'rm -rf /'],
        worksWith: ['lsp-editors'],
        description: 'test',
      },
    ],
  });
  assert.ok(payload);
  assert.deepEqual(payload.lsps[0].versionArgs, ['version']);
  assert.equal(payload.lsps[1].versionArgs, undefined);
});

// ── 2. Zero-spawn npm package.json version resolution for LSPs (.cmd, .ps1, POSIX symlink/sh) ──

test('#113 LSP npm version: zero-spawn package.json resolution across .cmd/.ps1 shims and POSIX symlinks', async () => {
  const { root, homeDir } = makeTempSandbox('hm-113-lsp-npm-');
  try {
    const npmBinDir = path.join(root, 'npm-bin');
    const cacheDir = path.join(root, 'cache');
    fs.mkdirSync(npmBinDir, { recursive: true });

    // Package 1: typescript-language-server with nested dist/package.json ({"type":"module"}) + real root package.json
    const tsPkgDir = path.join(npmBinDir, 'node_modules', 'typescript-language-server');
    const tsCli = path.join(tsPkgDir, 'lib', 'cli.mjs');
    writeFileEnsure(path.join(tsPkgDir, 'package.json'), JSON.stringify({ name: 'typescript-language-server', version: '4.3.3' }));
    writeFileEnsure(path.join(tsPkgDir, 'lib', 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileEnsure(tsCli, '#!/usr/bin/env node\n');

    // Package 2: scoped @vue/language-server (tested via .ps1 shim on Windows or symlink/sh shim on POSIX)
    const vuePkgDir = path.join(npmBinDir, 'node_modules', '@vue', 'language-server');
    const vueCli = path.join(vuePkgDir, 'bin', 'vue-language-server.js');
    writeFileEnsure(path.join(vuePkgDir, 'package.json'), JSON.stringify({ name: '@vue/language-server', version: '2.2.8' }));
    writeFileEnsure(vueCli, '#!/usr/bin/env node\n');

    // Package 3: mismatched package.json name should NOT be accepted for wrong npmPkg
    const wrongPkgDir = path.join(npmBinDir, 'node_modules', 'yaml-language-server');
    const wrongCli = path.join(wrongPkgDir, 'bin', 'yaml-language-server');
    writeFileEnsure(path.join(wrongPkgDir, 'package.json'), JSON.stringify({ name: 'some-other-pkg', version: '9.9.9' }));
    writeFileEnsure(wrongCli, '#!/usr/bin/env node\n');

    if (IS_WIN) {
      // Standard Windows npm .cmd shim for typescript-language-server
      writeFileEnsure(
        path.join(npmBinDir, 'typescript-language-server.cmd'),
        [
          '@ECHO off',
          'GOTO start',
          ':find_dp0',
          'SET dp0=%~dp0',
          'EXIT /b',
          ':start',
          'SETLOCAL',
          'CALL :find_dp0',
          'IF EXIST "%dp0%\\node.exe" (',
          '  SET "_prog=%dp0%\\node.exe"',
          ') ELSE (',
          '  SET "_prog=node"',
          '  SET PATHEXT=%PATHEXT:;.JS;=;%',
          ')',
          'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\typescript-language-server\\lib\\cli.mjs" %*',
        ].join('\r\n')
      );
      // Standard Windows npm .ps1 shim ONLY (no .cmd) for vue-language-server
      writeFileEnsure(
        path.join(npmBinDir, 'vue-language-server.ps1'),
        [
          '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
          '& "node$exe"  "$basedir/node_modules/@vue/language-server/bin/vue-language-server.js" $args',
        ].join('\r\n')
      );
      // .cmd shim for mismatched package
      writeFileEnsure(
        path.join(npmBinDir, 'yaml-language-server.cmd'),
        '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\yaml-language-server\\bin\\yaml-language-server" %*\r\n'
      );
    } else {
      // POSIX symlink for typescript-language-server
      fs.chmodSync(tsCli, 0o755);
      fs.symlinkSync(tsCli, path.join(npmBinDir, 'typescript-language-server'));
      // POSIX extensionless npm shell shim for vue-language-server
      const vueSh = path.join(npmBinDir, 'vue-language-server');
      writeFileEnsure(
        vueSh,
        '#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")\nexec node "$basedir/node_modules/@vue/language-server/bin/vue-language-server.js" "$@"\n'
      );
      fs.chmodSync(vueSh, 0o755);
      // POSIX symlink for mismatched package
      fs.chmodSync(wrongCli, 0o755);
      fs.symlinkSync(wrongCli, path.join(npmBinDir, 'yaml-language-server'));
    }

    const customReg = {
      lsps: [
        { id: 'lsp-typescript', name: 'TypeScript LSP', checkCmd: 'typescript-language-server', npmPkg: 'typescript-language-server', language: 'TypeScript' },
        { id: 'lsp-vue', name: 'Vue LSP', checkCmd: 'vue-language-server', npmPkg: '@vue/language-server', language: 'Vue' },
        { id: 'lsp-yaml', name: 'YAML LSP', checkCmd: 'yaml-language-server', npmPkg: 'yaml-language-server', language: 'YAML' },
      ],
    };

    let syncSpawns = 0;
    const lsps = scanLsps({
      registry: customReg,
      pathEnv: npmBinDir,
      homeDir,
      opencodeConfigPath: path.join(homeDir, 'missing-opencode.json'),
      cacheDir,
      probeVersions: false,
      spawnSync: () => {
        syncSpawns += 1;
        return { status: 0, stdout: '0.0.1\n', stderr: '', error: null, signal: null };
      },
    });

    const ts = lsps.find((l) => l.id === 'lsp-typescript');
    const vue = lsps.find((l) => l.id === 'lsp-vue');
    const yaml = lsps.find((l) => l.id === 'lsp-yaml');
    assert.equal(ts?.version, '4.3.3', 'TS LSP npm shim must resolve package.json version with zero spawns');
    assert.equal(vue?.version, '2.2.8', 'Vue LSP .ps1/sh shim must resolve scoped package.json version with zero spawns');
    assert.equal(yaml?.version, null, 'Mismatched package.json name must be ignored');
    assert.equal(syncSpawns, 0);

    // Async probe must also resolve npm versions with 0 spawns even if version was cleared
    let asyncSpawns = 0;
    const resetTargets = [
      { ...ts, version: null },
      { ...vue, version: null },
    ];
    await probeLspVersionsAsync(resetTargets, {
      cacheDir,
      allowUntrustedProbes: true,
      spawn: () => {
        asyncSpawns += 1;
        return createMockSpawnEmitter('0.0.0\n', 0);
      },
    });
    assert.equal(resetTargets[0].version, '4.3.3');
    assert.equal(resetTargets[1].version, '2.2.8');
    assert.equal(asyncSpawns, 0, 'probeLspVersionsAsync must skip spawning for npm package.json shims');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 3. LSP versionArgs probing + binaryVersions cache ──

test('#113 LSP versionArgs: gopls uses ["version"], default uses ["--version"], cached in version-cache.json', async () => {
  const { root, homeDir } = makeTempSandbox('hm-113-lsp-args-');
  try {
    const binDir = path.join(root, 'bin');
    const cacheDir = path.join(root, 'cache');
    createFakeBinary(binDir, 'gopls', 'echo golang.org/x/tools/gopls v0.18.1\n');
    createFakeBinary(binDir, 'ruff', 'echo ruff 0.9.4\n');

    const reg = {
      lsps: [
        { id: 'lsp-gopls', name: 'gopls', checkCmd: 'gopls', versionArgs: ['version'], language: 'Go' },
        { id: 'lsp-ruff', name: 'Ruff LSP', checkCmd: 'ruff', language: 'Python' },
      ],
    };

    // Cold scan without probeVersions leaves non-npm versions null
    const coldNoProbe = scanLsps({
      registry: reg,
      pathEnv: binDir,
      homeDir,
      opencodeConfigPath: path.join(homeDir, 'missing.json'),
      cacheDir,
      probeVersions: false,
    });
    assert.equal(coldNoProbe.find((l) => l.id === 'lsp-gopls')?.version, null);
    assert.equal(coldNoProbe.find((l) => l.id === 'lsp-ruff')?.version, null);

    // Cold probeLspVersionsAsync captures exact versionArgs passed to spawn
    const captured = [];
    await probeLspVersionsAsync(coldNoProbe, {
      cacheDir,
      pathEnv: binDir,
      homeDir,
      allowUntrustedProbes: true,
      spawn: (cmd, args, opts) => {
        assert.equal(opts.shell, false);
        captured.push({ cmd, args: [...args] });
        const joined = `${cmd} ${args.join(' ')}`;
        if (joined.includes('gopls')) {
          return createMockSpawnEmitter('golang.org/x/tools/gopls v0.18.1\n', 0);
        }
        return createMockSpawnEmitter('ruff 0.9.4\n', 0);
      },
    });

    assert.equal(coldNoProbe.find((l) => l.id === 'lsp-gopls')?.version, '0.18.1');
    assert.equal(coldNoProbe.find((l) => l.id === 'lsp-ruff')?.version, '0.9.4');
    assert.equal(captured.length, 2);

    const goplsCall = captured.find((c) => `${c.cmd} ${c.args.join(' ')}`.includes('gopls'));
    const ruffCall = captured.find((c) => `${c.cmd} ${c.args.join(' ')}`.includes('ruff'));
    assert.ok(goplsCall, 'gopls must have been probed');
    assert.ok(ruffCall, 'ruff must have been probed');
    assert.ok(
      goplsCall.args.some((a) => String(a).includes('version') && !String(a).includes('--version')),
      `Expected gopls to be probed with "version" (not "--version"), got args: ${JSON.stringify(goplsCall.args)}`
    );
    assert.ok(
      ruffCall.args.some((a) => String(a).includes('--version')),
      `Expected ruff to be probed with "--version", got args: ${JSON.stringify(ruffCall.args)}`
    );

    // Warm scanLsps hydrates cached versions with 0 spawns
    let warmSpawns = 0;
    const warm = scanLsps({
      registry: reg,
      pathEnv: binDir,
      homeDir,
      opencodeConfigPath: path.join(homeDir, 'missing.json'),
      cacheDir,
      probeVersions: true,
      allowUntrustedProbes: true,
      spawnSync: () => {
        warmSpawns += 1;
        return { status: 0, stdout: '9.9.9\n', stderr: '', error: null, signal: null };
      },
    });
    assert.equal(warm.find((l) => l.id === 'lsp-gopls')?.version, '0.18.1');
    assert.equal(warm.find((l) => l.id === 'lsp-ruff')?.version, '0.9.4');
    assert.equal(warmSpawns, 0, 'Warm scanLsps must hit binaryVersions cache with 0 spawns');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 4. CLI `hm lsp` (text + --json) & TUI LSP version rendering ──

test('#113 CLI & TUI: hm lsp displays LSP versions (text + JSON) and TUI renders LSP version in list & inspector', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-113-lsp-cli-tui-');
  try {
    const npmBin = path.join(root, 'npm-bin');
    const tsPkgDir = path.join(npmBin, 'node_modules', 'typescript-language-server');
    const tsCli = path.join(tsPkgDir, 'lib', 'cli.mjs');
    writeFileEnsure(path.join(tsPkgDir, 'package.json'), JSON.stringify({ name: 'typescript-language-server', version: '4.3.3' }));
    writeFileEnsure(tsCli, '#!/usr/bin/env node\nconsole.log("4.3.3");\n');
    if (IS_WIN) {
      writeFileEnsure(
        path.join(npmBin, 'typescript-language-server.cmd'),
        '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\typescript-language-server\\lib\\cli.mjs" %*\r\n'
      );
    } else {
      fs.chmodSync(tsCli, 0o755);
      fs.symlinkSync(tsCli, path.join(npmBin, 'typescript-language-server'));
    }

    const env = makeSandboxEnv(homeDir, npmBin);
    const jsonRes = spawnSync(process.execPath, [BIN_PATH, 'lsp', '--json'], {
      cwd,
      env,
      encoding: 'utf8',
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const parsed = JSON.parse(jsonRes.stdout);
    const tsJson = parsed.find((l) => l.id === 'lsp-typescript');
    assert.ok(tsJson, `Expected lsp-typescript in hm lsp --json:\n${jsonRes.stdout}`);
    assert.equal(tsJson.version, '4.3.3');

    const textRes = spawnSync(process.execPath, [BIN_PATH, 'lsp'], {
      cwd,
      env,
      encoding: 'utf8',
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(textRes.status, 0, textRes.stderr);
    const plain = stripAnsi(textRes.stdout);
    assert.ok(plain.includes('VERSION'), `Expected VERSION column header in hm lsp:\n${plain}`);
    assert.ok(plain.includes('v4.3.3'), `Expected v4.3.3 in hm lsp output:\n${plain}`);
    assert.equal(plain.includes('undefined'), false);

    // TUI rendering: wide (dedicated VERSION column), narrow (inline), inspector, action menu, and preview
    const sampleLsp = {
      id: 'lsp-gopls',
      name: 'gopls',
      command: 'gopls',
      language: 'Go',
      source: 'on PATH',
      inPath: true,
      path: path.join(npmBin, 'gopls'),
      configPath: null,
      broken: false,
      workspaceRelative: false,
      status: 'ok',
      version: '0.18.1',
      configuredIn: [],
    };
    const state = {
      ecosystem: { lsps: [sampleLsp], mcpServers: [], mcpGroups: [], skills: [], configs: [], rules: [], hooks: [] },
      tabFilter: { ecosystem: 'lsp' },
      tabSort: { ecosystem: 'name' },
    };
    const items = getEcosystemItems(state);
    assert.equal(items.length, 1);
    assert.equal(items[0].versionLabel, 'v0.18.1');

    // Search filter matches LSP version
    const filtered = getEcosystemItems({ ...state, filter: '0.18.1' });
    assert.equal(filtered.length, 1);

    // Wide master panel (>= 50 avail -> VERSION column)
    const widePanel = buildEcosystemMasterPanel(state, 84, 12);
    const widePlain = stripAnsi(widePanel.join('\n'));
    assert.ok(widePlain.includes('VERSION'), `Wide LSP panel should render VERSION header:\n${widePlain}`);
    assert.ok(widePlain.includes('v0.18.1'), `Wide LSP panel should render v0.18.1:\n${widePlain}`);
    for (const line of widePanel) {
      assert.ok(visibleLength(line) <= 84, `Wide panel line overflowed width 84: ${visibleLength(line)}`);
    }

    // Narrow master panel (< 50 avail -> inline version badge)
    const narrowPanel = buildEcosystemMasterPanel(state, 46, 12);
    const narrowPlain = stripAnsi(narrowPanel.join('\n'));
    assert.ok(narrowPlain.includes('v0.18.1'), `Narrow LSP panel should render inline v0.18.1:\n${narrowPlain}`);
    for (const line of narrowPanel) {
      assert.ok(visibleLength(line) <= 46, `Narrow panel line overflowed width 46: ${visibleLength(line)}`);
    }

    // Inspector panel
    const inspLines = buildEcosystemInspectorPanel(state, items[0], 48, 18);
    const inspPlain = stripAnsi(inspLines.join('\n'));
    assert.match(inspPlain, /Version\s+v0\.18\.1/, `Inspector should show Version v0.18.1:\n${inspPlain}`);
    for (const line of inspLines) {
      assert.ok(visibleLength(line) <= 48, `Inspector line overflowed width 48: ${visibleLength(line)}`);
    }

    // Action menu subtitle includes version
    const menu = buildEcosystemActionMenu(items[0]);
    assert.ok(menu.subtitle.includes('v0.18.1'), `Action menu subtitle should include version: ${menu.subtitle}`);

    // LSP config preview includes Version line
    const fakeCfg = path.join(root, 'opencode.json');
    writeFileEnsure(fakeCfg, JSON.stringify({ lsp: { go: { command: ['gopls'] } } }));
    const preview = previewEcosystemItem({
      kind: 'lsp',
      name: 'gopls',
      lsp: { ...sampleLsp, configPath: fakeCfg, configKey: 'go', configuredIn: ['OpenCode'] },
    });
    assert.equal(preview.ok, true);
    assert.ok(preview.lines.some((l) => l.includes('Version:') && l.includes('0.18.1')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 5. Skill version fallbacks (manifest JSON + direct .git/HEAD single-FD reads) ──

test('#113 Skill fallbacks: package.json, plugin.json, manifest.json, .claude-plugin/plugin.json, and .git/HEAD (loose, packed-refs, detached, worktree, depth cap, traversal guard)', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-113-skill-ver-');
  try {
    const globalSkills = path.join(homeDir, '.agents', 'skills');

    // 1. Primary frontmatter beats sibling package.json
    writeFileEnsure(
      path.join(globalSkills, 'fm-wins', 'SKILL.md'),
      '---\nname: fm-wins\nversion: 5.0.0\ndescription: Frontmatter wins.\n---\n'
    );
    writeFileEnsure(path.join(globalSkills, 'fm-wins', 'package.json'), JSON.stringify({ version: '1.0.0' }));

    // 2. Primary .skills-lock.json beats sibling package.json
    writeFileEnsure(
      path.join(globalSkills, 'lock-wins', 'SKILL.md'),
      '---\nname: lock-wins\ndescription: Lock wins.\n---\n'
    );
    writeFileEnsure(path.join(globalSkills, 'lock-wins', 'package.json'), JSON.stringify({ version: '1.0.0' }));
    writeFileEnsure(
      path.join(homeDir, '.agents', '.skills-lock.json'),
      JSON.stringify({ skills: { 'lock-wins': { version: '6.1.0', source: 'acme/repo' } } })
    );

    // 3. Fallback (a1): sibling package.json
    writeFileEnsure(
      path.join(globalSkills, 'pkg-fallback', 'SKILL.md'),
      '---\nname: pkg-fallback\ndescription: Uses package.json.\n---\n'
    );
    writeFileEnsure(path.join(globalSkills, 'pkg-fallback', 'package.json'), JSON.stringify({ version: '2.3.4' }));

    // 4. Fallback (a2): sibling plugin.json
    writeFileEnsure(
      path.join(globalSkills, 'plugin-fallback', 'SKILL.md'),
      '---\nname: plugin-fallback\ndescription: Uses plugin.json.\n---\n'
    );
    writeFileEnsure(path.join(globalSkills, 'plugin-fallback', 'plugin.json'), JSON.stringify({ version: '1.4.0' }));

    // 5. Fallback (a3): sibling manifest.json
    writeFileEnsure(
      path.join(globalSkills, 'manifest-fallback', 'SKILL.md'),
      '---\nname: manifest-fallback\ndescription: Uses manifest.json.\n---\n'
    );
    writeFileEnsure(path.join(globalSkills, 'manifest-fallback', 'manifest.json'), JSON.stringify({ version: '0.9.1' }));

    // 6. Fallback (a4): .claude-plugin/plugin.json
    writeFileEnsure(
      path.join(globalSkills, 'claude-plugin-fallback', 'SKILL.md'),
      '---\nname: claude-plugin-fallback\ndescription: Uses .claude-plugin/plugin.json.\n---\n'
    );
    writeFileEnsure(
      path.join(globalSkills, 'claude-plugin-fallback', '.claude-plugin', 'plugin.json'),
      JSON.stringify({ version: '3.2.1' })
    );

    // 7. Fallback (b1): .git/HEAD loose ref inside skill dir
    const looseSha = 'abcdef1234567890abcdef1234567890abcdef12';
    writeFileEnsure(
      path.join(globalSkills, 'git-loose', 'SKILL.md'),
      '---\nname: git-loose\ndescription: Git loose ref.\n---\n'
    );
    writeFileEnsure(path.join(globalSkills, 'git-loose', '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileEnsure(path.join(globalSkills, 'git-loose', '.git', 'refs', 'heads', 'main'), `${looseSha}\n`);

    // 8. Fallback (b2): .git/HEAD resolved via .git/packed-refs
    const packedSha = '9876543210fedcba9876543210fedcba98765432';
    writeFileEnsure(
      path.join(globalSkills, 'git-packed', 'SKILL.md'),
      '---\nname: git-packed\ndescription: Git packed-refs.\n---\n'
    );
    writeFileEnsure(path.join(globalSkills, 'git-packed', '.git', 'HEAD'), 'ref: refs/heads/release/v2\n');
    writeFileEnsure(
      path.join(globalSkills, 'git-packed', '.git', 'packed-refs'),
      `# pack-refs with: peeled\n1111111111111111111111111111111111111111 refs/heads/other\n^2222222222222222222222222222222222222222\n${packedSha} refs/heads/release/v2\n`
    );

    // 9. Fallback (b3): detached HEAD 40-hex SHA
    const detachedSha = 'deadbeef00112233445566778899aabbccddeeff';
    writeFileEnsure(
      path.join(globalSkills, 'git-detached', 'SKILL.md'),
      '---\nname: git-detached\ndescription: Detached HEAD.\n---\n'
    );
    writeFileEnsure(path.join(globalSkills, 'git-detached', '.git', 'HEAD'), `${detachedSha}\n`);

    // 10. Fallback (b4): path traversal in .git/HEAD must be rejected safely
    writeFileEnsure(
      path.join(globalSkills, 'git-traversal', 'SKILL.md'),
      '---\nname: git-traversal\ndescription: Malicious ref.\n---\n'
    );
    writeFileEnsure(path.join(globalSkills, 'git-traversal', '.git', 'HEAD'), 'ref: refs/heads/../../../evil\n');
    writeFileEnsure(path.join(globalSkills, 'git-traversal', 'evil'), `${detachedSha}\n`);

    // 11. Fallback (b5): walking up 3 parent dirs from workspace/.agents/skills/<name> to workspace/.git (worktree pointer file!)
    const wtCommon = path.join(root, 'shared-git-repo');
    const wtGitDir = path.join(wtCommon, 'worktrees', 'wt1');
    const wtSha = 'cafe1234567890abcdef1234567890abcdef1234';
    writeFileEnsure(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/w7\n');
    writeFileEnsure(path.join(wtGitDir, 'commondir'), '../..\n');
    writeFileEnsure(path.join(wtCommon, 'packed-refs'), `${wtSha} refs/heads/feat/w7\n`);
    writeFileEnsure(path.join(cwd, '.git'), `gitdir: ${wtGitDir}\n`);
    writeFileEnsure(
      path.join(cwd, '.agents', 'skills', 'ws-git-skill', 'SKILL.md'),
      '---\nname: ws-git-skill\ndescription: Workspace git worktree skill.\n---\n'
    );

    // 12. Depth cap: `.git` 4+ levels above skill dir must NOT be attributed
    const deepRoot = path.join(root, 'deep-git-root');
    writeFileEnsure(path.join(deepRoot, '.git', 'HEAD'), `${detachedSha}\n`);
    const deepHome = path.join(deepRoot, 'level1');
    writeFileEnsure(
      path.join(deepHome, '.agents', 'skills', 'too-deep', 'SKILL.md'),
      '---\nname: too-deep\ndescription: Beyond 3 parent dir walk.\n---\n'
    );
    const bundledRegistry = loadBundledRegistry();
    const cacheDir = path.join(root, 'cache');
    const deepEco = scanEcosystem({
      homeDir: deepHome,
      cwd: path.join(root, 'empty-ws'),
      pathEnv: '',
      registry: bundledRegistry,
      cacheDir,
    });
    assert.equal(
      deepEco.skills.find((s) => s.name === 'too-deep')?.version,
      null,
      '.git more than 3 parent dirs above skill dir must not be read'
    );

    const eco = scanEcosystem({
      homeDir,
      cwd,
      pathEnv: '',
      registry: bundledRegistry,
      cacheDir,
    });
    const byName = new Map(eco.skills.map((s) => [s.name, s]));

    assert.equal(byName.get('fm-wins')?.version, '5.0.0');
    assert.equal(byName.get('lock-wins')?.installedVersion, '6.1.0');
    assert.equal(byName.get('lock-wins')?.copyHashes[0]?.version, '6.1.0');
    assert.equal(byName.get('pkg-fallback')?.version, '2.3.4');
    assert.equal(byName.get('pkg-fallback')?.installedVersion, '2.3.4');
    assert.equal(byName.get('plugin-fallback')?.version, '1.4.0');
    assert.equal(byName.get('manifest-fallback')?.version, '0.9.1');
    assert.equal(byName.get('claude-plugin-fallback')?.version, '3.2.1');
    assert.equal(byName.get('git-loose')?.version, 'git:abcdef1');
    assert.equal(byName.get('git-packed')?.version, 'git:9876543');
    assert.equal(byName.get('git-detached')?.version, 'git:deadbee');
    assert.equal(byName.get('git-traversal')?.version, null, 'Path traversal in .git/HEAD must be rejected');
    assert.equal(byName.get('ws-git-skill')?.version, 'git:cafe123');

    // TUI must render git:<sha> WITHOUT prepending "v" (never "vgit:abcdef1")
    const tuiState = { ecosystem: eco, tabFilter: { ecosystem: 'skill' }, tabSort: { ecosystem: 'name' } };
    const skillRows = getEcosystemItems(tuiState);
    const gitRow = skillRows.find((r) => r.name === 'git-loose');
    assert.equal(gitRow?.versionLabel, 'git:abcdef1');
    const panel = stripAnsi(buildEcosystemMasterPanel(tuiState, 96, 20).join('\n'));
    assert.ok(panel.includes('git:abcdef1'), `Skill panel should render git:abcdef1:\n${panel}`);
    assert.equal(panel.includes('vgit:'), false, `Skill panel must never prepend "v" to git:<sha>:\n${panel}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 6. Per-copy skill version on copyHashes + versionMismatch + copyVersions ──

test('#113 Skill per-copy versions: copyHashes[].version, versionMismatch, copyVersions, and TUI inspector', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-113-skill-mismatch-');
  try {
    // 1. Mismatched copies: global v1.0.0 vs workspace v2.0.0
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'drift-skill', 'SKILL.md'),
      '---\nname: drift-skill\nversion: 1.0.0\ndescription: Global copy.\n---\n# v1\n'
    );
    writeFileEnsure(
      path.join(cwd, '.agents', 'skills', 'drift-skill', 'SKILL.md'),
      '---\nname: drift-skill\nversion: 2.0.0\ndescription: Workspace copy.\n---\n# v2\n'
    );

    // 2. Equivalent copies ("v1.5.0" vs "1.5.0") -> NOT a versionMismatch
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'aligned-skill', 'SKILL.md'),
      '---\nname: aligned-skill\nversion: v1.5.0\ndescription: Aligned.\n---\n# same\n'
    );
    writeFileEnsure(
      path.join(cwd, '.agents', 'skills', 'aligned-skill', 'SKILL.md'),
      '---\nname: aligned-skill\nversion: 1.5.0\ndescription: Aligned.\n---\n# same\n'
    );

    // 3. One versioned copy + one unversioned copy -> NOT a versionMismatch
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'partial-ver', 'SKILL.md'),
      '---\nname: partial-ver\nversion: 1.0.0\ndescription: Versioned.\n---\n# A\n'
    );
    writeFileEnsure(
      path.join(cwd, '.agents', 'skills', 'partial-ver', 'SKILL.md'),
      '---\nname: partial-ver\ndescription: Unversioned.\n---\n# B\n'
    );

    // 4. Symlink-shared copy -> physicalCopyCount === 1 -> NOT a versionMismatch
    const realDir = path.join(homeDir, '.agents', 'skills', 'sym-skill');
    writeFileEnsure(
      path.join(realDir, 'SKILL.md'),
      '---\nname: sym-skill\nversion: 3.0.0\ndescription: Symlinked.\n---\n# S\n'
    );
    const claudeDir = path.join(homeDir, '.claude', 'skills');
    fs.mkdirSync(claudeDir, { recursive: true });
    let symlinkCreated = false;
    try {
      fs.symlinkSync(realDir, path.join(claudeDir, 'sym-skill'), IS_WIN ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {}

    // 5. Copy 1 lockfile primary version is not overwritten by Copy 2 manifest fallback, while mismatch is still detected
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'lock-vs-fallback', 'SKILL.md'),
      '---\nname: lock-vs-fallback\ndescription: Locked global copy.\n---\n# L\n'
    );
    writeFileEnsure(
      path.join(homeDir, '.agents', '.skills-lock.json'),
      JSON.stringify({ skills: { 'lock-vs-fallback': { version: '1.0.0', source: 'acme/skills' } } })
    );
    writeFileEnsure(
      path.join(cwd, '.agents', 'skills', 'lock-vs-fallback', 'SKILL.md'),
      '---\nname: lock-vs-fallback\ndescription: Fallback workspace copy.\n---\n# F\n'
    );
    writeFileEnsure(
      path.join(cwd, '.agents', 'skills', 'lock-vs-fallback', 'package.json'),
      JSON.stringify({ version: '2.0.0' })
    );

    const eco = scanEcosystem({
      homeDir,
      cwd,
      pathEnv: '',
      registry: loadBundledRegistry(),
      cacheDir: path.join(root, 'cache'),
    });
    const drift = eco.skills.find((s) => s.name === 'drift-skill');
    const aligned = eco.skills.find((s) => s.name === 'aligned-skill');
    const partial = eco.skills.find((s) => s.name === 'partial-ver');

    assert.ok(drift);
    assert.equal(drift.copyHashes.length, 2);
    assert.equal(drift.copyHashes[0].version, '1.0.0');
    assert.equal(drift.copyHashes[1].version, '2.0.0');
    assert.equal(drift.versionMismatch, true);
    assert.deepEqual(drift.copyVersions, ['1.0.0', '2.0.0']);

    assert.ok(aligned);
    assert.equal(aligned.copyHashes[0].version, 'v1.5.0');
    assert.equal(aligned.copyHashes[1].version, '1.5.0');
    assert.equal(aligned.versionMismatch, false);
    assert.deepEqual(aligned.copyVersions, []);

    assert.ok(partial);
    assert.equal(partial.copyHashes[0].version, '1.0.0');
    assert.equal(partial.copyHashes[1].version, null);
    assert.equal(partial.versionMismatch, false);
    assert.deepEqual(partial.copyVersions, []);

    if (symlinkCreated) {
      const sym = eco.skills.find((s) => s.name === 'sym-skill');
      assert.equal(sym?.versionMismatch, false);
      assert.deepEqual(sym?.copyVersions, []);
    }

    const lockVsFallback = eco.skills.find((s) => s.name === 'lock-vs-fallback');
    assert.ok(lockVsFallback);
    assert.equal(lockVsFallback.installedVersion, '1.0.0');
    assert.equal(lockVsFallback.version, null, 'Copy 2 fallback must not overwrite Copy 1 primary lockfile version');
    assert.equal(lockVsFallback.versionMismatch, true);
    assert.deepEqual(lockVsFallback.copyVersions, ['1.0.0', '2.0.0']);

    // TUI Skill Inspector renders mismatch summary and per-copy version tags
    const state = { ecosystem: eco, tabFilter: { ecosystem: 'skill' }, tabSort: { ecosystem: 'name' } };
    const driftRow = getEcosystemItems(state).find((r) => r.name === 'drift-skill');
    const inspLines = buildEcosystemInspectorPanel(state, driftRow, 64, 24);
    const inspPlain = stripAnsi(inspLines.join('\n'));
    assert.match(inspPlain, /mismatch\s+\(v1\.0\.0 vs v2\.0\.0\)/, `Inspector should show mismatch versions:\n${inspPlain}`);
    assert.ok(inspPlain.includes('(v1.0.0)') && inspPlain.includes('(v2.0.0)'), `Inspector copies should show per-copy versions:\n${inspPlain}`);
    for (const line of inspLines) {
      assert.ok(visibleLength(line) <= 64, `Inspector line overflowed width 64: ${visibleLength(line)}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 7. Issue #116: resolveSkillByQuery exact name > exact id + ambiguity handling ──

test('#116 resolveSkillByQuery: prefers exact name over directory id and flags duplicate exact matches as ambiguous', () => {
  // 1. Exact `name` match MUST win over an earlier item whose `id` equals the query
  const listNameVsId = [
    { id: 'deploy', name: 'legacy-deployer' },
    { id: 'dir-custom-deploy', name: 'deploy' },
  ];
  const res1 = resolveSkillByQuery(listNameVsId, 'deploy');
  assert.equal(res1.ok, true);
  assert.equal(res1.ambiguous, false);
  assert.equal(res1.skill.id, 'dir-custom-deploy');
  assert.equal(res1.skill.name, 'deploy');

  // Case-insensitive exact name also beats earlier exact id
  const res1Upper = resolveSkillByQuery(listNameVsId, 'DEPLOY');
  assert.equal(res1Upper.ok, true);
  assert.equal(res1Upper.skill.id, 'dir-custom-deploy');

  // 2. Exact `id` match succeeds when no exact `name` match exists
  const resIdOnly = resolveSkillByQuery([{ id: 'dir-custom-deploy', name: 'Custom Deployer' }], 'dir-custom-deploy');
  assert.equal(resIdOnly.ok, true);
  assert.equal(resIdOnly.ambiguous, false);
  assert.equal(resIdOnly.skill.name, 'Custom Deployer');

  // 3. Multiple skills sharing the same exact `name` -> ambiguous (never silently pick first)
  const dupNames = [
    { id: 'dir-a', name: 'review' },
    { id: 'dir-b', name: 'Review' },
  ];
  const resDupName = resolveSkillByQuery(dupNames, 'review');
  assert.equal(resDupName.ok, false);
  assert.equal(resDupName.ambiguous, true);
  assert.equal(resDupName.skill, null);
  assert.equal(resDupName.matches.length, 2);

  // 4. Multiple skills sharing the same exact `id` (with no exact `name` match) -> ambiguous
  const dupIds = [
    { id: 'shared-dir', name: 'Skill Alpha' },
    { id: 'shared-dir', name: 'Skill Beta' },
  ];
  const resDupId = resolveSkillByQuery(dupIds, 'shared-dir');
  assert.equal(resDupId.ok, false);
  assert.equal(resDupId.ambiguous, true);
  assert.equal(resDupId.skill, null);
  assert.equal(resDupId.matches.length, 2);

  // 5. Substring fallback still works for unique partial and rejects ambiguous partial
  const partialList = [
    { id: 'dir-1', name: 'alpha-tools' },
    { id: 'dir-2', name: 'alpha-docs' },
    { id: 'dir-3', name: 'omega-only' },
  ];
  const uniquePartial = resolveSkillByQuery(partialList, 'omega');
  assert.equal(uniquePartial.ok, true);
  assert.equal(uniquePartial.skill.name, 'omega-only');

  const ambigPartial = resolveSkillByQuery(partialList, 'alpha');
  assert.equal(ambigPartial.ok, false);
  assert.equal(ambigPartial.ambiguous, true);
  assert.equal(ambigPartial.matches.length, 2);

  // 6. Empty / whitespace / missing queries
  assert.deepEqual(resolveSkillByQuery(partialList, '   '), { ok: false, ambiguous: false, skill: null, matches: [] });
  assert.deepEqual(resolveSkillByQuery(partialList, 'missing'), { ok: false, ambiguous: false, skill: null, matches: [] });
});
