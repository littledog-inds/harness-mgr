import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandTsconfigPattern, typecheckedFiles } from '../helpers/typecheck-coverage.js';

import * as doctor from '../../src/doctor.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { createKeypressHandler, doctorItemAllowsAddPath } from '../../src/tui/keypress.js';
import { handleFilterInputKeypress, handleLifecycleKeypress } from '../../src/tui/keypress/global.js';
import { handleHelpModalKeypress } from '../../src/tui/keypress/simple-modals.js';
import { doctorItemAllowsAddPath as doctorTabAllowsAddPath } from '../../src/tui/keypress/doctor-tab.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Public surface of src/doctor.js before the #271 split (v2.9.1). The barrel must keep it byte-for-byte.
const EXPECTED_DOCTOR_EXPORTS = [
  'CLAUDE_IMPORT_MAX_HOPS',
  'CLAUDE_MD_MAX_BYTES',
  'CLAUDE_MD_WARN_LINES',
  'CLAUDE_MEMORY_MAX_BYTES',
  'CLAUDE_MEMORY_MAX_LINES',
  'CLAUDE_SUB_RULE_MAX_CHARS',
  'CORE_TOOLCHAINS',
  'DEFAULT_CACHE_BLOAT_BYTES',
  'DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES',
  'DEFAULT_CODEX_TURN_DIFF_REF_WARN_COUNT',
  'DEFAULT_STATE_BLOAT_ERROR_BYTES',
  'DEFAULT_STATE_BLOAT_WARN_BYTES',
  'DOCTOR_KIND_META',
  'FIX_TIER_BY_KIND',
  'KIND_RANK',
  'MAX_CONFIG_VALIDATION_BYTES',
  'PROVIDER_OVERRIDE_ENV_VARS',
  'SKILL_MD_BODY_MAX_LINES',
  'STANDARD_AUTH_ENV_VARS',
  'TIER3_FILE_BACKED_PREVIEW_KINDS',
  'TIER3_STANDARDIZED_KINDS',
  'attachLiveProbeResults',
  'buildCleanupCommandsForInstall',
  'buildDoctorReport',
  'buildRedactedDoctorHandoffPrompt',
  'buildRedactedDoctorPreview',
  'buildTier3RemediationSteps',
  'checkAuthPresence',
  'checkCacheAndLocks',
  'checkConfigSecurity',
  'checkEcosystemHealth',
  'checkHmInstallHygiene',
  'checkInstructionAndRulesHygiene',
  'checkNpmAllowScriptsHygiene',
  'checkPathAndToolchains',
  'deriveNpmGlobalPackageAndPrefix',
  'deriveVerifiedBrewBinary',
  'detectCloudSyncProvider',
  'detectInstallModeNonblocking',
  'getBatchNativeDoctorTargets',
  'getDoctorKindCategory',
  'getDoctorKindRank',
  'getFixTierBadge',
  'getFixTierForKind',
  'getItemFixTier',
  'getTier3RemediationContract',
  'hasVerifiedReleaseMarkerNonblocking',
  'isMacCryptexPath',
  'isOwnedPosixWrapperContent',
  'isOwnedWindowsShimFile',
  'isReleaseDirSafeForRecursiveCleanup',
  'isTrustedStaleLockPath',
  'isWslUncPath',
  'redactReportText',
  'runDoctorDiagnostics',
  'stripJsoncComments',
  'summarizeFixTiers',
  'validateConfigSyntax',
  'validateTomlSyntax',
  'validateYamlSyntax',
];

