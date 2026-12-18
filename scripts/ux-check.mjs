#!/usr/bin/env node
// Fast PR TUI UX regression check (#755).
// Verifies:
// 1. 100% TUI modal/opener/renderer coverage against UX_SURFACES
// 2. Deterministic headless capture across UX_SURFACES at 60x18 + 110x32 + 140x40 (color + NO_COLOR/ascii)
// 3. Deterministic UX invariants (footer budget, primary Enter menu <= 4, 0 [10]+ digits,
//    0 duplicate chrome, 0 dead ends, 0 clipping/torn boxes, 0 redaction/NO_COLOR leaks)
// 4. Live focus & scroll restoration round-trip checks (Enter -> More -> Esc -> Esc, Help -> Esc)
// 5. Downward-only budget ratchet against scripts/lib/ux-budget-baseline.json
// Zero runtime dependencies (Node >= 20, ESM, shell: false).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAppVersion } from '../src/app-version.js';
import { writeFileAtomic } from '../src/fs-safe.js';
import { startIsolatedSession } from '../src/remote/soak-session.js';
import { redactSmokeText } from './lib/smoke-remote-core.mjs';
import { checkFooterParity, checkFocusScrollRestoration, compareUxMetrics } from './lib/ux-invariants.mjs';
import { checkShortcutUniqueness } from './lib/ux-shortcuts.mjs';
import { UX_SURFACES, scanTuiModalCoverage } from './lib/ux-surfaces.mjs';
import { runGallery, sandboxEnv } from './ux-gallery.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHILD_ENTRY = fileURLToPath(new URL('./lib/ux-gallery-child.mjs', import.meta.url));
export const DEFAULT_BASELINE_PATH = path.join(REPO_ROOT, 'scripts', 'lib', 'ux-budget-baseline.json');
export const PR_VIEWPORTS = Object.freeze(['60x18', '110x32', '140x40']);
export const PR_VARIANTS = Object.freeze([
  Object.freeze({ id: 'copper-slate.unicode', theme: 'copper-slate', icons: 'unicode', noColor: false }),
  Object.freeze({ id: 'no-color.ascii', theme: 'copper-slate', icons: 'ascii', noColor: true }),
]);

const usage = (message) => Object.assign(new Error(message), { code: 'USAGE', exitCode: 2 });

/**
 * Extract focus/scroll snapshot from a headless `state` RPC payload.
 * @param {any} state
 */
function focusSnapshot(state) {
  return {
    tab: state?.activeTab ?? state?.tab ?? null,
    selected: state?.selectedIndex ?? state?.selected ?? null,
    activeModal: state?.activeModal ?? null,
    inspectorScroll: state?.inspectorScroll ?? 0,
  };
}

/**
 * Exercise real interactive focus/scroll restoration round-trips in a headless TUI session.
 * @param {{ signal?: AbortSignal, startSession?: Function }} [opts]
 */
