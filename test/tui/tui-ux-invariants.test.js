// #1213: Color-mode UX footer parser, per-viewport ratchet, geometry overlap/top-border fixes,
// severe notice exclusive footer ownership + plain MUTATION_FORBIDDEN copy, Help/Detail/kvRow fixes.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import {
  getIconMode,
  isColorEnabled,
  renderBox,
  setColorEnabled,
  setIconMode,
  stripAnsi,
  visibleLength,
} from '../../src/ansi.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { createMutationGate, runWithInputSource } from '../../src/remote/capability.js';
import { analyzeScreenGeometry } from '../../src/remote/geometry.js';
import { runTui } from '../../src/tui.js';
import { NoticeController } from '../../src/tui/notice-controller.js';
import { buildActionMenuModal } from '../../src/tui/action-menu-modal.js';
import { buildAdvisorModal, createAdvisorModalState } from '../../src/tui/advisor.js';
import { buildDetailPopupFooter, renderBugReportModal, renderDiffModal } from '../../src/tui/modals.js';
import { buildPathShadowModal } from '../../src/tui/path-shadow.js';
import { doctorRow, ecosystemRow, formatInspectorVersion, kvRow } from '../../src/tui/primitives.js';
import { buildHelpOverlay, renderFrame } from '../../src/tui/render.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor-inspector.js';
import { buildEcosystemInspectorPanel } from '../../src/tui/ecosystem/inspector.js';
import { buildInspectorPanel } from '../../src/tui/render-panels.js';
import { buildSettingsModal, createSettingsModalState } from '../../src/tui/settings.js';
import { buildSkillDriftModal } from '../../src/tui/skill-drift.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { formatFooterNoticeText } from '../../src/tui/hints.js';
import {
  aggregateSurfaceMetrics,
  checkFooterBudget,
  compareUxMetrics,
  evaluateFrameInvariants,
  extractHintPairs,
  findDuplicateChromeHints,
  findDuplicateToastFooterNotices,
} from '../../scripts/lib/ux-invariants.mjs';

const prevIcon = getIconMode();
const prevColor = isColorEnabled();
after(() => {
  setIconMode(prevIcon);
  setColorEnabled(prevColor);
});

test('#1213 AC1: extractHintPairs parses color-mode and ASCII footers identically across main & modal patterns', () => {
  const cases = [
    ['main-footer', '  Enter  actions   U  update all (1)   /  filter   :  commands   q  quit', ' [Enter] actions  [U] update all (1)  [/] filter  [:] commands  [q] quit', 5],
    ['settings-wide', ' │  ↑↓  Move   ←→ / Enter  Change   /  Search   Backspace  Reset   Tab  Pane   Esc  Close │', ' | [^v] Move  [<>/Enter] Change  [/] Search  [Backspace] Reset  [Tab] Pane  [Esc] Close |', 6],
    ['settings-narrow', ' │  Enter  Edit   /  Find   [/]  Cat   Esc  Close │', ' | [Enter] Edit  [/] Find  [[/]] Cat  [Esc] Close |', 4],
    ['advisor', ' │  a  Apply  k  Keep  s  Skip  d  Dismiss  Esc  Exit │', ' | [a] Apply  [k] Keep  [s] Skip  [d] Dismiss  [Esc] Exit |', 5],
    ['ask-agent-picker', ' │  ↑↓  /  1-4  select  Enter  Run  Esc  Cancel │', ' | [^v] / [1-4] select  [Enter] Run  [Esc] Cancel |', 3],
    ['more-submenu', ' │  ↑↓  /  1-3  select  Enter  Run  Esc / ←  Back │', ' | [^v] / [1-3] select  [Enter] Run  [Esc]/[<-] Back |', 3],
    ['path-shadow', ' │  ↑↓  select  Enter  run │', ' | [^v] select  [Enter] run |', 2],
    ['diff-modal', ' │  ↑↓  scroll   n/N  hunk   f / s  full/sbs   c  copy   B  bug   Esc  Close │', ' | [^v] scroll  [n/N] hunk  [f]/[s] full/sbs  [c] copy  [B] bug  [Esc] Close |', 6],
    ['bug-report', ' │  o  Browser   g  gh   e  edit   d / u / r  diag:focused/guid:on/repro   c  copy   Esc  Close │', ' | [o] Browser  [g] gh  [e] edit  [d]/[u]/[r] diag:focused/guid:on/repro  [c] copy  [Esc] Close |', 6],
  ];
  for (const [name, colorLine, asciiLine, expected] of cases) {
    const colorPairs = extractHintPairs(colorLine);
    const asciiPairs = extractHintPairs(asciiLine);
    assert.equal(colorPairs.length, expected, `${name} color pairs: ${JSON.stringify(colorPairs)}`);
    assert.equal(asciiPairs.length, expected, `${name} ascii pairs: ${JSON.stringify(asciiPairs)}`);
  }

  // Case-sensitive single-letter shortcuts in Notices (`c` copy vs `C` all) must not flag duplicate chrome
  const noticesFooter = ' │  ↑↓  select  ! / B  bug  c  copy  C  all  X  clear log  Esc / N  Close │';
  assert.deepEqual(findDuplicateChromeHints(noticesFooter, { isModal: true }), []);
  assert.deepEqual(findDuplicateChromeHints(' │  Esc  Cancel  Esc  Close │', { isModal: true }).length, 1);
});

