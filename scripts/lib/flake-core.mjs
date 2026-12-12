// Pure helpers for scripts/flake-detector.mjs (#658): parse TAP failures, classify repeat runs.

export const DEFAULT_RUNS = 5;
export const MIN_RUNS = 2;
export const MAX_RUNS = 20;

const SUBTEST_RE = /^# Subtest: (.*)$/;
const FILE_NAME_RE = /[^\\/]+\.[cm]?js$/;

// Matches `not ok 3 - name` at any nesting depth; skips `# TODO` and `# SKIP` directives.
const NOT_OK_RE = /^[ \t]*not ok \d+(?: - (.*?))?(?: #\s*(.*))?$/;

/**
 * @param {string} tap TAP output from `node --test --test-reporter=tap`.
 * @returns {string[]} Unique failing test names (`file > name` when nested), in first-seen order.
 */
export function parseTapFailures(tap) {
  const seen = new Set();
  let file = null;
  for (const raw of String(tap ?? '').split(/\r?\n/)) {
    const sub = SUBTEST_RE.exec(raw);
    if (sub) {
      // A top-level subtest is a test file; its basename scopes nested names (no host paths in reports).
      file = FILE_NAME_RE.exec(sub[1].trim())?.[0] ?? file;
      continue;
    }
    const m = NOT_OK_RE.exec(raw);
    if (!m) continue;
    if (m[2] && /^(?:TODO|SKIP)\b/i.test(m[2])) continue;
    const name = (m[1] || '(unnamed test)').trim();
    const nested = /^[ \t]/.test(raw);
    seen.add(nested && file && !FILE_NAME_RE.test(name) ? `${file} > ${name}` : name);
  }
  return [...seen];
}

/**
 * A test that fails in every run is `consistent` (a real failure); one that fails in only some is `flaky`.
 * @param {{ failures: string[], status: number | null }[]} runs
 */
export function classifyRuns(runs) {
  const counts = new Map();
  for (const run of runs) for (const name of run.failures) counts.set(name, (counts.get(name) || 0) + 1);
  const flaky = [];
  const consistent = [];
  for (const [name, failed] of counts) {
    (failed === runs.length ? consistent : flaky).push({ name, failed, runs: runs.length });
  }
  const byName = (a, b) => a.name.localeCompare(b.name);
  flaky.sort(byName);
  consistent.sort(byName);
  // A run that exits non-zero without a parsed failure (crash, signal) still counts as a failed run.
  const unexplainedRuns = runs.filter((r) => r.status !== 0 && r.failures.length === 0).length;
  return { flaky, consistent, unexplainedRuns, ok: !flaky.length && !consistent.length && unexplainedRuns === 0 };
}

export function formatFlakeReport(result, runCount) {
  const lines = [`## Flake detector (${runCount} runs)`, ''];
  if (result.ok) return [...lines, `No failures across ${runCount} runs.`, ''].join('\n');
  if (result.flaky.length) {
    lines.push('Flaky (failed in some runs):', ...result.flaky.map((t) => `- ${t.name} (${t.failed}/${t.runs})`), '');
  }
  if (result.consistent.length) {
    lines.push('Failing in every run:', ...result.consistent.map((t) => `- ${t.name}`), '');
  }
  if (result.unexplainedRuns) lines.push(`${result.unexplainedRuns} run(s) exited non-zero with no parsed failure.`, '');
  return lines.join('\n');
}

export function parseFlakeArgs(argv) {
  const out = { runs: DEFAULT_RUNS, out: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') out.help = true;
    else if (arg === '--runs' || arg === '--out') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value.`);
      if (arg === '--out') out.out = value;
      else {
        const n = /^\d{1,3}$/.test(value) ? Number(value) : NaN;
        if (!(n >= MIN_RUNS && n <= MAX_RUNS)) throw new Error(`--runs must be an integer ${MIN_RUNS}..${MAX_RUNS}.`);
        out.runs = n;
      }
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return out;
}