export async function runFocusRestorationChecks({ signal, startSession } = {}) {
  const variant = PR_VARIANTS[0];
  const session = startSession
    ? await startSession({ variant, viewport: { cols: 110, rows: 32 }, fixture: 'default', signal })
    : await startIsolatedSession({
        cols: 110,
        rows: 32,
        signal,
        entry: CHILD_ENTRY,
        viewModeOverride: 'full',
        themeOverride: variant.theme,
        iconOverride: variant.icons,
        env: sandboxEnv(variant),
        prepare: (root) => ({
          cwd: root,
          env: {
            HM_BACKUP_DIR: path.join(root, 'backups'),
            CODEX_HOME: path.join(root, 'home', '.codex'),
            HM_UX_FIXTURE: 'default',
          },
        }),
      });

  const checks = [];
  try {
    const { call } = session;
    await call('action', { action: 'tab', value: 'installed' });
    await call('keys', { keys: ['down', 'down'], delayMs: 25 });
    const beforeMenu = focusSnapshot(await call('state'));

    // Round-trip 1: Enter -> More options (m) -> Esc (back to primary) -> Esc (close menu)
    await call('keys', { keys: ['enter'], delayMs: 25 });
    const inPrimary = focusSnapshot(await call('state'));
    await call('keys', { keys: ['m'], delayMs: 25 });
    const inMore = focusSnapshot(await call('state'));
    await call('keys', { keys: ['escape'], delayMs: 25 });
    const backPrimary = focusSnapshot(await call('state'));
    await call('keys', { keys: ['escape'], delayMs: 25 });
    const afterMenu = focusSnapshot(await call('state'));

    const submenuBack = checkFocusScrollRestoration(
      { tab: beforeMenu.tab, selected: beforeMenu.selected },
      backPrimary,
      { expectedModal: 'actionMenu' }
    );
    const menuClose = checkFocusScrollRestoration(beforeMenu, afterMenu, { expectedModal: null });
    checks.push({
      name: 'action-menu-more-roundtrip',
      ok: inPrimary.activeModal === 'actionMenu' && inMore.activeModal === 'actionMenu' && submenuBack.ok && menuClose.ok,
      violations: [
        ...(inPrimary.activeModal === 'actionMenu'
          ? []
          : [{ ruleId: 'focus-scroll-restoration', message: `Expected actionMenu on Enter, got ${inPrimary.activeModal}` }]),
        ...(inMore.activeModal === 'actionMenu'
          ? []
          : [{ ruleId: 'focus-scroll-restoration', message: `Expected actionMenu in More submenu, got ${inMore.activeModal}` }]),
        ...submenuBack.violations,
        ...menuClose.violations,
      ],
    });

    // Round-trip 2: Help (?) -> Esc restores exact row & tab focus
    const beforeHelp = focusSnapshot(await call('state'));
    await call('keys', { keys: ['?'], delayMs: 25 });
    const inHelp = focusSnapshot(await call('state'));
    await call('keys', { keys: ['escape'], delayMs: 25 });
    const afterHelp = focusSnapshot(await call('state'));
    const helpRestore = checkFocusScrollRestoration(beforeHelp, afterHelp, { expectedModal: null });
    checks.push({
      name: 'help-modal-roundtrip',
      ok: inHelp.activeModal === 'help' && helpRestore.ok,
      violations: [
        ...(inHelp.activeModal === 'help'
          ? []
          : [{ ruleId: 'focus-scroll-restoration', message: `Expected help modal on ?, got ${inHelp.activeModal}` }]),
        ...helpRestore.violations,
      ],
    });
  } finally {
    await session.stop();
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
  };
}

/**
 * Strip volatile timestamp/location details so the checked-in baseline is clean and deterministic.
 */
export function buildBaselinePayload(metricsReport) {
  const surfaces = {};
  for (const id of Object.keys(metricsReport.surfaces || {}).sort()) {
    const s = metricsReport.surfaces[id];
    const byViewport = {};
    for (const vp of Object.keys(s.byViewport || {}).sort()) {
      const v = s.byViewport[vp];
      byViewport[vp] = {
        footerItems: v.footerItems,
        primaryActionRows: v.primaryActionRows,
        keypressesToFix: v.keypressesToFix,
        deadEnds: v.deadEnds,
        unreachableDigits: v.unreachableDigits,
        duplicateChrome: v.duplicateChrome,
        duplicateNotices: v.duplicateNotices ?? 0,
        truncations: v.truncations,
        asciiTruncations: v.asciiTruncations,
        asciiPathTruncations: v.asciiPathTruncations,
        clipping: v.clipping,
        redactionLeaks: v.redactionLeaks,
        violationCount: v.violationCount,
      };
    }
    surfaces[id] = {
      kind: s.kind,
      fixture: s.fixture,
      footerItems: s.footerItems,
      primaryActionRows: s.primaryActionRows,
      keypressesToFix: s.keypressesToFix,
      deadEnds: s.deadEnds,
      unreachableDigits: s.unreachableDigits,
      duplicateChrome: s.duplicateChrome,
      duplicateNotices: s.duplicateNotices ?? 0,
      truncations: s.truncations,
      asciiTruncations: s.asciiTruncations,
      asciiPathTruncations: s.asciiPathTruncations,
      clipping: s.clipping,
      redactionLeaks: s.redactionLeaks,
      violationCount: s.violationCount,
      byViewport,
    };
  }
  return {
    schema: 'hm-ux-budget-baseline/1',
    viewports: Object.keys(metricsReport.summary.byViewport),
    surfaces,
  };
}