test('#1213 AC1: modal with visible keycaps fails if footer parser reports 0 items, and per-viewport ratchet catches 60x18 regressions', () => {
  const unparseableModal = [
    '╭─ Broken Modal ──────────────────────────╮',
    '│ Some content                            │',
    '│ ─────────────────────────────────────── │',
    '│ [Enter]-only                            │',
    '╰─────────────────────────────────────────╯',
  ].join('\n');
  const fb = checkFooterBudget(unparseableModal, { isModal: true });
  assert.equal(fb.footerItems, 0);
  assert.equal(fb.zeroParserFailure, true);
  assert.equal(fb.ok, false);
  const inv = evaluateFrameInvariants(unparseableModal, { surface: { id: 'broken', kind: 'modal' } });
  assert.equal(inv.ok, false);
  assert.ok(inv.violations.some((v) => v.ruleId === 'footer-item-budget' && v.severity === 'high'));

  // Per-viewport ratchet: 60x18 footerItems worsens 4 -> 5 even though 110x32 was already 5
  const baseline = aggregateSurfaceMetrics([
    { surfaceId: 'settings', kind: 'modal', viewport: '60x18', metrics: { rows: 18, footerItems: 4, primaryActionRows: 0, deadEnds: 0, unreachableDigits: 0, duplicateChrome: 0, duplicateNotices: 0, clipping: 0, redactionLeaks: 0, violationCount: 0 } },
    { surfaceId: 'settings', kind: 'modal', viewport: '110x32', metrics: { rows: 32, footerItems: 5, primaryActionRows: 0, deadEnds: 0, unreachableDigits: 0, duplicateChrome: 0, duplicateNotices: 0, clipping: 0, redactionLeaks: 0, violationCount: 0 } },
  ]);
  const current = aggregateSurfaceMetrics([
    { surfaceId: 'settings', kind: 'modal', viewport: '60x18', metrics: { rows: 18, footerItems: 5, primaryActionRows: 0, deadEnds: 0, unreachableDigits: 0, duplicateChrome: 0, duplicateNotices: 0, clipping: 0, redactionLeaks: 0, violationCount: 0 } },
    { surfaceId: 'settings', kind: 'modal', viewport: '110x32', metrics: { rows: 32, footerItems: 5, primaryActionRows: 0, deadEnds: 0, unreachableDigits: 0, duplicateChrome: 0, duplicateNotices: 0, clipping: 0, redactionLeaks: 0, violationCount: 0 } },
  ]);
  assert.equal(baseline.surfaces.settings.footerItems, 5);
  assert.equal(baseline.surfaces.settings.byViewport['60x18'].footerItems, 4);
  const cmp = compareUxMetrics(baseline, current);
  assert.equal(cmp.ok, false);
  assert.ok(cmp.regressions.some((r) => r.surfaceId === 'settings' && r.viewport === '60x18' && r.metric === 'footerItems'));
});

