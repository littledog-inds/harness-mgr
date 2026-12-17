// Regression tests for #735: x64-only upstream binaries on ARM64 report severity 'info' in Doctor.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getHarnessById } from '../../src/catalog.js';
import { DESKTOP_CATALOG, buildDesktopArchNote } from '../../src/desktop.js';
import { buildArchNote, buildFixArchAction } from '../../src/scanner.js';
import {
  isX64OnlyUpstreamArch,
  buildHarnessArchDoctorItem,
  buildDesktopArchDoctorItem,
  isX64OnlyArchFinding,
} from '../../src/doctor/arch.js';
import { runDoctorDiagnostics } from '../../src/doctor/diagnostics.js';
import { buildDoctorReport } from '../../src/doctor/report.js';
import { computeInMemoryDoctorDiagnostics } from '../../src/doctor-worker.js';
import { buildTier3RemediationSteps } from '../../src/doctor-tier3.js';
import {
  getDoctorDisplayItems,
  buildDoctorMasterPanel,
  buildDoctorInspectorPanel,
} from '../../src/tui/doctor.js';
import { stripAnsi, setIconMode, getIconMode, setTheme, getTheme } from '../../src/ansi.js';

function makeScannedX64Harness(id, platform = 'win32') {
  const entry = getHarnessById(id);
  assert.ok(entry, `Expected catalog entry for ${id}`);
  const archEval = { arch: 'x64', hostArch: 'arm64', status: 'emulated', mismatch: true };
  const activePath =
    platform === 'win32'
      ? `C:\\Users\\dev\\.local\\bin\\${id}.exe`
      : `/usr/local/bin/${id}`;
  const item = {
    ...entry,
    installed: true,
    inPath: true,
    source: 'binary on PATH',
    activePath,
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    archMismatch: true,
    archLabel: 'x64 (emulated on arm64)',
    archNote: buildArchNote(entry, archEval, null, { platform }),
    duplicates: [],
  };
  item.fixArchAction = buildFixArchAction(item, archEval, { platform });
  return item;
}

function makeScannedX64DesktopApp(id, platform = 'win32') {
  const entry = DESKTOP_CATALOG.find((e) => e.id === id);
  assert.ok(entry, `Expected desktop catalog entry for ${id}`);
  const archEval = { arch: 'x64', hostArch: 'arm64', status: 'emulated', mismatch: true };
  const archNote = buildDesktopArchNote(entry, archEval, { platform });
  return {
    ...entry,
    installed: true,
    version: '0.9.5',
    source: platform === 'win32' ? 'Program Files' : 'Applications',
    installPath: platform === 'win32' ? `C:\\Program Files\\${id}\\${id}.exe` : `/Applications/${id}.app`,
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    archMismatch: true,
    archLabel: 'x64 (emulated on arm64)',
    archNote,
    arm64Note: archNote,
  };
}

