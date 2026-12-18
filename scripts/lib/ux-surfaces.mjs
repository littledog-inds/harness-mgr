// Central UX surface registry & static TUI coverage contract scanner (#755).
// Every TUI tab, modal, Enter action menu, More-options submenu, picker, empty state,
// warning state, and error state is declared here with its deterministic fixture and route.
// Zero runtime dependencies (Node >= 20, ESM).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const UX_FIXTURES = Object.freeze([
  'default',
  'empty',
  'error',
  '50-item',
  'bloated-skill',
  'outdated-runtime',
]);

export const UX_SURFACE_KINDS = Object.freeze([
  'tab',
  'modal',
  'action-menu',
  'submenu',
  'picker',
  'empty-state',
  'error-state',
  'warning-state',
  'stress-state',
]);

/**
 * Helper to freeze one surface entry with normalized fields.
 * @param {Record<string, any>} def
 */
function surface(def) {
  return Object.freeze({
    id: def.id,
    kind: def.kind,
    fixture: def.fixture || 'default',
    routeKeys: Object.freeze(Array.isArray(def.routeKeys) ? [...def.routeKeys] : []),
    tab: def.tab || null,
    modal: def.modal || null,
    modalId: def.modalId || null,
    seedModal: def.seedModal || null,
    openers: Object.freeze(Array.isArray(def.openers) ? [...def.openers] : []),
    renderers: Object.freeze(Array.isArray(def.renderers) ? [...def.renderers] : []),
    keypressFiles: Object.freeze(Array.isArray(def.keypressFiles) ? [...def.keypressFiles] : []),
    expectedKeypressesToFix: typeof def.expectedKeypressesToFix === 'number' ? def.expectedKeypressesToFix : null,
  });
}

/**
 * Canonical registry of every TUI screen, modal, action menu, submenu, picker, empty state,
 * error state, warning state, and stress state.
 * Note: live-host `ps` and `remote-info` RPC names are intentionally omitted from `modal` so
 * gallery runs never expose real host processes or connection details; the offline `processes`
 * and `text` surfaces use deterministic sandboxed fixture data instead.
 */
