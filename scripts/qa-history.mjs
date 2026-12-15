#!/usr/bin/env node
// Local CLI viewer (`npm run qa:history`) for Fuzz Monkey QA history ledger (#727).
//
// Reads a local clone of `littledog-inds/hm-qa` or any fetched ledger directory (`ledger/YYYY-MM.jsonl`),
// filters runs by OS, distro, package manager, tool, outcome, seed, suite, issue, or time window,
// and prints a compact timeline, expanded seed inspector, coverage heatmap, error-to-issue tracker,
// or machine-readable JSON. Zero runtime dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LEDGER_SUITES, normalizeIssueRef, readLedgerDir } from './lib/fuzz-monkey-ledger.mjs';
import { computeCoverageHeatmap, computeErrorTracker, loadCatalogToolIds } from './qa-history-dashboard.mjs';
import { parseSeed } from './lib/rng.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;

export const HELP = `Usage: npm run qa:history -- [options]

Inspect Fuzz Monkey QA history from a local hm-qa clone or ledger directory.

Options:
  --dir <path>         Path to hm-qa repo, ledger/ directory, or .jsonl file
                       (default: $HM_QA_DIR or ../hm-qa).
  --os <name>          Filter by OS (e.g. linux, darwin, win32).
  --distro <name>      Filter by distro substring (e.g. ubuntu, debian, macos, windows).
  --pkg-mgr <name>     Filter by package manager or install layout (e.g. apt-get, brew, npm).
  --tool <id>          Filter by installed/upgraded tool id (e.g. claude, codex, util-gh).
  --suite <name>       Filter by suite (${LEDGER_SUITES.join(', ')}).
  --seed <n>           Filter by exact seed integer.
  --failed             Show only failing runs.
  --passed             Show only passing runs.
  --issue <#NNN|NNN>   Filter by linked GitHub issue number.
  --since <dur|date>   Filter by time window (e.g. 24h, 7d, 30d, 2w, or 2026-12-01).
  --heatmap            Show 7d/30d coverage heatmap and untested gaps.
  --errors             Show recurring error-to-issue tracker.
  --expand             Expand each matched run (machine, installs, upgrades, errors, replay).
  --limit <n|all>      Max timeline rows to display (default: 50; "all" for unlimited).
  --json               Print structured JSON output.
  -h, --help           Show this help.
`;

/**
 * Parse a `--since` argument into a UTC epoch millisecond cutoff.
 * Supports relative durations (`24h`, `7d`, `2w`, `30m`) and ISO-8601 dates.
 *
 * @param {string} raw
 * @param {Date | number} [now]
 * @returns {number | null}
 */
export function parseSince(raw, now = Date.now()) {
  const str = String(raw || '').trim();
  const rel = /^(\d{1,5})([mhdw])$/i.exec(str);
  if (rel) {
    const qty = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000 : 7 * 86_400_000;
    const baseMs = now instanceof Date ? now.getTime() : Number(now);
    return baseMs - qty * mult;
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Parse CLI arguments for `scripts/qa-history.mjs`.
 *
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, now?: Date | number }} [ctx]
 */