test('#735 isX64OnlyUpstreamArch: classifies Windows/macOS/Linux/WSL and edge cases accurately', () => {
  const herdr = makeScannedX64Harness('herdr', 'win32');
  const goose = makeScannedX64Harness('goose', 'win32');
  const herdrDesktop = makeScannedX64DesktopApp('herdr-desktop', 'win32');
  const trae = makeScannedX64DesktopApp('trae', 'win32');

  // Windows ARM64: x64-only harnesses and desktop apps classify as informational upstream x64-only
  assert.equal(isX64OnlyUpstreamArch(herdr, { platform: 'win32' }), true);
  assert.equal(isX64OnlyUpstreamArch(goose, { platform: 'win32' }), true);
  assert.equal(isX64OnlyUpstreamArch(herdrDesktop, { platform: 'win32' }), true);
  assert.equal(isX64OnlyUpstreamArch(trae, { platform: 'win32' }), true);

  // macOS Apple Silicon & Linux/WSL ARM64: win32-scoped entries must NOT be suppressed as x64-only
  for (const plat of ['darwin', 'linux']) {
    assert.equal(isX64OnlyUpstreamArch(herdr, { platform: plat }), false, `herdr must stay warn on ${plat}`);
    assert.equal(isX64OnlyUpstreamArch(goose, { platform: plat }), false, `goose must stay warn on ${plat}`);
    assert.equal(isX64OnlyUpstreamArch(herdrDesktop, { platform: plat }), false, `herdr-desktop must stay warn on ${plat}`);
    assert.equal(isX64OnlyUpstreamArch(trae, { platform: plat }), false, `trae must stay warn on ${plat}`);
  }

  // Platform-specific macOS/Linux x64-only entries honor arm64NotePlatforms
  const macOnlyApp = {
    id: 'custom-mac-x64',
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    arm64NativeStatus: 'x64-only',
    arm64NotePlatforms: ['darwin'],
  };
  assert.equal(isX64OnlyUpstreamArch(macOnlyApp, { platform: 'darwin' }), true);
  assert.equal(isX64OnlyUpstreamArch(macOnlyApp, { platform: 'win32' }), false);
  assert.equal(isX64OnlyUpstreamArch(macOnlyApp, { platform: 'linux' }), false);

  const linuxOnlyTool = {
    id: 'custom-linux-x64',
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    arm64NativeStatus: 'x64-only',
    arm64NotePlatforms: ['linux'],
  };
  assert.equal(isX64OnlyUpstreamArch(linuxOnlyTool, { platform: 'linux' }), true);
  assert.equal(isX64OnlyUpstreamArch(linuxOnlyTool, { platform: 'win32' }), false);

  // Platform-agnostic x64-only entry (no arm64NotePlatforms) applies across ARM64 hosts
  const allPlatX64Only = {
    id: 'custom-any-x64',
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    arm64NativeStatus: 'x64-only',
  };
  for (const plat of ['win32', 'darwin', 'linux']) {
    assert.equal(isX64OnlyUpstreamArch(allPlatX64Only, { platform: plat }), true);
  }

  // Minimal harness fixture (without copied catalog fields) uses HARNESS_CATALOG fallback
  const minimalHerdr = { id: 'herdr', arch: 'x64', hostArch: 'arm64', archStatus: 'emulated', archMismatch: true };
  assert.equal(isX64OnlyUpstreamArch(minimalHerdr, { platform: 'win32' }), true);
  assert.equal(isX64OnlyUpstreamArch(minimalHerdr, { platform: 'darwin' }), false);

  // Explicit override on target takes precedence over catalog entry
  assert.equal(
    isX64OnlyUpstreamArch({ ...minimalHerdr, arm64NativeStatus: 'native' }, { platform: 'win32' }),
    false
  );

  // Non-x64-only harness stays false
  assert.equal(
    isX64OnlyUpstreamArch(
      { id: 'claude', arch: 'x64', hostArch: 'arm64', archStatus: 'emulated', archMismatch: true },
      { platform: 'win32' }
    ),
    false
  );

  // Incompatible binaries are never downgraded to info
  assert.equal(
    isX64OnlyUpstreamArch({ ...herdr, archStatus: 'incompatible' }, { platform: 'win32' }),
    false
  );

  // Actionable fixes (available or runnable cmd) are never downgraded to info
  assert.equal(
    isX64OnlyUpstreamArch(
      { ...herdr, fixArchAction: { available: true, cmd: 'npm', args: ['i', '-g', 'herdr@latest'] } },
      { platform: 'win32' }
    ),
    false
  );
  assert.equal(
    isX64OnlyUpstreamArch(
      { ...herdr, fixArchAction: { available: false, isCheckOnly: true, cmd: 'npm', args: ['view'] } },
      { platform: 'win32' }
    ),
    false
  );

  // Script runtime emulation (js/x64, py/x64) is user-fixable via native runtime, never x64-only info
  assert.equal(
    isX64OnlyUpstreamArch({ ...herdr, arch: 'js/x64' }, { platform: 'win32' }),
    false
  );
  assert.equal(
    isX64OnlyUpstreamArch({ ...herdr, arch: 'py/x64' }, { platform: 'win32' }),
    false
  );

  // Non-x64 architecture (e.g., x86) and non-arm64 host return false
  assert.equal(
    isX64OnlyUpstreamArch({ ...herdr, arch: 'x86' }, { platform: 'win32' }),
    false
  );
  assert.equal(
    isX64OnlyUpstreamArch({ ...herdr, hostArch: 'x64' }, { platform: 'win32' }),
    false
  );
});