export const UX_SURFACES = Object.freeze([
  // 1. Primary Tabs (4)
  surface({
    id: 'installed',
    kind: 'tab',
    tab: 'installed',
    fixture: 'default',
    routeKeys: ['1'],
    keypressFiles: ['src/tui/keypress/installed-tab.js'],
    expectedKeypressesToFix: 1,
  }),
  surface({
    id: 'discover',
    kind: 'tab',
    tab: 'discover',
    fixture: 'default',
    routeKeys: ['2'],
    keypressFiles: ['src/tui/keypress/discover-tab.js'],
    expectedKeypressesToFix: 1,
  }),
  surface({
    id: 'doctor',
    kind: 'tab',
    tab: 'doctor',
    fixture: 'default',
    routeKeys: ['3'],
    keypressFiles: ['src/tui/keypress/doctor-tab.js'],
    expectedKeypressesToFix: 1,
  }),
  surface({
    id: 'ecosystem',
    kind: 'tab',
    tab: 'ecosystem',
    fixture: 'default',
    routeKeys: ['4'],
    keypressFiles: ['src/tui/keypress/ecosystem-tab.js'],
    expectedKeypressesToFix: 1,
  }),

  // 2. Core Modals (covering every MODAL_PRECEDENCE entry in src/tui/state.js)
  surface({
    id: 'help',
    kind: 'modal',
    modal: 'help',
    modalId: 'help',
    fixture: 'default',
    routeKeys: ['?'],
    openers: ['openHelp'],
    renderers: ['buildHelpOverlay'],
    keypressFiles: ['src/tui/keypress/simple-modals.js'],
  }),
  surface({
    id: 'about',
    kind: 'modal',
    modalId: 'about',
    fixture: 'default',
    routeKeys: ['?', 'a'],
    openers: ['openAboutModal', 'openAbout'],
    renderers: ['buildAboutModal'],
    keypressFiles: ['src/tui/keypress/simple-modals.js'],
  }),
  surface({
    id: 'settings',
    kind: 'modal',
    modal: 'settings',
    modalId: 'settings',
    fixture: 'default',
    routeKeys: [','],
    openers: ['openSettingsModal'],
    renderers: ['buildSettingsModal'],
    keypressFiles: ['src/tui/keypress/simple-modals.js'],
  }),
  surface({
    id: 'advisor',
    kind: 'modal',
    modalId: 'advisor',
    fixture: 'default',
    seedModal: 'advisor',
    routeKeys: [],
    openers: ['openAdvisorModal'],
    renderers: ['buildAdvisorModal'],
    keypressFiles: ['src/tui/keypress/simple-modals.js'],
  }),
  surface({
    id: 'theme',
    kind: 'modal',
    modal: 'theme',
    modalId: 'theme',
    fixture: 'default',
    routeKeys: ['t'],
    openers: ['openThemeSelector'],
    renderers: ['buildThemeModal'],
    keypressFiles: ['src/tui/keypress/simple-modals.js'],
  }),
  surface({
    id: 'palette',
    kind: 'modal',
    modal: 'palette',
    modalId: 'palette',
    fixture: 'default',
    routeKeys: [':'],
    openers: ['openCommandPalette'],
    renderers: ['buildCommandPaletteModal'],
    keypressFiles: ['src/tui/keypress/simple-modals.js'],
  }),
  surface({
    id: 'notices',
    kind: 'modal',
    modal: 'notices',
    modalId: 'notices',
    fixture: 'default',
    routeKeys: ['N'],
    openers: ['openNoticesModal'],
    renderers: ['buildNoticesModal'],
    keypressFiles: ['src/tui/keypress/list-modals.js'],
  }),
  surface({
    id: 'backup',
    kind: 'modal',
    modal: 'backup',
    modalId: 'backup',
    fixture: 'default',
    routeKeys: ['b'],
    openers: ['openBackupsModal', 'openBackupSnapshotFiles', 'openBackupFileDiff'],
    renderers: ['renderBackupModal'],
    keypressFiles: ['src/tui/keypress/backup-modal.js'],
  }),
  surface({
    id: 'bug-report',
    kind: 'modal',
    modal: 'bug-report',
    modalId: 'bugReport',
    fixture: 'default',
    routeKeys: ['!'],
    openers: ['openBugReportForActiveContext'],
    renderers: ['renderBugReportModal'],
    keypressFiles: ['src/tui/keypress/bug-report-modal.js'],
  }),
  surface({
    id: 'welcome',
    kind: 'modal',
    modalId: 'welcome',
    fixture: 'empty',
    seedModal: 'welcome',
    routeKeys: [],
    openers: ['openWelcomeModal', 'openWelcome'],
    renderers: ['buildWelcomeModal'],
    keypressFiles: ['src/tui/keypress/simple-modals.js'],
  }),
  surface({
    id: 'processes',
    kind: 'modal',
    modalId: 'processes',
    fixture: 'default',
    seedModal: 'processes',
    routeKeys: [],
    openers: ['openProcessesModal'],
    renderers: ['buildProcessesModal'],
    keypressFiles: ['src/tui/keypress/list-modals.js'],
  }),
  surface({
    id: 'detail-popup',
    kind: 'modal',
    tab: 'installed',
    modalId: 'detailPopup',
    fixture: 'default',
    routeKeys: ['space'],
    openers: ['openDetailPopup'],
    renderers: ['buildDetailPopupPlainText', 'buildDetailPopupFooter'],
    keypressFiles: ['src/tui/keypress/run-modal.js'],
  }),
  surface({
    id: 'confirm',
    kind: 'modal',
    tab: 'discover',
    modalId: 'confirm',
    fixture: 'default',
    routeKeys: ['i'],
    openers: ['confirmInstallDiscoverItem', 'openDoctorRollbackModal'],
    renderers: ['buildConfirmModal'],
    keypressFiles: ['src/tui/keypress/list-modals.js'],
    expectedKeypressesToFix: 1,
  }),
  surface({
    id: 'text-preview',
    kind: 'modal',
    modalId: 'text',
    fixture: 'default',
    seedModal: 'text',
    routeKeys: [],
    openers: ['openReleaseNotesModal', 'openRedactedBundleModal'],
    renderers: ['renderTextModal', 'buildManualGuidanceModal', 'buildDoctorFixAuditModal'],
    keypressFiles: ['src/tui/keypress/viewer-modals.js'],
  }),
  surface({
    id: 'run-log',
    kind: 'modal',
    modalId: 'modal',
    fixture: 'error',
    seedModal: 'runLog',
    routeKeys: [],
    openers: ['runInModal'],
    renderers: ['renderLogModal'],
    keypressFiles: ['src/tui/keypress/run-modal.js'],
  }),
  surface({
    id: 'diff-modal',
    kind: 'modal',
    modalId: 'diff',
    fixture: 'bloated-skill',
    seedModal: 'diff',
    routeKeys: [],
    openers: ['buildDiffModalForItem'],
    renderers: ['renderDiffModal'],
    keypressFiles: ['src/tui/keypress/viewer-modals.js'],
  }),
  surface({
    id: 'compare-modal',
    kind: 'modal',
    modalId: 'compare',
    fixture: 'default',
    seedModal: 'compare',
    routeKeys: [],
    openers: ['openCompareModal'],
    renderers: ['renderCompareModal', 'renderCompareOverlay'],
    keypressFiles: ['src/tui/keypress/compare-modal.js'],
  }),
  surface({
    id: 'skill-drift',
    kind: 'modal',
    modalId: 'skillDrift',
    fixture: 'bloated-skill',
    seedModal: 'skillDrift',
    routeKeys: [],
    openers: ['openSkillDriftModal'],
    renderers: ['buildSkillDriftModal'],
    keypressFiles: ['src/tui/keypress/skill-drift-modal.js'],
    expectedKeypressesToFix: 1,
  }),
  surface({
    id: 'path-shadow',
    kind: 'warning-state',
    modalId: 'pathShadow',
    fixture: 'outdated-runtime',
    seedModal: 'pathShadow',
    routeKeys: [],
    openers: ['openPathShadowModal', 'openDoctorOnShadow'],
    renderers: ['buildPathShadowModal'],
    keypressFiles: ['src/tui/keypress/path-shadow-modal.js'],
    expectedKeypressesToFix: 1,
  }),

  // 3. Enter Action Menus & More-Options Submenus (#751)
  surface({
    id: 'action-menu-installed',
    kind: 'action-menu',
    tab: 'installed',
    modalId: 'actionMenu',
    fixture: 'default',
    routeKeys: ['enter'],
    openers: ['openActionMenu', 'openSessionsMenu'],
    renderers: ['buildActionMenuModal'],
    keypressFiles: ['src/tui/keypress/list-modals.js'],
    expectedKeypressesToFix: 2,
  }),
  surface({
    id: 'action-menu-more-installed',
    kind: 'submenu',
    tab: 'installed',
    modalId: 'actionMenu',
    fixture: 'default',
    routeKeys: ['enter', 'm'],
    openers: ['openMoreOptions'],
    renderers: ['buildActionMenuModal'],
    keypressFiles: ['src/tui/keypress/list-modals.js'],
    expectedKeypressesToFix: 3,
  }),
  surface({
    id: 'action-menu-discover',
    kind: 'action-menu',
    tab: 'discover',
    modalId: 'actionMenu',
    fixture: 'default',
    routeKeys: ['enter'],
    openers: ['openActionMenu', 'openDiscoverFeedsModal'],
    renderers: ['buildActionMenuModal'],
    keypressFiles: ['src/tui/keypress/list-modals.js'],
    expectedKeypressesToFix: 2,
  }),
  surface({
    id: 'action-menu-doctor',
    kind: 'action-menu',
    tab: 'doctor',
    modalId: 'actionMenu',
    fixture: 'outdated-runtime',
    routeKeys: ['enter'],
    openers: ['openActionMenu', 'openDoctorBatchGroupPicker', 'openDoctorExportBundleMenu'],
    renderers: ['buildActionMenuModal'],
    keypressFiles: ['src/tui/keypress/list-modals.js'],
    expectedKeypressesToFix: 2,
  }),
  surface({
    id: 'action-menu-more-doctor',
    kind: 'submenu',
    tab: 'doctor',
    modalId: 'actionMenu',
    fixture: 'outdated-runtime',
    routeKeys: ['enter', 'm'],
    openers: ['openMoreOptions'],
    renderers: ['buildActionMenuModal'],
    keypressFiles: ['src/tui/keypress/list-modals.js'],
    expectedKeypressesToFix: 3,
  }),
  surface({
    id: 'action-menu-ecosystem',
    kind: 'action-menu',
    tab: 'ecosystem',
    modalId: 'actionMenu',
    fixture: 'default',
    routeKeys: ['enter'],
    openers: ['openActionMenu', 'openEcosystemItemTarget', 'buildEcosystemActionMenu'],
    renderers: ['buildActionMenuModal'],
    keypressFiles: ['src/tui/keypress/list-modals.js'],
    expectedKeypressesToFix: 2,
  }),

  // 4. Pickers (#752 Ask Agent picker + Dedupe / Shadowed picker)
  surface({
    id: 'ask-agent-picker',
    kind: 'picker',
    modalId: 'actionMenu',
    fixture: 'outdated-runtime',
    seedModal: 'askAgentPicker',
    routeKeys: [],
    openers: ['openTroubleshootAgentPicker', 'openAgentMenu'],
    renderers: ['buildActionMenuModal'],
    keypressFiles: ['src/tui/keypress/list-modals.js'],
    expectedKeypressesToFix: 2,
  }),
  surface({
    id: 'dedupe-picker',
    kind: 'picker',
    modalId: 'picker',
    fixture: 'bloated-skill',
    seedModal: 'picker',
    routeKeys: [],
    openers: ['openDedupePicker', 'openHmShadowedPicker'],
    renderers: ['buildDedupePickerModal'],
    keypressFiles: ['src/tui/keypress/list-modals.js'],
    expectedKeypressesToFix: 2,
  }),

  // 5. Empty, Error, Warning, and 50-item Stress States
  surface({
    id: 'installed-empty',
    kind: 'empty-state',
    tab: 'installed',
    fixture: 'empty',
    routeKeys: ['1'],
  }),
  surface({
    id: 'doctor-empty',
    kind: 'empty-state',
    tab: 'doctor',
    fixture: 'empty',
    routeKeys: ['3'],
  }),
  surface({
    id: 'ecosystem-empty',
    kind: 'empty-state',
    tab: 'ecosystem',
    fixture: 'empty',
    routeKeys: ['4'],
  }),
  surface({
    id: 'installed-error',
    kind: 'error-state',
    tab: 'installed',
    fixture: 'error',
    routeKeys: ['1'],
  }),
  surface({
    id: 'doctor-error',
    kind: 'error-state',
    tab: 'doctor',
    fixture: 'error',
    routeKeys: ['3'],
    expectedKeypressesToFix: 1,
  }),
  surface({
    id: 'error-inbox',
    kind: 'error-state',
    modalId: 'bugReport',
    fixture: 'error',
    seedModal: 'errorInbox',
    routeKeys: [],
    openers: ['openRecordedErrors'],
    renderers: ['renderErrorInboxView'],
    keypressFiles: ['src/tui/keypress/error-inbox.js'],
  }),
  surface({
    id: 'installed-50-items',
    kind: 'stress-state',
    tab: 'installed',
    fixture: '50-item',
    routeKeys: ['1'],
  }),
  surface({
    id: 'ecosystem-bloated-skill',
    kind: 'warning-state',
    tab: 'ecosystem',
    fixture: 'bloated-skill',
    routeKeys: ['4'],
    expectedKeypressesToFix: 1,
  }),
  surface({
    id: 'doctor-outdated-runtime',
    kind: 'warning-state',
    tab: 'doctor',
    fixture: 'outdated-runtime',
    routeKeys: ['3'],
    expectedKeypressesToFix: 1,
  }),
]);