// Public keys (and key order) returned by createTuiActions before the #271 split.
const EXPECTED_ACTION_KEYS = [
  'buildModalBundle',
  'buildTextModalBundle',
  'buildModalTroubleshootContext',
  'buildTextModalTroubleshootContext',
  'openTroubleshootAgentPicker',
  'openDedupePicker',
  'openHmShadowedPicker', 'openPathShadowModal', 'runPathShadowOption', 'openSkillDriftModal', 'runSkillDriftOption', 'shellProfileDiff', 'shellProfileHistory', 'shellProfileRestore',
  'openReleaseNotesModal',
  'openSessionsMenu',
  'showErrorDetails',
  'inspectMultiCopyEntries',
  'getMultiCopyEntries',
  'summarizeCompanionDiff',
  'buildDiffModalForItem',
  'buildInstalledEcoPreviewItem',
  'openSkillInDoctor',
  'previewEcosystemItem',
  'previewDoctorMetadataModal',
  'previewDoctorItem',
  'askAgentForDoctorItem',
  'confirmFixArch',
  'confirmAddDirToPath',
  'confirmAddToPath',
  'jumpToDiscoverForInstall',
  'confirmRemoveSkillCopy',
  'validateSafeStaleLockPath',
  'confirmRemoveStaleLock',
  'confirmPruneHarnessCache',
  'confirmApplyDoctorItemFix',
  'confirmFixAllSafeAutoDoctorItems',
  'runBatchNativeDoctors',
  'copyRedactedDoctorReport',
  'openDoctorFixAuditModal',
  'toggleDoctorBatchSelectCurrent',
  'toggleDoctorBatchSelectAllFixable',
  'openDoctorBatchGroupPicker',
  'confirmApplySelectedDoctorBatch',
  'exportDoctorBundleAction',
  'openDoctorExportBundleMenu',
  'confirmInstallDiscoverItem',
  'confirmUninstallItem',
  'confirmInstallDiscoverInWsl',
  'toggleDesktopDetection',
  'scanTargetWslDistro',
  'confirmStopWsl',
  'confirmSelfUpdate',
  'openThemeSelector',
  'openSettingsModal',
  'openWelcomeModal',
  'openAdvisorModal',
  'getAdvisorCallbacks',
  'dismissAdvisorNoticeAction',
  'scrollDetailPopup',
  'openDetailPopup',
  'copySelectedItemPrimaryTarget',
  'openCommandPalette',
  'openNoticesModal',
  'openBackupsModal',
  'openCompareModal',
  'loadCompareTarget',
  'refreshCompareModal',
  'exportCompareModalManifest',
  'confirmApplyCompareSelection',
  'createManualBackupAction',
  'toggleBackupPinAction',
  'openBackupSnapshotFiles',
  'openBackupFileDiff',
  'confirmRestoreBackup',
  'startBackupNotePrompt',
  'startBackupExportPrompt',
  'cancelBackupPrompt',
  'submitBackupExportAction',
  'confirmDeleteBackup',
  'confirmPruneBackups',
  'hydrateTimelineDeltas',
  'refreshActiveDiffPreview',
  'loadSnapshotPreview',
  'stepBackupSnapshotAction',
  'cycleTimelineFilterAction',
  'toggleChangedOnlyAction',
  'toggleDiffModeAction',
  'toggleCompareMarkAction',
  'openFileHistoryAction',
  'refreshHistoryDiffPreview',
  'jumpFileChangeAction',
  'undoLatestPreOpAction',
  'toggleBatchSelectCurrent',
  'confirmBatchUpdateInstalled',
  'confirmBatchInstallDiscover',
  'previewThemeIndex',
  'saveSelectedTheme',
  'cancelThemeSelector',
  'normalizeSectionFilter',
  'switchToTab',
  'toggleViewModeAction',
  'toggleDensityAction',
  'toggleReducedMotionAction',
  'cycleIconModeAction',
  'getWelcomeCallbacks',
  'toggleMouseAction',
  'getSettingsCallbacks',
  'getCommandPaletteActions',
  'refreshLiveMuxPanes',
  'focusSelectedMuxPane',
  'peekSelectedMuxPane',
  'launchHarnessItem',
  'openAboutModal',
  'runAboutAction',
  'openAboutLink',
  'confirmCaptureReproBundle',
  'runReproBundleCaptureAsync',
];

