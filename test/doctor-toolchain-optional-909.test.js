import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runDoctorDiagnostics } from '../src/doctor.js';
import {
  checkPathAndToolchains,
  collectRequiredToolchains,
  isOptionalUnrequiredToolchainItem,
  buildOptionalToolchainGuidance,
} from '../src/doctor/toolchains.js';
import {
  FIX_TIERS,
  getItemFixTier,
  isItemAutoFixable,
  planDoctorFix,
  planDoctorFixes,
  buildTier3RemediationSteps,
} from '../src/doctor-fixers.js';
import { buildDoctorInspectorPanel } from '../src/tui/doctor.js';
import { createActionMenuController } from '../src/tui/action-menu.js';
import { stripAnsi, setIconMode } from '../src/ansi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'hm.js');

function makeTempDir(prefix = 'hm-909-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTemp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup
  }
}

function createFakeBin(dir, name) {
  const isWin = process.platform === 'win32';
  const filePath = path.join(dir, isWin ? `${name}.cmd` : name);
  fs.writeFileSync(filePath, isWin ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', 'utf8');
  if (!isWin) fs.chmodSync(filePath, 0o755);
  return filePath;
}

test('#909: optional unrequired toolchains (go, cargo, uv, uvx, npx) are manual-guided and never auto-planned across win32/darwin/linux', async () => {
  const tmp = makeTempDir('hm-909-empty-');
  try {
    const diag = runDoctorDiagnostics({
      harnesses: [
        { id: 'claude', name: 'Claude Code', installed: true, packageManager: 'native', source: 'native installer' },
      ],
      ecosystem: { mcpServers: [], lsps: [], hooks: [] },
      homeDir: tmp,
      cwd: tmp,
      pathEnv: '',
      configFiles: [],
    });

    const optionalNames = ['go', 'cargo', 'uv', 'uvx', 'npx'];
    for (const name of optionalNames) {
      const tc = diag.toolchains.find((t) => t.name === name);
      assert.ok(tc, `expected ${name} in diagnostics.toolchains`);
      assert.equal(tc.available, false);
      assert.equal(tc.essential, false);
      assert.equal(tc.required, false);
      assert.deepEqual(tc.requiredBy, []);
    }

    // `uvx` is deduplicated into `toolchain:uv` when both uv and uvx are missing (#924)
    assert.equal(diag.items.find((it) => it.key === 'toolchain:uvx'), undefined);
    const optionalFindingNames = ['go', 'cargo', 'uv', 'npx'];
    for (const name of optionalFindingNames) {
      const item = diag.items.find((it) => it.key === `toolchain:${name}`);
      assert.ok(item, `expected toolchain:${name} diagnostic item`);
      if (name === 'uv') {
        assert.deepEqual(item.toolchain?.alsoMissing, ['uvx']);
      }
      assert.equal(item.severity, 'info');
      assert.equal(item.subtitle, 'optional');
      assert.equal(item.fixTier, FIX_TIERS.MANUAL_GUIDED);
      assert.equal(getItemFixTier(item), FIX_TIERS.MANUAL_GUIDED);
      assert.equal(getItemFixTier(item, { platform: 'darwin', hasBrew: true }), FIX_TIERS.MANUAL_GUIDED);
      assert.equal(isItemAutoFixable(item), false);
      assert.equal(isItemAutoFixable(item, { platform: 'darwin', hasBrew: true }), false);
      assert.equal(isOptionalUnrequiredToolchainItem(item), true);
      assert.deepEqual(item.actions, ['discover']);

      const singlePlan = await planDoctorFix(item, {
        platform: 'win32',
        resolveInstallerCommand: (cmd) => ({ ok: cmd === 'winget' }),
      });
      assert.equal(singlePlan.ok, true);
      assert.equal(singlePlan.status, 'skipped');
      assert.equal(singlePlan.fixTier, FIX_TIERS.MANUAL_GUIDED);
      assert.equal(singlePlan.installAction, null);
      assert.ok(Array.isArray(singlePlan.remediationSteps) && singlePlan.remediationSteps.length >= 2);
    }

    // Essential toolchains (node, npm, git) remain Tier 2 confirm-with-diff whenever an installer exists
    for (const name of ['node', 'npm', 'git']) {
      const item = diag.items.find((it) => it.key === `toolchain:${name}`);
      assert.ok(item);
      assert.equal(item.severity, 'warn');
      assert.equal(item.subtitle, 'core');
      assert.equal(item.fixTier, item.installerAvailable ? FIX_TIERS.CONFIRM_WITH_DIFF : FIX_TIERS.MANUAL_GUIDED);
      assert.equal(getItemFixTier(item, { platform: 'darwin', hasBrew: true }), FIX_TIERS.CONFIRM_WITH_DIFF);
      assert.equal(isItemAutoFixable(item, { platform: 'darwin', hasBrew: true }), true);
    }

    // Never plans winget GoLang.Go / brew install go / rustup / uv on win32, darwin, or linux
    for (const platOpts of [
      { platform: 'win32', resolveInstallerCommand: (cmd) => ({ ok: cmd === 'winget' }) },
      { platform: 'darwin', hasBrew: true, resolveInstallerCommand: (cmd) => ({ ok: cmd === 'brew' }) },
      { platform: 'linux', hasBrew: true, resolveInstallerCommand: (cmd) => ({ ok: cmd === 'brew' }) },
      { platform: 'linux', hasBrew: false, resolveInstallerCommand: () => ({ ok: false }) },
    ]) {
      const bundle = await planDoctorFixes(diag, platOpts);
      const plannedToolKeys = bundle.planned.filter((p) => p.kind === 'toolchain').map((p) => p.key);
      for (const opt of optionalNames) {
        assert.ok(
          !plannedToolKeys.includes(`toolchain:${opt}`),
          `must not plan optional unrequired ${opt} on ${platOpts.platform}: got ${JSON.stringify(plannedToolKeys)}`
        );
      }
      for (const opt of optionalFindingNames) {
        const skipRec = bundle.skipped.find((s) => s.key === `toolchain:${opt}`);
        assert.ok(skipRec, `expected toolchain:${opt} in skipped on ${platOpts.platform}`);
        assert.equal(skipRec.fixTier, FIX_TIERS.MANUAL_GUIDED);
        assert.match(skipRec.reason || '', /not required by any installed harness, MCP server, or LSP/i);
        assert.ok(Array.isArray(skipRec.remediationSteps) && skipRec.remediationSteps.length >= 2);
      }
      // Essential toolchains still planned when platform has an installer
      if (platOpts.platform !== 'linux' || platOpts.hasBrew) {
        assert.ok(plannedToolKeys.includes('toolchain:git'), `expected git planned on ${platOpts.platform}`);
        assert.ok(plannedToolKeys.includes('toolchain:node'), `expected node planned on ${platOpts.platform}`);
      }
    }
  } finally {
    rmTemp(tmp);
  }
});

test('#909: collectRequiredToolchains gates optional toolchains accurately on installed harnesses, MCPs, LSPs, and hooks across platforms', () => {
  // 1. Uninstalled harnesses, disabled MCPs/LSPs/hooks, remote MCPs, and homebrew-installed tools never trigger requirements
  const emptyReqs = collectRequiredToolchains({
    harnesses: [
      { id: 'aider', name: 'Aider', installed: false, packageManager: 'uv', source: 'uv tool' },
      { id: 'aider-brew', name: 'Aider', installed: true, packageManager: 'homebrew', source: 'homebrew', updateAction: { cmd: 'brew', args: ['upgrade', 'aider'] } },
    ],
    ecosystem: {
      mcpServers: [
        { name: 'disabled-uvx', command: 'uvx', enabled: false, disabled: true, transport: 'stdio' },
        { name: 'status-disabled', command: 'go', status: 'disabled', transport: 'stdio' },
        { name: 'remote-http', command: 'uvx', enabled: true, transport: 'http', url: 'https://example.test/mcp' },
      ],
      lsps: [
        { id: 'lsp-gopls', name: 'gopls', command: 'gopls', disabled: true },
        { id: 'lsp-terraform', name: 'terraform-ls', command: 'terraform-ls', source: 'homebrew', broken: false },
        { id: 'lsp-ruff', name: 'ruff', command: 'ruff', source: 'on PATH', broken: false },
      ],
      hooks: [
        { name: 'disabled-hook', command: 'cargo test', disabled: true },
      ],
    },
  });
  assert.equal(emptyReqs.size, 0, `expected zero requirements, got ${JSON.stringify([...emptyReqs.entries()])}`);

  // 2. Active consumers across Windows/POSIX paths and shell wrappers
  const activeReqs = collectRequiredToolchains({
    harnesses: [
      { id: 'aider', name: 'Aider', installed: true, packageManager: 'uv', source: 'uv tool' },
      { id: 'rust-agent', name: 'RustAgent', installed: true, source: 'cargo', updateAction: { cmd: 'C:\\Users\\demo\\.cargo\\bin\\cargo.exe', args: ['install'] } },
    ],
    ecosystem: {
      mcpServers: [
        { name: 'fetch-win', command: 'cmd.exe', args: ['/c', 'uvx', 'mcp-server-fetch'], enabled: true, transport: 'stdio' },
        { name: 'posix-env', command: 'env', args: ['FOO=1', '/usr/local/bin/npx', '-y', 'server'], enabled: true, transport: 'stdio' },
        { name: 'opencode-arr', command: ['uvx', 'mcp-server-git'], enabled: true, transport: 'stdio' },
      ],
      lsps: [
        { id: 'lsp-gopls', name: 'gopls', command: 'gopls', broken: true },
        { id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', broken: false },
        { id: 'lsp-basedpyright', name: 'basedpyright', command: 'basedpyright-langserver', broken: true },
      ],
      hooks: [
        { name: 'pre-commit', command: 'sh', args: ['-c', 'go vet ./...'], enabled: true },
      ],
    },
  });

  assert.ok(activeReqs.get('go')?.includes('LSP: gopls'));
  assert.ok(activeReqs.get('go')?.includes('hook: pre-commit'));
  assert.ok(activeReqs.get('cargo')?.includes('harness: RustAgent'));
  assert.ok(activeReqs.get('cargo')?.includes('LSP: rust-analyzer'));
  assert.ok(activeReqs.get('uv')?.includes('harness: Aider'));
  assert.ok(activeReqs.get('uv')?.includes('MCP: fetch-win'));
  assert.ok(activeReqs.get('uv')?.includes('LSP: basedpyright'));
  assert.ok(activeReqs.get('uvx')?.includes('MCP: fetch-win'));
  assert.ok(activeReqs.get('uvx')?.includes('MCP: opencode-arr'));
  assert.ok(activeReqs.get('npx')?.includes('MCP: posix-env'));
});

test('#909: required optional toolchains are promoted to Tier 2 confirm-with-diff and planned on win32/darwin/linux', async () => {
  const tmp = makeTempDir('hm-909-req-');
  try {
    const binDir = path.join(tmp, 'win-bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'winget.exe'), 'MZ', 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(path.join(binDir, 'winget.exe'), 0o755);
    const winEnv = { USERPROFILE: tmp, PATH: binDir, PATHEXT: '.EXE', HM_SANDBOX_ROOT: tmp };
    const diag = runDoctorDiagnostics({
      harnesses: [],
      ecosystem: {
        lsps: [{ id: 'lsp-gopls', name: 'gopls', command: 'gopls', broken: true }],
        mcpServers: [{ name: 'fetch', command: 'uvx', enabled: true, transport: 'stdio' }],
      },
      homeDir: tmp,
      cwd: tmp,
      platform: 'win32',
      pathEnv: binDir,
      env: winEnv,
      readUserPath: () => ({ value: '', kind: 'ExpandString', machine: '' }),
      configFiles: [],
    });

    const goItem = diag.items.find((it) => it.key === 'toolchain:go');
    assert.ok(goItem);
    assert.equal(goItem.severity, 'warn');
    assert.equal(goItem.subtitle, 'required');
    assert.equal(goItem.fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
    assert.equal(isItemAutoFixable(goItem), true);
    assert.deepEqual(goItem.actions, ['install-toolchain', 'discover']);
    assert.match(goItem.detail, /required by LSP: gopls/);

    const cargoItem = diag.items.find((it) => it.key === 'toolchain:cargo');
    assert.equal(cargoItem?.fixTier, FIX_TIERS.MANUAL_GUIDED);

    const winBundle = await planDoctorFixes(diag, {
      platform: 'win32',
      pathEnv: binDir,
      env: winEnv,
      cwd: tmp,
      resolveInstallerCommand: (cmd) => ({ ok: cmd === 'winget' }),
    });
    const winGo = winBundle.planned.find((p) => p.key === 'toolchain:go');
    assert.equal(winGo?.summary, 'Install via `winget install --id GoLang.Go -e`');
    // uv + uvx coalesce into one plan
    const winUvPlans = winBundle.planned.filter((p) => p.key === 'toolchain:uv' || p.key === 'toolchain:uvx');
    assert.equal(winUvPlans.length, 1);
    assert.equal(winUvPlans[0].summary, 'Install via `winget install --id astral-sh.uv -e`');
    assert.ok(!winBundle.planned.some((p) => p.key === 'toolchain:cargo'));

    const macBundle = await planDoctorFixes(diag, {
      platform: 'darwin',
      hasBrew: true,
      resolveInstallerCommand: (cmd) => ({ ok: cmd === 'brew' }),
    });
    const macGo = macBundle.planned.find((p) => p.key === 'toolchain:go');
    assert.equal(macGo?.summary, 'Install via `brew install go`');
    assert.ok(!macBundle.planned.some((p) => p.key === 'toolchain:cargo'));
  } finally {
    rmTemp(tmp);
  }
});

test('#909: WSL PATH check preserves /mnt skip while keeping optional unrequired toolchains manual-guided', () => {
  const tmp = makeTempDir('hm-909-wsl-');
  try {
    const res = checkPathAndToolchains({
      platform: 'linux',
      isWsl: true,
      cwd: tmp,
      pathEnv: `/mnt/c/Windows/System32:${tmp}`,
      toolchains: ['node', 'go', 'cargo'],
      harnesses: [],
      ecosystem: { mcpServers: [], lsps: [] },
      hasBrew: true,
    });
    const goItem = res.items.find((it) => it.key === 'toolchain:go');
    const cargoItem = res.items.find((it) => it.key === 'toolchain:cargo');
    const nodeItem = res.items.find((it) => it.key === 'toolchain:node');
    assert.equal(getItemFixTier(goItem), FIX_TIERS.MANUAL_GUIDED);
    assert.equal(getItemFixTier(cargoItem), FIX_TIERS.MANUAL_GUIDED);
    assert.equal(getItemFixTier(nodeItem), FIX_TIERS.CONFIRM_WITH_DIFF);
  } finally {
    rmTemp(tmp);
  }
});

test('#909: TUI Doctor inspector and action menu hide install action for unrequired optional toolchains and show Needed by when required', () => {
  setIconMode('ascii');
  const optionalGo = {
    key: 'toolchain:go',
    kind: 'toolchain',
    severity: 'info',
    fixTier: FIX_TIERS.MANUAL_GUIDED,
    title: 'Toolchain missing: go',
    subtitle: 'optional',
    detail: 'go executable was not found on PATH. Optional — not required by any installed harness, MCP server, or LSP.',
    toolchain: { name: 'go', available: false, path: null, essential: false, required: false, requiredBy: [] },
    discoverQuery: 'go',
    actions: ['discover'],
  };
  const requiredGo = {
    key: 'toolchain:go',
    kind: 'toolchain',
    severity: 'warn',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    title: 'Toolchain missing: go',
    subtitle: 'required',
    detail: 'go executable was not found on PATH (required by LSP: gopls).',
    toolchain: { name: 'go', available: false, path: null, essential: false, required: true, requiredBy: ['LSP: gopls'] },
    installerAvailable: true,
    discoverQuery: 'go',
    actions: ['install-toolchain', 'discover'],
  };

  const makeState = (item) => ({
    tab: 'doctor',
    selected: [0, 0, 0, 0],
    tabFilter: { doctor: 'all' },
    tabSort: { doctor: 'severity' },
    doctorDiagnostics: {
      items: [item],
      toolchains: [{ name: 'node', available: true }, item.toolchain],
      summary: { total: 1, errors: 0, warnings: item.severity === 'warn' ? 1 : 0, info: item.severity === 'info' ? 1 : 0 },
    },
  });

  const optLines = buildDoctorInspectorPanel(makeState(optionalGo), optionalGo, 70, 26).map(stripAnsi).join('\n');
  assert.match(optLines, /optional runtime/i);
  assert.match(optLines, /\[manual\]/);
  assert.match(optLines, /Next Steps:/);
  assert.doesNotMatch(optLines, /(?:\[f\]|\bf)\s+install/);
  assert.match(optLines, /(?:\[i\]|\bi)\s+discover/);

  const reqLines = buildDoctorInspectorPanel(makeState(requiredGo), requiredGo, 70, 26).map(stripAnsi).join('\n');
  assert.match(reqLines, /Needed by.*LSP: gopls/);
  assert.match(reqLines, /\[diff\]/);
  assert.match(reqLines, /(?:\[f\]|\bf)\s+install/);
  assert.match(reqLines, /(?:\[i\]|\bi)\s+discover/);

  // Action menu omits Install for optional unrequired toolchain, includes it for required toolchain
  const makeMenu = (item) => {
    const state = {
      ...makeState(item),
      actionMenu: null,
      harnesses: [],
      ecosystem: { mcpServers: [], lsps: [], hooks: [], skills: [] },
    };
    const ctrl = createActionMenuController({
      state,
      services: {},
      core: {
        render: () => {},
        setNotice: () => {},
        getActiveSelectionIdx: () => 0,
      },
      actions: {
        confirmApplyDoctorItemFix: () => {},
        jumpToDiscoverForInstall: () => {},
      },
    });
    ctrl.openActionMenu();
    return state.actionMenu?.actions || [];
  };

  const optActions = makeMenu(optionalGo);
  assert.ok(!optActions.some((a) => /Install go/i.test(a.label)), 'optional unrequired toolchain must not show Install in action menu');
  assert.ok(optActions.some((a) => /Find in Discover/i.test(a.label)));

  const reqActions = makeMenu(requiredGo);
  assert.ok(reqActions.some((a) => /Install go/i.test(a.label)), 'required toolchain must offer Install in action menu');
});

test('#909: buildOptionalToolchainGuidance and buildTier3RemediationSteps sanitize untrusted tool names safely', () => {
  const dirty = {
    kind: 'toolchain',
    toolchain: { name: 'go; rm -rf /', available: false, essential: false, required: false },
  };
  const steps = buildTier3RemediationSteps(dirty);
  assert.ok(steps.length >= 2);
  for (const s of steps) {
    assert.doesNotMatch(s, /rm -rf/);
  }
  const cleanSteps = buildOptionalToolchainGuidance({
    kind: 'toolchain',
    toolchain: { name: 'go', available: false, essential: false, required: false },
  });
  assert.ok(cleanSteps.some((s) => s.includes('hm install util-go')));
});

test('#909: CLI hm doctor --fix --dry-run --json never plans optional go/cargo/uv/uvx when unused', () => {
  const tmp = makeTempDir('hm-909-cli-');
  try {
    const binDir = path.join(tmp, 'bin');
    const cfgDir = path.join(tmp, 'cfg');
    const cacheDir = path.join(tmp, 'cache');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    // Put essential core tools (node, npm, git) in isolated PATH; omit go, cargo, uv, uvx
    createFakeBin(binDir, 'node');
    createFakeBin(binDir, 'npm');
    createFakeBin(binDir, 'git');

    const env = {
      HOME: tmp,
      USERPROFILE: tmp,
      APPDATA: path.join(tmp, 'appdata'),
      LOCALAPPDATA: path.join(tmp, 'localappdata'),
      XDG_CONFIG_HOME: path.join(tmp, 'xdg-cfg'),
      XDG_DATA_HOME: path.join(tmp, 'xdg-data'),
      HM_CONFIG_DIR: cfgDir,
      HM_NO_AUTO_BACKUP: '1',
      HM_CACHE_DIR: cacheDir,
      HM_SANDBOX_ROOT: tmp,
      HM_OFFLINE: '1',
      NO_COLOR: '1',
      PATH: binDir,
      ...(process.platform === 'win32'
        ? {
            Path: binDir,
            PATHEXT: '.EXE;.CMD;.BAT',
            SystemRoot: process.env.SystemRoot || 'C:\\Windows',
            COMSPEC: process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe',
            TEMP: process.env.TEMP || os.tmpdir(),
            TMP: process.env.TMP || os.tmpdir(),
          }
        : {
            SHELL: '/bin/sh',
            TMPDIR: process.env.TMPDIR || os.tmpdir(),
          }),
    };

    const rawFix = execFileSync(process.execPath, [BIN_PATH, 'doctor', '--fix', '--dry-run', '--json'], {
      env,
      cwd: tmp,
      encoding: 'utf8',
      timeout: 30_000,
    });
    const fixPayload = JSON.parse(rawFix);
    assert.equal(fixPayload.ok, true);
    assert.equal(fixPayload.dryRun, true);
    const plannedTools = (fixPayload.planned || []).filter((p) => p.kind === 'toolchain');
    assert.deepEqual(plannedTools, [], `expected zero optional toolchains planned, got: ${JSON.stringify(plannedTools)}`);

    const skippedGo = (fixPayload.skipped || []).find((s) => s.key === 'toolchain:go');
    assert.ok(skippedGo, 'expected toolchain:go in skipped list');
    assert.equal(skippedGo.fixTier, 'manual-guided');
    assert.match(skippedGo.reason || '', /not required/i);

    const rawDoc = execFileSync(process.execPath, [BIN_PATH, 'doctor', '--json'], {
      env,
      cwd: tmp,
      encoding: 'utf8',
      timeout: 30_000,
    });
    const docPayload = JSON.parse(rawDoc);
    const goDiag = (docPayload.items || []).find((it) => it.key === 'toolchain:go');
    assert.ok(goDiag, 'expected toolchain:go in doctor --json items');
    assert.equal(goDiag.severity, 'info');
    assert.equal(goDiag.fixTier, 'manual-guided');
    const goTool = (docPayload.toolchains || []).find((t) => t.name === 'go');
    assert.equal(goTool?.required, false);
    assert.deepEqual(goTool?.requiredBy, []);
  } finally {
    rmTemp(tmp);
  }
});