test('#735 runDoctorDiagnostics & computeInMemoryDoctorDiagnostics: emit info for x64-only on win32/arm64 and keep warn/error for actionable/incompatible', () => {
  const herdrWin = makeScannedX64Harness('herdr', 'win32');
  const gooseWin = makeScannedX64Harness('goose', 'win32');
  const claudeActionable = {
    id: 'claude',
    name: 'Claude Code',
    installed: true,
    inPath: true,
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    archMismatch: true,
    archNote: 'Installed binary is x64 on a arm64 host (running emulated)',
    activePath: 'C:\\Users\\dev\\.local\\bin\\claude.exe',
    fixArchAction: {
      available: true,
      label: 'npm install -g --cpu=arm64 @anthropic-ai/claude-code@latest',
      cmd: 'npm',
      args: ['install', '-g', '--cpu=arm64', '@anthropic-ai/claude-code@latest'],
    },
  };
  const incompatibleCli = {
    id: 'legacy-cli',
    name: 'Legacy CLI',
    installed: true,
    inPath: true,
    arch: 'ppc',
    hostArch: 'arm64',
    archStatus: 'incompatible',
    archMismatch: true,
    activePath: 'C:\\Users\\dev\\bin\\legacy.exe',
    fixArchAction: null,
  };
  const herdrDesktop = makeScannedX64DesktopApp('herdr-desktop', 'win32');
  const traeDesktop = makeScannedX64DesktopApp('trae', 'win32');
  const vscodeEmulated = {
    id: 'vscode',
    name: 'VS Code',
    installed: true,
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    archMismatch: true,
    installPath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe',
  };

  const fullDiag = runDoctorDiagnostics({
    harnesses: [herdrWin, gooseWin, claudeActionable, incompatibleCli],
    desktopInfo: { installed: [herdrDesktop, traeDesktop, vscodeEmulated] },
    detectDesktopApps: true,
    platform: 'win32',
    configFiles: [],
    pathEnv: '',
    homeDir: null,
  });

  const memDiag = computeInMemoryDoctorDiagnostics({
    harnesses: [herdrWin, gooseWin, claudeActionable, incompatibleCli],
    desktopInfo: { installed: [herdrDesktop, traeDesktop, vscodeEmulated] },
    detectDesktopApps: true,
    platform: 'win32',
  });

  for (const [label, diag] of [
    ['runDoctorDiagnostics', fullDiag],
    ['computeInMemoryDoctorDiagnostics', memDiag],
  ]) {
    const byKey = new Map(diag.items.map((it) => [it.key, it]));

    // x64-only harnesses and desktop apps -> severity 'info', subtitle 'x64-only', no fix actions
    for (const key of ['arch:herdr', 'arch:goose', 'arch-app:herdr-desktop', 'arch-app:trae']) {
      const it = byKey.get(key);
      assert.ok(it, `${label}: expected ${key}`);
      assert.equal(it.severity, 'info', `${label}: ${key} must be severity 'info' on win32/arm64`);
      assert.equal(it.subtitle, 'x64-only', `${label}: ${key} must use subtitle 'x64-only'`);
      assert.deepEqual(it.actions, [], `${label}: ${key} must have no mutating actions`);
      assert.equal(it.fixTier, 'manual-guided', `${label}: ${key} must remain manual-guided`);
      assert.equal(isX64OnlyArchFinding(it, { platform: 'win32' }), true);
    }
    assert.match(byKey.get('arch:herdr').detail, /Prism emulation/i);

    // Actionable emulated harness -> severity 'warn', subtitle 'fixable'
    const claudeItem = byKey.get('arch:claude');
    assert.equal(claudeItem.severity, 'warn', `${label}: actionable arch mismatch must stay warn`);
    assert.equal(claudeItem.subtitle, 'fixable');
    assert.deepEqual(claudeItem.actions, ['fix-arch']);

    // Emulated desktop app with native ARM64 builds available -> severity 'warn', subtitle 'emulated'
    const vscodeItem = byKey.get('arch-app:vscode');
    assert.equal(vscodeItem.severity, 'warn', `${label}: vscode x64 on arm64 must stay warn`);
    assert.equal(vscodeItem.subtitle, 'emulated');

    // Incompatible binary -> severity 'error', subtitle 'incompatible'
    const legacyItem = byKey.get('arch:legacy-cli');
    assert.equal(legacyItem.severity, 'error', `${label}: incompatible binary must stay error`);
    assert.equal(legacyItem.subtitle, 'incompatible');
    assert.deepEqual(legacyItem.actions, []);
  }

  // Only x64-only items -> zero warnings and zero errors in summary (so --strict won't fail)
  const cleanX64Only = computeInMemoryDoctorDiagnostics({
    harnesses: [herdrWin, gooseWin],
    desktopInfo: { installed: [herdrDesktop] },
    detectDesktopApps: true,
    platform: 'win32',
  });
  assert.equal(cleanX64Only.summary.errors, 0);
  assert.equal(cleanX64Only.summary.warnings, 0);
  assert.equal(cleanX64Only.summary.info, 3);

  // On macOS/Linux ARM64, win32-only herdr stays 'warn' (Rosetta 2 / Linux emulation warning)
  for (const plat of ['darwin', 'linux']) {
    const herdrNonWin = makeScannedX64Harness('herdr', plat);
    const nonWinDiag = computeInMemoryDoctorDiagnostics({
      harnesses: [herdrNonWin],
      platform: plat,
    });
    const item = nonWinDiag.items.find((it) => it.key === 'arch:herdr');
    assert.ok(item);
    assert.equal(item.severity, 'warn', `herdr x64 on ${plat}/arm64 must stay warn`);
    assert.notEqual(item.subtitle, 'x64-only', `herdr x64 on ${plat}/arm64 must not be labeled x64-only`);
  }
});

