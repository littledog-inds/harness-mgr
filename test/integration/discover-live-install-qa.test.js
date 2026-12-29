import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  DISCOVER_CATEGORIES,
  buildFailureFingerprint,
  buildSandboxEnv,
  buildSandboxLayout,
  classifyExecutionMode,
  classifyFailure,
  collectAllCatalogIds,
  extractPackageManagerLookupSpec,
  filterAndShardCatalog,
  loadDiscoverCatalogForPlatform,
  parseShardSpec,
  parseSkillFrontmatter,
  renderMarkdownReport,
  scrubSandboxText,
  summarizeRunResults,
  verifyNonHeadlessValidation,
  verifyPostInstallResult,
} from '../../scripts/lib/discover-live-core.mjs';
import {
  MARK_DISCOVER_FAMILY,
  MARK_DISCOVER_PRINT,
  buildDiscoverIssuePayload,
  fileDiscoverIssues,
  groupFailuresByFamily,
  loadReportsFromDir,
  planDiscoverIssueFiling,
} from '../../scripts/lib/discover-live-issues.mjs';
import {
  EXIT_FAIL,
  EXIT_OK,
  EXIT_USAGE,
  createItemSandbox,
  exerciseCatalogItem,
  main,
  neededToolchainsForItem,
  parseDiscoverLiveArgs,
  probePosixProcessSnapshot,
  removeSandbox,
  resolveHostToolchainExecutable,
  runPackageManagerLookup,
  runSubprocess,
  terminateAllLiveChildren,
} from '../../scripts/discover-live-install-qa.mjs';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import { writeFakeBin } from '../helpers/fake-bin.js';
import { resolveTrustedWindowsSystemExecutable } from '../../src/win-system-exe.js';
import { enforceBashPipefail } from '../../src/updater/shell.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SYNTHETIC_GH_TOKEN = ['ghp', 'SyntheticTestToken0000000000000001'].join('_');
const SYNTHETIC_GH_TOKEN_2 = ['ghp', 'SyntheticTestToken0000000000000002'].join('_');

function makeTempDir(prefix = 'hm-disc-qa-test-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('catalog loading covers all 6 categories and filters by OS platform', () => {
  for (const platform of ['linux', 'darwin', 'win32']) {
    const items = loadDiscoverCatalogForPlatform({ platform, isWsl: false });
    assert.ok(items.length > 100, `${platform} catalog should contain >100 items, got ${items.length}`);
    const seenCats = new Set(items.map((it) => it.qaCategory));
    for (const cat of DISCOVER_CATEGORIES) {
      assert.ok(seenCats.has(cat), `${platform} catalog missing category ${cat}`);
    }
  }
  const linuxIds = new Set(loadDiscoverCatalogForPlatform({ platform: 'linux', isWsl: false }).map((i) => i.id));
  const darwinIds = new Set(loadDiscoverCatalogForPlatform({ platform: 'darwin', isWsl: false }).map((i) => i.id));
  const winIds = new Set(loadDiscoverCatalogForPlatform({ platform: 'win32', isWsl: false }).map((i) => i.id));
  assert.equal(linuxIds.has('app-claude-desktop'), false, 'Claude Desktop is darwin/win32 only');
  assert.equal(darwinIds.has('app-claude-desktop'), true);
  assert.equal(winIds.has('app-claude-desktop'), true);

  // Linux vs WSL: WSL excludes native Linux GUI desktop apps.
  const wslIds = new Set(loadDiscoverCatalogForPlatform({ platform: 'linux', isWsl: true }).map((i) => i.id));
  assert.equal(linuxIds.has('app-vscode'), true);
  assert.equal(wslIds.has('app-vscode'), false, 'WSL should exclude native Linux desktop apps');
});

test('#1384: Goose uses a non-interactive Bash installer on macOS, Linux and WSL and preserves Windows PowerShell', () => {
  for (const [platform, isWsl] of [['darwin', false], ['linux', false], ['linux', true], ['win32', false]]) {
    const item = loadDiscoverCatalogForPlatform({ platform, isWsl }).find((it) => it.id === 'goose');
    const mode = classifyExecutionMode(item, platform, { isWsl });
    assert.equal(mode.mode, 'live-install');
    assert.deepEqual(item.sandboxInstall, item.defaultInstall);
    if (platform === 'win32') {
      assert.equal(mode.installCmd, 'pwsh');
      assert.deepEqual(item.defaultInstall.args, ['-NoProfile', '-Command', 'irm https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1 | iex']);
    } else {
      assert.equal(mode.installCmd, 'bash');
      assert.match(mode.installMethod, /\| CONFIGURE=false bash$/);
      assert.deepEqual(item.defaultInstall.args, ['-lc', mode.installMethod]);
    }
  }
});

test('#1384: Goose skips interactive setup and propagates download and installer failures', { skip: process.platform === 'win32' }, () => {
  const { sandboxInstall } = loadDiscoverCatalogForPlatform().find((it) => it.id === 'goose');
  const { cmd, args } = enforceBashPipefail(sandboxInstall.cmd, sandboxInstall.args);
  // Stand in for curl so the real pipeline runs offline. Only the installer should see CONFIGURE=false.
  const stub = `curl() {
    [ "$CONFIGURE" = true ] || return 99
    [ "$DOWNLOAD_EXIT" = 0 ] || return "$DOWNLOAD_EXIT"
    printf '%s\\n' '[ "$CONFIGURE" = false ] || exit 1' 'echo installed' 'exit "$INSTALL_EXIT"'
  }`;
  for (const [download, install] of [[0, 0], [22, 0], [0, 7]]) {
    const result = spawnSync(cmd, ['--noprofile', '--norc', args[0], `${stub}\n${args[1]}`], {
      shell: false, encoding: 'utf8', timeout: 5000,
      env: { PATH: '/usr/bin:/bin', CONFIGURE: 'true', DOWNLOAD_EXIT: String(download), INSTALL_EXIT: String(install) },
    });
    assert.ifError(result.error);
    assert.equal(result.status, download || install, result.stderr);
    assert.equal(result.stdout.trim(), download ? '' : 'installed');
  }
});

test('filterAndShardCatalog handles category, --only (unknown vs OS-inapplicable), and round-robin sharding', () => {
  const allIds = collectAllCatalogIds();
  const linuxCatalog = loadDiscoverCatalogForPlatform({ platform: 'linux', isWsl: false });

  const onlyApps = filterAndShardCatalog(linuxCatalog, { category: 'apps', allCatalogIds: allIds });
  assert.ok(onlyApps.items.length > 0);
  assert.ok(onlyApps.items.every((it) => it.qaCategory === 'apps'));

  // Valid catalog item unsupported on Linux -> inapplicableIds (not unknownIds).
  const macOnlyOnLinux = filterAndShardCatalog(linuxCatalog, {
    only: ['app-claude-desktop'],
    allCatalogIds: allIds,
  });
  assert.deepEqual(macOnlyOnLinux.unknownIds, []);
  assert.deepEqual(macOnlyOnLinux.inapplicableIds, ['app-claude-desktop']);
  assert.equal(macOnlyOnLinux.items.length, 0);

  // Completely unknown ID -> unknownIds.
  const bogus = filterAndShardCatalog(linuxCatalog, {
    only: ['definitely-not-an-item-id'],
    allCatalogIds: allIds,
  });
  assert.deepEqual(bogus.unknownIds, ['definitely-not-an-item-id']);

  // Round-robin sharding across 4 shards partitions the full set with zero overlap.
  const shardSets = [1, 2, 3, 4].map((k) =>
    filterAndShardCatalog(linuxCatalog, { shard: parseShardSpec(`${k}/4`), allCatalogIds: allIds }).items.map(
      (i) => i.id
    )
  );
  const combined = shardSets.flat();
  assert.equal(combined.length, linuxCatalog.length);
  assert.equal(new Set(combined).size, linuxCatalog.length);

  assert.throws(() => parseShardSpec('0/4'), /Invalid --shard/);
  assert.throws(() => parseShardSpec('5/4'), /Invalid --shard/);
  assert.throws(() => parseShardSpec('abc'), /Invalid --shard/);
  assert.throws(() => filterAndShardCatalog(linuxCatalog, { category: 'bogus' }), /Invalid --category/);
});