export const HELP = `Usage:
  node scripts/ux-check.mjs [options]

Options:
  --out <dir>          Output directory for captured frames & metrics (default: temp dir)
  --baseline <file>    Path to downward-only UX budget baseline JSON
  --update-baseline    Ratchet baseline down to current metrics (never raises ceilings)
  --init-baseline      Initialize baseline file from current clean capture
  --viewports <list>   Comma-separated viewports (default: ${PR_VIEWPORTS.join(',')})
  --json               Print JSON report to stdout
  -h, --help           Show this help

Exit codes: 0 pass, 1 UX regression or contract violation, 2 usage error.`;

export function parseUxCheckArgs(argv) {
  const valueFlags = ['--out', '--baseline', '--viewports'];
  const boolFlags = ['--update-baseline', '--init-baseline', '--json'];
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') return { help: true };
    if (boolFlags.includes(arg)) values[arg] = true;
    else if (valueFlags.includes(arg)) {
      const val = argv[++i];
      if (val === undefined || val.startsWith('--')) throw usage(`${arg} requires a value.`);
      values[arg] = val;
    } else throw usage(`Unknown argument "${arg}".`);
  }
  return {
    help: false,
    outDir: values['--out'] ? path.resolve(values['--out']) : null,
    baselinePath: values['--baseline'] ? path.resolve(values['--baseline']) : DEFAULT_BASELINE_PATH,
    updateBaseline: Boolean(values['--update-baseline']),
    initBaseline: Boolean(values['--init-baseline']),
    viewports: values['--viewports'] ? values['--viewports'].split(',').map((s) => s.trim()).filter(Boolean) : [...PR_VIEWPORTS],
    json: Boolean(values['--json']),
  };
}