test('#735 TUI Doctor: renders info badge/inspector for x64-only without fake [f] check update hint', () => {
  const prevTheme = getTheme()?.id || 'copper-slate';
  const prevIcon = getIconMode() || 'unicode';
  try {
    setTheme('copper-slate');
    setIconMode('unicode');

    const herdrWin = makeScannedX64Harness('herdr', 'win32');
    const herdrItem = buildHarnessArchDoctorItem(herdrWin, { platform: 'win32' });
    assert.equal(herdrItem.severity, 'info');

    // Fallback item builder in TUI Doctor uses platform and classifies herdr as info
    const fallbackItems = getDoctorDisplayItems({
      platform: 'win32',
      harnesses: [herdrWin],
      artifacts: [],
      tabFilter: { doctor: 'all' },
      tabSort: { doctor: 'severity' },
    });
    assert.equal(fallbackItems.length, 1);
    assert.equal(fallbackItems[0].severity, 'info');
    assert.equal(fallbackItems[0].subtitle, 'x64-only');

    // Master list renders info arch badge (○ arch) instead of warning icon (⚠ arch)
    const state = {
      platform: 'win32',
      harnesses: [herdrWin],
      artifacts: [],
      tabFilter: { doctor: 'all' },
      tabSort: { doctor: 'severity' },
      selected: [0, 0, 0, 0],
      scroll: [0, 0, 0, 0],
      doctorDiagnostics: {
        items: [herdrItem],
        summary: { errors: 0, warnings: 0, info: 1, total: 1 },
      },
    };
    const masterLines = buildDoctorMasterPanel(state, 96, 18, {});
    const masterPlain = stripAnsi(masterLines.join('\n'));
    assert.ok(masterPlain.includes('○ arch'), `Expected info arch badge in master list:\n${masterPlain}`);
    assert.equal(masterPlain.includes('⚠ arch'), false, 'x64-only info finding must not show warning icon');

    // Inspector shows x64-only (emulated), Prism detail, and MUST NOT advertise [f] check update when cmd is null
    const inspLines = buildDoctorInspectorPanel(state, herdrItem, 64, 24);
    const inspPlain = stripAnsi(inspLines.join('\n'));
    const inspFlat = inspPlain.replace(/\s+/g, ' ');
    assert.ok(inspPlain.includes('x64-only (emulated)'), `Expected x64-only header tag:\n${inspPlain}`);
    assert.ok(inspFlat.includes('Prism') && inspFlat.includes('emulation'), `Expected Prism detail:\n${inspPlain}`);
    assert.equal(
      inspPlain.includes('check update'),
      false,
      `Inspector must not advertise [f] check update when fixArchAction.cmd is null:\n${inspPlain}`
    );

    // Actionable warn item still advertises [f] reinstall arm64 and arch mismatch tag
    const fixableItem = buildHarnessArchDoctorItem(
      {
        id: 'codex',
        name: 'Codex CLI',
        installed: true,
        arch: 'x64',
        hostArch: 'arm64',
        archStatus: 'emulated',
        archMismatch: true,
        activePath: '/usr/local/bin/codex',
        fixArchAction: {
          available: true,
          label: 'npm install -g --cpu=arm64 @openai/codex@latest',
          cmd: 'npm',
          args: ['install', '-g', '--cpu=arm64', '@openai/codex@latest'],
        },
      },
      { platform: 'darwin' }
    );
    const fixInspPlain = stripAnsi(buildDoctorInspectorPanel(state, fixableItem, 64, 24).join('\n'));
    assert.ok(fixInspPlain.includes('arch mismatch'), `Expected arch mismatch tag:\n${fixInspPlain}`);
    assert.ok(fixInspPlain.includes('reinstall arm64'), `Expected reinstall arm64 hint:\n${fixInspPlain}`);

    // Incompatible error item renders error header and badge
    const errItem = buildDesktopArchDoctorItem(
      {
        id: 'legacy-app',
        name: 'Legacy App',
        arch: 'ppc',
        hostArch: 'arm64',
        archStatus: 'incompatible',
        archMismatch: true,
        installPath: '/Applications/Legacy.app',
      },
      { platform: 'darwin' }
    );
    assert.equal(errItem.severity, 'error');
    const errInspPlain = stripAnsi(buildDoctorInspectorPanel(state, errItem, 64, 24).join('\n'));
    assert.ok(errInspPlain.includes('incompatible arch'), `Expected incompatible arch tag:\n${errInspPlain}`);
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
  }
});