test('classifyExecutionMode classifies sandboxable live installs vs GUI/manual/system-PM non-headless items', () => {
  const darwinItems = loadDiscoverCatalogForPlatform({ platform: 'darwin', isWsl: false });
  const linuxItems = loadDiscoverCatalogForPlatform({ platform: 'linux', isWsl: false });
  const winItems = loadDiscoverCatalogForPlatform({ platform: 'win32', isWsl: false });
  const byId = (arr, id) => arr.find((x) => x.id === id);

  // Live sandboxable items across categories.
  assert.equal(classifyExecutionMode(byId(linuxItems, 'codex'), 'linux', { isWsl: false }).mode, 'live-install');
  // macOS `agy` resolves its original Bash installer inside HM_SANDBOX_ROOT (where brew is disabled).
  const macAgy = classifyExecutionMode(byId(darwinItems, 'agy'), 'darwin', { isWsl: false });
  assert.equal(macAgy.mode, 'live-install');
  assert.equal(macAgy.installCmd, 'bash');
  assert.match(String(macAgy.sandboxCommand), /install\.sh/);
  assert.equal(classifyExecutionMode(byId(linuxItems, 'util-skills-cli'), 'linux').mode, 'live-install');
  assert.equal(classifyExecutionMode(byId(linuxItems, 'mcp-context7'), 'linux').mode, 'live-install');
  assert.equal(classifyExecutionMode(byId(linuxItems, 'skill-superpowers'), 'linux').mode, 'live-install');
  assert.equal(classifyExecutionMode(byId(linuxItems, 'lsp-typescript'), 'linux').mode, 'live-install');

  // GUI desktop apps -> explicitly classified non-headless validation with lookup spec.
  const macClaude = classifyExecutionMode(byId(darwinItems, 'app-claude-desktop'), 'darwin');
  assert.equal(macClaude.mode, 'non-headless-validation');
  assert.equal(macClaude.reason, 'gui-app-installer');
  assert.equal(macClaude.lookupSpec.manager, 'brew');
  assert.equal(macClaude.lookupSpec.kind, 'cask');
  assert.equal(macClaude.lookupSpec.packageId, 'claude');

  const winClaude = classifyExecutionMode(byId(winItems, 'app-claude-desktop'), 'win32');
  assert.equal(winClaude.mode, 'non-headless-validation');
  assert.equal(winClaude.reason, 'gui-app-installer');
  assert.equal(winClaude.lookupSpec.manager, 'winget');
  assert.equal(winClaude.lookupSpec.packageId, 'Anthropic.Claude');

  const linuxVscode = classifyExecutionMode(byId(linuxItems, 'app-vscode'), 'linux');
  assert.equal(linuxVscode.mode, 'non-headless-validation');
  assert.equal(linuxVscode.reason, 'gui-app-installer');
  assert.equal(linuxVscode.lookupSpec.manager, 'flatpak');
  assert.equal(linuxVscode.lookupSpec.packageId, 'com.visualstudio.code');
  assert.match(String(linuxVscode.lookupSpec.fallbackUrl), /^https:\/\/flathub\.org\/api\/v2\/appstream\//);

  // Manual download apps -> explicitly classified manual-download-only.
  const manualApp = classifyExecutionMode(byId(darwinItems, 'app-opencode-desktop'), 'darwin');
  assert.equal(manualApp.mode, 'non-headless-validation');
  assert.equal(manualApp.reason, 'manual-download-only');

  // System PM CLI item with sandbox-isolatable fallback (Linux/macOS `util-gh` -> `go install` in sandbox).
  const macGh = classifyExecutionMode(byId(darwinItems, 'util-gh'), 'darwin');
  assert.equal(macGh.mode, 'live-install');
  assert.equal(macGh.installCmd, 'go');

  // System PM CLI item with NO sandbox-isolatable fallback (macOS `util-jq` -> brew formula).
  const macJq = classifyExecutionMode(byId(darwinItems, 'util-jq'), 'darwin');
  assert.equal(macJq.mode, 'non-headless-validation');
  assert.equal(macJq.reason, 'system-pm-unconfined');
  assert.equal(macJq.lookupSpec.manager, 'brew');
  assert.equal(macJq.lookupSpec.kind, 'formula');

  const rustAnalyzer = classifyExecutionMode(byId(linuxItems, 'lsp-rust-analyzer'), 'linux');
  assert.equal(rustAnalyzer.mode, 'non-headless-validation');
  assert.equal(rustAnalyzer.reason, 'system-pm-unconfined');
  assert.equal(rustAnalyzer.lookupSpec.manager, 'rustup');
  assert.equal(rustAnalyzer.lookupSpec.packageId, 'rust-analyzer');

  // Empty/non-PM lookup spec.
  assert.equal(extractPackageManagerLookupSpec({ defaultInstall: { cmd: 'npm', args: ['i', '-g', 'x'] } }).manager, 'none');
});

test('Discovery QA blocks Cline self-updates even when the host enables them (#1490)', () => {
  for (const [platform, isWsl] of [['darwin', false], ['win32', false], ['linux', false], ['linux', true]]) {
    const cline = loadDiscoverCatalogForPlatform({ platform, isWsl }).find((item) => item.id === 'cline');
    assert.equal(cline?.qaCategory, 'harnesses');
    const layout = buildSandboxLayout(platform === 'win32' ? 'C:\\Temp\\qa' : '/tmp/qa', { platform });
    const hostEnv = { CLINE_NO_AUTO_UPDATE: '0', cline_no_auto_update: '0' };
    const env = buildSandboxEnv(layout, { platform, hostEnv });
    assert.equal(env.CLINE_NO_AUTO_UPDATE, '1', platform);
    assert.equal(env.cline_no_auto_update, undefined);
    assert.equal(hostEnv.CLINE_NO_AUTO_UPDATE, '0');
  }
});

test('buildSandboxEnv isolates all tool/state directories and strips host secrets across POSIX and Windows', () => {
  const hostEnv = {
    HOME: '/Users/realperson',
    USERPROFILE: 'C:\\Users\\realperson',
    GH_TOKEN: SYNTHETIC_GH_TOKEN,
    OPENAI_API_KEY: ['sk', 'synthetic-key-999999'].join('-'),
    NPM_TOKEN: ['npm', 'synthetic_token_999999'].join('_'),
    TOKENADE_NO_AUTO_UPDATE: '0',
    CARGO_HOME: '/Users/realperson/.cargo',
    GOPATH: '/Users/realperson/go',
    SystemRoot: 'C:\\Windows',
    LANG: 'en_US.UTF-8',
  };

  for (const platform of ['linux', 'darwin', 'win32']) {
    const root = platform === 'win32' ? 'C:\\Temp\\hm-disc-qa-1' : '/tmp/hm-disc-qa-1';
    const layout = buildSandboxLayout(root, { platform });
    const env = buildSandboxEnv(layout, { platform, hostEnv, nodeDir: platform === 'win32' ? 'C:\\Node' : '/usr/local/bin' });

    assert.equal(env.HOME, layout.home);
    assert.equal(env.USERPROFILE, layout.home);
    assert.equal(env.XDG_CONFIG_HOME, layout.xdgConfig);
    assert.equal(env.npm_config_prefix, layout.npmPrefix);
    assert.equal(env.TOKENADE_NO_AUTO_UPDATE, '1');
    assert.equal(hostEnv.TOKENADE_NO_AUTO_UPDATE, '0');
    assert.equal(env.UV_TOOL_DIR, layout.uvToolDir);
    assert.equal(env.UV_TOOL_BIN_DIR, layout.uvToolBinDir);
    assert.equal(env.CARGO_HOME, layout.cargoHome);
    assert.equal(env.GOPATH, layout.goPath);
    assert.equal(env.GOBIN, layout.goBin);
    assert.equal(env.GOFLAGS, '-modcacherw');
    assert.equal(env.HM_CONFIG_DIR, layout.hmConfig);
    assert.equal(env.HM_CACHE_DIR, layout.hmCache);
    assert.equal(env.HM_BACKUP_DIR, layout.hmBackups);
    assert.equal(env.HM_SANDBOX_ROOT, root);
    assert.equal(env.HM_SANDBOX_PROBES, '1');
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.NPM_TOKEN, undefined);
    assert.ok(!env.PATH.includes('realperson'));
    if (platform === 'win32') {
      assert.ok(env.PATH.includes(';'));
    } else {
      assert.ok(env.PATH.includes(':'));
    }
  }

  // Toolchain bridging omits the utility itself, and includes pwsh for Windows PowerShell installers.
  assert.deepEqual(neededToolchainsForItem({ id: 'util-gitingest' }, { installCmd: 'uv' }), ['uv']);
  assert.deepEqual(neededToolchainsForItem({ id: 'util-uv' }, { installCmd: 'uv' }), []);
  assert.deepEqual(neededToolchainsForItem({ id: 'util-rtk' }, { installCmd: 'cargo' }), ['cargo', 'rustc']);
  assert.deepEqual(neededToolchainsForItem({ id: 'util-rustup' }, { installCmd: 'cargo' }), []);
  assert.deepEqual(neededToolchainsForItem({ id: 'claude' }, { installCmd: 'pwsh' }), ['pwsh', 'git']);

  // Rust toolchain resolution resolves real sysroot binaries via `rustup which` instead of proxies.
  const resolvedCargo = resolveHostToolchainExecutable('cargo', {
    platform: 'linux',
    findExec: (name) => (name === 'rustup' ? '/usr/bin/rustup' : '/usr/bin/cargo'),
    rustupWhich: (_rustup, tool) => `/opt/rustup/toolchains/stable/bin/${tool}`,
  });
  assert.equal(resolvedCargo, '/opt/rustup/toolchains/stable/bin/cargo');

  // When `rustup which` fails and fallback is a proxy (fails standalone probe), return null.
  const rejectedProxy = resolveHostToolchainExecutable('cargo', {
    platform: 'linux',
    findExec: () => '/opt/homebrew/bin/cargo',
    rustupWhich: () => null,
    verifyStandalone: () => false,
  });
  assert.equal(rejectedProxy, null);

  // When `rustup which` fails but fallback works standalone without RUSTUP_HOME, accept it.
  const standaloneCargo = resolveHostToolchainExecutable('cargo', {
    platform: 'linux',
    findExec: () => '/usr/bin/cargo',
    rustupWhich: () => null,
    verifyStandalone: () => true,
  });
  assert.equal(standaloneCargo, '/usr/bin/cargo');
});

test('#1383 Aider uses the uv bridge for live installs including WSL', () => {
  for (const [platform, isWsl] of [['linux', false], ['linux', true], ['darwin', false], ['win32', false]]) {
    const item = loadDiscoverCatalogForPlatform({ platform, isWsl }).find(it => it.id === 'aider');
    const mode = classifyExecutionMode(item, platform, { isWsl });
    assert.equal(mode.mode, 'live-install');
    assert.equal(mode.installMethod, 'uv tool install aider-chat');
    assert.deepEqual(neededToolchainsForItem(item, mode), ['uv']);
  }
});