export async function runUxCheck(opts = {}) {
  const coverage = scanTuiModalCoverage();
  const cleanupTemp = !opts.outDir;
  const outDir = opts.outDir || path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ux-check-')), 'gallery');

  try {
    const manifest = await runGallery({
      outDir,
      variants: opts.variants || [...PR_VARIANTS],
      viewports: opts.viewports || [...PR_VIEWPORTS],
      screens: opts.screens || UX_SURFACES,
      png: false,
      signal: opts.signal,
      startSession: opts.startSession,
      identityTokens: opts.identityTokens ?? [],
      log: opts.log || (() => {}),
    });

    const focus = await runFocusRestorationChecks({
      signal: opts.signal,
      startSession: opts.startSession,
    });

    const metricsReport = {
      schema: 'hm-ux-metrics/1',
      date: manifest.generatedAt.slice(0, 10),
      generatedAt: manifest.generatedAt,
      version: getAppVersion(),
      summary: manifest.summary,
      surfaces: manifest.surfaces,
    };

    const styleViolations = [
      ...checkShortcutUniqueness(),
      ...checkFooterParity(manifest.frames),
      ...manifest.frames.flatMap((f) => f.violations.map((v) => ({ ...v, message: `${f.id}: ${v.message}` }))),
    ];
    const leaks = manifest.frames.filter((f) => f.colorLeak).length;
    let baseline = null;
    if (opts.baselinePath && fs.existsSync(opts.baselinePath)) {
      baseline = JSON.parse(fs.readFileSync(opts.baselinePath, 'utf8'));
    }

    if (opts.initBaseline || opts.updateBaseline) {
      if (styleViolations.length) throw new Error(styleViolations.map((v) => v.message).join('\n'));
      if (!coverage.ok || manifest.failures.length > 0 || leaks > 0 || !focus.ok) {
        throw new Error('Cannot update UX baseline while coverage, capture, NO_COLOR, or focus checks are failing.');
      }
      if (baseline) {
        // A partial refresh would silently drop per-viewport ceilings from the next baseline.
        for (const [id, surface] of Object.entries(baseline.surfaces)) {
          for (const viewport of Object.keys(surface.byViewport ?? {})) {
            if (!metricsReport.surfaces[id]?.byViewport[viewport]) {
              throw new Error(`docs/tui-style-guide.md §5 Tables, Columns & Truncation: missing capture for ${id}@${viewport}`);
            }
          }
        }
        const check = compareUxMetrics(baseline, metricsReport);
        if (!check.ok) {
          throw new Error(
            `Refusing to raise UX baseline ceilings (downward-only ratchet): ${check.regressions.map((r) => r.message).join('; ')}`
          );
        }
      }
      const nextBaseline = buildBaselinePayload(metricsReport);
      writeFileAtomic(opts.baselinePath, `${JSON.stringify(nextBaseline, null, 2)}\n`, { mode: 0o644, tmpPrefix: '.hm-ux-base' });
      baseline = nextBaseline;
    }

    const ratchet = baseline
      ? compareUxMetrics(baseline, metricsReport)
      : { ok: (manifest.summary?.totalViolations || 0) === 0, regressions: [], improvements: [] };
    // A baseline must never grandfather a style violation.
    const ok = coverage.ok && manifest.failures.length === 0 && leaks === 0 && focus.ok && styleViolations.length === 0 && ratchet.ok;

    return {
      ok,
      coverage,
      frames: manifest.frames.length,
      failures: manifest.failures,
      styleViolations,
      colorLeaks: leaks,
      focus,
      ratchet,
      summary: manifest.summary,
      metrics: metricsReport,
    };
  } finally {
    if (cleanupTemp) {
      fs.rmSync(path.dirname(outDir), { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    }
  }
}

async function main(argv) {
  const opts = parseUxCheckArgs(argv);
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort());
  process.once('SIGTERM', () => abort.abort());
  const res = await runUxCheck({ ...opts, signal: abort.signal, log: (l) => console.error(l) });

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(
      `UX check: ${res.ok ? 'PASS' : 'FAIL'} · ${res.frames} frame(s) · ${res.coverage.surfaceCount} surface(s) · ` +
        `${res.summary?.totalViolations || 0} violation(s) · ${res.ratchet.regressions.length} regression(s) · ` +
        `${res.ratchet.improvements.length} improvement(s) · focus ${res.focus.ok ? 'ok' : 'FAIL'}`
    );
    for (const v of res.styleViolations) console.error(v.message);
    if (!res.coverage.ok) console.error('docs/tui-style-guide.md §12 Coverage gap:', JSON.stringify(res.coverage));
    for (const f of res.failures) console.error(`Capture failure [${f.id}]: ${f.error}`);
    for (const r of res.ratchet.regressions) console.error(`UX regression: ${r.message}`);
    for (const c of res.focus.checks.filter((x) => !x.ok)) {
      console.error(`docs/tui-style-guide.md §8 Focus check failed [${c.name}]: ${c.violations.map((v) => v.message).join('; ')}`);
    }
  }
  return res.ok ? 0 : 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const safeErr = redactSmokeText(err?.message || String(err)).replace(/[\r\n\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ');
      const onErr = () => {};
      process.stderr.once('error', onErr);
      try {
        process.stderr.write(`${safeErr}\n`, (cbErr) => {
          if (!cbErr) process.stderr.off('error', onErr);
        });
      } catch {
        process.stderr.off('error', onErr);
      }
      process.exitCode = err?.name === 'AbortError' ? 130 : err?.exitCode || 1;
    }
  );
}