const DOCTOR_SUBMODULE_HOME = {
  validateConfigSyntax: 'syntax.js',
  validateTomlSyntax: 'toml.js',
  validateYamlSyntax: 'yaml.js',
  checkEcosystemHealth: 'ecosystem-health.js',
  checkCacheAndLocks: 'locks-cache.js',
  isTrustedStaleLockPath: 'locks-cache.js',
  checkPathAndToolchains: 'toolchains.js',
  checkHmInstallHygiene: 'installs.js',
  buildCleanupCommandsForInstall: 'install-cleanup.js',
  isOwnedWindowsShimFile: 'install-inspect.js',
  checkAuthPresence: 'auth.js',
  checkConfigSecurity: 'security.js',
  checkInstructionAndRulesHygiene: 'instructions.js',
  checkNpmAllowScriptsHygiene: 'npm-scripts.js',
  runDoctorDiagnostics: 'diagnostics.js',
  attachLiveProbeResults: 'diagnostics.js',
  buildDoctorReport: 'report.js',
  redactReportText: 'report.js',
  MAX_CONFIG_VALIDATION_BYTES: 'constants.js',
};

function listJs(relDir) {
  return fs
    .readdirSync(path.join(REPO_ROOT, relDir))
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => `${relDir}/${name}`);
}

function readRel(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function findImportCycles(files) {
  const fileSet = new Set(files);
  const graph = new Map();
  for (const rel of files) {
    const abs = path.join(REPO_ROOT, rel);
    const deps = new Set();
    const re = /(?:import|export)\s+[^'"]*?from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(readRel(rel))) !== null) {
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs), m[1])).replace(/\\/g, '/');
      if (fileSet.has(target)) deps.add(target);
    }
    graph.set(rel, [...deps]);
  }
  const visiting = new Set();
  const visited = new Set();
  const cycles = [];
  const dfs = (node, stack) => {
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (visiting.has(dep)) cycles.push([...stack, dep].join(' -> '));
      else if (!visited.has(dep)) dfs(dep, [...stack, dep]);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const rel of files) if (!visited.has(rel)) dfs(rel, [rel]);
  return cycles;
}

function makeKeypressCtx(stateOverrides = {}, coreOverrides = {}) {
  const calls = { render: 0, exit: [] };
  const state = { filter: '', filtering: false, tab: 0, ...stateOverrides };
  const core = {
    render: () => {
      calls.render += 1;
    },
    triggerExit: (code) => calls.exit.push(code),
    isSmallTerminal: () => false,
    ...coreOverrides,
  };
  return { ctx: { state, runtime: {}, services: {}, core, actions: {}, actionMenu: {} }, state, calls };
}

test('#271: src/doctor.js is a thin barrel that keeps the exact pre-split public API', async () => {
  assert.deepEqual(Object.keys(doctor).sort(), [...EXPECTED_DOCTOR_EXPORTS].sort());

  const barrelSrc = readRel('src/doctor.js');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'barrel must not define functions');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'barrel must not define bindings');
  assert.ok(barrelSrc.split('\n').length < 150, 'barrel stays thin');

  for (const [name, file] of Object.entries(DOCTOR_SUBMODULE_HOME)) {
    const mod = await import(`../../src/doctor/${file}`);
    assert.ok(name in mod, `src/doctor/${file} must export ${name}`);
    assert.strictEqual(doctor[name], mod[name], `doctor.${name} must be the src/doctor/${file} implementation`);
  }
});

test('#271: no doctor submodule is a monolith and the doctor module graph has no import cycles', () => {
  const submodules = listJs('src/doctor');
  assert.ok(submodules.length >= 15, 'doctor is split into focused submodules');
  for (const rel of submodules) {
    const lines = readRel(rel).split('\n').length;
    assert.ok(lines <= 1500, `${rel} has ${lines} lines (cap 1500)`);
  }
  assert.deepEqual(findImportCycles(['src/doctor.js', ...submodules]), []);
});

test('#271: checkInstructionAndRulesHygiene keeps its result contract after the phase split', () => {
  const empty = doctor.checkInstructionAndRulesHygiene({});
  assert.deepEqual(empty, { items: [] });
  assert.notStrictEqual(doctor.checkInstructionAndRulesHygiene({}).items, empty.items, 'each call owns a fresh items array');
  assert.deepEqual(doctor.checkInstructionAndRulesHygiene(), { items: [] });
  assert.deepEqual(doctor.checkInstructionAndRulesHygiene({ homeDir: '   ', cwd: '' }), { items: [] });

  const src = readRel('src/doctor/instructions.js');
  const body = src.slice(src.indexOf('export function checkInstructionAndRulesHygiene'));
  const fnLines = body.slice(0, body.indexOf('\n}\n') + 2).split('\n').length;
  assert.ok(fnLines <= 40, `checkInstructionAndRulesHygiene orchestrator is ${fnLines} lines (was 1,218)`);
});

