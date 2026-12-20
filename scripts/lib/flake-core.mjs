// Stream reporter records and classify repeat runs for scripts/flake-detector.mjs.
import { createInterface } from 'node:readline';

export const DEFAULT_RUNS = 5;
export const MIN_RUNS = 2;
export const MAX_RUNS = 20;

/** Keep only distinct failures. Drain malformed output so the child cannot block on stdout. */
export async function collectFailures(stdout) {
  const seen = new Set();
  let invalid = false;
  for await (const line of createInterface({ input: stdout, crlfDelay: Infinity })) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      invalid = true;
      continue;
    }
    if (['diagnostic', 'skip', 'todo', 'pass'].includes(record?.type)) continue;
    if (record?.type !== 'fail' || typeof record.file !== 'string' || typeof record.name !== 'string' ||
        !Array.isArray(record.parents) || !record.parents.every((part) => typeof part === 'string')) {
      invalid = true;
      continue;
    }
    // A parent failed only because a child failed. Count the actual failing test once.
    if (record.aggregate) continue;
    const { file, name, parents } = record;
    const parts = file && file !== name ? [file, ...parents, name] : [...parents, name];
    // Quote ambiguous components so a literal "outer > inner" cannot alias a child test.
    seen.add(parts.map((part) => part.includes(' > ') || part.startsWith('"') ? JSON.stringify(part) : part).join(' > '));
  }
  return { failures: [...seen], invalid };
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
