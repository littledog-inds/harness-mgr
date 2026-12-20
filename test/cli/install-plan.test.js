// #681: ordered prerequisite install plans — full chain up front, one prompt, PATH chaining between steps.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { buildDiscoverCatalog, getPathEnvValue } from '../../src/discover.js';
import {
  buildInstallPlan,
  formatInstallPlan,
  formatRequirementStatus,
  listInstallRequirements,
  runInstallPlanPrerequisites,
} from '../../src/install-plan.js';
import { runInstallWithPrerequisiteCheck } from '../../src/cli/packages.js';
import { promptConfirm } from '../../src/cli/shared.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { buildInspectorPanel } from '../../src/tui/render-panels.js';
import { getListForTab } from '../../src/tui/lists.js';
import { stripAnsi } from '../../src/ansi.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { rmTemp } from '../helpers/rm-temp.js';

const IS_WIN = process.platform === 'win32';
const ALL_PLATFORMS = ['win32', 'darwin', 'linux', 'wsl'];

// 2-hop chain: Ruff needs uv, uv installs with cargo, cargo comes from rustup. Go has no installer.
const REG = {
  schemaVersion: 2,
  utilities: [
    {
      id: 'util-uv',
      name: 'uv',
      hmCore: true,
      checkCmd: 'uv',
      platforms: ALL_PLATFORMS,
      install: { cmd: 'cargo', args: ['install', 'uv'], label: 'cargo install uv' },
    },
    {
      id: 'util-rustup',
      name: 'Rustup (cargo)',
      hmCore: true,
      checkCmd: 'cargo',
      platforms: ALL_PLATFORMS,
      install: { cmd: 'fakepm', args: ['install', 'rustup'], label: 'fakepm install rustup' },
    },
    { id: 'util-go', name: 'Go', hmCore: true, checkCmd: 'go', platforms: ALL_PLATFORMS, homepage: 'https://example.invalid/go' },
    {
      id: 'util-ruff',
      name: 'Ruff',
      checkCmd: 'ruff',
      platforms: ALL_PLATFORMS,
      install: { cmd: 'uv', args: ['tool', 'install', 'ruff'], label: 'uv tool install ruff' },
    },
  ],
};
const TARGET = {
  id: 'util-ruff',
  name: 'Ruff',
  vendor: 'Astral',
  discoverKind: 'utility',
  defaultInstall: { cmd: 'uv', args: ['tool', 'install', 'ruff'], label: 'uv tool install ruff' },
};
const GO_TARGET = {
  id: 'lsp-gopls',
  name: 'gopls',
  discoverKind: 'lsp',
  defaultInstall: { cmd: 'go', args: ['install', 'golang.org/x/tools/gopls@latest'], label: 'go install gopls' },
};
const none = () => false;
const planOpts = (isCommandAvailable = none) => ({ registry: REG, platform: 'linux', isCommandAvailable });

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-681-'));
  const dirs = { root, empty: path.join(root, 'empty'), cargoBin: path.join(root, 'cargo-bin'), uvBin: path.join(root, 'uv-bin') };
  for (const d of [dirs.empty, dirs.cargoBin, dirs.uvBin]) fs.mkdirSync(d, { recursive: true });
  return dirs;
}

