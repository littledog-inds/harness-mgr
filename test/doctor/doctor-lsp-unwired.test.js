// #911: stop lsp-unwired false positives on official/third-party Claude plugins,
// OpenCode built-in/disabled/custom configs, Windows .cmd/.bat/.ps1 shims, and
// populate concrete targetPath + redacted before/after diff / previewLines.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import {
  describeOpenCodeLspState,
  findClaudeLspPluginForCommand,
  getCatalogLspWiring,
  mergeOpenCodeLspBlocks,
  openCodeConfigPaths,
  readClaudeInstalledLspServers,
} from '../../src/ecosystem/lsp-wiring.js';
import { scanLsps } from '../../src/ecosystem/lsps.js';
import { planLspInstall, resolveLspBinary } from '../../src/lsp-install.js';
import { collectLspUnwiredItems, isWindowsScriptShimPath } from '../../src/doctor/lsp-unwired.js';
import {
  getItemFixTier,
  isItemAutoFixable,
  planDoctorFixes,
  planDoctorFix,
} from '../../src/doctor-fixers.js';
import { stripAnsi } from '../../src/ansi.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { createActionMenuController } from '../../src/tui/action-menu.js';
import { createDoctorFixActions } from '../../src/tui/actions/doctor-fixes.js';

const IS_WIN = process.platform === 'win32';
const BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const RAW_REGISTRY = JSON.parse(fs.readFileSync(new URL('../../catalog/registry.json', import.meta.url), 'utf8'));

function tmpDir(t, prefix = 'hm-911-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTemp(dir));
  return dir;
}

function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function fakeBin(dir, name) {
  const full = path.join(dir, IS_WIN ? `${name}.exe` : name);
  put(full, IS_WIN ? 'MZ' : `#!/bin/sh\necho "${name} 1.0.0"\n`);
  if (!IS_WIN) fs.chmodSync(full, 0o755);
  return full;
}

function setupHome(t) {
  const home = tmpDir(t);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  return { home, bin, env: { PATH: bin, HOME: home, USERPROFILE: home } };
}

const ocPath = (home) => path.join(home, '.config', 'opencode', 'opencode.json');
const claudeSettingsPath = (home) => path.join(home, '.claude', 'settings.json');
const claudeInstalledPath = (home) => path.join(home, '.claude', 'plugins', 'installed_plugins.json');

// ── 1. Official & third-party Claude Code LSP plugins ─────────────────────────

test('#911 AC1: official Claude LSP plugin in installed_plugins.json suppresses lsp-unwired and avoids duplicate wiring', (t) => {
  const { home, bin, env } = setupHome(t);
  const tsBin = fakeBin(bin, 'typescript-language-server');
  const cacheDir = path.join(home, '.claude', 'plugins', 'cache', 'claude-plugins-official', 'typescript-lsp', '1.0.0');
  put(path.join(cacheDir, 'README.md'), '# typescript-lsp\n');
  put(
    claudeInstalledPath(home),
    JSON.stringify({
      version: 2,
      plugins: {
        'typescript-lsp@claude-plugins-official': [{ scope: 'user', installPath: cacheDir, version: '1.0.0' }],
      },
    })
  );
  // OpenCode explicitly disables LSP so we isolate Claude Code behavior.
  put(ocPath(home), JSON.stringify({ lsp: false }));

  const registry = { lsps: RAW_REGISTRY.lsps.filter((l) => l.id === 'lsp-typescript') };
  const lsps = scanLsps({ homeDir: home, pathEnv: bin, env, cwd: home, registry, useVersionCache: false });
  const ts = lsps.find((r) => r.id === 'lsp-typescript');
  assert.ok(ts, 'typescript-language-server scanned');
  assert.ok(ts.configuredIn.includes('Claude Code'), 'official plugin marks Claude Code as wired');

  const items = collectLspUnwiredItems(lsps, { homeDir: home, env, cwd: home });
  assert.equal(items.filter((i) => i.key === 'lsp-unwired:lsp-typescript').length, 0, 'no false lsp-unwired warning');

  // Even if called directly with synthetic LSP records (configuredIn: []), collectLspUnwiredItems checks installed_plugins.json.
  const synth = [{ id: 'lsp-typescript', name: 'TypeScript LSP', command: 'typescript-language-server', path: tsBin, configuredIn: [] }];
  assert.equal(collectLspUnwiredItems(synth, { homeDir: home, env, cwd: home }).length, 0);

  // planLspInstall must report `present` rather than registering a second competing server in hm-lsp.
  const installPlan = planLspInstall({ id: 'lsp-typescript', name: 'TypeScript LSP' }, { harnessIds: ['claude'], homeDir: home, env, binDirs: [bin] });
  assert.equal(installPlan.ok, true);
  assert.equal(installPlan.targets[0].status, 'present');
  assert.match(installPlan.targets[0].reason, /typescript-lsp@claude-plugins-official/);
});