export function parseHistoryArgs(argv, { env = process.env, now = Date.now() } = {}) {
  const opts = {
    help: false,
    dir: env.HM_QA_DIR || null,
    os: null,
    distro: null,
    pkgMgr: null,
    tool: null,
    suite: null,
    seed: null,
    failed: false,
    passed: false,
    issue: null,
    since: null,
    sinceMs: null,
    heatmap: false,
    errors: false,
    expand: false,
    limit: 50,
    json: false,
  };
  try {
    for (let i = 0; i < argv.length; i++) {
      const arg = String(argv[i]);
      const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
      const flag = eq > 0 ? arg.slice(0, eq) : arg;
      const take = () => {
        if (eq > 0) return arg.slice(eq + 1);
        const v = argv[++i];
        if (v === undefined || String(v).startsWith('--')) throw new Error(`${flag} needs a value`);
        return String(v);
      };
      const bare = (key) => {
        if (eq > 0) throw new Error(`${flag} takes no value`);
        opts[key] = true;
      };

      if (flag === '-h' || flag === '--help') opts.help = true;
      else if (flag === '--dir' || flag === '--ledger-dir') opts.dir = take();
      else if (flag === '--os') opts.os = take().toLowerCase();
      else if (flag === '--distro') opts.distro = take().toLowerCase();
      else if (flag === '--pkg-mgr') opts.pkgMgr = take().toLowerCase();
      else if (flag === '--tool') opts.tool = take().toLowerCase();
      else if (flag === '--suite') {
        const s = take().toLowerCase();
        if (!LEDGER_SUITES.includes(s)) throw new Error(`--suite must be one of ${LEDGER_SUITES.join(', ')}`);
        opts.suite = s;
      } else if (flag === '--seed') {
        const s = parseSeed(take());
        if (s === null) throw new Error('--seed must be an integer from 0 to 4294967295');
        opts.seed = s;
      } else if (flag === '--issue') {
        const ref = normalizeIssueRef(take());
        if (!ref) throw new Error('--issue must be a GitHub issue number like #123 or 123');
        opts.issue = ref;
      } else if (flag === '--since') {
        const raw = take();
        const ms = parseSince(raw, now);
        if (ms === null) throw new Error('--since must be a duration (e.g. 7d, 24h) or ISO date (e.g. 2026-12-01)');
        opts.since = raw;
        opts.sinceMs = ms;
      } else if (flag === '--limit') {
        const raw = take().toLowerCase();
        if (raw === 'all' || raw === '0') opts.limit = Infinity;
        else {
          const n = Number(raw);
          if (!Number.isInteger(n) || n < 1 || n > 100_000) throw new Error('--limit must be a positive integer or "all"');
          opts.limit = n;
        }
      } else if (flag === '--failed') bare('failed');
      else if (flag === '--passed') bare('passed');
      else if (flag === '--heatmap') bare('heatmap');
      else if (flag === '--errors') bare('errors');
      else if (flag === '--expand') bare('expand');
      else if (flag === '--json') bare('json');
      else throw new Error(`Unknown option: ${arg.slice(0, 60)}`);
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
  if (opts.failed && opts.passed) return { ok: false, error: '--failed and --passed cannot be combined' };
  return { ok: true, ...opts };
}

/**
 * Filter ledger records according to CLI criteria.
 *
 * @param {any[]} records
 * @param {ReturnType<typeof parseHistoryArgs> & { ok: true }} opts
 */
export function filterLedgerRecords(records, opts) {
  return (Array.isArray(records) ? records : []).filter((r) => {
    const m = r.machine || {};
    if (opts.os && String(m.os || '').toLowerCase() !== opts.os) return false;
    if (opts.distro && !String(m.distro || '').toLowerCase().includes(opts.distro)) return false;
    if (opts.pkgMgr) {
      const pms = (Array.isArray(m.pkgManagers) ? m.pkgManagers : []).map((p) => String(p).toLowerCase());
      const layouts = (Array.isArray(r.installed) ? r.installed : []).map((it) => String(it?.layout || '').toLowerCase());
      const matchesPm = pms.some((p) => p === opts.pkgMgr || p.includes(opts.pkgMgr));
      const matchesLayout = layouts.some((l) => l === opts.pkgMgr || l.includes(opts.pkgMgr));
      if (!matchesPm && !matchesLayout) return false;
    }
    if (opts.tool) {
      const inInstalled = (Array.isArray(r.installed) ? r.installed : []).some((it) => String(it?.id || '').toLowerCase() === opts.tool);
      const inUpgraded = (Array.isArray(r.upgraded) ? r.upgraded : []).some((u) => String(u?.id || '').toLowerCase() === opts.tool);
      if (!inInstalled && !inUpgraded) return false;
    }
    if (opts.suite && r.suite !== opts.suite) return false;
    if (opts.seed !== null && r.seed !== opts.seed) return false;
    if (opts.failed && r.outcome !== 'fail') return false;
    if (opts.passed && r.outcome !== 'pass') return false;
    if (opts.issue && !(Array.isArray(r.errors) && r.errors.some((e) => e.issue === opts.issue))) return false;
    if (opts.sinceMs !== null) {
      const t = Date.parse(String(r.ts));
      if (!Number.isFinite(t) || t < opts.sinceMs) return false;
    }
    return true;
  });
}

/**
 * Format a compact human-readable report for terminal display.
 *
 * @param {{ records: any[], allCount: number, heatmap7d: any, heatmap30d: any, errorTracker: any[], opts: any }} view
 * @returns {string}
 */
export function formatHistoryText({ records, allCount, heatmap7d, heatmap30d, errorTracker, opts, ledgerRoot = null }) {
  const passed = records.filter((r) => r.outcome === 'pass').length;
  const failed = records.length - passed;
  const rate = records.length > 0 ? ((passed / records.length) * 100).toFixed(1) : '0.0';
  const lines = [
    `Fuzz Monkey QA History: ${records.length} matching run(s) of ${allCount} total (${passed} pass, ${failed} fail, ${rate}% pass rate)`,
  ];

  if (opts.heatmap) {
    lines.push('', 'Coverage Heatmap (7d):');
    if (heatmap7d.cells.length === 0) lines.push('  (no runs in last 7 days)');
    for (const c of heatmap7d.cells) {
      lines.push(`  ${c.os.padEnd(7)} ${c.distro.padEnd(16)} ${c.pkgManager.padEnd(10)} total=${c.total} pass=${c.passed} fail=${c.failed}`);
    }
    if (heatmap7d.untestedPlatforms.length > 0) {
      lines.push(`  Untested 7d gaps: ${heatmap7d.untestedPlatforms.map((g) => `${g.os}/${g.distro}/${g.pkgManager}`).join(', ')}`);
    }
    lines.push(`  Catalog tools exercised: 7d=${heatmap7d.tools.testedCatalog}/${heatmap7d.tools.totalCatalog} (${heatmap7d.tools.coveragePct}%), 30d=${heatmap30d.tools.testedCatalog}/${heatmap30d.tools.totalCatalog} (${heatmap30d.tools.coveragePct}%)`);
  }

  if (opts.errors) {
    lines.push('', 'Error-to-Issue Tracker:');
    if (errorTracker.length === 0) lines.push('  (no errors in matched runs)');
    for (const e of errorTracker.slice(0, 25)) {
      const fixNote = e.fixedInCommit ? `fixed=${e.fixedInCommit.slice(0, 8)}` : 'open';
      lines.push(`  [${e.suite}] ${e.oracle} x${e.count} issue=${e.issue || 'unlinked'} first=${String(e.firstSeenCommit || 'local').slice(0, 8)} ${fixNote} :: ${e.summary.slice(0, 90)}`);
    }
  }

  if (!opts.heatmap && !opts.errors || opts.expand) {
    lines.push('');
    const shown = Number.isFinite(opts.limit) ? records.slice(0, opts.limit) : records;
    if (shown.length === 0) {
      lines.push('No matching runs.');
    } else {
      for (const r of shown) {
        const tag = r.outcome === 'pass' ? 'PASS' : 'FAIL';
        const tsShort = String(r.ts || '').slice(0, 19).replace('T', ' ') + 'Z';
        const mach = `${r.machine?.os || '?'}/${r.machine?.distro || '?'} (${r.machine?.envProfile || '?'})`;
        lines.push(`${tag} ${tsShort} ${r.suite.padEnd(9)} seed=${r.seed} ${mach} ${r.durationMs}ms`);
        if (opts.expand || r.outcome === 'fail') {
          if (r.installed?.length) {
            lines.push(`     installed: ${r.installed.slice(0, 10).map((it) => `${it.id}@${it.version}[${it.layout}]`).join(', ')}`);
          }
          if (r.upgraded?.length) {
            lines.push(`     upgraded:  ${r.upgraded.slice(0, 10).map((u) => `${u.id}:${u.from}->${u.to}(${u.ok ? 'ok' : 'fail'})`).join(', ')}`);
          }
          for (const err of r.errors || []) {
            lines.push(`     error:     [${err.oracle}] ${err.summary}${err.issue ? ` (${err.issue})` : ''}`);
          }
          if (r.replayCmd) lines.push(`     replay:    ${r.replayCmd}`);
          if (r.tapePath && ledgerRoot) {
            const absTape = path.join(ledgerRoot, r.tapePath);
            if (fs.existsSync(absTape)) lines.push(`     tape:      ${absTape}`);
          }
        }
      }
      if (records.length > shown.length) {
        lines.push(`... ${records.length - shown.length} more run(s) omitted (pass --limit all to see all)`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Resolve default ledger directory when `--dir` is not explicitly given.
 *
 * @param {string | null} dir
 * @param {string} [cwd]
 */
function resolveLedgerTarget(dir, cwd = ROOT) {
  if (dir) return path.resolve(dir);
  const sibling = path.resolve(cwd, '..', 'hm-qa');
  return sibling;
}

/**
 * Derive the companion repository root from a repo root, a `ledger/` directory, or a `.jsonl` file.
 *
 * @param {string} target
 * @returns {string | null}
 */
function inferCompanionRepoRoot(target) {
  let st;
  try {
    st = fs.lstatSync(target);
  } catch {
    return null;
  }
  const candidate = st.isFile()
    ? (path.basename(path.dirname(target)) === 'ledger' ? path.dirname(path.dirname(target)) : path.dirname(target))
    : (path.basename(target) === 'ledger' ? path.dirname(target) : target);
  try {
    const tSt = fs.lstatSync(path.join(candidate, 'tapes'));
    if (tSt.isDirectory() && !tSt.isSymbolicLink()) return candidate;
  } catch {
    return null;
  }
  return null;
}

export function main(argv = process.argv.slice(2), { env = process.env, now = new Date(), catalogTools = loadCatalogToolIds() } = {}) {
  const opts = parseHistoryArgs(argv, { env, now });
  if (!opts.ok) {
    process.stderr.write(`${opts.error}\n\n${HELP}`);
    return EXIT_USAGE;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return EXIT_OK;
  }
  const target = resolveLedgerTarget(opts.dir);
  let loaded;
  try {
    loaded = readLedgerDir(target, { order: 'desc' });
  } catch (err) {
    process.stderr.write(`qa-history: cannot read ledger at ${target}: ${String(err?.message || err)}\nPass --dir <path-to-hm-qa> or set HM_QA_DIR.\n`);
    return EXIT_FAIL;
  }

  const matched = filterLedgerRecords(loaded.records, opts);
  const heatmap7d = computeCoverageHeatmap(matched, { now, windowDays: 7, catalogTools });
  const heatmap30d = computeCoverageHeatmap(matched, { now, windowDays: 30, catalogTools });
  // Build error counts/platforms from matched records, but copy fix status from full history
  // so filters like --failed (which remove passing runs) still report fixedInCommit accurately.
  const fullFixByKey = new Map(computeErrorTracker(loaded.records).map((e) => [e.key, e.fixedInCommit]));
  const errorTracker = computeErrorTracker(matched).map((e) => ({
    ...e,
    fixedInCommit: fullFixByKey.get(e.key) ?? e.fixedInCommit,
  }));
  const passed = matched.filter((r) => r.outcome === 'pass').length;
  const failed = matched.length - passed;
  const companionRoot = inferCompanionRepoRoot(target);

  if (opts.json) {
    const out = {
      ok: true,
      meta: {
        dir: target,
        filesRead: loaded.files.length,
        invalidLines: loaded.invalidLines,
        totalRecords: loaded.records.length,
        matchedRecords: matched.length,
      },
      summary: {
        total: matched.length,
        passed,
        failed,
        passRate: matched.length > 0 ? Math.round((passed / matched.length) * 1000) / 10 : 0,
      },
      heatmap7d,
      heatmap30d,
      errorTracker,
      records: Number.isFinite(opts.limit) ? matched.slice(0, opts.limit) : matched,
    };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    process.stdout.write(formatHistoryText({
      records: matched,
      allCount: loaded.records.length,
      heatmap7d,
      heatmap30d,
      errorTracker,
      opts,
      ledgerRoot: companionRoot,
    }));
  }
  return EXIT_OK;
}

if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
