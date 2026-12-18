// #755: Continual TUI UX QA pipeline — UX_SURFACES coverage contract, deterministic fixtures,
// UX budget invariants, downward-only PR ratchet, workflow wiring, and qa-ux-review ledger/delta.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  UX_FIXTURES,
  UX_SURFACES,
  UX_SURFACE_KINDS,
  scanTuiModalCoverage,
} from '../../scripts/lib/ux-surfaces.mjs';
import { buildUxFixtureState } from '../../scripts/lib/ux-fixtures.mjs';
import {
  UX_BUDGETS,
  aggregateSurfaceMetrics,
  checkClippingAndGeometry,
  checkDeadEndActionability,
  checkFocusScrollRestoration,
  checkFooterBudget,
  checkPrimaryMenuRowBudget,
  checkRedactionAndLeaks,
  compareUxMetrics,
  evaluateFrameInvariants,
  findDuplicateChromeHints,
  findUnreachableDigitLabels,
  formatUxDeltaMarkdown,
} from '../../scripts/lib/ux-invariants.mjs';
import {
  SCREENS,
  buildVariants,
  parseGalleryArgs,
  runGallery,
} from '../../scripts/ux-gallery.mjs';
import {
  DEFAULT_BASELINE_PATH,
  parseUxCheckArgs,
  runFocusRestorationChecks,
} from '../../scripts/ux-check.mjs';
import {
  appendUxLedger,
  buildFindingFingerprint,
  buildUxIssuePayload,
  checkLedgerStatus,
  computeUxDelta,
  countFiledInRollingWeek,
  countReleasesBetween,
  filterUxProposals,
  parseQaUxReviewArgs,
  readUxLedger,
  runQaUxReview,
  validateProposalPayload,
  writeUxLedger,
} from '../../scripts/qa-ux-review.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-755-')));
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
const tmp = (...parts) => path.join(ROOT, ...parts);

const FAKE_SECRET = ['sk', 'ant', 'api03', 'Xy9Z'.repeat(10)].join('-');
const FAKE_HOME = ['', 'Users', 'sample-person', '.claude.json'].join('/');

// ---------------------------------------------------------------------------
// 1. UX_SURFACES Registry & CI Coverage Contract Test (AC 1)
// ---------------------------------------------------------------------------

test('#755 AC1: UX_SURFACES covers every TUI tab, modal, action menu, submenu, picker, empty, error, and warning state', () => {
  const report = scanTuiModalCoverage({ repoRoot: REPO_ROOT });
  assert.equal(report.ok, true, `Unregistered TUI surfaces found: ${JSON.stringify(report, null, 2)}`);
  assert.deepEqual(report.unregisteredModals, []);
  assert.deepEqual(report.unregisteredRenderers, []);
  assert.deepEqual(report.unregisteredOpeners, []);
  assert.deepEqual(report.unregisteredKeypressFiles, []);
  assert.deepEqual(report.duplicateIds, []);
  assert.deepEqual(report.invalidFixtures, []);
  assert.deepEqual(report.missingKinds, []);
  assert.deepEqual(report.missingFixtures, []);

  // Verify every surface kind is represented and SCREENS is driven from UX_SURFACES.
  assert.equal(SCREENS, UX_SURFACES);
  for (const kind of UX_SURFACE_KINDS) {
    assert.ok(UX_SURFACES.some((s) => s.kind === kind), `missing kind ${kind}`);
  }
  for (const tab of ['installed', 'discover', 'doctor', 'ecosystem']) {
    assert.ok(UX_SURFACES.some((s) => s.id === tab && s.kind === 'tab'), `missing tab ${tab}`);
  }
  assert.ok(UX_SURFACES.some((s) => s.id === 'ask-agent-picker' && s.kind === 'picker'));
  assert.ok(UX_SURFACES.some((s) => s.kind === 'submenu' && s.routeKeys.includes('m')));
});