test('#1213 AC2: renderBox preserves top border corners at 60x18 ASCII/Unicode and diff-modal stays <= 6 footer items', () => {
  for (const mode of ['ascii', 'unicode']) {
    setIconMode(mode);
    setColorEnabled(false);
    const box = renderBox({
      title: 'Diff | very-long-skill-name-for-narrow-terminal',
      rightTitle: '~/.agents/skills vs ~/.claude/skills | 1/4',
      width: 60,
      height: 8,
      content: ['line 1'],
      focused: true,
    });
    assert.equal(visibleLength(box[0]), 60);
    if (mode === 'ascii') {
      assert.match(box[0], /^\+-.*-\+$/);
    } else {
      assert.match(box[0], /^╭─.*─╮$/);
    }
    const geom = analyzeScreenGeometry(box.join('\n'), { cols: 60, rows: 8 });
    assert.equal(geom.boxes.filter((b) => !b.closed).length, 0, `${mode} box must not tear: ${box[0]}`);

    // diff-modal with pairs + showDoctorAction stays <= 6 items and closed at 60x18 & 110x32
    const dm = {
      title: 'Diff · mega-context-skill',
      subtitle: '~/.agents/skills vs ~/.claude/skills',
      pairs: [
        { leftLabel: 'A', rightLabel: 'B' },
        { leftLabel: 'A', rightLabel: 'C' },
      ],
      pairIndex: 0,
      showDoctorAction: true,
      diffResult: { ok: true, identical: false, stats: { added: 1, removed: 0, modified: 0, unchanged: 1 }, ops: [{ type: 'add', rightLine: 1, text: 'x' }] },
      scrollOffset: 0,
    };
    for (const [w, h] of [[60, 15], [110, 29]]) {
      const rendered = stripAnsi(renderDiffModal(dm, w, h).join('\n'));
      const fb = checkFooterBudget(rendered, { isModal: true });
      assert.ok(fb.footerItems >= 1 && fb.footerItems <= 6, `${mode} ${w}x${h} diff-modal footer=${fb.footerItems}: ${fb.footerLine}`);
      assert.equal(analyzeScreenGeometry(rendered, { cols: w, rows: h }).boxes.every((b) => b.closed), true);
    }
  }
});

test('#1213 AC2: analyzeScreenGeometry handles intact overlapping boxes & ASCII -+- dividers while catching genuine tears', () => {
  // 1. Intact ASCII modal overlapping two background panes on the same top row + interior -+- divider
  const intactAsciiOverlap = [
    '+- Installed +- Keyboard Shortcuts --------------------------+ - Inspector -+',
    '|  row 1     |   [a] About   [Esc] Close                     |  detail      |',
    '|  row 2     |-----------------------------------------------|  detail      |',
    '|  row 3     |- Sec 1 -------------+- Sec 2 -----------------|  detail      |',
    '|  row 4     |   item              |   value                 |  detail      |',
    '|            +-----------------------------------------------+              |',
    '+----------------------------------+ +--------------------------------------+',
  ].join('\n');
  const gOk = analyzeScreenGeometry(intactAsciiOverlap, { cols: 77, rows: 7 });
  assert.deepEqual(gOk.boxes.filter((b) => !b.closed), []);

  // 2. Genuinely torn top border next to sibling box (2+ spaces gap)
  const tornNextToSibling = [
    '+- Broken       +- Sibling -+',
    '|  left         |  right    |',
    '+---------------+-----------+',
  ].join('\n');
  const gTornGap = analyzeScreenGeometry(tornNextToSibling, { cols: 29, rows: 3 });
  assert.ok(gTornGap.boxes.some((b) => !b.closed && b.tornEdges.includes('top')));

  // 3. Torn centered modal inside an intact outer panel (must not be hidden by enclosing outer box)
  const tornCenteredModal = [
    '╭────────────────────────────────────────╮',
    '│  ╭─ Broken Modal                       │',
    '│  │ content                             │',
    '│  ╰─────────────────────────────────╯   │',
    '╰────────────────────────────────────────╯',
  ].join('\n');
  const gTornInner = analyzeScreenGeometry(tornCenteredModal, { cols: 42, rows: 5 });
  assert.ok(gTornInner.boxes.some((b) => !b.closed));
});