test('#911 AC1: third-party Claude LSP plugins (.lsp.json, plugin.json, marketplace.json) and disabled state are respected', (t) => {
  const { home, bin, env } = setupHome(t);
  const raBin = fakeBin(bin, 'rust-analyzer');
  const goBin = fakeBin(bin, 'gopls');
  const thirdPartyDir = path.join(home, '.claude', 'plugins', 'cache', 'community', 'rust-helper', '0.1.0');
  put(
    path.join(thirdPartyDir, '.lsp.json'),
    JSON.stringify({ rust: { command: 'rust-analyzer', extensionToLanguage: { '.rs': 'rust' } } })
  );
  const viaManifestDir = path.join(home, '.claude', 'plugins', 'cache', 'community', 'go-helper', '0.2.0');
  put(
    path.join(viaManifestDir, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'go-helper', lspServers: './servers.json' })
  );
  put(path.join(viaManifestDir, 'servers.json'), JSON.stringify({ gopls: { command: 'gopls' } }));
  // Path traversal in a malicious plugin.json must be ignored.
  const escapeDir = path.join(home, '.claude', 'plugins', 'cache', 'community', 'bad-plugin', '0.1.0');
  put(path.join(home, '.claude', 'escape.json'), JSON.stringify({ clangd: { command: 'clangd' } }));
  put(
    path.join(escapeDir, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'bad-plugin', lspServers: '../../../../escape.json' })
  );

  put(
    claudeInstalledPath(home),
    JSON.stringify({
      version: 2,
      plugins: {
        'rust-helper@community': [{ scope: 'user', installPath: thirdPartyDir }],
        'go-helper@community': [{ scope: 'user', installPath: viaManifestDir }],
        'bad-plugin@community': [{ scope: 'user', installPath: escapeDir }],
      },
    })
  );
  put(ocPath(home), JSON.stringify({ lsp: false }));

  const claudeInfo = readClaudeInstalledLspServers(home);
  assert.equal(findClaudeLspPluginForCommand(claudeInfo, 'rust-analyzer'), 'rust-helper@community');
  assert.equal(findClaudeLspPluginForCommand(claudeInfo, 'gopls'), 'go-helper@community');
  assert.equal(findClaudeLspPluginForCommand(claudeInfo, 'clangd'), null, 'path traversal blocked');

  const synth = [
    { id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', path: raBin, configuredIn: [] },
    { id: 'lsp-gopls', name: 'gopls', command: 'gopls', path: goBin, configuredIn: [] },
  ];
  assert.equal(collectLspUnwiredItems(synth, { homeDir: home, env, cwd: home }).length, 0);

  // Explicitly disabling the plugin in settings.json re-enables lsp-unwired for Claude Code.
  put(claudeSettingsPath(home), JSON.stringify({ enabledPlugins: { 'rust-helper@community': false } }));
  const afterDisable = collectLspUnwiredItems(synth, { homeDir: home, env, cwd: home });
  assert.equal(afterDisable.length, 1);
  assert.equal(afterDisable[0].key, 'lsp-unwired:lsp-rust-analyzer');
  assert.deepEqual(afterDisable[0].missingHarnesses, ['claude']);

  // settings.local.json overrides settings.json (re-enabling rust-helper@community).
  put(path.join(home, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'rust-helper@community': true } }));
  assert.equal(collectLspUnwiredItems(synth, { homeDir: home, env, cwd: home }).length, 0);
  fs.rmSync(path.join(home, '.claude', 'settings.local.json'));

  // Marketplace manifest lspServers (when plugin cache dir has no .lsp.json) is also discovered.
  put(
    path.join(home, '.claude', 'plugins', 'marketplaces', 'custom-mkt', '.claude-plugin', 'marketplace.json'),
    JSON.stringify({
      name: 'custom-mkt',
      plugins: [{ name: 'clangd-plug', source: './plugins/clangd-plug', lspServers: { clangd: { command: 'clangd' } } }],
    })
  );
  put(claudeSettingsPath(home), JSON.stringify({ enabledPlugins: { 'clangd-plug@custom-mkt': true } }));
  assert.equal(findClaudeLspPluginForCommand(readClaudeInstalledLspServers(home), 'clangd'), 'clangd-plug@custom-mkt');

  // Project-scoped plugin applies only inside its projectPath.
  const projA = tmpDir(t, 'hm-911-projA-');
  const projB = tmpDir(t, 'hm-911-projB-');
  put(claudeSettingsPath(home), JSON.stringify({}));
  put(
    claudeInstalledPath(home),
    JSON.stringify({
      version: 2,
      plugins: {
        'rust-helper@community': [{ scope: 'project', projectPath: projA, installPath: thirdPartyDir }],
      },
    })
  );
  assert.equal(findClaudeLspPluginForCommand(readClaudeInstalledLspServers(home, undefined, { cwd: projA }), 'rust-analyzer'), 'rust-helper@community');
  assert.equal(findClaudeLspPluginForCommand(readClaudeInstalledLspServers(home, undefined, { cwd: projB }), 'rust-analyzer'), null);
  assert.equal(findClaudeLspPluginForCommand(readClaudeInstalledLspServers(home), 'rust-analyzer'), null, 'project-scoped plugin ignored when cwd is omitted');
  // planLspInstall also honors cwd for project-scoped Claude plugins.
  assert.equal(planLspInstall({ id: 'lsp-rust-analyzer', name: 'rust-analyzer' }, { harnessIds: ['claude'], homeDir: home, env, binDirs: [bin], cwd: projA }).targets[0].status, 'present');
  assert.equal(planLspInstall({ id: 'lsp-rust-analyzer', name: 'rust-analyzer' }, { harnessIds: ['claude'], homeDir: home, env, binDirs: [bin], cwd: projB }).targets[0].status, 'add');
});