function makeExe(dir, name) {
  const file = path.join(dir, IS_WIN ? `${name}.exe` : name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  if (!IS_WIN) fs.chmodSync(file, 0o755);
  return file;
}

/** A fake installer: installing rustup creates `cargo`, installing uv creates `uv`. */
function fakeInstaller(dirs, calls, { failId = null } = {}) {
  return async (item, _onLine, opts = {}) => {
    calls.push({ id: item.id, cmd: item.defaultInstall?.cmd, path: getPathEnvValue(opts.env || {}) });
    if (item.id === failId) return { ok: false, code: 3 };
    if (item.id === 'util-rustup') makeExe(dirs.cargoBin, 'cargo');
    if (item.id === 'util-uv') makeExe(dirs.uvBin, 'uv');
    return { ok: true, code: 0 };
  };
}

function captureConsole() {
  const stdout = [];
  const stderr = [];
  const { log, error } = console;
  console.log = (...a) => stdout.push(a.join(' '));
  console.error = (...a) => stderr.push(a.join(' '));
  return { stdout, stderr, restore: () => Object.assign(console, { log, error }) };
}

const sep = IS_WIN ? ';' : ':';

// ── Unit: plan resolution ───────────────────────────────────────────────────

test('#681 plan: 2-hop chain resolves in dependency order with the target last', () => {
  const plan = buildInstallPlan(TARGET, planOpts());
  assert.deepEqual(plan.steps.map((s) => `${s.role}:${s.id}`), ['prereq:util-rustup', 'prereq:util-uv', 'target:util-ruff']);
  assert.equal(plan.blocked, null);
  const lines = formatInstallPlan(plan);
  assert.equal(lines[0], 'Install plan (3 steps):');
  assert.equal(lines[1], '  1. [prereq] Rustup (cargo) (util-rustup)  via fakepm install rustup');
  assert.equal(lines[2], `  2. [prereq] ${'uv (util-uv)'.padEnd(28)}  via cargo install uv`);
  assert.equal(lines[3], `  3. [target] ${'Ruff (util-ruff)'.padEnd(28)}  via uv tool install ruff`);
});

test('#681 plan: 1-hop chain and already-installed prerequisites are skipped', () => {
  const oneHop = buildInstallPlan(TARGET, planOpts((cmd) => cmd === 'cargo'));
  assert.deepEqual(oneHop.steps.map((s) => s.id), ['util-uv', 'util-ruff']);
  const none = buildInstallPlan(TARGET, planOpts((cmd) => cmd === 'uv'));
  assert.deepEqual(none.steps.map((s) => s.id), ['util-ruff']);
  assert.equal(none.prereqs.length, 0);
  assert.equal(formatInstallPlan(none)[0], 'Install plan (1 step):');
});

test('#681 plan: a prerequisite without an installer blocks the plan', () => {
  const plan = buildInstallPlan(GO_TARGET, planOpts());
  assert.equal(plan.blocked?.catalogId, 'util-go');
});

test('#681 requirements: live status for installed, missing, and blocked toolchains', () => {
  const missing = listInstallRequirements(TARGET.defaultInstall, planOpts());
  assert.deepEqual(missing.map(formatRequirementStatus), ['uv (missing — will install first)', 'Rustup (cargo) (missing — will install first)']);
  const cargoOnly = listInstallRequirements(TARGET.defaultInstall, planOpts((cmd) => cmd === 'cargo'));
  assert.deepEqual(cargoOnly.map(formatRequirementStatus), ['uv (missing — will install first)', 'Rustup (cargo) (installed)']);
  const uvOnly = listInstallRequirements(TARGET.defaultInstall, planOpts((cmd) => cmd === 'uv'));
  assert.deepEqual(uvOnly.map(formatRequirementStatus), ['uv (installed)']);
  const blocked = listInstallRequirements(GO_TARGET.defaultInstall, planOpts());
  assert.deepEqual(blocked.map(formatRequirementStatus), ['Go (missing — install manually: hm install util-go)']);
  assert.deepEqual(listInstallRequirements({ cmd: 'npm', args: [] }, planOpts()), []);
});

// ── Unit: ordered runner with in-process PATH chaining ──────────────────────

test('#681 runner: each step sees the bin dirs of the steps before it, and the target gets them all', async () => {
  const dirs = makeSandbox();
  try {
    const env = { PATH: dirs.empty };
    const calls = [];
    const install = fakeInstaller(dirs, calls);
    const plan = buildInstallPlan(TARGET, planOpts());
    const lines = [];
    const run = await runInstallPlanPrerequisites(plan, {
      env,
      persistPath: true,
      onLine: (l) => lines.push(l),
      resolveOpts: { searchDirs: [dirs.cargoBin, dirs.uvBin] },
      runStep: (item, { env: stepEnv }) => install(item, null, { env: stepEnv }),
    });
    assert.equal(run.ok, true, run.message);
    assert.deepEqual(calls.map((c) => c.id), ['util-rustup', 'util-uv']);
    assert.equal(calls[0].path, dirs.empty);
    // Step 2 runs the just-installed cargo by absolute path, with its dir on PATH.
    assert.equal(calls[1].cmd, path.join(dirs.cargoBin, IS_WIN ? 'cargo.exe' : 'cargo'));
    assert.equal(calls[1].path, `${dirs.cargoBin}${sep}${dirs.empty}`);
    assert.equal(run.target.defaultInstall.cmd, path.join(dirs.uvBin, IS_WIN ? 'uv.exe' : 'uv'));
    assert.equal(getPathEnvValue(run.env), `${dirs.uvBin}${sep}${dirs.cargoBin}${sep}${dirs.empty}`);
    assert.deepEqual(run.installed, ['util-rustup', 'util-uv']);
    assert.deepEqual(run.pendingShellDirs, [dirs.cargoBin, dirs.uvBin]);
    assert.equal(env.PATH, `${dirs.uvBin}${sep}${dirs.cargoBin}${sep}${dirs.empty}`, 'persistPath updates the hm process PATH');
    assert.ok(lines.includes('=== Step 1/3: Installing prerequisite Rustup (cargo) (util-rustup) ==='));
    assert.ok(lines.includes(`Added ${dirs.cargoBin} to PATH for the next steps.`));
  } finally {
    rmTemp(dirs.root);
  }
});

test('#681 runner: a failed prerequisite stops the plan before the next step', async () => {
  const dirs = makeSandbox();
  try {
    const calls = [];
    const install = fakeInstaller(dirs, calls, { failId: 'util-rustup' });
    const run = await runInstallPlanPrerequisites(buildInstallPlan(TARGET, planOpts()), {
      env: { PATH: dirs.empty },
      resolveOpts: { searchDirs: [dirs.cargoBin, dirs.uvBin] },
      runStep: (item, { env }) => install(item, null, { env }),
    });
    assert.equal(run.ok, false);
    assert.equal(run.code, 'PREREQUISITE_INSTALL_FAILED');
    assert.equal(run.failedStep.id, 'util-rustup');
    assert.match(run.message, /^Step 1\/3 failed: prerequisite Rustup \(cargo\) \(util-rustup\) did not install/);
    assert.deepEqual(calls.map((c) => c.id), ['util-rustup']);
  } finally {
    rmTemp(dirs.root);
  }
});

test('#681 runner: a step that exits 0 but leaves no executable stops with restart guidance', async () => {
  const dirs = makeSandbox();
  try {
    const calls = [];
    const run = await runInstallPlanPrerequisites(buildInstallPlan(TARGET, planOpts()), {
      env: { PATH: dirs.empty },
      resolveOpts: { searchDirs: [dirs.cargoBin] },
      runStep: async (item) => {
        calls.push(item.id);
        return { ok: true };
      },
    });
    assert.equal(run.ok, false);
    assert.equal(run.restartRequired, true);
    assert.equal(run.failedStep.id, 'util-rustup');
    assert.match(run.message, /'cargo' is not yet visible .* run 'hm install util-ruff'/);
    assert.deepEqual(run.installed, ['util-rustup'], 'the step that ran is reported even though it is unverified');
    assert.deepEqual(calls, ['util-rustup']);
  } finally {
    rmTemp(dirs.root);
  }
});

// ── CLI integration ─────────────────────────────────────────────────────────

const cliDeps = (dirs, calls, extra = {}) => ({
  ...planOpts(),
  env: { PATH: dirs.empty },
  searchDirs: [dirs.cargoBin, dirs.uvBin],
  verifyInstall: false,
  resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
  installDiscoverHarness: fakeInstaller(dirs, calls, extra),
});

test('#681 cli: one [Y/n] prompt for the 2-hop plan, steps run in order with chained PATH', async () => {
  const dirs = makeSandbox();
  const prevExit = process.exitCode;
  const cap = captureConsole();
  const prompts = [];
  const calls = [];
  try {
    await runInstallWithPrerequisiteCheck(
      TARGET,
      { flags: new Set(), jsonMode: false, noInput: false, signal: null },
      {
        ...cliDeps(dirs, calls),
        canPromptInteractively: () => true,
        promptConfirm: async (q) => {
          prompts.push(q);
          return true;
        },
      }
    );
    assert.deepEqual(prompts, ['Install all in order? [Y/n] ']);
    assert.match(cap.stderr.join('\n'), /Install plan \(3 steps\):\n {2}1\. \[prereq\] Rustup \(cargo\) \(util-rustup\)/);
    assert.deepEqual(calls.map((c) => c.id), ['util-rustup', 'util-uv', 'util-ruff']);
    assert.equal(calls[2].cmd, path.join(dirs.uvBin, IS_WIN ? 'uv.exe' : 'uv'));
    assert.equal(calls[2].path, `${dirs.uvBin}${sep}${dirs.cargoBin}${sep}${dirs.empty}`);
    assert.match(stripAnsi(cap.stdout.join('\n')), /=== Step 3\/3: Installing Ruff ===/);
    assert.match(stripAnsi(cap.stderr.join('\n')), /is not on your shell's PATH yet \(hm added it for this install only\)/);
    assert.equal(process.exitCode, 0);
  } finally {
    cap.restore();
    process.exitCode = prevExit;
    rmTemp(dirs.root);
  }
});

test('#681 cli: --json --yes reports every installed prerequisite and the pending shell PATH dirs', async () => {
  const dirs = makeSandbox();
  const prevExit = process.exitCode;
  const cap = captureConsole();
  try {
    await runInstallWithPrerequisiteCheck(TARGET, { flags: new Set(['--json', '--yes']), jsonMode: true, noInput: true, signal: null }, cliDeps(dirs, []));
    const out = JSON.parse(cap.stdout.join('\n'));
    assert.equal(out.ok, true);
    assert.deepEqual(out.installedPrerequisites, ['util-rustup', 'util-uv']);
    assert.equal(out.installedPrerequisite, 'util-uv');
    assert.deepEqual(out.pathPendingRestart, [dirs.cargoBin, dirs.uvBin]);
  } finally {
    cap.restore();
    process.exitCode = prevExit;
    rmTemp(dirs.root);
  }
});

test('#681 cli: --json without --yes returns the plan and installs nothing', async () => {
  const dirs = makeSandbox();
  const prevExit = process.exitCode;
  const cap = captureConsole();
  const calls = [];
  try {
    await runInstallWithPrerequisiteCheck(TARGET, { flags: new Set(['--json']), jsonMode: true, noInput: true, signal: null }, cliDeps(dirs, calls));
    const out = JSON.parse(cap.stdout.join('\n'));
    assert.equal(out.code, 'MISSING_PREREQUISITE');
    assert.deepEqual(out.installPlan.map((s) => `${s.step}.${s.role}:${s.id}`), ['1.prereq:util-rustup', '2.prereq:util-uv', '3.target:util-ruff']);
    assert.equal(calls.length, 0);
    assert.equal(process.exitCode, 1);
  } finally {
    cap.restore();
    process.exitCode = prevExit;
    rmTemp(dirs.root);
  }
});

test('#681 cli: a failed prerequisite aborts cleanly and the target never runs', async () => {
  const dirs = makeSandbox();
  const cap = captureConsole();
  const calls = [];
  try {
    await assert.rejects(
      () => runInstallWithPrerequisiteCheck(TARGET, { flags: new Set(['--yes']), jsonMode: false, noInput: true, signal: null }, cliDeps(dirs, calls, { failId: 'util-rustup' })),
      (err) => {
        assert.equal(err.code, 'PREREQUISITE_INSTALL_FAILED');
        assert.match(err.message, /Step 1\/3 failed/);
        assert.match(err.hint, /hm install util-rustup/);
        return true;
      }
    );
    assert.deepEqual(calls.map((c) => c.id), ['util-rustup']);
  } finally {
    cap.restore();
    rmTemp(dirs.root);
  }
});

test('#681 cli: --no-input without --yes prints the whole plan and installs nothing', async () => {
  const dirs = makeSandbox();
  const cap = captureConsole();
  const calls = [];
  try {
    await assert.rejects(
      () => runInstallWithPrerequisiteCheck(TARGET, { flags: new Set(['--no-input']), jsonMode: false, noInput: true, signal: null }, cliDeps(dirs, calls)),
      (err) => err.code === 'MISSING_PREREQUISITE' && err.hint === 'Install prerequisite first: hm install util-uv'
    );
    assert.match(cap.stderr.join('\n'), /Install plan \(3 steps\):[\s\S]*2\. \[prereq\] uv \(util-uv\)/);
    assert.equal(calls.length, 0);
  } finally {
    cap.restore();
    rmTemp(dirs.root);
  }
});

test('#681 cli: a blocked prerequisite names its dependent and never prompts', async () => {
  const dirs = makeSandbox();
  let prompted = false;
  try {
    await assert.rejects(
      () =>
        runInstallWithPrerequisiteCheck(GO_TARGET, { flags: new Set(), jsonMode: false, noInput: false, signal: null }, {
          ...cliDeps(dirs, []),
          canPromptInteractively: () => true,
          promptConfirm: async () => (prompted = true),
        }),
      (err) => err.code === 'MISSING_PREREQUISITE' && /gopls requires go \(`util-go`\)/.test(err.message)
    );
    assert.equal(prompted, false);
  } finally {
    rmTemp(dirs.root);
  }
});

test('#681 cli: promptConfirm defaultYes treats Enter as yes, EOF as no', async () => {
  const ask = async (answer, defaultYes) => {
    const input = new PassThrough();
    const p = promptConfirm('? ', { input, output: new PassThrough(), defaultYes });
    if (answer === null) input.end();
    else input.write(answer);
    return p;
  };
  assert.equal(await ask('\n', true), true);
  assert.equal(await ask('\n', false), false);
  assert.equal(await ask('n\n', true), false);
  assert.equal(await ask(null, true), false);
});

// ── TUI integration ─────────────────────────────────────────────────────────

function tuiHarness(dirs, calls, { failId = null } = {}) {
  const state = { registry: REG, confirm: null, harnesses: [], statusMessage: '' };
  const notices = [];
  const actions = createTuiActions({
    state,
    runtime: { exited: false },
    services: {
      platform: 'linux',
      isCommandAvailable: none,
      searchDirs: [dirs.cargoBin, dirs.uvBin],
      installDiscoverHarness: fakeInstaller(dirs, calls, { failId }),
    },
    core: {
      env: { PATH: dirs.empty },
      setNotice: (level, text) => notices.push({ level, text }),
      render: () => {},
      runInModal: async (_title, fn) => fn(() => {}, new AbortController().signal),
    },
  });
  return { state, notices, actions };
}

test('#681 tui: one confirm modal lists the numbered plan and runs every step in order', async () => {
  const dirs = makeSandbox();
  try {
    const calls = [];
    const { state, actions } = tuiHarness(dirs, calls);
    actions.confirmInstallDiscoverItem(TARGET);
    assert.equal(stripAnsi(state.confirm.title), 'Install plan · Ruff');
    const text = stripAnsi(state.confirm.lines.join('\n'));
    assert.match(text, /Install plan \(3 steps\):/);
    assert.match(text, /1\. \[prereq\] Rustup \(cargo\) \(util-rustup\)\s+via fakepm install rustup/);
    assert.match(text, /3\. \[target\] Ruff \(util-ruff\)\s+via uv tool install ruff/);
    assert.match(text, /Install all in order\?/);
    await state.confirm.onConfirm();
    assert.deepEqual(calls.map((c) => c.id), ['util-rustup', 'util-uv', 'util-ruff']);
    assert.equal(calls[1].path, `${dirs.cargoBin}${sep}${dirs.empty}`);
    assert.equal(calls[2].path, `${dirs.uvBin}${sep}${dirs.cargoBin}${sep}${dirs.empty}`);
  } finally {
    rmTemp(dirs.root);
  }
});

test('#681 tui: a failed prerequisite stops the plan with a notice', async () => {
  const dirs = makeSandbox();
  try {
    const calls = [];
    const { state, notices, actions } = tuiHarness(dirs, calls, { failId: 'util-uv' });
    actions.confirmInstallDiscoverItem(TARGET);
    await state.confirm.onConfirm();
    assert.deepEqual(calls.map((c) => c.id), ['util-rustup', 'util-uv']);
    assert.ok(notices.some((n) => n.level === 'warn' && /Step 2\/3 failed: prerequisite uv/.test(n.text)), JSON.stringify(notices));
  } finally {
    rmTemp(dirs.root);
  }
});

test('#681 tui: a blocked prerequisite shows a notice and opens no modal', () => {
  const dirs = makeSandbox();
  try {
    const { state, notices, actions } = tuiHarness(dirs, []);
    actions.confirmInstallDiscoverItem(GO_TARGET);
    assert.equal(state.confirm, null);
    assert.match(notices[0].text, /gopls requires go \(util-go\)\. Install prerequisite first: hm install util-go or see https:\/\/example\.invalid\/go/);
  } finally {
    rmTemp(dirs.root);
  }
});

function discoverState(items, sort = 'popular') {
  return {
    tab: 1,
    config: { ...DEFAULT_CONFIG, viewMode: 'full' },
    discoverHideInstalled: false,
    discoverCatalog: items,
    tabFilter: { installed: 'all', discover: 'all', doctor: 'all', ecosystem: 'all' },
    tabSort: { installed: 'name', discover: sort, doctor: 'severity', ecosystem: 'kind' },
    selected: [0, 0, 0, 0],
    filter: '',
    filtering: false,
    harnesses: [],
  };
}

test('#681 tui inspector: Requires row shows each prerequisite with installed/missing status', () => {
  const requires = listInstallRequirements(TARGET.defaultInstall, { ...planOpts((cmd) => cmd === 'cargo'), targetId: TARGET.id });
  const text = stripAnsi(buildInspectorPanel(discoverState([{ ...TARGET, requires }]), 72, 24).join('\n'));
  assert.match(text, /Requires {2}uv \(missing — will install first\)/);
  assert.match(text, /^│ {11}Rustup \(cargo\) \(installed\)/m);
});

test('#681 discover catalog: items carry requires only when host probes run', () => {
  const state = { harnesses: [], desktopInfo: { installed: [] }, ecosystem: { mcpServers: [], skills: [], lsps: [] } };
  const probed = buildDiscoverCatalog(state, { registry: REG, platform: 'linux', isWsl: false });
  const ruff = probed.find((it) => it.id === 'util-ruff');
  assert.equal(ruff.requires?.[0]?.catalogId, 'util-uv');
  assert.equal(typeof ruff.requires[0].installed, 'boolean');
  const capture = buildDiscoverCatalog(state, { registry: REG, platform: 'linux', isWsl: false, hostProbes: false });
  assert.equal(capture.find((it) => it.id === 'util-ruff').requires, undefined);
});

test('#681 discover sort: hm core toolchains lead the utilities in Popular and Type sorts', () => {
  const items = [
    { id: 'util-a', name: 'A', discoverKind: 'utility', popularRank: 1, key: 'a' },
    { id: 'util-go', name: 'Go', discoverKind: 'utility', hmCore: true, popularRank: 23, key: 'go' },
    { id: 'cli-x', name: 'X', discoverKind: 'cli', popularRank: 2, key: 'x' },
  ];
  for (const sort of ['popular', 'type']) {
    const ids = getListForTab(discoverState(items, sort), 'discover').map((it) => it.id);
    assert.deepEqual(ids, ['cli-x', 'util-go', 'util-a'], `sort=${sort}`);
  }
});

test('#682 cli: a prerequisite error code never becomes the target failure reason', async () => {
  const dirs = makeSandbox();
  const prevExit = process.exitCode;
  const cap = captureConsole();
  try {
    const inner = fakeInstaller(dirs, [], {});
    await runInstallWithPrerequisiteCheck(TARGET, { flags: new Set(['--json', '--yes']), jsonMode: true, noInput: true, signal: null }, {
      ...cliDeps(dirs, []),
      installDiscoverHarness: async (item, onLine, opts) => {
        if (item.id !== 'util-ruff') {
          onLine('[PREREQ_WARNING] unrelated prerequisite note', false, { final: true });
          return inner(item, onLine, opts);
        }
        return { ok: false, code: 1 };
      },
    });
    const out = JSON.parse(cap.stdout.join('\n'));
    assert.equal(out.ok, false);
    assert.equal(out.error, 'Install failed (exit code 1)');
  } finally {
    cap.restore();
    process.exitCode = prevExit;
    rmTemp(dirs.root);
  }
});