test('#755 AC1: CI contract scanner fails when any modal, opener, renderer, or keypress-modal in src/tui/ is unregistered', () => {
  const fakeRepo = tmp('fake-tui-repo');
  fs.mkdirSync(path.join(fakeRepo, 'src', 'tui', 'keypress'), { recursive: true });
  fs.writeFileSync(
    path.join(fakeRepo, 'src', 'tui', 'state.js'),
    `export const MODAL_PRECEDENCE = Object.freeze([['showHelp', 'help'], ['phantomModal', 'phantom']]);\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(fakeRepo, 'src', 'tui', 'keypress.js'),
    `const MODAL_KEY_HANDLERS = new Map([['help', () => {}], ['phantom', () => {}]]);\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(fakeRepo, 'src', 'tui', 'phantom.js'),
    `export function buildPhantomModal() {}\nexport function openPhantomModal() {}\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(fakeRepo, 'src', 'tui', 'keypress', 'phantom-modal.js'),
    `export async function handlePhantomModalKeypress() { return true; }\n`,
    'utf8'
  );

  const report = scanTuiModalCoverage({ repoRoot: fakeRepo });
  assert.equal(report.ok, false);
  assert.deepEqual(report.unregisteredModals, ['phantom']);
  assert.deepEqual(report.unregisteredRenderers, ['buildPhantomModal']);
  assert.deepEqual(report.unregisteredOpeners, ['openPhantomModal']);
  assert.deepEqual(report.unregisteredKeypressFiles, ['src/tui/keypress/phantom-modal.js']);
});

// ---------------------------------------------------------------------------
// 2. Deterministic Fixtures & ux-gallery Refactor (AC 2)
// ---------------------------------------------------------------------------

test('#755 AC2: deterministic fixtures build offline states for empty, error, 50-item, bloated-skill, outdated-runtime', () => {
  for (const name of UX_FIXTURES) {
    const state = buildUxFixtureState(name);
    assert.equal(state.config.shareSystemInfo, false, `${name} must disable host system info`);
  }
  const empty = buildUxFixtureState('empty');
  assert.equal(empty.harnesses.filter((h) => h.installed).length, 0);
  assert.equal(empty.doctorDiagnostics.items.length, 0);
  assert.equal(empty.ecosystem.skills.length, 0);

  const err = buildUxFixtureState('error');
  assert.equal(err.notice.level, 'error');
  assert.ok(err.errorInboxUnfiled >= 1);
  assert.ok(err.doctorDiagnostics.items.some((i) => i.severity === 'error'));

  const fifty = buildUxFixtureState('50-item');
  assert.equal(fifty.harnesses.filter((h) => h.installed).length, 50);

  const bloated = buildUxFixtureState('bloated-skill');
  assert.ok(bloated.ecosystem.skills.some((s) => s.id === 'mega-context-skill' && s.duplicateStatus === 'override'));
  assert.ok(bloated.harnesses[0].duplicates.length >= 1);

  const outdated = buildUxFixtureState('outdated-runtime');
  assert.ok(outdated.doctorDiagnostics.items.some((i) => i.kind === 'node-runtime'));
  assert.ok(outdated.harnesses.filter((h) => h.updateStatus === 'outdated').length >= 2);

  assert.throws(() => buildUxFixtureState('does-not-exist'), /Unknown UX fixture/);
  assert.throws(() => buildUxFixtureState('default', { seedModal: 'bogus' }), /Unknown seedModal/);
});

test('#755 AC2: parseGalleryArgs supports --fixtures and --metrics and rejects unknown fixtures', () => {
  const opts = parseGalleryArgs([
    '--out',
    tmp('gal-parse'),
    '--fixtures',
    'empty,error',
    '--metrics',
    tmp('gal-metrics.json'),
    '--no-png',
  ]);
  assert.ok(opts.screens.length > 0);
  assert.ok(opts.screens.every((s) => s.fixture === 'empty' || s.fixture === 'error'));
  assert.equal(opts.metricsOut, path.resolve(tmp('gal-metrics.json')));
  assert.throws(
    () => parseGalleryArgs(['--out', tmp('gal-bad'), '--fixtures', 'nope']),
    { exitCode: 2 }
  );
});

test('#755 AC2/AC3: live headless sweep across 60x18, 110x32, 140x40, NO_COLOR, and ascii with focus restoration', { timeout: 180_000 }, async () => {
  const outDir = tmp('live-sweep');
  const metricsPath = tmp('live-metrics.json');
  const pickedIds = [
    'installed',
    'action-menu-installed',
    'action-menu-more-installed',
    'ask-agent-picker',
    'installed-empty',
    'installed-error',
    'installed-50-items',
  ];
  const manifest = await runGallery({
    outDir,
    variants: buildVariants({ themes: ['copper-slate'], icons: ['ascii'] }),
    viewports: ['60x18', '110x32', '140x40'],
    screens: UX_SURFACES.filter((s) => pickedIds.includes(s.id)),
    metricsOut: metricsPath,
    png: false,
    nerdFont: false,
    identityTokens: [],
  });

  assert.deepEqual(manifest.failures, []);
  assert.equal(manifest.frames.length, pickedIds.length * 3 * 2);
  assert.equal(manifest.frames.some((f) => f.colorLeak), false);
  assert.equal(manifest.summary.totalViolations, 0, JSON.stringify(manifest.surfaces, null, 2));
  assert.ok(fs.existsSync(metricsPath));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(metricsPath).mode & 0o777, 0o600);
  }
  const metrics = JSON.parse(fs.readFileSync(metricsPath, 'utf8'));
  assert.equal(metrics.schema, 'hm-ux-metrics/1');
  assert.equal(metrics.summary.surfaces, pickedIds.length);
  assert.ok(metrics.surfaces['action-menu-installed'].primaryActionRows <= UX_BUDGETS.maxPrimaryMenuRows);

  // Live focus/scroll restoration round-trip checks
  const focus = await runFocusRestorationChecks();
  assert.equal(focus.ok, true, JSON.stringify(focus, null, 2));
});

// ---------------------------------------------------------------------------
// 3. Deterministic UX Invariants & Downward-Only Ratchet (AC 3)
// ---------------------------------------------------------------------------

test('#755 AC3: footer budget, primary Enter-menu cap, unreachable digits, duplicate chrome, and dead ends', () => {
  // Footer item budget
  const okFooter = ' Enter actions  U update all  / filter  : commands  q quit';
  assert.equal(checkFooterBudget(okFooter, { isModal: false }).ok, true);
  assert.equal(checkFooterBudget(okFooter, { isModal: false }).footerItems, 5);

  const bloatedFooter = ' Enter actions  u update  d diff  v preview  / filter  : commands  q quit';
  assert.equal(checkFooterBudget(bloatedFooter, { isModal: false }).ok, false);
  assert.equal(checkFooterBudget(bloatedFooter, { isModal: false }).footerItems, 7);

  // Primary Enter menu row budget (<= 4: 3 primary + More options)
  const okMenu = [
    '╭─ Actions · Claude Code ────────────────────╮',
    '│ ❯ [1] Update Claude Code                   │',
    '│   [2] Run native doctor                    │',
    '│   [3] Preview config                       │',
    '│   [4] More options ▸                       │',
    '│ ────────────────────────────────────────── │',
    '│ ↑↓ / 1-4 select  Enter Run  m More  Esc Cancel │',
    '╰────────────────────────────────────────────╯',
  ].join('\n');
  assert.equal(checkPrimaryMenuRowBudget(okMenu).ok, true);
  assert.equal(checkPrimaryMenuRowBudget(okMenu).primaryActionRows, 4);

  const fatMenu = [
    '╭─ Actions · Too Many ───────────────────────╮',
    '│ ❯ [1] Action one                           │',
    '│   [2] Action two                           │',
    '│   [3] Action three                         │',
    '│   [4] Action four                          │',
    '│   [5] More options ▸                       │',
    '╰────────────────────────────────────────────╯',
  ].join('\n');
  assert.equal(checkPrimaryMenuRowBudget(fatMenu).ok, false);
  assert.equal(checkPrimaryMenuRowBudget(fatMenu).primaryActionRows, 5);

  // Unreachable digit labels ([10]+, [0], 1-10) vs safe scroll indicator 1-11/28
  assert.deepEqual(findUnreachableDigitLabels('  [1] First\n  [9] Ninth\n  rows 1-11/28'), []);
  const badDigits = findUnreachableDigitLabels('│ [10] Tenth action\n│ [0] Zero action\n│ 1-12 select');
  assert.deepEqual(
    badDigits.map((d) => d.label),
    ['[10]', '[0]', '1-12']
  );

  // Duplicate chrome (in footer and across header/footer)
  assert.deepEqual(findDuplicateChromeHints('Harness Manager\nTabs\n Enter actions  : commands  q quit'), []);
  const dupFooter = findDuplicateChromeHints('Header\nTabs\n Enter actions  Esc cancel  Esc back');
  assert.equal(dupFooter.length, 1);
  assert.equal(dupFooter[0].scope, 'footer');

  const dupHeaderFooter = findDuplicateChromeHints(' ? help  : commands\nTabs\n Enter actions  ? help  q quit');
  assert.equal(dupHeaderFooter.length, 1);
  assert.equal(dupHeaderFooter[0].scope, 'header-footer');

  // Dead-end actionability
  assert.equal(checkDeadEndActionability('No items installed. Press Enter or Discover to install.', { id: 'installed-empty', kind: 'empty-state' }).ok, true);
  assert.equal(checkDeadEndActionability('', { id: 'blank', kind: 'empty-state' }).ok, false);
  assert.equal(checkDeadEndActionability('Nothing here at all.', { id: 'dead', kind: 'empty-state' }).ok, false);
});

test('#755 AC3: focus/scroll restoration, clipping/geometry, redaction, and downward-only budget ratchet', () => {
  // Focus & scroll restoration
  assert.equal(
    checkFocusScrollRestoration(
      { tab: 'installed', selected: 2, activeModal: null, inspectorScroll: 4 },
      { tab: 'installed', selected: 2, activeModal: null, inspectorScroll: 4 }
    ).ok,
    true
  );
  const drifted = checkFocusScrollRestoration(
    { tab: 'installed', selected: 2, activeModal: null, inspectorScroll: 4 },
    { tab: 'doctor', selected: 0, activeModal: 'help', inspectorScroll: 0 }
  );
  assert.equal(drifted.ok, false);
  assert.equal(drifted.violations.length, 4);

  // Clipping & geometry
  assert.equal(checkClippingAndGeometry('short line\nsecond line', { cols: 60, rows: 18 }).ok, true);
  const clipped = checkClippingAndGeometry('x'.repeat(75) + '\nundefined', { cols: 60, rows: 18 });
  assert.equal(clipped.ok, false);
  assert.ok(clipped.clippingCount >= 2);

  // Redaction & NO_COLOR leaks
  assert.equal(checkRedactionAndLeaks('Safe screen with ~/.claude.json', { noColor: true, colorLeak: false }).ok, true);
  const leaked = checkRedactionAndLeaks(`Path ${FAKE_HOME} and key ${FAKE_SECRET} on hostbox`, {
    identityTokens: ['hostbox'],
    noColor: true,
    colorLeak: true,
  });
  assert.equal(leaked.ok, false);
  assert.ok(leaked.leakCount >= 3);

  // Aggregate + downward-only ratchet comparison
  const cleanEval = evaluateFrameInvariants(
    '╭─ Modal ─────────────────────────╮\n│ [1] Fix issue                   │\n│ ─────────────────────────────── │\n│ Enter Run  Esc Cancel           │\n╰─────────────────────────────────╯',
    { surface: { id: 'action-menu-installed', kind: 'action-menu', expectedKeypressesToFix: 2 }, viewport: { cols: 60, rows: 18 } }
  );
  assert.equal(cleanEval.ok, true);

  const baseline = aggregateSurfaceMetrics([
    { surfaceId: 'installed', kind: 'tab', fixture: 'default', metrics: { rows: 18, footerItems: 5, primaryActionRows: 0, keypressesToFix: 2, deadEnds: 0, unreachableDigits: 0, duplicateChrome: 0, clipping: 0, redactionLeaks: 0, violationCount: 0 } },
  ]);
  const improved = aggregateSurfaceMetrics([
    { surfaceId: 'installed', kind: 'tab', fixture: 'default', metrics: { rows: 18, footerItems: 4, primaryActionRows: 0, keypressesToFix: 1, deadEnds: 0, unreachableDigits: 0, duplicateChrome: 0, clipping: 0, redactionLeaks: 0, violationCount: 0 } },
  ]);
  const regressed = aggregateSurfaceMetrics([
    { surfaceId: 'installed', kind: 'tab', fixture: 'default', metrics: { rows: 18, footerItems: 6, primaryActionRows: 0, keypressesToFix: 2, deadEnds: 0, unreachableDigits: 1, duplicateChrome: 0, clipping: 0, redactionLeaks: 0, violationCount: 2 } },
  ]);

  const impCmp = compareUxMetrics(baseline, improved);
  assert.equal(impCmp.ok, true);
  assert.equal(impCmp.improvements.length, 2);

  const regCmp = compareUxMetrics(baseline, regressed);
  assert.equal(regCmp.ok, false);
  assert.ok(regCmp.regressions.some((r) => r.metric === 'footerItems'));
  assert.ok(regCmp.regressions.some((r) => r.metric === 'unreachableDigits'));
});

test('#755 AC3: baseline exists and ci.yml + nightly-qa.yml wire UX regression gate and metrics capture securely', () => {
  assert.ok(fs.existsSync(DEFAULT_BASELINE_PATH), 'ux-budget-baseline.json must exist');
  const baseline = JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, 'utf8'));
  assert.equal(baseline.schema, 'hm-ux-budget-baseline/1');
  for (const s of UX_SURFACES) {
    assert.ok(Object.hasOwn(baseline.surfaces, s.id), `baseline missing surface ${s.id}`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.equal(pkg.scripts['ux:check'], 'node ./scripts/ux-check.mjs');
  assert.equal(pkg.scripts['qa:ux:review'], 'node ./scripts/qa-ux-review.mjs');

  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(ciYml.includes('\n  ux-invariants:\n'), 'ci.yml must define ux-invariants job');
  assert.ok(ciYml.includes('npm run ux:check'), 'ci.yml must run npm run ux:check');
  assert.ok(ciYml.includes('RESULT_UX_INVARIANTS'), 'ci-gate must check ux-invariants');

  const nightlyYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'nightly-qa.yml'), 'utf8');
  assert.ok(nightlyYml.includes('--metrics "${QA_DIR}/ux-metrics.json"'), 'nightly-qa.yml must emit ux-metrics.json');
  assert.ok(nightlyYml.includes('npm run qa:ux:review'), 'nightly-qa.yml must run qa:ux:review');

  assert.equal(parseUxCheckArgs(['--help']).help, true);
  assert.throws(() => parseUxCheckArgs(['--bogus']), { exitCode: 2 });
});

// ---------------------------------------------------------------------------
// 4. scripts/qa-ux-review.mjs: Ledger, Cooldown, Consensus, Cap, Delta (AC 4)
// ---------------------------------------------------------------------------

test('#755 AC4: fingerprinting, ux-ledger.jsonl 0600 persistence, and 2-release dismissal cooldown', () => {
  const fp = buildFindingFingerprint('Action-Menu-Doctor', 'Primary-Menu-Row-Budget');
  assert.equal(fp.key, 'action-menu-doctor::primary-menu-row-budget');
  assert.equal(fp.hash.length, 16);
  assert.throws(() => buildFindingFingerprint('', 'rule'), { exitCode: 2 });

  const ledgerPath = tmp('hm-qa', 'ux-ledger.jsonl');
  writeUxLedger(ledgerPath, []);
  assert.deepEqual(readUxLedger(ledgerPath), []);

  appendUxLedger(ledgerPath, [
    {
      fingerprint: fp.key,
      surfaceId: fp.surfaceId,
      ruleId: fp.ruleId,
      status: 'dismissed',
      reason: 'Intentional layout choice',
      release: '2.14.0',
      cooldownReleases: 2,
      recordedAt: '2026-12-01T00:00:00Z',
    },
  ]);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(ledgerPath).mode & 0o777, 0o600);
  }
  const ledger = readUxLedger(ledgerPath);
  assert.equal(ledger.length, 1);

  assert.equal(countReleasesBetween('2.14.0', '2.14.1'), 0);
  assert.equal(countReleasesBetween('2.14.0', '2.15.0'), 1);
  assert.equal(countReleasesBetween('2.14.0', '2.16.0'), 2);
  assert.equal(countReleasesBetween('2.14.0', '2.16.0', ['2.14.0', '2.15.0', '2.16.0']), 2);

  // Within 2-release cooldown -> suppressed
  assert.equal(checkLedgerStatus(fp.key, ledger, { currentRelease: '2.15.0' }).suppressed, true);
  assert.equal(checkLedgerStatus(fp.key, ledger, { currentRelease: '2.15.0' }).reason, 'dismissal-cooldown');
  // At 2 releases elapsed -> cooldown expired, eligible again
  assert.equal(checkLedgerStatus(fp.key, ledger, { currentRelease: '2.16.0' }).suppressed, false);
});

test('#755 AC4: dual-model consensus filter, weekly <= 3 cap, Before/After validation, and secret redaction', () => {
  const nowMs = Date.parse('2026-12-13T12:00:00Z');
  const existingLedger = [
    // Filed 2 days ago -> counts against this week's cap of 3
    {
      fingerprint: 'old-a::rule-a',
      status: 'filed',
      recordedAt: '2026-12-11T10:00:00Z',
    },
    // Filed 12 days ago -> outside 7-day rolling window
    {
      fingerprint: 'ancient::rule-z',
      status: 'filed',
      recordedAt: '2026-12-01T10:00:00Z',
    },
    // Dismissed on 2.14.0 -> suppressed on 2.15.0
    {
      fingerprint: 'settings::dismissed-rule',
      status: 'dismissed',
      release: '2.14.0',
      cooldownReleases: 2,
      recordedAt: '2026-12-02T10:00:00Z',
    },
  ];
  assert.equal(countFiledInRollingWeek(existingLedger, nowMs), 1);

  const validMockup = {
    before: `Old cluttered menu (${FAKE_HOME})`,
    after: 'Compact 4-row menu',
    replaySteps: ['Press 3', 'Press Enter'],
    numericTarget: { metric: 'rows', from: 10, to: 4 },
  };

  const gate = filterUxProposals({
    ledger: existingLedger,
    currentRelease: '2.15.0',
    nowMs,
    maxPerWeek: 3,
    budgetFindings: [
      {
        surfaceId: 'doctor',
        ruleId: 'footer-item-budget',
        severity: 'high',
        title: 'Trim doctor footer',
        rationale: 'Footer exceeded budget',
        ...validMockup,
      },
    ],
    modelFindings: [
      // Dual-model consensus >= Medium (#1)
      { model: 'codex', surfaceId: 'installed', ruleId: 'clutter-header', severity: 'medium', title: 'Simplify header', rationale: 'Too dense', ...validMockup },
      { model: 'claude', surfaceId: 'installed', ruleId: 'clutter-header', severity: 'high', title: 'Simplify header', rationale: 'Reduces visual noise', ...validMockup },
      // Dual-model consensus >= Medium (#2 -> should be deferred by weekly cap: 1 already filed + 2 new = 3!)
      { model: 'codex', surfaceId: 'discover', ruleId: 'slow-install-flow', severity: 'medium', title: 'Reduce keypresses', rationale: '3 -> 1', ...validMockup, numericTarget: { metric: 'keypresses', from: 3, to: 1 } },
      { model: 'claude', surfaceId: 'discover', ruleId: 'slow-install-flow', severity: 'medium', title: 'Reduce keypresses', rationale: '1-key install', ...validMockup, numericTarget: { metric: 'keypresses', from: 3, to: 1 } },
      // Dual-model consensus but missing Before/After -> rejected!
      { model: 'codex', surfaceId: 'ecosystem', ruleId: 'missing-mockup', severity: 'high', title: 'Incomplete', rationale: 'No mockup' },
      { model: 'claude', surfaceId: 'ecosystem', ruleId: 'missing-mockup', severity: 'high', title: 'Incomplete', rationale: 'No mockup' },
      // Dismissed within cooldown -> suppressed!
      { model: 'codex', surfaceId: 'settings', ruleId: 'dismissed-rule', severity: 'high', ...validMockup },
      { model: 'claude', surfaceId: 'settings', ruleId: 'dismissed-rule', severity: 'high', ...validMockup },
      // Single-model only -> weekly digest
      { model: 'codex', surfaceId: 'help', ruleId: 'subjective-spacing', severity: 'high', title: 'Add padding', rationale: 'Personal preference', ...validMockup },
      // Both models agree but Low severity -> weekly digest
      { model: 'codex', surfaceId: 'about', ruleId: 'minor-copy', severity: 'low', title: 'Tweak copy', rationale: 'Minor', ...validMockup },
      { model: 'claude', surfaceId: 'about', ruleId: 'minor-copy', severity: 'low', title: 'Tweak copy', rationale: 'Minor', ...validMockup },
    ],
  });

  assert.equal(gate.filedThisWeek, 1);
  assert.equal(gate.remainingQuota, 2);
  // Quota allows 2 new issues: budget finding + highest-priority consensus finding
  assert.equal(gate.toFile.length, 2);
  assert.equal(gate.toFile[0].fingerprint, 'doctor::footer-item-budget');
  assert.equal(gate.toFile[1].fingerprint, 'installed::clutter-header');
  assert.equal(gate.toFile[0].milestone, 'Backlog');
  assert.ok(gate.toFile[0].body.includes('<!-- ux-fingerprint: doctor::footer-item-budget -->'));
  assert.ok(gate.toFile[0].body.includes('rows: 10 -> 4'));
  assert.ok(!gate.toFile[0].body.includes('sample-person'), 'issue payload must redact home paths');

  // 3rd eligible finding deferred by weekly cap
  assert.equal(gate.deferred.length, 1);
  assert.equal(gate.deferred[0].fingerprint, 'discover::slow-install-flow');

  // Missing mockup rejected
  assert.equal(gate.rejected.length, 1);
  assert.equal(gate.rejected[0].fingerprint, 'ecosystem::missing-mockup');

  // Dismissed finding suppressed
  assert.equal(gate.suppressed.length, 1);
  assert.equal(gate.suppressed[0].reason, 'dismissal-cooldown');

  // Single-model + low-severity + deferred go to weekly digest
  assert.ok(gate.weeklyDigest.some((d) => d.fingerprint === 'help::subjective-spacing' && d.digestReason === 'single-model-only'));
  assert.ok(gate.weeklyDigest.some((d) => d.fingerprint === 'about::minor-copy' && d.digestReason === 'below-medium-severity'));
  assert.ok(gate.weeklyDigest.some((d) => d.fingerprint === 'discover::slow-install-flow' && d.digestReason === 'weekly-cap-reached'));

  // Direct payload validation check
  assert.equal(validateProposalPayload({}).ok, false);
  assert.equal(validateProposalPayload(validMockup).ok, true);
  const built = buildUxIssuePayload({ surfaceId: 'doctor', ruleId: 'r1', severity: 'high', ...validMockup });
  assert.match(built.body, /## Before[\s\S]*## After \(Proposed\)/);
});

test('#755 AC4: release-to-release UX Delta comparison and qa-ux-review CLI end-to-end', () => {
  const prevMetrics = {
    version: '2.14.0',
    surfaces: {
      installed: { footerItems: 8, primaryActionRows: 0, keypressesToFix: 2, deadEnds: 0, unreachableDigits: 0, duplicateChrome: 1, clipping: 0, redactionLeaks: 0, violationCount: 2 },
      'action-menu-doctor': { footerItems: 5, primaryActionRows: 10, keypressesToFix: 3, deadEnds: 0, unreachableDigits: 1, duplicateChrome: 0, clipping: 0, redactionLeaks: 0, violationCount: 2 },
    },
  };
  const nextMetrics = {
    version: '2.15.0',
    surfaces: {
      installed: { footerItems: 5, primaryActionRows: 0, keypressesToFix: 1, deadEnds: 0, unreachableDigits: 0, duplicateChrome: 0, clipping: 0, redactionLeaks: 0, violationCount: 0 },
      'action-menu-doctor': { footerItems: 4, primaryActionRows: 4, keypressesToFix: 1, deadEnds: 0, unreachableDigits: 0, duplicateChrome: 0, clipping: 0, redactionLeaks: 0, violationCount: 0 },
    },
  };

  const delta = computeUxDelta(prevMetrics, nextMetrics);
  assert.equal(delta.improved, 2);
  assert.equal(delta.regressed, 0);
  assert.match(delta.markdown, /UX Delta \(2\.14\.0 -> 2\.15\.0\)/);
  assert.match(delta.markdown, /footerItems: 8 -> 5 \(-3\)/);
  assert.match(delta.markdown, /primaryActionRows: 10 -> 4 \(-6\)/);
  assert.match(formatUxDeltaMarkdown(prevMetrics, prevMetrics), /No UX metric changes/);

  // Write files and exercise full CLI & runQaUxReview
  const qaDir = tmp('hm-qa-cli');
  const prevFile = tmp('prev-metrics.json');
  const nextFile = tmp('next-metrics.json');
  fs.writeFileSync(prevFile, JSON.stringify(prevMetrics), 'utf8');
  fs.writeFileSync(nextFile, JSON.stringify(nextMetrics), 'utf8');

  const res = runQaUxReview(
    parseQaUxReviewArgs([
      '--out',
      qaDir,
      '--metrics',
      nextFile,
      '--compare-from',
      prevFile,
      '--release',
      '2.15.0',
      '--date',
      '2026-12-13',
    ])
  );
  assert.ok(fs.existsSync(path.join(qaDir, 'metrics', '2026-12-13.json')));
  assert.ok(fs.existsSync(path.join(qaDir, 'digest', '2026-12-13.md')));
  assert.ok(fs.existsSync(path.join(qaDir, 'proposals.json')));
  assert.ok(fs.existsSync(path.join(qaDir, 'ux-ledger.jsonl')));
  assert.ok(fs.existsSync(path.join(qaDir, 'ux-delta.md')));
  assert.equal(res.delta.improved, 2);

  // CLI smoke: --help, --dismiss, bad flag
  const script = path.join(REPO_ROOT, 'scripts', 'qa-ux-review.mjs');
  const helpRun = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', shell: false });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /Usage:/);

  const dismissRun = spawnSync(
    process.execPath,
    [script, '--out', qaDir, '--dismiss', 'help::extra-hint', '--reason', 'Keep for onboarding', '--release', '2.15.0', '--date', '2026-12-13', '--json'],
    { encoding: 'utf8', shell: false }
  );
  assert.equal(dismissRun.status, 0, dismissRun.stderr);
  const parsedDismiss = JSON.parse(dismissRun.stdout);
  assert.equal(parsedDismiss.dismissed.fingerprint, 'help::extra-hint');
  assert.equal(readUxLedger(path.join(qaDir, 'ux-ledger.jsonl')).length, 1);

  const badRun = spawnSync(process.execPath, [script, '--max-per-week', '99'], { encoding: 'utf8', shell: false });
  assert.equal(badRun.status, 2);

  // CLI error stderr sanitization (prevents log injection via CR/LF, control chars, and Unicode line separators)
  for (const name of ['ux-check.mjs', 'ux-gallery.mjs', 'qa-ux-review.mjs']) {
    const cli = path.join(REPO_ROOT, 'scripts', name);
    const res = spawnSync(process.execPath, [cli, '--bad\r\ninjected\x1b[31m\u0085\u2028\u2029tail'], {
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(res.status, 2, `${name} should exit 2 on unknown flag`);
    assert.equal(
      res.stderr,
      'Unknown argument "--bad injected tail".\n',
      `${name} stderr must sanitize newlines, control chars, and Unicode separators into one line`
    );
  }
});