test('#271: createTuiActions composes domain controllers and keeps the exact public action surface', () => {
  const state = { detailPopup: { scroll: 0 } };
  const runtime = { lastHitMap: { detailPopupMaxScroll: 5 } };
  const actions = createTuiActions({ state, runtime, services: {}, core: {} });

  assert.deepEqual(Object.keys(actions), EXPECTED_ACTION_KEYS);
  for (const key of EXPECTED_ACTION_KEYS) assert.equal(typeof actions[key], 'function', `actions.${key}`);

  // Controllers read the shared context object, not module-level state.
  actions.scrollDetailPopup(3);
  assert.equal(state.detailPopup.scroll, 3);
  actions.scrollDetailPopup(99);
  assert.equal(state.detailPopup.scroll, 5);

  const other = createTuiActions({ state: { detailPopup: { scroll: 0 } }, runtime, services: {}, core: {} });
  assert.notStrictEqual(other.scrollDetailPopup, actions.scrollDetailPopup, 'each aggregate owns its controllers');
  other.scrollDetailPopup(1);
  assert.equal(state.detailPopup.scroll, 5, 'a second aggregate never touches the first context');
});

test('#271: action controllers reach each other through the late-bound aggregate', () => {
  let rendered = 0;
  const state = { tab: 0, filter: '', filtering: true };
  const actions = createTuiActions({
    state,
    runtime: {},
    services: {},
    core: {
      render: () => {
        rendered += 1;
      },
    },
  });
  // getCommandPaletteActions (modals controller) hands out actions owned by the settings/backup/system controllers.
  const palette = actions.getCommandPaletteActions();
  assert.equal(typeof palette, 'object');
  assert.ok(Object.keys(palette).length > 10);
  for (const [name, fn] of Object.entries(palette)) assert.equal(typeof fn, 'function', `palette action ${name}`);
  assert.equal(rendered, 0, 'building the palette action map has no side effects');
});

test('#271: action and keypress controllers live in per-domain modules with no import cycles', () => {
  const actionFiles = listJs('src/tui/actions');
  const keypressFiles = listJs('src/tui/keypress');
  assert.ok(actionFiles.length >= 8, 'createTuiActions is split by domain');
  assert.ok(keypressFiles.length >= 8, 'createKeypressHandler is split by modal/tab');

  assert.ok(readRel('src/tui/actions.js').split('\n').length < 200, 'src/tui/actions.js is a thin aggregate');
  assert.ok(readRel('src/tui/keypress.js').split('\n').length < 200, 'src/tui/keypress.js is a thin dispatcher');
  for (const rel of [...actionFiles, ...keypressFiles]) {
    const lines = readRel(rel).split('\n').length;
    assert.ok(lines <= 800, `${rel} has ${lines} lines (cap 800)`);
  }

  const tuiFiles = ['src/tui.js', ...listJs('src/tui'), ...actionFiles, ...keypressFiles];
  assert.deepEqual(findImportCycles(tuiFiles), []);

  for (const rel of tuiFiles) {
    assert.doesNotMatch(readRel(rel), /fallbackIsTrustedStaleLockPath/, `${rel} must not keep the unreachable lock-path fallback`);
  }
});