test('#1213 AC3: severe notices own the footer exclusively, MUTATION_FORBIDDEN uses plain copy, and duplicate toast+footer is flagged', async () => {
  assert.equal(
    formatFooterNoticeText('MUTATION_FORBIDDEN: remote input cannot write config.json. Do it at the local keyboard.'),
    'Read-only remote session: cannot write config.json. Use local keyboard or --remote-allow-mutations.'
  );

  // Unit check for duplicate toast+footer invariant
  const dupFrame = [
    '╭─ Installed ────────────────────────────────────────────────╮',
    '│ Claude Code                                                │',
    '╰───────── ✗ MUTATION_FORBIDDEN: remote input cannot write...╯',
    ' ✗ ERROR: MUTATION_FORBIDDEN: remote input cannot write…  Esc dismiss',
  ].join('\n');
  const dupMatches = findDuplicateToastFooterNotices(dupFrame);
  assert.equal(dupMatches.length, 1);
  const dupEval = evaluateFrameInvariants(dupFrame, { surface: { id: 'installed', kind: 'error-state' }, viewport: { cols: 70, rows: 4 } });
  assert.ok(dupEval.violations.some((v) => v.ruleId === 'duplicate-toast-footer'));

  // Defense-in-depth: renderFrame suppresses severe toast pill whenever state.notice is active
  setIconMode('unicode');
  setColorEnabled(false);
  const st = createInitialTuiState({ loading: false, config: { ...DEFAULT_CONFIG, viewMode: 'simple' } });
  st.notice = { level: 'error', text: 'Read-only remote session: cannot write config.json. Use local keyboard or --remote-allow-mutations.' };
  st.toast = { level: 'error', text: 'Read-only remote session: cannot write config.json. Use local keyboard or --remote-allow-mutations.' };
  const rendered = stripAnsi(renderFrame(st, 80, 20));
  assert.equal(findDuplicateToastFooterNotices(rendered).length, 0);
  const borderRow = rendered.split('\n').at(-2);
  assert.equal(borderRow.includes('Read-only remote'), false, 'border row must not duplicate severe footer notice');

  // NoticeController unit check: ok toast clears notice, severe error/warn notices own footer exclusively and clear toast
  const unitState = createInitialTuiState({ loading: false, config: { ...DEFAULT_CONFIG, viewMode: 'simple' } });
  const nc = new NoticeController({
    state: unitState,
    lifecycle: { exited: false },
    screen: { render() {} },
    services: {},
    appVersion: '2.17.0',
  });
  try {
    nc.setNotice('ok', 'Saved');
    assert.equal(unitState.toast?.text, 'Saved');
    assert.equal(unitState.notice, null);

    nc.setNotice('error', 'Something failed badly');
    assert.equal(unitState.notice?.text, 'Something failed badly');
    assert.equal(unitState.toast, null);

    nc.setNotice('warn', 'Caution');
    assert.equal(unitState.notice?.text, 'Caution');
    assert.equal(unitState.toast, null);
  } finally {
    if (nc.toastTimer) clearTimeout(nc.toastTimer);
  }

  // Unit check: createMutationGate provides plain userMessage alongside technical error + code
  const gate = createMutationGate({ allowMutations: false });
  const denial = runWithInputSource('remote', () => gate.check('write config.json'));
  assert.equal(denial?.code, 'MUTATION_FORBIDDEN');
  assert.match(denial?.userMessage || '', /^Read-only remote session: cannot write config\.json/);

  // Live runTui: remote denial via persistConfig shows plain footer copy, clears toast, and preserves technical detail in Notices (N)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1213-notice-'));
  const prevCfgDir = process.env.HM_CONFIG_DIR;
  process.env.HM_CONFIG_DIR = tmpDir;
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = 80;
  stdout.rows = 24;
  stdout.write = () => true;
  let ctl;
  try {
    ctl = await runTui({
      stdin,
      stdout,
      signalTarget: new EventEmitter(),
      exitFn: () => {},
      env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      skipInitialRefresh: true,
      initialState: { config: { ...DEFAULT_CONFIG, viewMode: 'simple' }, harnesses: [] },
      services: { configFileExists: () => true, loadConfig: () => DEFAULT_CONFIG },
    });
    runWithInputSource('remote', () => ctl.persistConfig({ mouse: false }));
    await new Promise((r) => queueMicrotask(r));
    assert.match(ctl.state.notice?.text || '', /^Read-only remote session: cannot write config\.json/);
    assert.equal((ctl.state.notice?.text || '').includes('MUTATION_FORBIDDEN'), false);
    assert.equal(ctl.state.toast, null);
    assert.match(ctl.state.noticeHistory?.[0]?.text || '', /MUTATION_FORBIDDEN: remote input cannot write config\.json/);
  } finally {
    ctl?.exit(0);
    if (prevCfgDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = prevCfgDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#1213 AC4: Help Bug Report and Backups + height cap, kvRow 10-char gutter, equal version arrow omission, Detail Popup Scroll hiding, and modal footers', () => {
  setIconMode('unicode');
  setColorEnabled(false);

  // 1. Help modal: Bug Report and Backups label, height cap <= 27 in 29-row body, 0 scroll at 110x32
  const helpMeta = { maxScroll: -1 };
  const helpBox = buildHelpOverlay(110, { viewMode: 'full' }, 29, helpMeta);
  const helpPlain = stripAnsi(helpBox.join('\n'));
  assert.ok(helpBox.length <= 27, `Help height ${helpBox.length} should leave breathing room in 29-row body`);
  assert.equal(helpMeta.maxScroll, 0);
  assert.match(helpPlain, /\[!\]\/\[Ctrl\+B\].*Bug\+Diag/);
  assert.match(helpPlain, /\[Ctrl\+P\].*Command Palette.*Backups/);

  // 2. kvRow / doctorRow / ecosystemRow 1-space gutter for 10-char labels
  assert.equal(stripAnsi(kvRow('Works with', 'Any CLI / Editor', 60)), ' Works with Any CLI / Editor');
  assert.equal(stripAnsi(doctorRow('Toolchains', '3/3 ready', 60)), ' Toolchains 3/3 ready');
  assert.equal(stripAnsi(ecosystemRow('Works with', 'Any CLI / Editor', 60)), ' Works with Any CLI / Editor');

  // 3. Equal version omits v -> v arrow while mismatched version keeps it
  assert.equal(stripAnsi(formatInspectorVersion('2.108.0', '2.108.0')), '2.108.0');
  assert.equal(stripAnsi(formatInspectorVersion('v2.108.0', '2.108.0')), 'v2.108.0');
  assert.equal(stripAnsi(formatInspectorVersion('2.107.0', '2.108.0')), '2.107.0 → 2.108.0');

  const itemSame = {
    id: 'claude',
    name: 'Claude Code',
    vendor: 'Anthropic',
    installed: true,
    itemKind: 'cli',
    installedVersion: '2.108.0',
    latestVersion: '2.108.0',
    source: 'npm',
    updateStatus: 'up-to-date',
    inPath: true,
  };
  const inspSame = stripAnsi(buildInspectorPanel({ tab: 0, harnesses: [itemSame], selected: [0] }, 46, 20, { itemOverride: itemSame }).join('\n'));
  assert.ok(inspSame.includes('2.108.0'));
  assert.equal(inspSame.includes('2.108.0 → 2.108.0'), false);

  // 4. Detail Popup hides Scroll when body fits (maxScroll === 0) and shows it when overflowing
  assert.equal(stripAnsi(buildDetailPopupFooter(76, { scrollable: false })).includes('Scroll'), false);
  assert.equal(stripAnsi(buildDetailPopupFooter(76, { scrollable: true })).includes('Scroll'), true);
  const shortPopup = stripAnsi(buildInspectorPanel({ tab: 0, harnesses: [itemSame], selected: [0] }, 76, 24, { itemOverride: itemSame, isPopup: true }).join('\n'));
  assert.equal(shortPopup.includes('Scroll'), false, 'non-overflowing detail popup must hide Scroll hint');
  const shortDocPopup = stripAnsi(buildDoctorInspectorPanel({}, null, 76, 22, {}, { isPopup: true }).join('\n'));
  assert.equal(shortDocPopup.includes('Scroll'), false);
  const shortEcoPopup = stripAnsi(buildEcosystemInspectorPanel({}, null, 76, 22, {}, { isPopup: true }).join('\n'));
  assert.equal(shortEcoPopup.includes('Scroll'), false);

  // 5. Modal footer consistency: settings uses space separation (no `·`) and Title Case Close/Cancel/Back
  const sm = createSettingsModalState(DEFAULT_CONFIG, []);
  const settingsPlain = stripAnsi(buildSettingsModal(sm, 100, 28, 'copper-slate').lines.join('\n'));
  const settingsFooter = settingsPlain.split('\n').at(-2);
  assert.equal(settingsFooter.includes('·'), false, `settings footer must not use middle-dot separators: ${settingsFooter}`);
  assert.match(settingsFooter, /Esc.*Close/);

  const advPlain = stripAnsi(buildAdvisorModal(createAdvisorModalState(), 80, 22).join('\n'));
  assert.match(advPlain.split('\n').at(-2), /Close|Exit/);

  const bugPlain = stripAnsi(renderBugReportModal({ title: 'Bug', body: 'Details', bugReportEnabled: true, ghStatus: 'ready' }, 110, 32).join('\n'));
  const bugFb = checkFooterBudget(bugPlain, { isModal: true });
  assert.ok(bugFb.footerItems >= 1 && bugFb.footerItems <= 6, `bug-report footer=${bugFb.footerItems}: ${bugFb.footerLine}`);
  assert.match(bugFb.footerLine, /Esc.*Close/);

  const actPlain = stripAnsi(buildActionMenuModal({ title: 'Demo', actions: [{ label: 'Run', run: () => {} }], selected: 0 }, 70, 16).join('\n'));
  assert.match(actPlain, /Esc.*Cancel/);

  const psPlain = stripAnsi(buildPathShadowModal({ found: { active: { installType: 'npm', version: '1.0.0', execPath: '/bin/hm' }, shadowed: [] }, selected: 0 }, 70, 18).lines.join('\n'));
  assert.match(psPlain, /select  .*Enter/);

  const sdPlain = stripAnsi(buildSkillDriftModal({ item: { title: 's', skill: { name: 's', copyHashes: [] } }, selected: 0 }, 70, 18).lines.join('\n'));
  assert.match(sdPlain, /Tab.*select.*─/);
  assert.match(checkFooterBudget(sdPlain, { isModal: true }).footerLine, /Enter.*run  .*Esc.*Close/);
});