test('#1383 missing uv and Python stop live installs but still permit dry runs', async (t) => {
  const rootParent = makeTempDir();
  t.after(() => removeSandbox(rootParent));
  const item = loadDiscoverCatalogForPlatform().find(it => it.id === 'aider');
  const opts = { platform: process.platform, hostEnv: { PATH: '' }, rootParent, timeoutMs: 30_000, secrets: [] };
  const result = await exerciseCatalogItem(item, {
    ...opts, dryRun: false, runCmd: () => assert.fail('must not bootstrap uv'),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.failure.failureClass, 'missing_prerequisite');
  assert.match(result.note, /install uv/);
  assert.doesNotMatch(result.failure.detail, /timed out|did not detect|invalid JSON/);
  const dry = await exerciseCatalogItem(item, { ...opts, dryRun: true });
  assert.equal(dry.status, 'dry-run', dry.note);
  assert.deepEqual(fs.readdirSync(rootParent), []);
});

test('#1383 Aider tries the pinned wheel when the sandbox rejects the host uv path', async (t) => {
  const rootParent = makeTempDir();
  t.after(() => removeSandbox(rootParent));
  const bin = path.join(rootParent, process.platform === 'win32' ? 'tools%qa' : 'tools\nqa');
  const uv = writeFakeBin(bin, 'uv');
  const hostEnv = { PATH: bin };
  assert.equal(resolveHostToolchainExecutable('uv', { hostEnv }), uv);
  const item = loadDiscoverCatalogForPlatform().find(it => it.id === 'aider');
  const calls = [];
  const result = await exerciseCatalogItem(item, {
    platform: process.platform, hostEnv, rootParent, timeoutMs: 30_000, dryRun: false, secrets: [],
    findExec: () => process.execPath,
    async runCmd(_cmd, args) {
      calls.push(args);
      return { code: 1, stdout: '', stderr: '', timedOut: false, json: null };
    },
  });
  assert.equal(calls.length, 1, 'failed pip setup must stop before hm install');
  assert.ok(calls[0].includes('pip'));
  assert.ok(calls[0].includes('--require-hashes'));
  assert.equal(calls[0].at(-1), path.join(REPO_ROOT, '.github', 'tools', 'requirements-uv.txt'));
  assert.equal(result.failure.failureClass, 'missing_prerequisite');
});

test('#1383 hm installs and detects Aider through a sandboxed uv wrapper', async (t) => {
  const rootParent = makeTempDir();
  t.after(() => removeSandbox(rootParent));
  const bin = path.join(rootParent, 'runner tools');
  writeFakeBin(bin, 'uv', {
    script: process.platform === 'win32'
      ? '@echo off\r\nif not "%~1 %~2 %~3"=="tool install aider-chat" exit /b 1\r\n> "%UV_TOOL_BIN_DIR%\\aider.cmd" echo @echo aider 1.2.3\r\n'
      : `#!/bin/sh
set -eu
[ "$*" = 'tool install aider-chat' ]
printf '%s\\n' '#!/bin/sh' 'echo aider 1.2.3' > "$UV_TOOL_BIN_DIR/aider"
chmod +x "$UV_TOOL_BIN_DIR/aider"
`,
  });
  const item = loadDiscoverCatalogForPlatform().find(it => it.id === 'aider');
  const result = await exerciseCatalogItem(item, {
    platform: process.platform, rootParent, timeoutMs: 30_000, dryRun: false, secrets: [],
    hostEnv: { ...process.env, PATH: bin },
  });
  assert.equal(result.status, 'passed', result.failure?.detail);
  assert.equal(result.checks.statusInstalled, true);
  assert.equal(result.checks.discoverConsistent, true);
  assert.equal(result.checks.binaryReachable, true);
  assert.deepEqual(fs.readdirSync(rootParent), ['runner tools']);
});

test('#1387 gopls needs runner Go for live installs on macOS, Windows, Linux and WSL', () => {
  for (const [platform, isWsl] of [['darwin', false], ['win32', false], ['linux', false], ['linux', true]]) {
    const catalog = loadDiscoverCatalogForPlatform({ platform, isWsl });
    const item = catalog.find((entry) => entry.id === 'lsp-gopls');
    assert.equal(item.qaCategory, 'lsps');
    assert.deepEqual(item.versionArgs, ['version']);
    const mode = classifyExecutionMode(item, platform, { isWsl });
    assert.equal(mode.mode, 'live-install');
    assert.deepEqual(neededToolchainsForItem(item, mode), ['go']);
    assert.equal(resolveHostToolchainExecutable('go', { platform, hostEnv: {} }), null);
  }
  assert.deepEqual(neededToolchainsForItem({ id: 'util-go' }, { installCmd: 'go' }), []);
});

test('#1387 runner Go installs gopls in the sandbox and Discovery finds it offline', async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const win = process.platform === 'win32';
  if (win) {
    // Harnesses need an executable. Avoid copying node.exe and resolving a script relative to cwd.
    const csc = resolveTrustedWindowsSystemExecutable('Microsoft.NET\\Framework\\v4.0.30319\\csc.exe');
    assert.ok(csc, 'Windows .NET Framework compiler missing');
    fs.writeFileSync(path.join(root, 'fixture.cs'), `class Gopls {
      static int Main(string[] args) {
        if (args.Length != 1 || args[0] != "version") return 1;
        System.Console.WriteLine("gopls v1.2.3");
        return 0;
      }
    }`);
    execFileSync(csc, ['/nologo', '/out:fixture.exe', 'fixture.cs'], { cwd: root, timeout: 30_000 });
  }
  const go = win
    ? '@echo off\r\nif "%~1"=="version" (echo go version go1.26.0 & exit /b 0)\r\n' +
      'if not "%~1"=="install" exit /b 1\r\nif not "%~2"=="golang.org/x/tools/gopls@latest" exit /b 1\r\n' +
      'copy /y "%~dp0fixture.exe" "%GOBIN%\\gopls.exe" >nul\r\n'
    : '#!/bin/sh\nset -eu\nif [ "$1" = version ]; then echo go version go1.26.0; exit 0; fi\n' +
      '[ "$1" = install ] && [ "$2" = golang.org/x/tools/gopls@latest ] || exit 1\n' +
      `printf '%s\\n' '#!/bin/sh' '[ "$*" = version ] || exit 1' 'echo gopls v1.2.3' > "$GOBIN/gopls"\nchmod 700 "$GOBIN/gopls"\n`;
  fs.writeFileSync(path.join(root, win ? 'go.cmd' : 'go'), go, { mode: 0o700 });
  const item = loadDiscoverCatalogForPlatform().find((entry) => entry.id === 'lsp-gopls');
  const result = await exerciseCatalogItem(item, {
    platform: process.platform, platformLabel: process.platform, timeoutMs: 30_000,
    dryRun: false, rootParent: root, keep: false, hostEnv: { ...process.env, PATH: root }, secrets: [],
  });
  assert.equal(result.status, 'passed', result.failure?.detail);
  assert.equal(result.detectedVersion, '1.2.3');
  assert.equal(result.checks.discoverInstalled, true);
  assert.equal(result.checks.binaryReachable, true);
});