test('#735 buildTier3RemediationSteps: gives upstream-waiting guidance for x64-only info and keeps reinstall steps for warn/error', () => {
  const herdrWin = makeScannedX64Harness('herdr', 'win32');
  const herdrItem = buildHarnessArchDoctorItem(herdrWin, { platform: 'win32' });
  const x64OnlySteps = buildTier3RemediationSteps(herdrItem);
  assert.ok(x64OnlySteps.length >= 2);
  assert.match(x64OnlySteps.join(' '), /x64-only|no immediate action/i);
  assert.match(x64OnlySteps.join(' '), /upstream/i);

  const actionableWarnItem = buildHarnessArchDoctorItem(
    {
      id: 'claude',
      name: 'Claude Code',
      installed: true,
      arch: 'x64',
      hostArch: 'arm64',
      archStatus: 'emulated',
      archMismatch: true,
      activePath: '/usr/local/bin/claude',
    },
    { platform: 'darwin' }
  );
  const warnSteps = buildTier3RemediationSteps(actionableWarnItem);
  assert.match(warnSteps.join(' '), /Reinstall the native host-architecture build/i);

  // An item already classified as 'warn' (e.g. Herdr on darwin/arm64) must keep reinstall steps even when evaluated with win32 opts
  const herdrDarwinWarn = buildHarnessArchDoctorItem(makeScannedX64Harness('herdr', 'darwin'), { platform: 'darwin' });
  assert.equal(herdrDarwinWarn.severity, 'warn');
  assert.equal(isX64OnlyArchFinding(herdrDarwinWarn, { platform: 'win32' }), false);
  const darwinWarnSteps = buildTier3RemediationSteps(herdrDarwinWarn);
  assert.match(darwinWarnSteps.join(' '), /Reinstall the native host-architecture build/i);
});

test('#735 buildDoctorReport: emits [INFO] and 0 warning(s) for Herdr x64-only on Windows ARM64', () => {
  const herdrWin = makeScannedX64Harness('herdr', 'win32');
  const diag = computeInMemoryDoctorDiagnostics({
    harnesses: [herdrWin],
    platform: 'win32',
  });
  const md = buildDoctorReport({
    appVersion: '2.15.0',
    platform: 'win32',
    arch: 'arm64',
    harnesses: [herdrWin],
    diagnostics: diag,
  });
  assert.match(md, /0 error\(s\), 0 warning\(s\), 1 info/);
  assert.match(md, /\*\*\[INFO\]\*\* `arch` Herdr TUI · x64 on arm64/);
  assert.equal(md.includes('**[WARN]** `arch` Herdr TUI'), false);
});
