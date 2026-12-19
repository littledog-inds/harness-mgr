// Zero-dependency test timing parser, aggregator, and ASCII formatter (#1137).
// Parses both structured NDJSON from `test-timing-reporter.mjs` and TAP v13 from `node --test --test-reporter=tap`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TIMING_REPORT_SCHEMA = 'hm-test-timing-report/1';
const TEST_FILE_SUFFIX_RE = /\.test\.m?js$/i;
const SUBTEST_LINE_RE = /^# Subtest: (.+)$/;
const RESULT_LINE_RE = /^(not )?ok (\d+) - (.*)$/;
const DIRECTIVE_SKIP_RE = /#\s*SKIP\b/i;
const DIRECTIVE_TODO_RE = /#\s*TODO\b/i;
const SUMMARY_COUNT_RE = /^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) ([0-9.]+)$/;
const YAML_DURATION_RE = /^duration_ms:\s*([0-9.]+)$/;
const YAML_TYPE_RE = /^type:\s*['"]?([a-z]+)['"]?$/;

/**
 * Normalize a test file path or `file://` URL to a clean POSIX repo-relative path (`test/...`).
 *
 * @param {string | null | undefined} rawFile
 * @param {string} [repoRoot]
 * @returns {string}
 */
export function normalizeTestFilePath(rawFile, repoRoot = process.cwd()) {
  if (!rawFile || typeof rawFile !== 'string') return '<unknown>';
  let candidate = rawFile.trim();
  if (!candidate) return '<unknown>';
  if (candidate.startsWith('file://')) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return candidate.replace(/\\/g, '/');
    }
  }

  const slashRoot = path.resolve(repoRoot).replace(/\\/g, '/').replace(/\/+$/, '');
  const slashCandidate = candidate.replace(/\\/g, '/');

  if (slashCandidate === slashRoot) return '.';
  const rootPrefix = `${slashRoot}/`;
  const lowerRoot = process.platform === 'win32' ? rootPrefix.toLowerCase() : rootPrefix;
  const lowerCand = process.platform === 'win32' ? slashCandidate.toLowerCase() : slashCandidate;
  if (lowerCand.startsWith(lowerRoot)) {
    return slashCandidate.slice(rootPrefix.length);
  }

  if (path.isAbsolute(candidate)) {
    try {
      const realRoot = fs.realpathSync.native(repoRoot).replace(/\\/g, '/').replace(/\/+$/, '');
      const realPrefix = `${realRoot}/`;
      const lowRealRoot = process.platform === 'win32' ? realPrefix.toLowerCase() : realPrefix;
      if (lowerCand.startsWith(lowRealRoot)) {
        return slashCandidate.slice(realPrefix.length);
      }
    } catch {
      // repoRoot may be synthetic in unit tests; fall through to relative check.
    }
    const rel = path.relative(repoRoot, candidate).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel;
    }
    return path.posix.basename(slashCandidate);
  }

  let clean = slashCandidate;
  while (clean.startsWith('./')) {
    clean = clean.slice(2);
  }
  return clean;
}

/**
 * Unescape TAP `#` escape sequences (`\#` -> `#`, `\\` -> `\`).
 *
 * @param {string} text
 * @returns {string}
 */