test('createItemSandbox seeds isolated config files and cleans up cleanly', () => {
  const parent = makeTempDir();
  try {
    const item = { id: 'mcp-context7', qaCategory: 'mcps' };
    const modeInfo = {
      mode: 'live-install',
      reason: 'sandbox-isolated-install',
      installCmd: 'npm',
      installMethod: 'npm install -g @upstash/context7-mcp',
      lookupSpec: { manager: 'none', kind: 'none', packageId: null, remote: null, cmd: null, args: [], fallbackUrl: null },
    };
    const sb = createItemSandbox({ item, modeInfo, rootParent: parent });
    assert.ok(fs.existsSync(sb.layout.claudeConfig));
    assert.ok(fs.existsSync(sb.layout.opencodeConfig));
    assert.ok(fs.existsSync(sb.layout.claudeSkillsDir));
    assert.ok(fs.existsSync(path.join(sb.layout.hmConfig, 'config.json')));
    assert.deepEqual(JSON.parse(fs.readFileSync(sb.layout.claudeConfig, 'utf8')), { mcpServers: {} });
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('verifyPostInstallResult validates harnesses, utilities, mcps, skills, and lsps postconditions', () => {
  const root = makeTempDir();
  try {
    const layout = buildSandboxLayout(root, { platform: process.platform });
    for (const d of [
      layout.npmBin,
      layout.npmModules,
      layout.home,
      layout.agentsSkillsDir,
      layout.claudeSkillsDir,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const okInstall = { code: 0, stdout: '{"ok":true}', stderr: '', json: { ok: true, version: '1.2.3' } };

    // 1. Harness: binary + hm status installed + discover consistent
    const codexBin = path.join(layout.npmBin, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    fs.writeFileSync(codexBin, '#!/bin/sh\necho 1.2.3\n');
    const harnessItem = { id: 'codex', qaCategory: 'harnesses', commands: ['codex'] };
    const harnessOk = verifyPostInstallResult({
      item: harnessItem,
      installRes: okInstall,
      statusJson: { harnesses: [{ id: 'codex', installed: true, installedVersion: '1.2.3', activePath: codexBin }] },
      discoverJson: [],
      sandboxLayout: layout,
    });
    assert.equal(harnessOk.ok, true);
    assert.equal(harnessOk.detectedVersion, '1.2.3');

    const harnessMismatch = verifyPostInstallResult({
      item: harnessItem,
      installRes: okInstall,
      statusJson: { harnesses: [{ id: 'codex', installed: false }] },
      discoverJson: [{ id: 'codex', alreadyInstalled: false }],
      sandboxLayout: layout,
    });
    assert.equal(harnessMismatch.ok, false);
    assert.ok(harnessMismatch.errors.some((e) => e.includes('hm status --json')));

    // 1b. Failed or timed-out status/discover commands must fail verification (never pass on null discoverJson).
    const failedDiscover = verifyPostInstallResult({
      item: harnessItem,
      installRes: okInstall,
      statusRes: { code: 0, stdout: '{}', stderr: '', timedOut: false, json: { harnesses: [{ id: 'codex', installed: true, installedVersion: '1.2.3', activePath: codexBin }] } },
      discoverRes: { code: 1, stdout: '', stderr: 'discover crashed', timedOut: false, json: null },
      sandboxLayout: layout,
    });
    assert.equal(failedDiscover.ok, false);
    assert.ok(failedDiscover.errors.some((e) => e.includes('hm discover --json failed')));

    // 1c. A timed-out install must NEVER pass verification, even if it exits 0 with ok:true JSON after SIGTERM.
    const timedOutInstall = verifyPostInstallResult({
      item: harnessItem,
      installRes: { code: 0, stdout: '{"ok":true}', stderr: '', timedOut: true, json: { ok: true } },
      statusJson: { harnesses: [{ id: 'codex', installed: true, installedVersion: '1.2.3', activePath: codexBin }] },
      discoverJson: [],
      sandboxLayout: layout,
    });
    assert.equal(timedOutInstall.ok, false);
    assert.ok(timedOutInstall.errors.some((e) => e.includes('timed out')));

    // 2. Utility: discover alreadyInstalled + canonical util-* ID in hm status + reachable binary
    const skillsBin = path.join(layout.npmBin, process.platform === 'win32' ? 'skills.cmd' : 'skills');
    fs.writeFileSync(skillsBin, '#!/bin/sh\necho 0.5.0\n');
    const utilOk = verifyPostInstallResult({
      item: { id: 'util-skills-cli', qaCategory: 'utilities', checkCmd: 'skills', npmPkg: 'skills' },
      installRes: okInstall,
      statusJson: { utilities: [{ id: 'util-skills-cli', installed: true, version: '0.5.0', activePath: skillsBin }] },
      discoverJson: [{ id: 'util-skills-cli', alreadyInstalled: true }],
      sandboxLayout: layout,
    });
    assert.equal(utilOk.ok, true);
    assert.equal(utilOk.postconditions.statusInstalled, true);

    const utilStatusMissing = verifyPostInstallResult({
      item: { id: 'util-skills-cli', qaCategory: 'utilities', checkCmd: 'skills', npmPkg: 'skills' },
      installRes: okInstall,
      statusJson: { utilities: [] },
      discoverJson: [{ id: 'util-skills-cli', alreadyInstalled: true }],
      sandboxLayout: layout,
    });
    assert.equal(utilStatusMissing.ok, false);

    const utilStatusNoArray = verifyPostInstallResult({
      item: { id: 'util-skills-cli', qaCategory: 'utilities', checkCmd: 'skills', npmPkg: 'skills' },
      installRes: okInstall,
      statusJson: {},
      discoverJson: [{ id: 'util-skills-cli', alreadyInstalled: true }],
      sandboxLayout: layout,
    });
    assert.equal(utilStatusNoArray.ok, false);
    assert.ok(utilStatusNoArray.errors.some((e) => e.includes('utilities array')));

    // 3. MCP: config entry written on POSIX; Windows .cmd shim unsupported fallback
    fs.writeFileSync(
      layout.claudeConfig,
      JSON.stringify({ mcpServers: { context7: { command: 'context7-mcp', args: [] } } })
    );
    const mcpItem = {
      id: 'mcp-context7',
      qaCategory: 'mcps',
      npmPkg: '@upstash/context7-mcp',
      mcpNames: ['context7'],
      mcpConfig: { serverName: 'context7', command: 'context7-mcp' },
    };
    const mcpOk = verifyPostInstallResult({
      item: mcpItem,
      installRes: okInstall,
      discoverJson: [{ id: 'mcp-context7', alreadyInstalled: true }],
      sandboxLayout: layout,
      platform: 'linux',
    });
    assert.equal(mcpOk.ok, true);
    assert.equal(mcpOk.postconditions.mcpConfigWritten, true);

    fs.writeFileSync(layout.claudeConfig, JSON.stringify({ mcpServers: {} }));
    const mcpMissingCfg = verifyPostInstallResult({
      item: mcpItem,
      installRes: okInstall,
      discoverJson: [{ id: 'mcp-context7', alreadyInstalled: true }],
      sandboxLayout: layout,
      platform: 'linux',
    });
    assert.equal(mcpMissingCfg.ok, false);

    // Windows: npm package present + explicit `unsupported` harness status passes cleanly.
    const winLayout = buildSandboxLayout('C:\\Temp\\hm-disc-qa-win', { platform: 'win32' });
    const winFsOps = /** @type {any} */ ({
      statSync: (p) => {
        if (String(p).includes('@upstash') && String(p).endsWith('package.json')) {
          return { isFile: () => true };
        }
        throw new Error('ENOENT');
      },
      readFileSync: () => JSON.stringify({ mcpServers: {} }),
    });
    const mcpWinOk = verifyPostInstallResult({
      item: mcpItem,
      installRes: {
        code: 0,
        stdout: '{}',
        stderr: '',
        json: { ok: true, mcp: { harnesses: [{ id: 'claude', status: 'unsupported' }] } },
      },
      discoverJson: [{ id: 'mcp-context7', alreadyInstalled: true }],
      sandboxLayout: winLayout,
      platform: 'win32',
      fsOps: winFsOps,
    });
    assert.equal(mcpWinOk.ok, true);
    assert.equal(mcpWinOk.postconditions.windowsShimUnsupported, true);

    // 4. Skills: SKILL.md frontmatter valid vs invalid
    assert.equal(parseSkillFrontmatter('---\nname: brainstorming\ndescription: Think first\n---\n# Body').valid, true);
    assert.equal(parseSkillFrontmatter('# No frontmatter').valid, false);
    const skillDir = path.join(layout.agentsSkillsDir, 'brainstorming');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: brainstorming\ndescription: Think first\n---\n');
    const skillOk = verifyPostInstallResult({
      item: { id: 'skill-demo', qaCategory: 'skills', skillIds: ['brainstorming'] },
      installRes: okInstall,
      statusJson: { skills: [{ id: 'brainstorming', name: 'brainstorming' }] },
      discoverJson: [{ id: 'skill-demo', alreadyInstalled: true }],
      sandboxLayout: layout,
    });
    assert.equal(skillOk.ok, true);

    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# broken skill without frontmatter');
    const skillBad = verifyPostInstallResult({
      item: { id: 'skill-demo', qaCategory: 'skills', skillIds: ['brainstorming'] },
      installRes: okInstall,
      statusJson: { skills: [{ id: 'brainstorming', name: 'brainstorming' }] },
      discoverJson: [{ id: 'skill-demo', alreadyInstalled: true }],
      sandboxLayout: layout,
    });
    assert.equal(skillBad.ok, false);
    assert.ok(skillBad.errors.some((e) => e.includes('frontmatter')));

    // 5. LSP: binary + discover installed + configured=true succeeds; configured=false fails
    const lspBin = path.join(layout.npmBin, process.platform === 'win32' ? 'typescript-language-server.cmd' : 'typescript-language-server');
    fs.writeFileSync(lspBin, '#!/bin/sh\necho 4.0.0\n');
    const lspOk = verifyPostInstallResult({
      item: { id: 'lsp-typescript', qaCategory: 'lsps', checkCmd: 'typescript-language-server' },
      installRes: {
        code: 0,
        stdout: '{}',
        stderr: '',
        json: { ok: true, lsp: { configure: true, harnesses: [{ id: 'opencode', status: 'added', configured: true }] } },
      },
      discoverJson: [{ id: 'lsp-typescript', alreadyInstalled: true }],
      sandboxLayout: layout,
    });
    assert.equal(lspOk.ok, true);

    const lspUnconfigured = verifyPostInstallResult({
      item: { id: 'lsp-typescript', qaCategory: 'lsps', checkCmd: 'typescript-language-server' },
      installRes: {
        code: 0,
        stdout: '{}',
        stderr: '',
        json: { ok: true, lsp: { configure: true, harnesses: [{ id: 'opencode', status: 'added', configured: false }] } },
      },
      discoverJson: [{ id: 'lsp-typescript', alreadyInstalled: true }],
      sandboxLayout: layout,
    });
    assert.equal(lspUnconfigured.ok, false);
    assert.ok(lspUnconfigured.errors.some((e) => e.includes('configured=false')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runPackageManagerLookup and verifyNonHeadlessValidation handle CLI lookup, HTTP fallback, and failures offline', async () => {
  const flatpakSpec = {
    manager: 'flatpak',
    kind: 'flatpak',
    packageId: 'com.visualstudio.code',
    remote: 'flathub',
    cmd: 'flatpak',
    args: ['remote-info', 'flathub', 'com.visualstudio.code'],
    fallbackUrl: 'https://flathub.org/api/v2/appstream/com.visualstudio.code',
  };

  // When flatpak binary is absent on CI runner, falls back cleanly to Flathub API.
  const fallbackOk = await runPackageManagerLookup(flatpakSpec, {
    cwd: os.tmpdir(),
    findExec: () => null,
    fetchImpl: async () => /** @type {any} */ ({ ok: true, status: 200 }),
  });
  assert.equal(fallbackOk.attempted, true);
  assert.equal(fallbackOk.ok, true);
  assert.equal(fallbackOk.missingTool, false);

  const fallback404 = await runPackageManagerLookup(flatpakSpec, {
    cwd: os.tmpdir(),
    findExec: () => null,
    fetchImpl: async () => /** @type {any} */ ({ ok: false, status: 404 }),
  });
  assert.equal(fallback404.ok, false);
  assert.match(fallback404.detail, /HTTP 404/);

  // Local brew lookup via mocked subprocess.
  const brewSpec = {
    manager: 'brew',
    kind: 'cask',
    packageId: 'claude',
    remote: null,
    cmd: 'brew',
    args: ['info', '--cask', '--json=v2', 'claude'],
    fallbackUrl: 'https://formulae.brew.sh/api/cask/claude.json',
  };
  const brewOk = await runPackageManagerLookup(brewSpec, {
    cwd: os.tmpdir(),
    findExec: () => '/opt/homebrew/bin/brew',
    runCmd: async () => ({ code: 0, stdout: '{"casks":[{"token":"claude"}]}', stderr: '', timedOut: false, json: {} }),
  });
  assert.equal(brewOk.ok, true);

  // Timed-out package-manager lookup must fail even if the child exited 0 after SIGTERM.
  const brewTimedOut = await runPackageManagerLookup(brewSpec, {
    cwd: os.tmpdir(),
    findExec: () => '/opt/homebrew/bin/brew',
    runCmd: async () => ({ code: 0, stdout: '{}', stderr: '', timedOut: true, json: {} }),
  });
  assert.equal(brewTimedOut.ok, false);
  assert.equal(brewTimedOut.timedOut, true);

  // Verify non-headless validation combines dry-run + lookup + platform declaration + command match.
  const item = { id: 'app-claude-desktop', discoverKind: 'app', platforms: ['darwin', 'win32'], homepage: 'https://claude.ai/download' };
  const modeInfo = {
    mode: 'non-headless-validation',
    reason: 'gui-app-installer',
    installCmd: 'brew',
    installMethod: 'brew install --cask claude',
    sandboxCommand: 'Download from https://claude.ai/download',
    lookupSpec: brewSpec,
  };
  const valOk = verifyNonHeadlessValidation({
    item,
    modeInfo,
    dryRunRes: { code: 0, stdout: '{}', stderr: '', json: { ok: true, dryRun: true, id: 'app-claude-desktop', command: 'Download from https://claude.ai/download' } },
    lookupRes: brewOk,
    platform: 'darwin',
  });
  assert.equal(valOk.ok, true);

  const valCmdMismatch = verifyNonHeadlessValidation({
    item,
    modeInfo,
    dryRunRes: { code: 0, stdout: '{}', stderr: '', json: { ok: true, dryRun: true, id: 'app-claude-desktop', command: 'go install something-else' } },
    lookupRes: brewOk,
    platform: 'darwin',
  });
  assert.equal(valCmdMismatch.ok, false);
  assert.ok(valCmdMismatch.errors.some((e) => e.includes('instead of expected')));

  // Missing/null/blank command must fail when sandboxCommand is expected.
  const valCmdMissing = verifyNonHeadlessValidation({
    item,
    modeInfo,
    dryRunRes: { code: 0, stdout: '{}', stderr: '', json: { ok: true, dryRun: true, id: 'app-claude-desktop', command: null } },
    lookupRes: brewOk,
    platform: 'darwin',
  });
  assert.equal(valCmdMissing.ok, false);
  assert.ok(valCmdMissing.errors.some((e) => e.includes('omitted expected command')));
});

test('classifyFailure maps every failure class to bug vs feature with deterministic fingerprints and redaction', () => {
  const baseItem = { id: 'mcp-demo', qaCategory: 'mcps', discoverKind: 'mcp' };
  const liveMode = { mode: 'live-install', reason: 'sandbox-isolated-install', installCmd: 'npm', installMethod: 'npm install -g @demo/mcp', lookupSpec: null };

  const f404 = classifyFailure({
    item: baseItem,
    modeInfo: liveMode,
    installRes: { code: 1, stderr: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@demo/mcp' },
    platform: 'linux',
  });
  assert.equal(f404.failureClass, 'upstream_package_missing');
  assert.equal(f404.issueType, 'bug');

  const fPrereq = classifyFailure({
    item: baseItem,
    modeInfo: liveMode,
    installRes: { code: 127, stderr: 'uv: command not found' },
    platform: 'linux',
  });
  assert.equal(fPrereq.failureClass, 'missing_prerequisite');
  assert.equal(fPrereq.issueType, 'feature');

  const fPrereqStructured = classifyFailure({
    item: baseItem,
    modeInfo: liveMode,
    installRes: {
      code: 1,
      json: { ok: false, code: 'MISSING_PREREQUISITE', error: 'Demo requires uv (`util-uv`), which is not installed.' },
    },
    platform: 'linux',
  });
  assert.equal(fPrereqStructured.failureClass, 'missing_prerequisite');
  assert.equal(fPrereqStructured.issueType, 'feature');

  const fTimeoutDiscover = classifyFailure({
    item: baseItem,
    modeInfo: liveMode,
    installRes: { code: 0, json: { ok: true } },
    discoverRes: { code: -1, timedOut: true, stderr: 'discover timed out' },
    verifyRes: { ok: false, errors: ['hm discover --json failed (exit -1, timeout)'] },
    platform: 'linux',
  });
  assert.equal(fTimeoutDiscover.failureClass, 'timeout');

  const fMismatch = classifyFailure({
    item: baseItem,
    modeInfo: liveMode,
    installRes: { code: 0, json: { ok: true } },
    verifyRes: { ok: false, errors: ['hm discover --json did not detect MCP "mcp-demo" as alreadyInstalled'] },
    platform: 'linux',
  });
  assert.equal(fMismatch.failureClass, 'detection_mismatch');
  assert.equal(fMismatch.issueType, 'bug');

  const fPlat = classifyFailure({
    item: baseItem,
    modeInfo: liveMode,
    installRes: { code: 1, stderr: 'npm error code EBADPLATFORM Unsupported platform for demo' },
    platform: 'win32',
  });
  assert.equal(fPlat.failureClass, 'wrong_platforms_declaration');
  assert.equal(fPlat.issueType, 'bug');

  const fGap = classifyFailure({
    item: { id: 'app-demo', qaCategory: 'apps', discoverKind: 'app' },
    modeInfo: { mode: 'non-headless-validation', reason: 'manual-download-only', installCmd: 'manual', installMethod: 'manual', lookupSpec: null },
    verifyRes: { ok: false, errors: ['manual item "app-demo" lacks a valid https:// homepage'] },
    platform: 'linux',
  });
  assert.equal(fGap.failureClass, 'non_headless_installer_gap');
  assert.equal(fGap.issueType, 'feature');

  const fTimeout = classifyFailure({
    item: baseItem,
    modeInfo: liveMode,
    installRes: { code: -1, timedOut: true, stderr: 'timed out' },
    platform: 'linux',
  });
  assert.equal(fTimeout.failureClass, 'timeout');
  assert.equal(fTimeout.issueType, 'bug');

  // Cross-OS fingerprints share `family` despite different paths/versions, and differ in `fingerprint`.
  const fpLinux = buildFailureFingerprint({
    itemId: 'mcp-demo',
    category: 'mcps',
    failureClass: 'upstream_package_missing',
    installMethod: 'npm install -g @demo/mcp',
    detail: 'E404 at /tmp/hm-disc-qa-111/npm-global v1.2.3',
    platform: 'ubuntu-latest',
  });
  const fpWin = buildFailureFingerprint({
    itemId: 'mcp-demo',
    category: 'mcps',
    failureClass: 'upstream_package_missing',
    installMethod: 'npm install -g @demo/mcp',
    detail: 'E404 at C:\\Temp\\hm-disc-qa-222\\npm-global v1.2.4',
    platform: 'windows-latest',
  });
  assert.equal(fpLinux.family, fpWin.family);
  assert.notEqual(fpLinux.fingerprint, fpWin.fingerprint);

  // Redaction removes sandbox root, tokens, usernames, and hostnames.
  const scrubbed = scrubSandboxText(
    `Failed in /tmp/hm-disc-qa-abc/home for ${SYNTHETIC_GH_TOKEN} by alice on alice-macbook`,
    {
      sandboxRoot: '/tmp/hm-disc-qa-abc',
      secrets: [SYNTHETIC_GH_TOKEN],
      identity: { home: '/Users/alice', user: 'alice', host: 'alice-macbook' },
    }
  );
  assert.ok(!scrubbed.includes(SYNTHETIC_GH_TOKEN));
  assert.ok(!scrubbed.includes('alice'));
  assert.ok(!scrubbed.includes('/tmp/hm-disc-qa-abc'));

  // JSON-escaped Windows sandbox and profile paths (doubled backslashes) are scrubbed too.
  const winScrubbed = scrubSandboxText(
    '{"path":"C:\\\\Temp\\\\hm-disc-qa-win\\\\home","profile":"C:\\\\Users\\\\alice\\\\.claude.json"}',
    {
      sandboxRoot: 'C:\\Temp\\hm-disc-qa-win',
      identity: { home: 'C:\\Users\\alice', user: 'alice', host: 'alice-pc' },
    }
  );
  assert.ok(!winScrubbed.includes('hm-disc-qa-win'));
  assert.ok(!winScrubbed.includes('alice'));
});

test('issue deduplication groups cross-OS failures, skips repeat runs, and comments only for new platforms', async () => {
  const linuxFailure = {
    itemId: 'mcp-broken',
    itemName: 'Broken MCP',
    category: 'mcps',
    platform: 'ubuntu-latest',
    os: 'linux-x64',
    installMethod: 'npm install -g @broken/mcp',
    failureClass: 'upstream_package_missing',
    issueType: 'bug',
    summary: '404 Not Found',
    detail: `npm ERR! 404 Not Found for ${SYNTHETIC_GH_TOKEN_2} in /Users/alice/work`,
    reproCommand: 'node scripts/discover-live-install-qa.mjs --category mcps --only mcp-broken',
  };
  const macFailure = {
    ...linuxFailure,
    platform: 'macos-latest',
    os: 'darwin-arm64',
    detail: `npm ERR! 404 Not Found for ${SYNTHETIC_GH_TOKEN_2} in /Users/alice/other`,
  };
  const winFailure = {
    ...linuxFailure,
    platform: 'windows-latest',
    os: 'win32-x64',
  };

  // Grouping collapses Linux + macOS into 1 family with 2 occurrences.
  const groups = groupFailuresByFamily([linuxFailure, macFailure, linuxFailure]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].occurrences.length, 2);

  // Payload includes both OSes, both fingerprints, repro command, and redacts secrets/usernames.
  const payload = buildDiscoverIssuePayload(groups[0].occurrences, {
    secrets: [SYNTHETIC_GH_TOKEN_2],
    identity: { home: '/Users/alice', user: 'alice', host: 'alice-host' },
  });
  assert.match(payload.title, /^fix\(discover\): mcp-broken/);
  assert.ok(payload.body.includes(`<!-- ${MARK_DISCOVER_FAMILY}: ${groups[0].family} -->`));
  assert.ok(payload.body.includes(`<!-- ${MARK_DISCOVER_PRINT}: ${groups[0].occurrences[0].fingerprint} -->`));
  assert.ok(payload.body.includes(`<!-- ${MARK_DISCOVER_PRINT}: ${groups[0].occurrences[1].fingerprint} -->`));
  assert.ok(payload.body.includes('ubuntu-latest'));
  assert.ok(payload.body.includes('macos-latest'));
  assert.ok(!payload.body.includes(SYNTHETIC_GH_TOKEN_2));
  assert.ok(!payload.body.includes('alice'));

  // Run 1: no open issues -> creates 1 issue.
  const ghCalls = [];
  let createdBody = '';
  const mockGhRun1 = async (args, opts) => {
    ghCalls.push(args[1]);
    if (args[1] === 'list') return { code: 0, stdout: '[]', stderr: '' };
    if (args[1] === 'create') {
      createdBody = opts?.input || '';
      return { code: 0, stdout: 'https://github.com/littledog-inds/harness-mgr/issues/9999\n', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  const r1 = await fileDiscoverIssues([linuxFailure, macFailure], {
    repo: 'littledog-inds/harness-mgr',
    gh: mockGhRun1,
    secrets: [SYNTHETIC_GH_TOKEN_2],
  });
  assert.equal(r1.created.length, 1);
  assert.equal(r1.commented.length, 0);
  assert.equal(r1.created[0].url, 'https://github.com/littledog-inds/harness-mgr/issues/9999');

  // Run 2 (repeat with same OSes): open issue already carries family + both fingerprints -> 0 creates, 0 comments!
  const mockGhRun2 = async (args) => {
    if (args[1] === 'list') return { code: 0, stdout: '[{"number":9999}]', stderr: '' };
    if (args[1] === 'view') {
      return { code: 0, stdout: JSON.stringify({ body: createdBody, comments: [] }), stderr: '' };
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const r2 = await fileDiscoverIssues([linuxFailure, macFailure], {
    repo: 'littledog-inds/harness-mgr',
    gh: mockGhRun2,
  });
  assert.equal(r2.created.length, 0);
  assert.equal(r2.commented.length, 0);
  assert.equal(r2.skipped.length, 2);
  assert.ok(r2.skipped.every((s) => s.reason === 'already-reported' && s.number === 9999));

  // Run 3 (Windows hits same family): posts 1 comment on #9999 without creating a duplicate issue.
  let commentBody = '';
  const mockGhRun3 = async (args, opts) => {
    if (args[1] === 'list') return { code: 0, stdout: '[{"number":9999}]', stderr: '' };
    if (args[1] === 'view') {
      return { code: 0, stdout: JSON.stringify({ body: createdBody, comments: [] }), stderr: '' };
    }
    if (args[1] === 'comment') {
      commentBody = opts?.input || '';
      return { code: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const r3 = await fileDiscoverIssues([linuxFailure, winFailure], {
    repo: 'littledog-inds/harness-mgr',
    gh: mockGhRun3,
  });
  assert.equal(r3.created.length, 0);
  assert.equal(r3.commented.length, 1);
  assert.equal(r3.commented[0].number, 9999);
  assert.deepEqual(r3.commented[0].platforms, ['windows-latest']);
  assert.ok(commentBody.includes('windows-latest'));

  // Cap check: planDiscoverIssueFiling enforces maxIssues.
  const many = ['a', 'b', 'c'].map((id) => ({
    ...linuxFailure,
    itemId: `mcp-${id}`,
    installMethod: `npm install -g ${id}`,
  }));
  const capped = planDiscoverIssueFiling(many, new Map(), { maxIssues: 1 });
  assert.equal(capped.create.length, 1);
  assert.equal(capped.skip.filter((s) => s.reason === 'issue-cap').length, 2);
});

test('summarizeRunResults, renderMarkdownReport, and loadReportsFromDir aggregate reports and skip symlinks', () => {
  const dir = makeTempDir();
  try {
    const report = summarizeRunResults(
      [
        {
          id: 'util-skills-cli',
          name: 'skills CLI',
          category: 'utilities',
          executionMode: 'live-install',
          nonHeadlessReason: null,
          installMethod: 'npm install -g skills',
          status: 'passed',
          durationMs: 4200,
          detectedVersion: '1.0.0',
          note: 'installed v1.0.0',
          failure: null,
        },
        {
          id: 'app-claude-desktop',
          name: 'Claude Desktop',
          category: 'apps',
          executionMode: 'non-headless-validation',
          nonHeadlessReason: 'gui-app-installer',
          installMethod: 'brew install --cask claude',
          status: 'validated-non-headless',
          durationMs: 1200,
          detectedVersion: null,
          note: 'gui-app-installer: brew lookup succeeded',
          failure: null,
        },
        {
          id: 'mcp-broken',
          name: 'Broken MCP',
          category: 'mcps',
          executionMode: 'live-install',
          nonHeadlessReason: null,
          installMethod: 'npm install -g @broken/mcp',
          status: 'failed',
          durationMs: 2100,
          detectedVersion: null,
          note: 'E404 Not Found',
          failure: {
            failureClass: 'upstream_package_missing',
            issueType: 'bug',
            labels: ['type: bug', 'area: ecosystem', 'triage: needed'],
            family: 'aaaaaaaaaaaaaaaa',
            fingerprint: 'bbbbbbbbbbbbbbbb',
            summary: 'E404 Not Found',
            detail: 'npm ERR! 404 Not Found',
            reproCommand: 'node scripts/discover-live-install-qa.mjs --category mcps --only mcp-broken',
          },
        },
      ],
      { platform: 'linux', arch: 'x64', platformLabel: 'ubuntu-latest', category: 'all', shard: '1/2', durationMs: 7500 }
    );
    assert.equal(report.ok, false);
    assert.equal(report.counts.passed, 1);
    assert.equal(report.counts.validatedNonHeadless, 1);
    assert.equal(report.counts.failed, 1);
    assert.equal(report.failures.length, 1);

    const md = renderMarkdownReport(report);
    assert.match(md, /Discovery Live Install QA/);
    assert.match(md, /util-skills-cli/);
    assert.match(md, /gui-app-installer/);
    assert.match(md, /mcp-broken/);

    const sub = path.join(dir, 'shard-1');
    fs.mkdirSync(sub, { recursive: true });
    const reportPath = path.join(sub, 'report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report));
    fs.writeFileSync(path.join(sub, 'bad.json'), '{not-json');
    if (process.platform !== 'win32') {
      fs.symlinkSync(reportPath, path.join(sub, 'link-report.json'));
    }

    const loaded = loadReportsFromDir(dir);
    assert.equal(loaded.reports.length, 1);
    assert.equal(loaded.failures.length, 1);
    assert.ok(loaded.skippedFiles.some((s) => s.reason === 'invalid_json'));
    if (process.platform !== 'win32') {
      assert.ok(loaded.skippedFiles.some((s) => s.reason === 'symlink_skipped'));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI main handles --help, invalid args, offline dry-run against real hm, and mocked full run + issue filing', async () => {
  assert.equal(parseDiscoverLiveArgs(['--help']).help, true);
  assert.throws(() => parseDiscoverLiveArgs(['--timeout-ms', '50']), /--timeout-ms/);
  assert.throws(() => parseDiscoverLiveArgs(['--max-issues', '99']), /--max-issues/);
  assert.throws(() => parseDiscoverLiveArgs(['--only', ' , ']), /--only must include at least one/);
  assert.throws(() => parseDiscoverLiveArgs(['--only', '']), /--only must include at least one/);

  let out = '';
  let err = '';
  assert.equal(
    await main(['--help'], { stdout: (s) => (out += s), stderr: (s) => (err += s) }),
    EXIT_OK
  );
  assert.match(out, /--category/);

  err = '';
  assert.equal(
    await main(['--category', 'nope'], { stdout: () => {}, stderr: (s) => (err += s) }),
    EXIT_USAGE
  );
  assert.match(err, /Invalid --category/);

  err = '';
  assert.equal(
    await main(['--only', 'totally-unknown-item'], { stdout: () => {}, stderr: (s) => (err += s) }),
    EXIT_USAGE
  );
  assert.match(err, /unknown catalog ID/);

  // POSIX live run refuses execution when process-tree snapshotting (`ps`) is unavailable.
  err = '';
  const deniedSnapCode = await main(['--only', 'mcp-context7'], {
    platform: 'linux',
    stdout: () => {},
    stderr: (s) => (err += s),
    probeProcessSnapshot: () => ({ ok: false, reason: 'ps denied in sandbox' }),
  });
  assert.equal(deniedSnapCode, EXIT_FAIL);
  assert.match(err, /refusing live install run/);

  // Real offline --dry-run invoking bin/hm.js inside an isolated sandbox and writing atomic reports.
  const tmpDir = makeTempDir();
  try {
    const outDir = path.join(tmpDir, 'out');
    const summaryFile = path.join(tmpDir, 'summary.md');
    const dryCode = await main(
      ['--category', 'utilities', '--only', 'util-skills-cli', '--dry-run', '--root', tmpDir, '--out', outDir, '--summary', summaryFile],
      { stdout: () => {}, stderr: () => {} }
    );
    assert.equal(dryCode, EXIT_OK);
    const dryReport = JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8'));
    assert.equal(dryReport.ok, true);
    assert.equal(dryReport.counts.dryRunPlanned, 1);
    assert.equal(dryReport.results[0].id, 'util-skills-cli');
    assert.ok(fs.existsSync(path.join(outDir, 'summary.md')));
    assert.ok(fs.existsSync(summaryFile));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(outDir, 'report.json')).mode & 0o777, 0o600);
    }

    // Mocked live run: 1 passing non-headless GUI app + 1 failing MCP -> report -> --file-issues-from.
    const shardOut = path.join(tmpDir, 'shard-out');
    const mockRunCmd = async (_cmd, args) => {
      const target = args[2];
      if (args.includes('--dry-run')) {
        const dryJson = {
          ok: true,
          dryRun: true,
          id: target,
          command: target === 'app-claude-desktop' ? 'Download from https://claude.ai/download' : 'npm install -g @upstash/context7-mcp',
        };
        return { code: 0, stdout: JSON.stringify(dryJson), stderr: '', timedOut: false, json: dryJson };
      }
      if (args[1] === 'install' && target === 'mcp-context7') {
        return { code: 1, stdout: '', stderr: 'npm ERR! code E404\nnpm ERR! 404 Not Found', timedOut: false, json: null };
      }
      return { code: 0, stdout: '{}', stderr: '', timedOut: false, json: {} };
    };
    const mockCode = await main(
      ['--only', 'app-claude-desktop,mcp-context7', '--platform-label', 'macos-latest', '--root', tmpDir, '--out', shardOut],
      {
        platform: 'darwin',
        arch: 'arm64',
        stdout: () => {},
        stderr: () => {},
        runCmd: mockRunCmd,
        findExec: () => null,
        fetchImpl: async () => /** @type {any} */ ({ ok: true, status: 200 }),
      }
    );
    assert.equal(mockCode, EXIT_FAIL);
    const shardReport = JSON.parse(fs.readFileSync(path.join(shardOut, 'report.json'), 'utf8'));
    assert.equal(shardReport.counts.validatedNonHeadless, 1);
    assert.equal(shardReport.counts.failed, 1);
    assert.equal(shardReport.failures[0].failureClass, 'upstream_package_missing');

    // Feed shard report into --file-issues-from with mocked gh.
    const issuesOut = path.join(tmpDir, 'issues-out');
    const createdTitles = [];
    const fileCode = await main(
      ['--file-issues-from', shardOut, '--repo', 'littledog-inds/harness-mgr', '--out', issuesOut],
      {
        stdout: () => {},
        stderr: () => {},
        gh: async (args) => {
          if (args[1] === 'list') return { code: 0, stdout: '[]', stderr: '' };
          if (args[1] === 'create') {
            createdTitles.push(args[args.indexOf('--title') + 1]);
            return { code: 0, stdout: 'https://github.com/littledog-inds/harness-mgr/issues/7777\n', stderr: '' };
          }
          return { code: 1, stdout: '', stderr: 'unexpected' };
        },
      }
    );
    assert.equal(fileCode, EXIT_OK);
    assert.equal(createdTitles.length, 1);
    assert.match(createdTitles[0], /mcp-context7/);
    const filedLedger = JSON.parse(fs.readFileSync(path.join(issuesOut, 'filed-issues.json'), 'utf8'));
    assert.equal(filedLedger.created.length, 1);
    assert.equal(filedLedger.failed.length, 0);

    // GitHub issue write failure saves ledger and returns EXIT_FAIL.
    const failedIssuesOut = path.join(tmpDir, 'issues-fail-out');
    const failCode = await main(
      ['--file-issues-from', shardOut, '--repo', 'littledog-inds/harness-mgr', '--out', failedIssuesOut],
      {
        stdout: () => {},
        stderr: () => {},
        gh: async (args) => {
          if (args[1] === 'list') return { code: 0, stdout: '[]', stderr: '' };
          return { code: 1, stdout: '', stderr: 'HTTP 403 Forbidden' };
        },
      }
    );
    assert.equal(failCode, EXIT_FAIL);
    const failedLedger = JSON.parse(fs.readFileSync(path.join(failedIssuesOut, 'filed-issues.json'), 'utf8'));
    assert.equal(failedLedger.failed.length, 1);
    assert.equal(failedLedger.skipped.length, 0);

    // removeSandbox cleanly deletes read-only POSIX cache directories (like Go module caches).
    if (process.platform !== 'win32') {
      const roRoot = makeTempDir('hm-disc-qa-ro-');
      const roSub = path.join(roRoot, 'go-mod-cache', 'pkg');
      fs.mkdirSync(roSub, { recursive: true });
      fs.writeFileSync(path.join(roSub, 'mod.go'), 'package mod\n');
      fs.chmodSync(path.join(roSub, 'mod.go'), 0o444);
      fs.chmodSync(roSub, 0o555);
      const removed = await removeSandbox(roRoot, { onError: () => {} });
      assert.equal(removed, true);
      assert.equal(fs.existsSync(roRoot), false);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runSubprocess terminates detached POSIX descendants and replacement workers in tracked process groups before resolving', { skip: process.platform === 'win32' }, async (t) => {
  if (!probePosixProcessSnapshot().ok) {
    t.skip('POSIX ps process snapshot unavailable in this environment');
    return;
  }
  const tmpDir = makeTempDir('hm-disc-qa-proc-');
  const pidFile = path.join(tmpDir, 'detached.pid');
  const replacementPidFile = path.join(tmpDir, 'replacement.pid');
  // Both Node processes need to start and install their signal handlers before SIGTERM.
  const timeoutMs = 3000;
  try {
    // On a failed snapshot or PID write, detached fixtures stop when the test removes
    // its directory. Bound their lifetime even if the test process itself crashes.
    fs.writeFileSync(path.join(tmpDir, 'lifetime.cjs'), `
      const fs = require('node:fs');
      setInterval(() => { if (!fs.existsSync(__dirname)) process.exit(0); }, 100);
      setTimeout(() => process.exit(1), 30_000);
    `);
    // Case 1: Parent spawns a detached child ignoring SIGTERM; parent exits on SIGTERM while
    // detached child stays alive past grace period.
    const script = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const worker = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); require("./lifetime.cjs");'], {
        detached: true,
        stdio: 'ignore',
      });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(worker.pid));
      worker.unref();
      process.on('SIGTERM', () => process.exit(0));
      setInterval(() => {}, 1000);
    `;
    const res = await runSubprocess(process.execPath, ['-e', script], {
      env: withoutV8Coverage(),
      cwd: tmpDir,
      timeoutMs,
      termGraceMs: 250,
    });
    assert.equal(res.timedOut, true);
    const workerPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(workerPid) && workerPid > 0);
    let alive = true;
    try {
      process.kill(workerPid, 0);
    } catch (err) {
      if (/** @type {{ code?: string }} */ (err)?.code === 'ESRCH') alive = false;
    }
    assert.equal(alive, false, `detached worker PID ${workerPid} must be terminated before runSubprocess resolves`);

    // Case 2: Detached leader spawns a replacement worker in its own process group upon SIGTERM
    // and exits immediately; checking `-pgid` liveness must still SIGKILL the replacement worker.
    const pgidScript = `
      const { spawn } = require('node:child_process');
      const leaderCode = \`
        const { spawn } = require('node:child_process');
        const fs = require('node:fs');
        process.on('SIGTERM', () => {
          // Model work that needs part of the grace period after SIGTERM.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
          const rep = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); require("./lifetime.cjs");'], {
            detached: false,
            stdio: 'ignore',
          });
          fs.writeFileSync(${JSON.stringify(replacementPidFile)}, String(rep.pid));
          rep.unref();
          process.exit(0);
        });
        require("./lifetime.cjs");
      \`;
      const leader = spawn(process.execPath, ['-e', leaderCode], { detached: true, stdio: 'ignore' });
      leader.unref();
      process.on('SIGTERM', () => process.exit(0));
      setInterval(() => {}, 1000);
    `;
    // A slow snapshot must not consume the grace period before SIGTERM is sent.
    writeFakeBin(tmpDir, 'ps', {
      script: `#!/bin/sh
node -e 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 550)' || exit 1
command -p ps "$@"
`,
    });
    const originalPath = process.env.PATH;
    let res2;
    try {
      process.env.PATH = [tmpDir, path.dirname(process.execPath), originalPath].join(path.delimiter);
      res2 = await runSubprocess(process.execPath, ['-e', pgidScript], {
        env: withoutV8Coverage(),
        cwd: tmpDir,
        timeoutMs,
        termGraceMs: 500,
      });
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
    assert.equal(res2.timedOut, true);
    const repPid = Number(fs.readFileSync(replacementPidFile, 'utf8').trim());
    assert.ok(Number.isInteger(repPid) && repPid > 0);
    let repAlive = true;
    try {
      process.kill(repPid, 0);
    } catch (err) {
      if (/** @type {{ code?: string }} */ (err)?.code === 'ESRCH') repAlive = false;
    }
    assert.equal(repAlive, false, `replacement worker PID ${repPid} in tracked process group must be killed`);

    // Case 3: Interrupt (`terminateAllLiveChildren`) during timeout grace window kills tracked detached workers.
    const intPidFile = path.join(tmpDir, 'interrupt.pid');
    const exitFile = path.join(tmpDir, 'parent-exit');
    const intScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const worker = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); require("./lifetime.cjs");'], {
        detached: true,
        stdio: 'ignore',
      });
      fs.writeFileSync(${JSON.stringify(intPidFile)}, String(worker.pid));
      worker.unref();
      process.on('SIGTERM', () => {
        fs.writeFileSync(${JSON.stringify(exitFile)}, String(process.pid));
        process.exit(0);
      });
      setInterval(() => {}, 1000);
    `;
    const pending = runSubprocess(process.execPath, ['-e', intScript], {
      env: withoutV8Coverage(),
      cwd: tmpDir,
      timeoutMs,
      termGraceMs: 5000,
    });
    // Wait until timeout has fired and parent exited, then trigger interrupt cleanup mid-grace.
    try {
      await t.waitFor(() => {
        const pid = Number(fs.readFileSync(exitFile, 'utf8'));
        assert.ok(Number.isInteger(pid) && pid > 0);
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      }, { timeout: timeoutMs + 3000 });
    } finally {
      terminateAllLiveChildren();
    }
    assert.equal((await pending).timedOut, true);
    const intPid = Number(fs.readFileSync(intPidFile, 'utf8').trim());
    let intAlive = true;
    try {
      process.kill(intPid, 0);
    } catch (err) {
      if (/** @type {{ code?: string }} */ (err)?.code === 'ESRCH') intAlive = false;
    }
    assert.equal(intAlive, false, `interrupt cleanup must kill tracked detached worker PID ${intPid}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#1385 BasedPyright uses the sandbox uv bridge and requires both discovery and a server shim', () => {
  for (const [platform, isWsl] of [['darwin', false], ['linux', false], ['linux', true], ['win32', false]]) {
    const item = loadDiscoverCatalogForPlatform({ platform, isWsl }).find((it) => it.id === 'lsp-basedpyright');
    const mode = classifyExecutionMode(item, platform, { isWsl });
    assert.equal(mode.mode, 'live-install');
    assert.equal(mode.installMethod, 'uv tool install basedpyright');
    assert.deepEqual(neededToolchainsForItem(item, mode), ['uv']);
    const win = platform === 'win32';
    const layout = buildSandboxLayout(win ? 'C:\\qa' : '/qa', { platform });
    const env = buildSandboxEnv(layout, { platform, hostEnv: {} });
    const dirs = env.PATH.split(win ? ';' : ':');
    assert.ok(dirs.includes(layout.toolchainsBin));
    assert.ok(dirs.includes(layout.uvToolBinDir));
    const server = path.join(layout.uvToolBinDir, win ? 'basedpyright-langserver.exe' : 'basedpyright-langserver');
    const check = (installed, present) => verifyPostInstallResult({
      item, platform, sandboxLayout: layout,
      installRes: { code: 0, timedOut: false, json: { ok: true } },
      discoverJson: [{ id: item.id, alreadyInstalled: installed }],
      fsOps: { statSync: (file) => ({ isFile: () => present && file === server }) },
    });
    assert.equal(check(true, true).ok, true);
    assert.equal(check(false, true).ok, false);
    assert.equal(check(true, false).ok, false);
  }
});

test('#1385 live LSP shard prepares a pinned uv before hm can build it from source', {
  skip: process.platform === 'win32' && 'requires POSIX bash to simulate runner environments',
}, (t) => {
  const wf = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'discover-live-install.yml'), 'utf8');
  const shard = wf.split('Run Discovery live install QA shard')[1].split('run: |')[1].split('\n      - name:')[0];
  // Exercise the actual Bash branch offline. No host uv, Python or Node on PATH.
  const venv = makeTempDir('qa tools ');
  t.after(() => removeSandbox(venv));
  for (const dir of ['bin', 'Scripts']) {
    writeFakeBin(path.join(venv, dir), 'python', { script: '#!/bin/sh\necho "python $*"\nexit "$PIP_EXIT"\n' });
  }
  const stubs = `
    PATH=/empty
    mktemp() { echo "$VENV"; }
    python3() { echo "venv $*"; }
    python() { echo "python $*"; }
    node() {
      if [[ "$1" == --input-type=module ]]; then
        "$NODE" "$@"
      else
        echo "node $PATH $*"
      fi
    }
  `;
  const run = (os, dryRun = 'false', hasUv = false, category = 'lsps', only = 'lsp-basedpyright', pipExit = '0') => execFileSync('/bin/bash', [
    '-c', stubs + (hasUv ? 'uv() { :; }\n' : '') + shard,
  ], {
    shell: false, encoding: 'utf8', cwd: REPO_ROOT,
    env: { NODE: process.execPath, RUNNER_OS: os, RUNNER_TEMP: '/tmp', GITHUB_STEP_SUMMARY: 'summary', PLATFORM_LABEL: os,
      BUCKET_CATEGORY: category, BUCKET_SHARD: '1/1', BUCKET_SLUG: category, INPUT_DRY_RUN: dryRun,
      INPUT_ONLY: only, VENV: venv, PIP_EXIT: pipExit },
  }).trim().split('\n');
  assert.match(run('Linux', 'false', false, 'lsps', 'lsp-typescript').join('\n'), /^node \/empty .* --only lsp-typescript$/);
  assert.equal(run('Linux', 'false', false, 'lsps', 'lsp-typescript, LSP-RUFF').length, 3);
  assert.equal(run('Linux', 'false', false, 'lsps', '').length, 3);
  const failed = run('Linux', 'false', false, 'harnesses', 'aider', '1');
  assert.match(failed[2], /^::warning::/);
  assert.match(failed[3], /^node \/empty .* --only aider$/);
  for (const os of ['Linux', 'macOS', 'Windows']) {
    const lines = run(os);
    assert.equal(lines.length, 3);
    assert.equal(lines[0], `${os === 'Windows' ? 'python' : 'venv'} -m venv ${venv}`);
    assert.equal(lines[1], 'python -m pip install --require-hashes --only-binary=:all: -r .github/tools/requirements-uv.txt');
    assert.ok(lines[2].startsWith(`node ${venv}/${os === 'Windows' ? 'Scripts' : 'bin'}:/empty scripts/discover-live-install-qa.mjs `));
    assert.ok(lines[2].endsWith('--only lsp-basedpyright'));
    const aider = run(os, 'false', false, 'harnesses', 'aider');
    assert.deepEqual(aider.slice(0, 2), lines.slice(0, 2));
    assert.ok(aider[2].endsWith('--only aider'));
    assert.match(run(os, 'true').join('\n'), /^node \/empty .* --dry-run$/);
    assert.match(run(os, 'false', true).join('\n'), /^node \/empty /);
    assert.match(run(os, 'false', false, 'apps', '').join('\n'), /^node \/empty /);
  }
});

test('discover-live-install.yml workflow defines cross-OS sharded matrix, workflow_dispatch filters, and issue filing', () => {
  const wf = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'discover-live-install.yml'), 'utf8');
  assert.match(wf, /schedule:/);
  assert.match(wf, /workflow_dispatch:/);
  assert.match(wf, /ubuntu-latest/);
  assert.match(wf, /macos-latest/);
  assert.match(wf, /windows-latest/);
  assert.match(wf, /category:/);
  assert.match(wf, /only:/);
  assert.match(wf, /--shard/);
  assert.match(wf, /report\.json/);
  assert.match(wf, /summary\.md/);
  assert.match(wf, /--file-issues-from/);
  const steps = wf.split('      - name: ');
  const setup = steps.findIndex((step) => step.includes('uses: actions/setup-go@'));
  const run = steps.findIndex((step) => step.includes('node scripts/discover-live-install-qa.mjs'));
  assert.ok(setup > 0 && setup < run, 'Provision Go before the live gopls install (#1387)');
  assert.match(steps[setup], /uses: actions\/setup-go@[0-9a-f]{40} # v7\./);
  assert.match(steps[setup], /matrix\.bucket\.category == 'lsps'/);
  assert.match(steps[setup], /inputs\.category == '' \|\| inputs\.category == 'all' \|\| inputs\.category == matrix\.bucket\.category/);
  assert.match(steps[setup], /inputs\.dry_run != true/);
  assert.match(steps[setup], /go-version: 'stable'/);
  assert.match(steps[setup], /cache: false/);
});

test('#1383 live install workflow provides hash-checked uv wheels only when needed', () => {
  const wf = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'discover-live-install.yml'), 'utf8');
  const setup = wf.slice(wf.indexOf('args+=(--dry-run)'), wf.indexOf('node scripts/discover-live-install-qa.mjs'));
  assert.match(setup, /elif .*harnesses.*! command -v uv/);
  assert.match(setup, /python_cmd=python\s+bin_dir=Scripts/);
  assert.match(setup, /python_cmd=python3\s+bin_dir=bin/);
  // With set -e, each operation must be guarded so unrelated installs still run on setup failure.
  assert.ok(setup.includes('if uv_dir="$(mktemp -d)" &&'));
  assert.ok(setup.includes('"$python_cmd" -m venv "$uv_dir" &&'));
  assert.deepEqual(setup.split('\n').filter(line => line.includes('pip install')).map(line => line.trim()), [
    '"$uv_dir/$bin_dir/python" -m pip install --require-hashes --only-binary=:all: -r .github/tools/requirements-uv.txt',
  ]);
  assert.match(setup, /requirements-uv\.txt\s+then\s+export PATH="\$uv_dir\/\$bin_dir:\$PATH"\s+else\s+echo "::warning::[^"]+"\s+fi\s+fi\s*$/);
});