// ── 2. OpenCode built-in LSPs, "lsp": false, per-server disabled, custom blocks ─

test('#911 AC2: OpenCode "lsp": false, "lsp": true built-ins, per-server disabled, and custom blocks suppress lsp-unwired', (t) => {
  const { home, bin, env } = setupHome(t);
  const raBin = fakeBin(bin, 'rust-analyzer');
  const tsBin = fakeBin(bin, 'typescript-language-server');
  const ruffBin = fakeBin(bin, 'ruff');
  // Remove .claude so only OpenCode is detected.
  fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });

  const registry = {
    lsps: RAW_REGISTRY.lsps.filter((l) => ['lsp-rust-analyzer', 'lsp-typescript', 'lsp-ruff'].includes(l.id)),
  };
  const scan = (cwd = home) => scanLsps({ homeDir: home, pathEnv: bin, env, cwd, registry, useVersionCache: false });

  // 2a. "lsp": false disables all OpenCode LSPs -> zero lsp-unwired items.
  put(ocPath(home), JSON.stringify({ lsp: false }));
  const lspsOff = scan();
  assert.ok(lspsOff.every((r) => !r.configuredIn.includes('OpenCode')), 'disabled config does not claim configuredIn');
  assert.equal(collectLspUnwiredItems(lspsOff, { homeDir: home, env, cwd: home }).length, 0);

  // 2b. "lsp": true enables built-ins (rust, typescript) while non-built-in (ruff) remains unwired.
  put(ocPath(home), JSON.stringify({ lsp: true }));
  const lspsBuiltin = scan();
  assert.ok(lspsBuiltin.find((r) => r.id === 'lsp-rust-analyzer').configuredIn.includes('OpenCode'));
  assert.ok(lspsBuiltin.find((r) => r.id === 'lsp-typescript').configuredIn.includes('OpenCode'));
  assert.equal(lspsBuiltin.find((r) => r.id === 'lsp-ruff').configuredIn.includes('OpenCode'), false);
  const unwiredBuiltin = collectLspUnwiredItems(lspsBuiltin, { homeDir: home, env, cwd: home });
  assert.deepEqual(unwiredBuiltin.map((i) => i.key), ['lsp-unwired:lsp-ruff']);
  // planLspInstall respects "lsp": true for built-in (present) and converts to object for non-built-in (add).
  const raInstall = planLspInstall({ id: 'lsp-rust-analyzer', name: 'rust-analyzer' }, { harnessIds: ['opencode'], homeDir: home, env, binDirs: [bin] });
  assert.equal(raInstall.targets[0].status, 'present');
  const ruffInstall = planLspInstall({ id: 'lsp-ruff', name: 'Ruff' }, { harnessIds: ['opencode'], homeDir: home, env, binDirs: [bin] });
  assert.equal(ruffInstall.targets[0].status, 'add');

  // 2c. Per-server disabled + custom env/initialization/args + workspace-relative + non-built-in custom block.
  put(
    ocPath(home),
    JSON.stringify({
      lsp: {
        typescript: { disabled: true },
        rust: { command: ['rust-analyzer'], env: { RUST_LOG: 'debug' }, initialization: { check: { command: 'clippy' } } },
        'my-ruff': { command: ['ruff', 'server', '--preview'], env: { RUFF_TRACE: '1' } },
      },
    })
  );
  const lspsCustom = scan();
  assert.equal(lspsCustom.find((r) => r.id === 'lsp-typescript').configuredIn.includes('OpenCode'), false);
  assert.equal(lspsCustom.find((r) => r.id === 'lsp-typescript').openCodeDisabled, true);
  assert.ok(lspsCustom.find((r) => r.id === 'lsp-rust-analyzer').configuredIn.includes('OpenCode'));
  assert.ok(lspsCustom.find((r) => r.id === 'lsp-ruff').configuredIn.includes('OpenCode'));
  // Distinct custom OpenCode record is still preserved for hm ecosystem.
  assert.ok(lspsCustom.some((r) => r.id === 'lsp-cfg-opencode-rust'));
  assert.equal(collectLspUnwiredItems(lspsCustom, { homeDir: home, env, cwd: home }).length, 0);

  // 2c-ii. Built-in override without `command` + workspace-relative custom block + empty `"lsp": {}` object form.
  put(
    ocPath(home),
    JSON.stringify({
      lsp: {
        rust: { initialization: { cargo: { features: 'all' } } },
        'ws-ts': { command: ['./node_modules/.bin/typescript-language-server', '--stdio'] },
      },
    })
  );
  assert.equal(
    collectLspUnwiredItems(
      [
        { id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', path: raBin, configuredIn: [] },
        { id: 'lsp-typescript', name: 'TypeScript LSP', command: 'typescript-language-server', path: tsBin, configuredIn: [] },
      ],
      { homeDir: home, env, cwd: home }
    ).length,
    0
  );
  put(ocPath(home), JSON.stringify({ lsp: {} }));
  assert.equal(
    collectLspUnwiredItems(
      [{ id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', path: raBin, configuredIn: [] }],
      { homeDir: home, env, cwd: home }
    ).length,
    0,
    '"lsp": {} keeps OpenCode built-in LSPs enabled'
  );

  // 2d. Project-level opencode.json setting "lsp": false overrides global config.
  put(ocPath(home), JSON.stringify({}));
  const proj = tmpDir(t, 'hm-911-ocproj-');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  put(path.join(proj, 'opencode.json'), JSON.stringify({ lsp: false }));
  const synth = [
    { id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', path: raBin, configuredIn: [] },
    { id: 'lsp-typescript', name: 'TypeScript LSP', command: 'typescript-language-server', path: tsBin, configuredIn: [] },
    { id: 'lsp-ruff', name: 'Ruff', command: 'ruff', path: ruffBin, configuredIn: [] },
  ];
  assert.equal(collectLspUnwiredItems(synth, { homeDir: home, env, cwd: proj }).length, 0);
  const merged = mergeOpenCodeLspBlocks(openCodeConfigPaths({ homeDir: home, cwd: proj, env }));
  assert.equal(describeOpenCodeLspState(getCatalogLspWiring('lsp-rust-analyzer'), merged), 'disabled-all');
});

// ── 3. Windows .cmd / .bat / .ps1 LSP shims ───────────────────────────────────

test('#911 AC3: Windows .cmd/.bat/.ps1 LSP shims downgrade to info / manual-guided instead of promising confirm-with-diff', async (t) => {
  const { home, bin, env } = setupHome(t);
  const cmdShim = path.join(bin, 'typescript-language-server.cmd');
  const batShim = path.join(bin, 'yaml-language-server.bat');
  const ps1Shim = path.join(bin, 'bash-language-server.ps1');
  const nativeExe = path.join(bin, 'rust-analyzer.exe');
  put(cmdShim, '@echo off\r\nnode "%~dp0\\node_modules\\typescript-language-server\\lib\\cli.mjs" %*\r\n');
  put(batShim, '@echo off\r\n');
  put(ps1Shim, 'Write-Host "shim"\r\n');
  put(nativeExe, 'MZ');

  assert.equal(isWindowsScriptShimPath(cmdShim, 'win32'), true);
  assert.equal(isWindowsScriptShimPath(batShim, 'win32'), true);
  assert.equal(isWindowsScriptShimPath(ps1Shim, 'win32'), true);
  assert.equal(isWindowsScriptShimPath(nativeExe, 'win32'), false);
  assert.equal(isWindowsScriptShimPath(cmdShim, 'darwin'), false);

  // resolveLspBinary refuses .cmd shims on win32 even when tested on POSIX.
  const res = resolveLspBinary(getCatalogLspWiring('lsp-typescript'), { homeDir: home, env, platform: 'win32', binDirs: [bin] });
  assert.equal(res.ok, false);
  assert.equal(res.unsupported, true);
  assert.match(res.reason, /script shim/);

  const lsps = [
    { id: 'lsp-typescript', name: 'TypeScript LSP', command: 'typescript-language-server', language: 'TypeScript', path: cmdShim, configuredIn: [] },
    { id: 'lsp-yaml', name: 'YAML LSP', command: 'yaml-language-server', language: 'YAML', path: batShim, configuredIn: [] },
    { id: 'lsp-bash', name: 'Bash LSP', command: 'bash-language-server', language: 'Shell', path: ps1Shim, configuredIn: [] },
    { id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', language: 'Rust', path: nativeExe, configuredIn: [] },
  ];

  const items = collectLspUnwiredItems(lsps, { homeDir: home, env, cwd: home, platform: 'win32' });
  const tsItem = items.find((i) => i.key === 'lsp-unwired:lsp-typescript');
  const yamlItem = items.find((i) => i.key === 'lsp-unwired:lsp-yaml');
  const bashItem = items.find((i) => i.key === 'lsp-unwired:lsp-bash');
  const raItem = items.find((i) => i.key === 'lsp-unwired:lsp-rust-analyzer');

  for (const shimItem of [tsItem, yamlItem, bashItem]) {
    assert.ok(shimItem, 'shim item emitted');
    assert.equal(shimItem.severity, 'info', 'downgraded to info');
    assert.equal(shimItem.fixTier, 'manual-guided');
    assert.equal(getItemFixTier(shimItem), 'manual-guided');
    assert.equal(isItemAutoFixable(shimItem), false);
    assert.doesNotMatch(shimItem.detail, /The Doctor fix adds it/i, 'must not promise auto-fix');
    assert.ok(!shimItem.detail.includes(home), 'detail must not leak home path');
    assert.ok(Array.isArray(shimItem.remediationSteps) && shimItem.remediationSteps.length >= 2);
  }

  // Native .exe remains warn + confirm-with-diff.
  assert.equal(raItem.severity, 'warn');
  assert.equal(getItemFixTier(raItem), 'confirm-with-diff');
  assert.equal(isItemAutoFixable(raItem), true);

  // planDoctorFix and planAllDoctorFixes never put the .cmd shim in Tier 2.
  const shimPlan = await planDoctorFix(tsItem, { homeDir: home, env, platform: 'win32' });
  assert.equal(shimPlan.fixTier, 'manual-guided');
  assert.equal(shimPlan.status, 'skipped');
  assert.ok(Array.isArray(shimPlan.remediationSteps) && shimPlan.remediationSteps.length > 0);

  const bundle = await planDoctorFixes({ items: [tsItem, raItem] }, { homeDir: home, env, platform: 'win32' });
  assert.equal(bundle.tier2.some((p) => p.key === 'lsp-unwired:lsp-typescript'), false, '.cmd shim must not enter tier2');
  const skippedTs = bundle.skipped.find((p) => p.key === 'lsp-unwired:lsp-typescript');
  assert.ok(skippedTs);
  assert.equal(skippedTs.fixTier, 'manual-guided');
  assert.ok(Array.isArray(skippedTs.remediationSteps) && skippedTs.remediationSteps.length > 0);

  // TUI inspector & action menu do not advertise `[f] wire` for manual-only shim.
  const state = createInitialTuiState({ loading: false });
  state.doctorDiagnostics = { items: [tsItem] };
  state.tab = 3;
  state.tempRevealedTab = 'doctor';
  const inspectorText = stripAnsi(buildDoctorInspectorPanel(state, tsItem, 80, 26).join('\n'));
  assert.match(inspectorText, /manual LSP wiring/);
  assert.doesNotMatch(inspectorText, /\[f\]\s*wire/i);

  const controller = createActionMenuController({
    state,
    services: { loadConfig: () => state.config },
    core: { setNotice: () => {}, render: () => {}, getActiveSelectionIdx: () => 0 },
    actions: {
      confirmApplyDoctorItemFix: () => {},
      jumpToDiscoverForInstall: () => {},
      askAgentForDoctorItem: () => {},
      copyRedactedDoctorReport: () => {},
    },
  });
  controller.openActionMenu();
  assert.equal(state.actionMenu.actions.some((a) => /Wire LSP/i.test(a.label)), false, 'no Wire LSP action for manual shim');
});

// ── 4. Concrete targetPath + redacted diff / previewLines in CLI JSON & TUI ───

test('#911 AC4: lsp-unwired confirm-with-diff plans populate targetPath, redacted diff, and previewLines in dry-run JSON and TUI', async (t) => {
  const { home, bin, env } = setupHome(t);
  const raBin = fakeBin(bin, 'rust-analyzer');
  const secretToken = 'sk-ant-api03-TESTSECRETVALUE1234567890abcdef';
  put(ocPath(home), JSON.stringify({ theme: 'dark', apiKey: secretToken }, null, 2));
  put(claudeSettingsPath(home), JSON.stringify({ model: 'opus' }, null, 2));

  const lsps = [{ id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', language: 'Rust', path: raBin, configuredIn: [] }];
  const items = collectLspUnwiredItems(lsps, { homeDir: home, env, cwd: home });
  assert.equal(items.length, 1);
  const item = items[0];
  assert.equal(item.severity, 'warn');
  assert.deepEqual(item.missingHarnesses, ['opencode', 'claude']);

  // 4a. Direct planDoctorFix produces concrete targetPath, diffText, diffLines, previewLines (all redacted).
  const plan = await planDoctorFix(item, { homeDir: home, env });
  assert.equal(plan.status, 'planned', plan.reason);
  assert.equal(plan.fixTier, 'confirm-with-diff');
  assert.equal(plan.targetPath, ocPath(home), 'concrete targetPath populated');
  assert.ok(Array.isArray(plan.targetPaths) && plan.targetPaths.length >= 2);
  assert.ok(typeof plan.diffText === 'string' && plan.diffText.length > 0, 'non-empty diffText');
  assert.ok(Array.isArray(plan.diffLines) && plan.diffLines.length > 0, 'non-empty diffLines');
  assert.match(plan.diffText, /\+\s*"rust"/, 'diff shows added OpenCode rust server');
  assert.match(plan.diffText, /rust-analyzer/, 'diff shows rust-analyzer command');
  assert.ok(!plan.diffText.includes(home), 'diffText must never leak raw home directory');
  assert.ok(!plan.diffText.includes(secretToken), 'diffText must redact secrets in existing config');
  assert.ok(Array.isArray(plan.previewLines) && plan.previewLines.length >= 3);

  // 4b. Real CLI `hm doctor --fix lsp-unwired --dry-run --json` includes concrete targetPath, diff, and previewLines without mutating disk.
  const ocBefore = fs.readFileSync(ocPath(home), 'utf8');
  const cliEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}`,
    HM_CONFIG_DIR: path.join(home, 'hm-config'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    NO_COLOR: '1',
    HM_NO_WELCOME: '1',
    HM_DISABLE_HOST_DISCOVERY: '1',
    HM_OFFLINE: '1',
  };
  const dry = spawnSync(process.execPath, [BIN, 'doctor', '--fix', 'lsp-unwired', '--dry-run', '--json'], {
    cwd: home,
    env: cliEnv,
    encoding: 'utf8',
    shell: false,
    timeout: 60_000,
  });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(fs.readFileSync(ocPath(home), 'utf8'), ocBefore, 'dry-run must not mutate disk');
  const jsonOut = JSON.parse(dry.stdout);

  assert.equal(jsonOut.ok, true);
  assert.equal(jsonOut.dryRun, true);
  const planned = jsonOut.planned.find((p) => p.key === 'lsp-unwired:lsp-rust-analyzer');
  assert.ok(planned, 'lsp-unwired planned in dry-run JSON');
  assert.equal(planned.fixTier, 'confirm-with-diff');
  assert.equal(planned.targetPath, ocPath(home), 'dry-run JSON has concrete targetPath');
  assert.ok(typeof planned.diff === 'string' && planned.diff.includes('rust-analyzer'), 'dry-run JSON has non-empty diff');
  assert.ok(!planned.diff.includes(home), 'dry-run JSON diff never leaks home dir');
  assert.ok(!planned.diff.includes(secretToken), 'dry-run JSON diff never leaks secrets');
  assert.ok(Array.isArray(planned.previewLines) && planned.previewLines.length > 0, 'dry-run JSON has non-empty previewLines');

  // 4c. TUI confirm modal renders the unified diff lines from plan.diffText.
  const tuiState = createInitialTuiState({ loading: false });
  const fixActions = createDoctorFixActions({
    state: tuiState,
    core: { setNotice: () => {}, render: () => {}, isBusy: () => false },
    services: {
      planDoctorFix: async (it) => planDoctorFix(it, { homeDir: home, env }),
      applyDoctorFix: async () => ({ ok: true, status: 'applied' }),
      getItemFixTier,
    },
    modals: { closeModal: () => {} },
    refresh: { refreshAll: async () => {} },
  });
  await fixActions.confirmApplyDoctorItemFix(item);
  assert.ok(tuiState.confirm, 'TUI confirmation modal opened');
  const modalText = stripAnsi((tuiState.confirm.lines || []).join('\n'));
  assert.match(modalText, /rust-analyzer/, 'TUI confirm modal renders diff lines');
  assert.match(modalText, /\+\s*"rust"/, 'TUI confirm modal renders unified diff additions');
  assert.ok(!modalText.includes(home), 'TUI confirm modal never leaks home dir');
});