function unescapeTapName(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if (next === '#' || next === '\\') {
        out += next;
        i++;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * Strip trailing `# SKIP ...` / `# TODO ...` directive from a TAP result name.
 *
 * @param {string} rawRest
 * @returns {{ name: string, skip: boolean, todo: boolean }}
 */
function parseTapResultName(rawRest) {
  let skip = false;
  let todo = false;
  let cut = rawRest.length;

  for (let i = 0; i < rawRest.length; i++) {
    if (rawRest[i] !== '#') continue;
    let slashes = 0;
    for (let j = i - 1; j >= 0 && rawRest[j] === '\\'; j--) slashes++;
    if ((slashes & 1) === 1) continue;
    const directive = rawRest.slice(i);
    if (DIRECTIVE_SKIP_RE.test(directive)) {
      skip = true;
      cut = i;
      break;
    }
    if (DIRECTIVE_TODO_RE.test(directive)) {
      todo = true;
      cut = i;
      break;
    }
  }

  return {
    name: unescapeTapName(rawRest.slice(0, cut).trim()),
    skip,
    todo,
  };
}

/**
 * Parse NDJSON lines emitted by `test-timing-reporter.mjs`.
 * Supports both Node >= 22 per-file `test:summary` events and Node 20 fallback aggregation.
 *
 * @param {string} rawJsonl
 * @param {string} [repoRoot]
 * @returns {{
 *   files: { file: string, durationMs: number, testCount: number, passed: number, failed: number, skipped: number }[],
 *   tests: { file: string, name: string, durationMs: number, status: 'pass' | 'fail' | 'skip' | 'todo', nesting: number }[],
 *   counts: { tests: number, passed: number, failed: number, skipped: number, todo: number } | null,
 *   totalDurationMs: number | null,
 * }}
 */
export function parseReporterJsonl(rawJsonl, repoRoot = process.cwd()) {
  /** @type {Map<string, { file: string, durationMs: number, testCount: number, passed: number, failed: number, skipped: number }>} */
  const fileMap = new Map();
  /** @type {Map<string, number>} */
  const topLevelFallbackMs = new Map();
  /** @type {{ file: string, name: string, durationMs: number, status: 'pass' | 'fail' | 'skip' | 'todo', nesting: number }[]} */
  const tests = [];
  let counts = null;
  let totalDurationMs = null;

  const ensureFile = (file) => {
    let entry = fileMap.get(file);
    if (!entry) {
      entry = { file, durationMs: 0, testCount: 0, passed: 0, failed: 0, skipped: 0 };
      fileMap.set(file, entry);
    }
    return entry;
  };

  for (const rawLine of String(rawJsonl || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;

    if (ev.type === 'test:summary') {
      const dur = Number.isFinite(ev.durationMs) ? ev.durationMs : 0;
      if (ev.file) {
        const file = normalizeTestFilePath(ev.file, repoRoot);
        const entry = ensureFile(file);
        entry.durationMs = dur;
        if (ev.counts && typeof ev.counts === 'object') {
          entry.testCount = Number(ev.counts.tests ?? entry.testCount);
          entry.passed = Number(ev.counts.passed ?? entry.passed);
          entry.failed = Number(ev.counts.failed ?? entry.failed);
          entry.skipped = Number(ev.counts.skipped ?? entry.skipped);
        }
      } else if (ev.counts && typeof ev.counts === 'object') {
        totalDurationMs = (totalDurationMs ?? 0) + dur;
        if (!counts) {
          counts = { tests: 0, passed: 0, failed: 0, skipped: 0, todo: 0 };
        }
        counts.tests += Number(ev.counts.tests ?? 0);
        counts.passed += Number(ev.counts.passed ?? 0);
        counts.failed += Number(ev.counts.failed ?? 0);
        counts.skipped += Number(ev.counts.skipped ?? 0);
        counts.todo += Number(ev.counts.todo ?? 0);
      }
      continue;
    }

    if (ev.type !== 'test:pass' && ev.type !== 'test:fail') continue;

    const file = normalizeTestFilePath(ev.file, repoRoot);
    const dur = Number.isFinite(ev.durationMs) ? ev.durationMs : 0;
    const nesting = Number.isFinite(ev.nesting) ? ev.nesting : 0;
    const detailsType = typeof ev.detailsType === 'string' ? ev.detailsType : null;

    // Node 20 emits a file-level test:pass with name matching the file path and nesting 0.
    const normalizedNameAsFile = normalizeTestFilePath(ev.name, repoRoot);
    if (file !== '<unknown>' && nesting === 0 && normalizedNameAsFile === file && detailsType !== 'test') {
      const entry = ensureFile(file);
      if (entry.durationMs === 0) entry.durationMs = dur;
      continue;
    }

    if (nesting === 0) {
      topLevelFallbackMs.set(file, (topLevelFallbackMs.get(file) ?? 0) + dur);
    }

    // Skip suite container rollups so leaf test timings are never double-counted.
    if (detailsType === 'suite') continue;

    const status = ev.skip ? 'skip' : ev.todo ? 'todo' : ev.type === 'test:fail' ? 'fail' : 'pass';
    tests.push({
      file,
      name: String(ev.name ?? ''),
      durationMs: dur,
      status,
      nesting,
    });

    const entry = ensureFile(file);
    entry.testCount += 1;
    if (status === 'pass') entry.passed += 1;
    else if (status === 'fail') entry.failed += 1;
    else if (status === 'skip') entry.skipped += 1;
  }

  for (const [file, entry] of fileMap) {
    if (entry.durationMs === 0 && topLevelFallbackMs.has(file)) {
      entry.durationMs = topLevelFallbackMs.get(file) ?? 0;
    }
  }

  return {
    files: [...fileMap.values()],
    tests,
    counts,
    totalDurationMs,
  };
}

/**
 * Parse TAP v13 output produced by `node --test --test-reporter=tap`.
 * Handles flat single/multi-file TAP as well as nested `# Subtest:` blocks.
 *
 * @param {string} rawTap
 * @param {string} [repoRoot]
 * @param {{ defaultFile?: string }} [opts]
 * @returns {{
 *   files: { file: string, durationMs: number, testCount: number, passed: number, failed: number, skipped: number }[],
 *   tests: { file: string, name: string, durationMs: number, status: 'pass' | 'fail' | 'skip' | 'todo', nesting: number }[],
 *   counts: { tests: number, passed: number, failed: number, skipped: number, todo: number } | null,
 *   totalDurationMs: number | null,
 * }}
 */
export function parseTapTimingOutput(rawTap, repoRoot = process.cwd(), opts = {}) {
  const defaultFile = opts.defaultFile ? normalizeTestFilePath(opts.defaultFile, repoRoot) : '<tap>';
  const lines = String(rawTap || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');

  /** @type {Map<string, { file: string, durationMs: number, testCount: number, passed: number, failed: number, skipped: number }>} */
  const fileMap = new Map();
  /** @type {{ file: string, name: string, durationMs: number, status: 'pass' | 'fail' | 'skip' | 'todo', nesting: number }[]} */
  const tests = [];
  /** @type {Record<string, number>} */
  const summaryStats = {};

  const ensureFile = (file) => {
    let entry = fileMap.get(file);
    if (!entry) {
      entry = { file, durationMs: 0, testCount: 0, passed: 0, failed: 0, skipped: 0 };
      fileMap.set(file, entry);
    }
    return entry;
  };

  /** @type {{ indent: number, name: string, isFile: boolean, hasChildren: boolean }[]} */
  const subtestStack = [];
  /** @type {{ file: string, name: string, ok: boolean, skip: boolean, todo: boolean, indent: number, isFileWrapper: boolean, durationMs: number, detailsType: string | null } | null} */
  let pendingResult = null;
  let inYaml = false;
  let yamlIndent = 0;

  const flushPending = () => {
    if (!pendingResult) return;
    const item = pendingResult;
    pendingResult = null;

    if (item.isFileWrapper) {
      const entry = ensureFile(item.file);
      entry.durationMs = item.durationMs;
      return;
    }
    if (item.detailsType === 'suite') return;

    const status = item.skip ? 'skip' : item.todo ? 'todo' : item.ok ? 'pass' : 'fail';
    const nesting = Math.max(0, Math.floor(item.indent / 4) - (item.file !== defaultFile ? 1 : 0));
    tests.push({
      file: item.file,
      name: item.name,
      durationMs: item.durationMs,
      status,
      nesting,
    });
    const entry = ensureFile(item.file);
    entry.testCount += 1;
    if (status === 'pass') entry.passed += 1;
    else if (status === 'fail') entry.failed += 1;
    else if (status === 'skip') entry.skipped += 1;
    if (item.file === defaultFile) {
      entry.durationMs += item.durationMs;
    }
  };

  for (const rawLine of lines) {
    let indent = 0;
    while (indent < rawLine.length && rawLine[indent] === ' ') indent++;
    const trimmed = rawLine.slice(indent).trimEnd();
    if (!trimmed) continue;

    if (inYaml) {
      if (trimmed === '...' && indent >= yamlIndent - 2) {
        inYaml = false;
        flushPending();
        continue;
      }
      const durMatch = YAML_DURATION_RE.exec(trimmed);
      if (durMatch && pendingResult) {
        pendingResult.durationMs = Number.parseFloat(durMatch[1]) || 0;
      }
      const typeMatch = YAML_TYPE_RE.exec(trimmed);
      if (typeMatch && pendingResult) {
        pendingResult.detailsType = typeMatch[1];
      }
      continue;
    }

    if (trimmed === '---' && pendingResult) {
      inYaml = true;
      yamlIndent = indent;
      continue;
    }

    if (pendingResult) {
      flushPending();
    }

    const subMatch = SUBTEST_LINE_RE.exec(trimmed);
    if (subMatch) {
      while (subtestStack.length > 0 && subtestStack[subtestStack.length - 1].indent >= indent) {
        subtestStack.pop();
      }
      if (subtestStack.length > 0) {
        subtestStack[subtestStack.length - 1].hasChildren = true;
      }
      const rawName = unescapeTapName(subMatch[1].trim());
      const isFile = indent === 0 && TEST_FILE_SUFFIX_RE.test(rawName);
      subtestStack.push({
        indent,
        name: isFile ? normalizeTestFilePath(rawName, repoRoot) : rawName,
        isFile,
        hasChildren: false,
      });
      continue;
    }

    const resMatch = RESULT_LINE_RE.exec(trimmed);
    if (resMatch) {
      while (subtestStack.length > 0 && subtestStack[subtestStack.length - 1].indent > indent) {
        subtestStack.pop();
      }
      const matchingSub =
        subtestStack.length > 0 && subtestStack[subtestStack.length - 1].indent === indent
          ? subtestStack.pop()
          : null;
      const { name, skip, todo } = parseTapResultName(resMatch[3]);
      const activeFileFrame = subtestStack.find((s) => s.isFile);
      const isFileWrapper = Boolean(
        matchingSub?.isFile || (indent === 0 && TEST_FILE_SUFFIX_RE.test(name) && matchingSub?.hasChildren)
      );
      const file = isFileWrapper
        ? normalizeTestFilePath(matchingSub?.name ?? name, repoRoot)
        : activeFileFrame
          ? activeFileFrame.name
          : defaultFile;

      pendingResult = {
        file,
        name,
        ok: !resMatch[1],
        skip,
        todo,
        indent,
        isFileWrapper,
        durationMs: 0,
        detailsType: null,
      };
      continue;
    }

    if (indent === 0) {
      const sumMatch = SUMMARY_COUNT_RE.exec(trimmed);
      if (sumMatch) {
        summaryStats[sumMatch[1]] = Number.parseFloat(sumMatch[2]) || 0;
      }
    }
  }

  flushPending();

  const totalDurationMs = Number.isFinite(summaryStats.duration_ms) ? summaryStats.duration_ms : null;
  if (totalDurationMs !== null && fileMap.has(defaultFile) && fileMap.size === 1) {
    const only = fileMap.get(defaultFile);
    if (only && only.durationMs === 0) only.durationMs = totalDurationMs;
  }

  const hasSummaryCounts = Object.hasOwn(summaryStats, 'tests');
  const counts = hasSummaryCounts
    ? {
        tests: Math.trunc(summaryStats.tests ?? 0),
        passed: Math.trunc(summaryStats.pass ?? 0),
        failed: Math.trunc(summaryStats.fail ?? 0),
        skipped: Math.trunc(summaryStats.skipped ?? 0),
        todo: Math.trunc(summaryStats.todo ?? 0),
      }
    : null;

  return {
    files: [...fileMap.values()],
    tests,
    counts,
    totalDurationMs,
  };
}

/**
 * Round a duration in ms to 2 decimal places deterministically.
 *
 * @param {number} ms
 * @returns {number}
 */
function roundMs(ms) {
  return Math.round((Number.isFinite(ms) ? ms : 0) * 100) / 100;
}

/**
 * Build a deterministic ranked timing report with per-tier breakdown.
 *
 * @param {{
 *   files: { file: string, durationMs: number, testCount: number, passed: number, failed: number, skipped: number }[],
 *   tests: { file: string, name: string, durationMs: number, status: 'pass' | 'fail' | 'skip' | 'todo', nesting: number }[],
 *   wallMs?: number | null,
 *   sumTestMsOverride?: number | null,
 *   counts?: { tests: number, passed: number, failed: number, skipped: number, todo: number } | null,
 *   fileToTier?: Map<string, string>,
 *   top?: number,
 * }} input
 */
export function buildTimingReport(input) {
  const top = Number.isInteger(input.top) && input.top > 0 ? input.top : 20;
  const tierLookup = input.fileToTier ?? new Map();

  const files = (input.files ?? [])
    .map((f) => ({
      file: f.file,
      tier: tierLookup.get(f.file) ?? 'unknown',
      durationMs: roundMs(f.durationMs),
      testCount: f.testCount ?? 0,
      passed: f.passed ?? 0,
      failed: f.failed ?? 0,
      skipped: f.skipped ?? 0,
    }))
    .sort((a, b) => b.durationMs - a.durationMs || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  const tests = (input.tests ?? [])
    .map((t) => ({
      file: t.file,
      tier: tierLookup.get(t.file) ?? 'unknown',
      name: t.name,
      durationMs: roundMs(t.durationMs),
      status: t.status,
      nesting: t.nesting ?? 0,
    }))
    .sort(
      (a, b) =>
        b.durationMs - a.durationMs ||
        (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    );

  const sumFileMs = roundMs(files.reduce((acc, f) => acc + f.durationMs, 0));
  const calculatedTestMs = roundMs(tests.reduce((acc, t) => acc + t.durationMs, 0));
  const sumTestMs =
    Number.isFinite(input.sumTestMsOverride) && (input.sumTestMsOverride ?? -1) >= 0
      ? roundMs(/** @type {number} */ (input.sumTestMsOverride))
      : calculatedTestMs;
  const wallMs = roundMs(
    Number.isFinite(input.wallMs) && (input.wallMs ?? 0) > 0 ? /** @type {number} */ (input.wallMs) : sumFileMs
  );
  const parallelismRatio = wallMs > 0 ? Math.round((sumFileMs / wallMs) * 100) / 100 : 1;

  const derivedPassed = tests.filter((t) => t.status === 'pass').length;
  const derivedFailed = Math.max(
    tests.filter((t) => t.status === 'fail').length,
    files.reduce((acc, f) => acc + (f.failed ?? 0), 0)
  );
  const derivedSkipped = tests.filter((t) => t.status === 'skip').length;

  const tiersOrder = ['unit', 'integration', 'scripts'];
  if (files.some((f) => f.tier === 'unknown')) tiersOrder.push('unknown');

  /** @type {Record<string, { fileCount: number, testCount: number, durationMs: number, pctOfFileTime: number, slowestFile: string | null, slowestMs: number }>} */
  const tiers = {};
  for (const tierName of tiersOrder) {
    const tierFiles = files.filter((f) => f.tier === tierName);
    const durationMs = roundMs(tierFiles.reduce((acc, f) => acc + f.durationMs, 0));
    const testCount = tierFiles.reduce((acc, f) => acc + f.testCount, 0);
    const slowest = tierFiles[0] ?? null;
    tiers[tierName] = {
      fileCount: tierFiles.length,
      testCount,
      durationMs,
      pctOfFileTime: sumFileMs > 0 ? Math.round((durationMs / sumFileMs) * 1000) / 10 : 0,
      slowestFile: slowest ? slowest.file : null,
      slowestMs: slowest ? slowest.durationMs : 0,
    };
  }

  return {
    schema: TIMING_REPORT_SCHEMA,
    summary: {
      fileCount: files.length,
      testCount: input.counts?.tests ?? tests.length,
      passed: input.counts?.passed ?? derivedPassed,
      failed: input.counts?.failed ?? derivedFailed,
      skipped: input.counts?.skipped ?? derivedSkipped,
      wallMs,
      sumFileMs,
      sumTestMs,
      parallelismRatio,
    },
    tiers,
    slowestFiles: files.slice(0, top),
    slowestTests: tests.slice(0, top),
    files,
  };
}

/**
 * Format duration in milliseconds as concise seconds/ms string.
 *
 * @param {number} ms
 * @returns {string}
 */
export function formatDurationMs(ms) {
  if (!Number.isFinite(ms)) return '0ms';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

/**
 * Truncate text cleanly for plain-ASCII table display.
 *
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
function truncateText(text, maxLen) {
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 3)}...`;
}

/**
 * Format a timing report (and optional budget check) as clean plain ASCII tables.
 *
 * @param {ReturnType<typeof buildTimingReport>} report
 * @param {{ budgetResult?: { ok: boolean, violations: any[], warnings: any[], checkedCount: number, baselinedCount: number } | null }} [opts]
 * @returns {string}
 */
export function formatTimingTable(report, opts = {}) {
  const s = report.summary;
  const lines = [
    '== Test Timing Profile ==',
    `Files: ${s.fileCount} | Tests: ${s.testCount} (pass=${s.passed}, fail=${s.failed}, skip=${s.skipped})`,
    `Wall: ${formatDurationMs(s.wallMs)} | Sum file time: ${formatDurationMs(s.sumFileMs)} | Sum test time: ${formatDurationMs(s.sumTestMs)} | Concurrency: ${s.parallelismRatio.toFixed(2)}x`,
    '',
    'Tier Breakdown:',
    '  Tier         Files   Tests   Duration    Share   Slowest File',
  ];

  for (const [tier, info] of Object.entries(report.tiers)) {
    const line =
      `  ${tier.padEnd(12)} ` +
      `${String(info.fileCount).padStart(5)}   ` +
      `${String(info.testCount).padStart(5)}   ` +
      `${formatDurationMs(info.durationMs).padStart(8)}   ` +
      `${`${info.pctOfFileTime.toFixed(1)}%`.padStart(6)}   ` +
      `${info.slowestFile ? `${info.slowestFile} (${formatDurationMs(info.slowestMs)})` : '-'}`;
    lines.push(line);
  }

  lines.push('', `Top ${report.slowestFiles.length} Slowest Files:`);
  lines.push('  Rank  Duration   Tier         Tests  File');
  report.slowestFiles.forEach((f, idx) => {
    lines.push(
      `  ${String(idx + 1).padStart(4)}  ${formatDurationMs(f.durationMs).padStart(8)}   ${f.tier.padEnd(12)} ${String(f.testCount).padStart(5)}  ${f.file}`
    );
  });

  lines.push('', `Top ${report.slowestTests.length} Slowest Tests:`);
  lines.push('  Rank  Duration   File                                       Test');
  report.slowestTests.forEach((t, idx) => {
    lines.push(
      `  ${String(idx + 1).padStart(4)}  ${formatDurationMs(t.durationMs).padStart(8)}   ${truncateText(t.file, 41).padEnd(42)} ${truncateText(t.name, 72)}`
    );
  });

  const budget = opts.budgetResult;
  if (budget) {
    lines.push('', 'Duration Budget:');
    lines.push(
      `  Status: ${budget.ok ? 'PASS' : 'FAIL'} | Checked: ${budget.checkedCount} files | Baselined exceptions: ${budget.baselinedCount} | Violations: ${budget.violations.length} | Warnings: ${budget.warnings.length}`
    );
    for (const v of budget.violations) {
      lines.push(
        `  FAIL  ${v.file} (${v.tier}): ${formatDurationMs(v.durationMs)} > budget ${formatDurationMs(v.ceilingMs)} (${v.source})`
      );
    }
    for (const w of budget.warnings) {
      lines.push(`  WARN  ${w.file}: ${w.message}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