export const UX_SURFACE_BY_ID = Object.freeze(
  Object.fromEntries(UX_SURFACES.map((s) => [s.id, s]))
);

/** Non-modal opener/renderer helper names in `src/tui/`. */
const NON_MODAL_OPENERS = new Set([
  'openAboutLink',
  'openSkillInDoctor',
  'openExternalTarget',
  'openSessionInTerminal',
]);
const NON_MODAL_RENDERERS = new Set(['renderCenteredOverlay']);

function walkJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsFiles(full, out);
    else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Parse modal ids from `MODAL_PRECEDENCE` in `src/tui/state.js` and `MODAL_KEY_HANDLERS` in `src/tui/keypress.js`.
 * @param {string} stateSrc
 * @param {string} keypressSrc
 */
function parseCanonicalModalIds(stateSrc, keypressSrc) {
  const ids = new Set();
  const precBlock = stateSrc.match(/MODAL_PRECEDENCE\s*=\s*Object\.freeze\(\[([\s\S]*?)\]\)/);
  if (precBlock) {
    for (const m of precBlock[1].matchAll(/\[\s*['"][^'"]+['"]\s*,\s*['"]([^'"]+)['"]\s*\]/g)) {
      ids.add(m[1]);
    }
  }
  const mapBlock = keypressSrc.match(/MODAL_KEY_HANDLERS\s*=\s*new Map\(\[([\s\S]*?)\]\)/);
  if (mapBlock) {
    for (const m of mapBlock[1].matchAll(/\[\s*['"]([^'"]+)['"]\s*,/g)) {
      ids.add(m[1]);
    }
  }
  return [...ids].sort();
}

/**
 * CI coverage contract scanner: inspects `src/tui/` for every modal id, modal builder/renderer,
 * modal opener function, and `src/tui/keypress/*-modal.js` controller, and verifies that each one
 * is registered in `UX_SURFACES` with a valid deterministic fixture.
 *
 * @param {{ repoRoot?: string, surfaces?: readonly any[], fixtures?: readonly string[] }} [opts]
 */
export function scanTuiModalCoverage({
  repoRoot = REPO_ROOT,
  surfaces = UX_SURFACES,
  fixtures = UX_FIXTURES,
} = {}) {
  const tuiDir = path.join(repoRoot, 'src', 'tui');
  const statePath = path.join(tuiDir, 'state.js');
  const keypressPath = path.join(tuiDir, 'keypress.js');
  const stateSrc = fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : '';
  const keypressSrc = fs.existsSync(keypressPath) ? fs.readFileSync(keypressPath, 'utf8') : '';

  const discoveredModals = parseCanonicalModalIds(stateSrc, keypressSrc);
  const discoveredRenderers = new Set();
  const discoveredOpeners = new Set();
  const discoveredKeypressModalFiles = new Set();

  const files = walkJsFiles(tuiDir);
  for (const abs of files) {
    const rel = path.relative(repoRoot, abs).split(path.sep).join('/');
    const src = fs.readFileSync(abs, 'utf8');

    if (
      rel.startsWith('src/tui/keypress/') &&
      (rel.endsWith('-modal.js') ||
        rel.endsWith('-modals.js') ||
        rel === 'src/tui/keypress/error-inbox.js')
    ) {
      discoveredKeypressModalFiles.add(rel);
    }

    // Exported modal/overlay/view builders & renderers
    for (const m of src.matchAll(
      /export\s+(?:async\s+)?function\s+((?:build|render)[A-Z][A-Za-z0-9_]*(?:Modal|Overlay)|renderErrorInboxView|buildDetailPopup(?:PlainText|Footer))\b/g
    )) {
      if (!NON_MODAL_RENDERERS.has(m[1])) discoveredRenderers.add(m[1]);
    }

    // Modal/picker/menu opener functions
    for (const m of src.matchAll(
      /(?:export\s+)?(?:async\s+)?function\s+(open[A-Z][A-Za-z0-9_]*(?:Modal|Picker|Menu|Overlay|Popup|Selector|Palette|Errors|Options))\b/g
    )) {
      if (!NON_MODAL_OPENERS.has(m[1])) discoveredOpeners.add(m[1]);
    }
  }

  const fixtureSet = new Set(fixtures);
  const registeredModalIds = new Set();
  const registeredRenderers = new Set();
  const registeredOpeners = new Set();
  const registeredKeypressFiles = new Set();
  const duplicateIds = [];
  const seenIds = new Set();
  const invalidFixtures = [];

  for (const s of surfaces) {
    if (seenIds.has(s.id)) duplicateIds.push(s.id);
    seenIds.add(s.id);
    if (!fixtureSet.has(s.fixture)) invalidFixtures.push({ id: s.id, fixture: s.fixture });
    if (s.modalId) registeredModalIds.add(s.modalId);
    for (const r of s.renderers || []) registeredRenderers.add(r);
    for (const o of s.openers || []) registeredOpeners.add(o);
    for (const k of s.keypressFiles || []) registeredKeypressFiles.add(k);
  }

  const unregisteredModals = discoveredModals.filter((id) => !registeredModalIds.has(id));
  const unregisteredRenderers = [...discoveredRenderers].sort().filter((fn) => !registeredRenderers.has(fn));
  const unregisteredOpeners = [...discoveredOpeners].sort().filter((fn) => !registeredOpeners.has(fn));
  const unregisteredKeypressFiles = [...discoveredKeypressModalFiles]
    .sort()
    .filter((f) => !registeredKeypressFiles.has(f));

  const missingKinds = UX_SURFACE_KINDS.filter((kind) => !surfaces.some((s) => s.kind === kind));
  const missingFixtures = [...fixtureSet].filter((fx) => !surfaces.some((s) => s.fixture === fx));

  return {
    ok:
      unregisteredModals.length === 0 &&
      unregisteredRenderers.length === 0 &&
      unregisteredOpeners.length === 0 &&
      unregisteredKeypressFiles.length === 0 &&
      duplicateIds.length === 0 &&
      invalidFixtures.length === 0 &&
      missingKinds.length === 0 &&
      missingFixtures.length === 0,
    surfaceCount: surfaces.length,
    discoveredModals,
    discoveredRenderers: [...discoveredRenderers].sort(),
    discoveredOpeners: [...discoveredOpeners].sort(),
    discoveredKeypressModalFiles: [...discoveredKeypressModalFiles].sort(),
    unregisteredModals,
    unregisteredRenderers,
    unregisteredOpeners,
    unregisteredKeypressFiles,
    duplicateIds,
    invalidFixtures,
    missingKinds,
    missingFixtures,
  };
}