test('#271: keypress controllers are standalone functions over an explicit context', async () => {
  assert.strictEqual(doctorItemAllowsAddPath, doctorTabAllowsAddPath);
  assert.equal(doctorItemAllowsAddPath({ kind: 'path-missing' }), true);
  assert.equal(doctorItemAllowsAddPath({ kind: 'path-pending-restart' }), false);
  assert.equal(doctorItemAllowsAddPath(null), false);

  const typing = makeKeypressCtx({ filter: 'ab', filtering: true });
  assert.equal(await handleFilterInputKeypress(typing.ctx, 'c', {}), true);
  assert.equal(typing.state.filter, 'abc');
  assert.equal(await handleFilterInputKeypress(typing.ctx, '', { name: 'backspace' }), true);
  assert.equal(typing.state.filter, 'ab');
  assert.equal(await handleFilterInputKeypress(typing.ctx, '', { name: 'escape' }), true);
  assert.deepEqual([typing.state.filter, typing.state.filtering], ['', false]);
  assert.equal(typing.calls.render, 3);

  const exited = makeKeypressCtx();
  exited.ctx.runtime.exited = true;
  assert.equal(await handleLifecycleKeypress(exited.ctx, 'q', {}), true, 'an exited TUI consumes every key');
  assert.deepEqual(exited.calls.exit, []);

  const ctrlC = makeKeypressCtx();
  assert.equal(await handleLifecycleKeypress(ctrlC.ctx, '\x03', { ctrl: true, name: 'c' }), true);
  assert.deepEqual(ctrlC.calls.exit, [0]);

  const idle = makeKeypressCtx();
  assert.equal(await handleLifecycleKeypress(idle.ctx, 'j', { name: 'j' }), false, 'ordinary keys fall through');

  const help = makeKeypressCtx({ showHelp: true, helpScroll: 0 });
  help.ctx.runtime.lastHitMap = {};
  assert.equal(await handleHelpModalKeypress(help.ctx, '', { name: 'escape' }), true);
  assert.equal(help.state.showHelp, false);
});

test('#271: the dispatcher routes filter input, modals, and global keys in the original order', async () => {
  // Filter typing wins while no modal is open: "q" is text, not quit.
  const filtering = makeKeypressCtx({ filter: '', filtering: true });
  const typeKey = createKeypressHandler(filtering.ctx);
  assert.equal(await typeKey('q', { name: 'q' }), undefined);
  assert.equal(filtering.state.filter, 'q');
  assert.deepEqual(filtering.calls.exit, []);

  // A modal on top takes the key before filter typing and before global shortcuts.
  const modal = makeKeypressCtx({ filter: '', filtering: true, showHelp: true, helpScroll: 0 });
  modal.ctx.runtime.lastHitMap = {};
  await createKeypressHandler(modal.ctx)('', { name: 'escape' });
  assert.equal(modal.state.showHelp, false);
  assert.equal(modal.state.filtering, true, 'Escape closed the help overlay, not the filter');

  // With nothing open, the global shortcut runs.
  const idle = makeKeypressCtx();
  await createKeypressHandler(idle.ctx)('q', { name: 'q' });
  assert.deepEqual(idle.calls.exit, [0]);

  // Ctrl+C is handled before any modal.
  const busy = makeKeypressCtx({ showHelp: true });
  await createKeypressHandler(busy.ctx)('\x03', { ctrl: true, name: 'c' });
  assert.deepEqual(busy.calls.exit, [0]);
  assert.equal(busy.state.showHelp, true);
});

test('#271: jsconfig.typecheck.json type-checks every new doctor and TUI submodule', () => {
  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  const expected = [
    'src/doctor.js',
    ...listJs('src/doctor'),
    'src/tui/actions.js',
    ...listJs('src/tui/actions'),
    'src/tui/keypress.js',
    ...listJs('src/tui/keypress'),
  ];
  for (const rel of expected) assert.ok(checked.has(rel), `jsconfig.typecheck.json must include ${rel}`);
  for (const rel of tcConfig.include) {
    assert.ok(expandTsconfigPattern(REPO_ROOT, rel).length > 0, `jsconfig.typecheck.json includes missing file ${rel}`);
  }
});

test('#271: pruned dead exports stay removed', async () => {
  const pruned = [
    ['../../src/cli/config.js', ['PURGE_OWNED_FILES', 'PURGE_OWNED_DIRS']],
    ['../../src/live-probes.js', ['TIER1_HARNESS_IDS']],
    ['../../src/mux/detect.js', ['MUX_BACKENDS']],
    ['../../src/mux/herdr.js', ['parseHerdrPanesOutput']],
    ['../../src/platform.js', ['resetLegacyMigrationCache']],
    ['../../src/sessions.js', ['resumeSession']],
    ['../../src/themes.js', ['resolveTheme']],
  ];
  for (const [spec, names] of pruned) {
    const mod = await import(spec);
    for (const name of names) assert.equal(name in mod, false, `${spec} must not export ${name}`);
  }
});
