#!/usr/bin/env node
// Static HTML + Markdown dashboard generator for Fuzz Monkey QA history (#727),
// inspired by Netflix's Chaos Monkey (https://netflix.github.io/chaosmonkey/).
//
// Reads append-only monthly ledger files (`ledger/YYYY-MM.jsonl`) and generates:
//   - `dashboard/index.html` (zero external dependencies, strict HTML/XSS escaping)
//   - `README.md` (coverage heatmap, untested gaps, error-to-issue tracker, recent runs)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HARNESS_CATALOG } from '../src/catalog.js';
import { writeFileAtomic } from '../src/fs-safe.js';
import { normalizeError } from './lib/bug-filer.mjs';
import { assertConfinedPath, assertNotSymlink, readLedgerDir } from './lib/fuzz-monkey-ledger.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;
const DEFAULT_ISSUE_REPO = 'littledog-inds/harness-mgr';
const MAX_TIMELINE_RECORDS = 500;

export const EXPECTED_PLATFORM_CELLS = Object.freeze([
  { os: 'linux', distro: 'ubuntu', pkgManager: 'apt-get' },
  { os: 'linux', distro: 'debian', pkgManager: 'apt-get' },
  { os: 'linux', distro: '*', pkgManager: 'npm' },
  { os: 'darwin', distro: 'macos', pkgManager: 'brew' },
  { os: 'darwin', distro: 'macos', pkgManager: 'npm' },
  { os: 'win32', distro: 'windows', pkgManager: 'winget' },
  { os: 'win32', distro: 'windows', pkgManager: 'npm' },
]);

export const HELP = `Usage: node scripts/qa-history-dashboard.mjs --dir <hm-qa-dir> [options]

Generates a zero-dependency static HTML dashboard (dashboard/index.html) and Markdown
summary (README.md) from Fuzz Monkey ledger/YYYY-MM.jsonl history.

Options:
  --dir <path>         Repository root or directory containing ledger/YYYY-MM.jsonl (required).
  --out-html <file>    Output HTML file (default: <dir>/dashboard/index.html).
  --out-readme <file>  Output Markdown summary file (default: <dir>/README.md).
  --issue-repo <o/r>   GitHub repo for #NNN issue links (default: ${DEFAULT_ISSUE_REPO}).
  --json               Print dashboard summary JSON to stdout.
  -h, --help           Show this help.
`;

/**
 * Strict HTML entity escaping for text and attribute contexts.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Escape Markdown table cell text cleanly so pipes/newlines never break tables.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeMarkdownCell(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replaceAll('|', '\\|')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .trim();
}

/**
 * Serialize a value as JSON safe for embedding inside an HTML `<script>` element.
 * Escapes `<`, `>`, `&`, U+2028, and U+2029 so untrusted data can never terminate the script tag.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

/**
 * Load all known catalog tool IDs from `src/catalog.js` and `catalog/registry.json`.
 *
 * @param {string} [repoRoot]
 * @returns {string[]}
 */
export function loadCatalogToolIds(repoRoot = ROOT) {
  const ids = new Set();
  for (const h of HARNESS_CATALOG || []) {
    if (h?.id) ids.add(String(h.id).toLowerCase());
  }
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'catalog', 'registry.json'), 'utf8'));
    for (const key of ['harnesses', 'utilities', 'mcps', 'lsps', 'skills', 'apps']) {
      for (const item of Array.isArray(reg?.[key]) ? reg[key] : []) {
        if (item?.id) ids.add(String(item.id).toLowerCase());
      }
    }
  } catch {
    // Offline/minimal fixture invocations may omit catalog/registry.json.
  }
  return [...ids].sort();
}

/**
 * Compute OS x distro x package-manager x catalog-tool coverage heatmap over a time window.
 *
 * @param {any[]} records
 * @param {{ now?: Date | string | number, windowDays?: number, catalogTools?: string[] }} [opts]
 */
export function computeCoverageHeatmap(records, { now = new Date(), windowDays = 7, catalogTools = [] } = {}) {
  const nowMs = new Date(now).getTime();
  const cutoffMs = Number.isFinite(windowDays) && windowDays > 0 ? nowMs - windowDays * 86_400_000 : -Infinity;
  const inWindow = (Array.isArray(records) ? records : []).filter((r) => {
    const t = new Date(r?.ts).getTime();
    return Number.isFinite(t) && t >= cutoffMs && t <= nowMs + 60_000;
  });

  /** @type {Map<string, { os: string, distro: string, pkgManager: string, total: number, passed: number, failed: number, lastSeen: string }>} */
  const cellMap = new Map();
  /** @type {Map<string, { id: string, total: number, passed: number, failed: number, lastSeen: string }>} */
  const toolMap = new Map();
  const suites = { lifecycle: 0, update: 0, distro: 0 };

  let passed = 0;
  let failed = 0;
  for (const rec of inWindow) {
    const isPass = rec.outcome === 'pass';
    if (isPass) passed++;
    else failed++;
    if (Object.hasOwn(suites, rec.suite)) suites[rec.suite]++;

    const osName = String(rec.machine?.os || 'unknown');
    const distro = String(rec.machine?.distro || 'unknown');
    const pms = Array.isArray(rec.machine?.pkgManagers) && rec.machine.pkgManagers.length > 0
      ? rec.machine.pkgManagers
      : ['unknown'];
    for (const pm of pms) {
      const key = `${osName}\u0000${distro}\u0000${pm}`;
      const cur = cellMap.get(key) || { os: osName, distro, pkgManager: pm, total: 0, passed: 0, failed: 0, lastSeen: '' };
      cur.total++;
      if (isPass) cur.passed++;
      else cur.failed++;
      if (!cur.lastSeen || String(rec.ts) > cur.lastSeen) cur.lastSeen = String(rec.ts);
      cellMap.set(key, cur);
    }

    const touchedTools = new Set();
    for (const inst of Array.isArray(rec.installed) ? rec.installed : []) {
      if (inst?.id) touchedTools.add(String(inst.id).toLowerCase());
    }
    for (const up of Array.isArray(rec.upgraded) ? rec.upgraded : []) {
      if (up?.id) touchedTools.add(String(up.id).toLowerCase());
    }
    for (const id of touchedTools) {
      const cur = toolMap.get(id) || { id, total: 0, passed: 0, failed: 0, lastSeen: '' };
      cur.total++;
      if (isPass) cur.passed++;
      else cur.failed++;
      if (!cur.lastSeen || String(rec.ts) > cur.lastSeen) cur.lastSeen = String(rec.ts);
      toolMap.set(id, cur);
    }
  }

  const cells = [...cellMap.values()].sort((a, b) =>
    a.os.localeCompare(b.os) || a.distro.localeCompare(b.distro) || a.pkgManager.localeCompare(b.pkgManager)
  );

  const untestedPlatforms = EXPECTED_PLATFORM_CELLS.filter((exp) =>
    !cells.some((c) => c.os === exp.os && (exp.distro === '*' || c.distro.includes(exp.distro)) && c.pkgManager === exp.pkgManager)
  );

  const knownTools = [...new Set((catalogTools || []).map((id) => String(id).toLowerCase()))].sort();
  const testedTools = [...toolMap.values()].sort((a, b) => b.total - a.total || a.id.localeCompare(b.id));
  const untestedTools = knownTools.filter((id) => !toolMap.has(id));
  const testedKnownCount = knownTools.length - untestedTools.length;
  const coveragePct = knownTools.length > 0 ? Math.round((testedKnownCount / knownTools.length) * 1000) / 10 : 0;

  return {
    windowDays,
    totalRuns: inWindow.length,
    passed,
    failed,
    passRate: inWindow.length > 0 ? Math.round((passed / inWindow.length) * 1000) / 10 : 0,
    suites,
    cells,
    untestedPlatforms,
    tools: {
      tested: testedTools,
      untested: untestedTools,
      totalCatalog: knownTools.length,
      testedCatalog: testedKnownCount,
      coveragePct,
    },
  };
}

/**
 * Aggregate recurring errors, map them to linked GH issues (#NNN), first-seen commit,
 * last-seen commit, and inferred fixed-in commit (earliest later passing commit for the same suite).
 *
 * @param {any[]} records
 */
export function computeErrorTracker(records) {
  const chronological = [...(Array.isArray(records) ? records : [])].sort((a, b) =>
    String(a.ts).localeCompare(String(b.ts))
  );

  /** @type {Map<string, any>} */
  const groups = new Map();
  for (const rec of chronological) {
    if (rec.outcome !== 'fail' || !Array.isArray(rec.errors) || rec.errors.length === 0) continue;
    for (const err of rec.errors) {
      const oracle = String(err.oracle || 'unknown');
      const norm = normalizeError(err.summary || '').slice(0, 120);
      const discriminator = err.issue || err.fingerprint || '';
      const key = `${rec.suite}|${oracle}|${norm}|${discriminator}`;
      let entry = groups.get(key);
      if (!entry) {
        entry = {
          key,
          suite: rec.suite,
          oracle,
          summary: String(err.summary || ''),
          issue: err.issue || null,
          count: 0,
          platforms: new Set(),
          failedScenarios: new Set(),
          seeds: [],
          firstSeenTs: rec.ts,
          firstSeenCommit: rec.commit,
          lastSeenTs: rec.ts,
          lastSeenCommit: rec.commit,
          fixedInCommit: null,
        };
        groups.set(key, entry);
      }
      entry.count++;
      if (!entry.issue && err.issue) entry.issue = err.issue;
      const platformKey = `${rec.machine?.os || 'unknown'}/${rec.machine?.distro || 'unknown'}`;
      const scenarioKey = `${rec.seed}\u0000${platformKey}\u0000${rec.machine?.arch || ''}\u0000${rec.machine?.envProfile || ''}\u0000${rec.machine?.pathShape || ''}\u0000${rec.planHash || ''}`;
      entry.platforms.add(platformKey);
      entry.failedScenarios.add(scenarioKey);
      if (entry.seeds.length < 5 && !entry.seeds.includes(rec.seed)) entry.seeds.push(rec.seed);
      if (String(rec.ts) < String(entry.firstSeenTs)) {
        entry.firstSeenTs = rec.ts;
        entry.firstSeenCommit = rec.commit;
      }
      if (String(rec.ts) >= String(entry.lastSeenTs)) {
        entry.lastSeenTs = rec.ts;
        entry.lastSeenCommit = rec.commit;
      }
    }
  }

  // Only mark fixedInCommit when a later commit passes cleanly on the exact failing scenario
  // (same suite, seed, OS/distro, arch, envProfile, pathShape, and planned walk hash) after lastSeenTs.
  const out = [];
  for (const entry of groups.values()) {
    const fixCandidate = chronological.find((rec) =>
      rec.suite === entry.suite &&
      rec.outcome === 'pass' &&
      rec.commit &&
      rec.commit !== 'local' &&
      rec.commit !== entry.lastSeenCommit &&
      String(rec.ts) > String(entry.lastSeenTs) &&
      entry.failedScenarios.has(`${rec.seed}\u0000${rec.machine?.os || 'unknown'}/${rec.machine?.distro || 'unknown'}\u0000${rec.machine?.arch || ''}\u0000${rec.machine?.envProfile || ''}\u0000${rec.machine?.pathShape || ''}\u0000${rec.planHash || ''}`)
    );
    const { failedScenarios: _internalScenarios, ...publicEntry } = entry;
    out.push({
      ...publicEntry,
      platforms: [...entry.platforms].sort(),
      fixedInCommit: fixCandidate ? fixCandidate.commit : null,
    });
  }

  return out.sort((a, b) => b.count - a.count || String(b.lastSeenTs).localeCompare(String(a.lastSeenTs)));
}

/**
 * Compute full dashboard dataset from ledger records.
 *
 * @param {any[]} records
 * @param {{ now?: Date | string | number, catalogTools?: string[], issueRepo?: string }} [opts]
 */
export function computeDashboardData(records, { now = new Date(), catalogTools = loadCatalogToolIds(), issueRepo = DEFAULT_ISSUE_REPO } = {}) {
  const nowIso = new Date(now).toISOString();
  const sortedDesc = [...(Array.isArray(records) ? records : [])].sort((a, b) =>
    String(b.ts).localeCompare(String(a.ts)) || b.seed - a.seed
  );
  const totalRuns = sortedDesc.length;
  const passed = sortedDesc.filter((r) => r.outcome === 'pass').length;
  const failed = totalRuns - passed;
  const heatmap7d = computeCoverageHeatmap(sortedDesc, { now: nowIso, windowDays: 7, catalogTools });
  const heatmap30d = computeCoverageHeatmap(sortedDesc, { now: nowIso, windowDays: 30, catalogTools });
  const errorTracker = computeErrorTracker(sortedDesc);

  return {
    generatedAt: nowIso,
    issueRepo,
    summary: {
      totalRuns,
      passed,
      failed,
      passRate: totalRuns > 0 ? Math.round((passed / totalRuns) * 1000) / 10 : 0,
      latestTs: sortedDesc[0]?.ts || null,
      earliestTs: sortedDesc.at(-1)?.ts || null,
    },
    heatmap7d,
    heatmap30d,
    errorTracker,
    timeline: sortedDesc.slice(0, MAX_TIMELINE_RECORDS),
  };
}

/**
 * Render a validated GitHub issue anchor tag, or an escaped plain fallback.
 *
 * @param {string | null} issueRef
 * @param {string} issueRepo
 */
function renderIssueLinkHtml(issueRef, issueRepo) {
  if (!issueRef || !/^#[1-9]\d{0,7}$/.test(issueRef)) return '<span class="muted">unlinked</span>';
  const num = issueRef.slice(1);
  const safeRepo = /^[\w.-]+\/[\w.-]+$/.test(issueRepo) ? issueRepo : DEFAULT_ISSUE_REPO;
  const href = `https://github.com/${safeRepo}/issues/${num}`;
  return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(issueRef)}</a>`;
}

/**
 * Render the coverage heatmap table rows for static HTML.
 *
 * @param {ReturnType<typeof computeCoverageHeatmap>} hm
 */
function renderHeatmapRowsHtml(hm) {
  if (!hm.cells.length) return '<tr><td colspan="6" class="muted">No runs recorded in this window.</td></tr>';
  return hm.cells.map((c) => {
    const rate = c.total > 0 ? Math.round((c.passed / c.total) * 100) : 0;
    const tone = c.failed > 0 ? 'badge-fail' : 'badge-pass';
    return `<tr>
      <td>${escapeHtml(c.os)}</td>
      <td>${escapeHtml(c.distro)}</td>
      <td><code>${escapeHtml(c.pkgManager)}</code></td>
      <td>${c.total}</td>
      <td><span class="badge ${tone}">${c.passed} pass / ${c.failed} fail (${rate}%)</span></td>
      <td><code>${escapeHtml(c.lastSeen.slice(0, 19).replace('T', ' '))}Z</code></td>
    </tr>`;
  }).join('\n');
}

/**
 * Render the zero-dependency static HTML dashboard (`dashboard/index.html`).
 *
 * @param {ReturnType<typeof computeDashboardData>} data
 * @returns {string}
 */
export function renderDashboardHtml(data) {
  const safeRepo = /^[\w.-]+\/[\w.-]+$/.test(data.issueRepo || '') ? data.issueRepo : DEFAULT_ISSUE_REPO;
  const embeddedPayload = safeJsonForScript({
    issueRepo: safeRepo,
    timeline: data.timeline,
  });

  const errorRows = data.errorTracker.length === 0
    ? '<tr><td colspan="7" class="muted">No recurring failures recorded.</td></tr>'
    : data.errorTracker.map((e) => `<tr>
        <td><code>${escapeHtml(e.suite)}</code></td>
        <td><code>${escapeHtml(e.oracle)}</code></td>
        <td>${escapeHtml(e.summary)}</td>
        <td>${renderIssueLinkHtml(e.issue, safeRepo)}</td>
        <td>${e.count}</td>
        <td><code>${escapeHtml(String(e.firstSeenCommit || 'local').slice(0, 10))}</code></td>
        <td>${e.fixedInCommit ? `<span class="badge badge-pass"><code>${escapeHtml(e.fixedInCommit.slice(0, 10))}</code></span>` : '<span class="badge badge-warn">open</span>'}</td>
      </tr>`).join('\n');

  const untested7d = data.heatmap7d.untestedPlatforms.length === 0
    ? '<span class="badge badge-pass">All expected platform/PM cells covered</span>'
    : data.heatmap7d.untestedPlatforms.map((g) => `<span class="badge badge-warn">${escapeHtml(`${g.os}/${g.distro}/${g.pkgManager}`)}</span>`).join(' ');

  const untestedTools7d = data.heatmap7d.tools.untested.slice(0, 30)
    .map((id) => `<code>${escapeHtml(id)}</code>`).join(' ') || '<span class="muted">none</span>';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
  <title>Fuzz Monkey QA History Dashboard</title>
  <style>
    :root { --bg: #0d1117; --card: #161b22; --border: #30363d; --text: #e6edf3; --muted: #8b949e; --pass: #238636; --fail: #da3633; --warn: #9e6a03; --accent: #58a6ff; }
    @media (prefers-color-scheme: light) {
      :root { --bg: #f6f8fa; --card: #ffffff; --border: #d0d7de; --text: #1f2328; --muted: #57606a; --pass: #1a7f37; --fail: #cf222e; --warn: #9a6700; --accent: #0969da; }
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
    main { max-width: 1200px; margin: 0 auto; padding: 24px 16px 64px; }
    h1, h2, h3 { margin: 0 0 12px; }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.88em; }
    .muted { color: var(--muted); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin: 16px 0 24px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 14px; }
    .kpi { font-size: 1.6rem; font-weight: 700; }
    .section { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 16px; margin-bottom: 20px; }
    table { width: 100%; border-collapse: collapse; font-size: 0.92rem; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.78rem; font-weight: 600; color: #fff; }
    .badge-pass { background: var(--pass); }
    .badge-fail { background: var(--fail); }
    .badge-warn { background: var(--warn); }
    .filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
    .filters input, .filters select, button { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font-size: 0.9rem; }
    button { cursor: pointer; }
    details.run { border: 1px solid var(--border); border-radius: 6px; padding: 8px 12px; margin-bottom: 8px; background: var(--bg); }
    details.run summary { cursor: pointer; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .detail-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; margin-top: 10px; }
    .replay-box { display: flex; gap: 8px; align-items: center; margin-top: 8px; flex-wrap: wrap; }
    .replay-box code { background: var(--card); border: 1px solid var(--border); padding: 4px 8px; border-radius: 4px; word-break: break-all; }
    .tabs { display: flex; gap: 8px; margin-bottom: 12px; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>Fuzz Monkey QA History Dashboard</h1>
      <p class="muted">Permanent ledger for <code>harness-mgr</code> Fuzz Monkey runs (inspired by Netflix's <a href="https://netflix.github.io/chaosmonkey/" target="_blank" rel="noopener noreferrer">Chaos Monkey</a>). Generated <code>${escapeHtml(data.generatedAt)}</code>.</p>
    </header>

    <section class="grid" aria-label="Summary metrics">
      <div class="card"><div class="muted">Total Runs</div><div class="kpi">${data.summary.totalRuns}</div></div>
      <div class="card"><div class="muted">Pass Rate</div><div class="kpi">${data.summary.passRate}%</div></div>
      <div class="card"><div class="muted">Passed / Failed</div><div class="kpi">${data.summary.passed} / ${data.summary.failed}</div></div>
      <div class="card"><div class="muted">7d Runs</div><div class="kpi">${data.heatmap7d.totalRuns}</div></div>
      <div class="card"><div class="muted">30d Catalog Tools</div><div class="kpi">${data.heatmap30d.tools.testedCatalog}/${data.heatmap30d.tools.totalCatalog}</div></div>
      <div class="card"><div class="muted">Error Families</div><div class="kpi">${data.errorTracker.length}</div></div>
    </section>

    <section class="section">
      <h2>Coverage Heatmap</h2>
      <div class="tabs">
        <button type="button" id="tab-7d">Last 7 days (${data.heatmap7d.totalRuns})</button>
        <button type="button" id="tab-30d">Last 30 days (${data.heatmap30d.totalRuns})</button>
      </div>
      <div id="panel-7d">
        <table>
          <thead><tr><th>OS</th><th>Distro</th><th>Pkg Manager</th><th>Runs</th><th>Outcome</th><th>Last Seen</th></tr></thead>
          <tbody>${renderHeatmapRowsHtml(data.heatmap7d)}</tbody>
        </table>
        <p><strong>Untested platform/PM gaps (7d):</strong> ${untested7d}</p>
        <p><strong>Untested catalog tools (7d, showing up to 30):</strong> ${untestedTools7d}</p>
      </div>
      <div id="panel-30d" class="hidden">
        <table>
          <thead><tr><th>OS</th><th>Distro</th><th>Pkg Manager</th><th>Runs</th><th>Outcome</th><th>Last Seen</th></tr></thead>
          <tbody>${renderHeatmapRowsHtml(data.heatmap30d)}</tbody>
        </table>
      </div>
    </section>

    <section class="section">
      <h2>Error-to-Issue Tracker</h2>
      <table>
        <thead><tr><th>Suite</th><th>Oracle</th><th>Summary</th><th>GH Issue</th><th>Hits</th><th>First Seen</th><th>Fixed In</th></tr></thead>
        <tbody>${errorRows}</tbody>
      </table>
    </section>

    <section class="section">
      <h2>Searchable Machine Timeline</h2>
      <div class="filters">
        <input id="f-q" type="search" placeholder="Search tool, error, commit, seed...">
        <select id="f-os"><option value="">All OS</option></select>
        <select id="f-distro"><option value="">All Distros</option></select>
        <select id="f-pm"><option value="">All Pkg Managers</option></select>
        <select id="f-suite"><option value="">All Suites</option><option value="lifecycle">lifecycle</option><option value="update">update</option><option value="distro">distro</option></select>
        <select id="f-outcome"><option value="">Pass + Fail</option><option value="fail">Failed only</option><option value="pass">Passed only</option></select>
        <input id="f-issue" type="text" placeholder="Issue #NNN" style="width:120px">
      </div>
      <p class="muted" id="timeline-count"></p>
      <div id="timeline-list"></div>
    </section>
  </main>

  <script type="application/json" id="hm-qa-data">${embeddedPayload}</script>
  <script>
    (function () {
      var payload = JSON.parse(document.getElementById('hm-qa-data').textContent || '{}');
      var records = Array.isArray(payload.timeline) ? payload.timeline : [];
      var issueRepo = payload.issueRepo || 'littledog-inds/harness-mgr';

      var tab7 = document.getElementById('tab-7d');
      var tab30 = document.getElementById('tab-30d');
      var panel7 = document.getElementById('panel-7d');
      var panel30 = document.getElementById('panel-30d');
      tab7.addEventListener('click', function () { panel7.classList.remove('hidden'); panel30.classList.add('hidden'); });
      tab30.addEventListener('click', function () { panel30.classList.remove('hidden'); panel7.classList.add('hidden'); });

      function fillSelect(id, values) {
        var sel = document.getElementById(id);
        values.forEach(function (v) {
          var opt = document.createElement('option');
          opt.value = v;
          opt.textContent = v;
          sel.appendChild(opt);
        });
      }
      var uniq = function (arr) { return Array.from(new Set(arr.filter(Boolean))).sort(); };
      fillSelect('f-os', uniq(records.map(function (r) { return r.machine && r.machine.os; })));
      fillSelect('f-distro', uniq(records.map(function (r) { return r.machine && r.machine.distro; })));
      fillSelect('f-pm', uniq(records.reduce(function (a, r) { return a.concat((r.machine && r.machine.pkgManagers) || []); }, [])));

      function el(tag, text, cls) {
        var node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      function renderTimeline() {
        var q = document.getElementById('f-q').value.trim().toLowerCase();
        var fOs = document.getElementById('f-os').value;
        var fDistro = document.getElementById('f-distro').value;
        var fPm = document.getElementById('f-pm').value;
        var fSuite = document.getElementById('f-suite').value;
        var fOutcome = document.getElementById('f-outcome').value;
        var fIssue = document.getElementById('f-issue').value.trim().replace(/^#/, '');

        var matched = records.filter(function (r) {
          var m = r.machine || {};
          if (fOs && m.os !== fOs) return false;
          if (fDistro && m.distro !== fDistro) return false;
          if (fPm && (!Array.isArray(m.pkgManagers) || m.pkgManagers.indexOf(fPm) === -1)) return false;
          if (fSuite && r.suite !== fSuite) return false;
          if (fOutcome && r.outcome !== fOutcome) return false;
          if (fIssue && !(r.errors || []).some(function (e) { return e.issue === '#' + fIssue; })) return false;
          if (q && JSON.stringify(r).toLowerCase().indexOf(q) === -1) return false;
          return true;
        });

        var visible = matched.slice(0, 150);
        document.getElementById('timeline-count').textContent = 'Showing ' + visible.length + ' of ' + matched.length + ' matched (' + records.length + ' recent runs loaded)';
        var container = document.getElementById('timeline-list');
        container.textContent = '';

        var safeReplayRe = /^node scripts\\/fuzz-monkey-(?:lifecycle|downlevel)-qa\\.mjs(?: --(?:seed \\d{1,10}|profile [a-z0-9-]{1,32}|steps \\d{1,3}|replay [A-Za-z0-9._-](?:[A-Za-z0-9._/-]{0,118}[A-Za-z0-9._-])?\\.json))+$/;
        visible.forEach(function (r) {
          var det = el('details', null, 'run');
          var sum = el('summary');
          sum.appendChild(el('span', r.outcome.toUpperCase(), 'badge ' + (r.outcome === 'pass' ? 'badge-pass' : 'badge-fail')));
          sum.appendChild(el('code', (r.ts || '').slice(0, 19).replace('T', ' ') + 'Z'));
          sum.appendChild(el('strong', r.suite + ' seed ' + r.seed));
          sum.appendChild(el('span', (r.machine ? r.machine.os + '/' + r.machine.distro + ' (' + r.machine.envProfile + ')' : ''), 'muted'));
          sum.appendChild(el('span', (r.durationMs || 0) + 'ms', 'muted'));
          det.appendChild(sum);

          var grid = el('div', null, 'detail-grid');
          var mBox = el('div');
          mBox.appendChild(el('h3', 'Machine'));
          mBox.appendChild(el('div', 'OS/Arch: ' + (r.machine.os || '') + ' / ' + (r.machine.arch || '')));
          mBox.appendChild(el('div', 'Distro: ' + (r.machine.distro || '')));
          mBox.appendChild(el('div', 'Pkg Managers: ' + ((r.machine.pkgManagers || []).join(', ') || 'none')));
          mBox.appendChild(el('div', 'Env/Path: ' + (r.machine.envProfile || '') + ' (' + (r.machine.pathShape || '') + ')'));
          mBox.appendChild(el('div', 'Commit: ' + (r.commit || 'local') + ' | Run: ' + (r.runId || 'local')));
          grid.appendChild(mBox);

          var iBox = el('div');
          iBox.appendChild(el('h3', 'Installed (' + (r.installed || []).length + ')'));
          (r.installed || []).slice(0, 12).forEach(function (it) {
            iBox.appendChild(el('div', it.id + '@' + it.version + ' [' + it.layout + ']'));
          });
          grid.appendChild(iBox);

          var uBox = el('div');
          uBox.appendChild(el('h3', 'Upgrades (' + (r.upgraded || []).length + ')'));
          (r.upgraded || []).slice(0, 12).forEach(function (u) {
            uBox.appendChild(el('div', u.id + ': ' + u.from + ' -> ' + u.to + (u.ok ? ' (ok)' : ' (fail)')));
          });
          grid.appendChild(uBox);

          if ((r.errors || []).length) {
            var eBox = el('div');
            eBox.appendChild(el('h3', 'Errors (' + r.errors.length + ')'));
            r.errors.forEach(function (e) {
              var row = el('div');
              row.appendChild(el('code', '[' + e.oracle + '] '));
              row.appendChild(document.createTextNode(e.summary + ' '));
              if (e.issue && /^#[1-9][0-9]{0,7}$/.test(e.issue)) {
                var a = el('a', e.issue);
                a.href = 'https://github.com/' + issueRepo + '/issues/' + e.issue.slice(1);
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                row.appendChild(a);
              }
              eBox.appendChild(row);
            });
            grid.appendChild(eBox);
          }
          det.appendChild(grid);

          if (r.replayCmd && safeReplayRe.test(r.replayCmd)) {
            var rep = el('div', null, 'replay-box');
            rep.appendChild(el('strong', 'Replay:'));
            rep.appendChild(el('code', r.replayCmd));
            var btn = el('button', 'Copy');
            btn.type = 'button';
            btn.addEventListener('click', function () {
              if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(r.replayCmd).catch(function () {});
                btn.textContent = 'Copied';
                setTimeout(function () { btn.textContent = 'Copy'; }, 1200);
              }
            });
            rep.appendChild(btn);
            det.appendChild(rep);
          }
          container.appendChild(det);
        });
      }

      ['f-q', 'f-os', 'f-distro', 'f-pm', 'f-suite', 'f-outcome', 'f-issue'].forEach(function (id) {
        document.getElementById(id).addEventListener('input', renderTimeline);
        document.getElementById(id).addEventListener('change', renderTimeline);
      });
      renderTimeline();
    })();
  </script>
</body>
</html>
`;
}

/**
 * Render the Markdown summary (`README.md`) for the companion `hm-qa` repository.
 *
 * @param {ReturnType<typeof computeDashboardData>} data
 * @returns {string}
 */
export function renderDashboardMarkdown(data) {
  const safeRepo = /^[\w.-]+\/[\w.-]+$/.test(data.issueRepo || '') ? data.issueRepo : DEFAULT_ISSUE_REPO;
  const lines = [
    '# Fuzz Monkey QA History',
    '',
    'Permanent, redacted history ledger for [`harness-mgr`](https://github.com/littledog-inds/harness-mgr) Fuzz Monkey runs, inspired by Netflix\'s [Chaos Monkey](https://netflix.github.io/chaosmonkey/).',
    '',
    `- **Generated:** \`${data.generatedAt}\``,
    '- **Interactive dashboard:** [`dashboard/index.html`](./dashboard/index.html)',
    '- **Query locally:** `npm run qa:history -- --dir <path-to-hm-qa>`',
    '',
    '## Summary',
    '',
    '| Window | Total Runs | Passed | Failed | Pass Rate | Catalog Tools Exercised |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    `| All time | ${data.summary.totalRuns} | ${data.summary.passed} | ${data.summary.failed} | ${data.summary.passRate}% | — |`,
    `| Last 7 days | ${data.heatmap7d.totalRuns} | ${data.heatmap7d.passed} | ${data.heatmap7d.failed} | ${data.heatmap7d.passRate}% | ${data.heatmap7d.tools.testedCatalog}/${data.heatmap7d.tools.totalCatalog} (${data.heatmap7d.tools.coveragePct}%) |`,
    `| Last 30 days | ${data.heatmap30d.totalRuns} | ${data.heatmap30d.passed} | ${data.heatmap30d.failed} | ${data.heatmap30d.passRate}% | ${data.heatmap30d.tools.testedCatalog}/${data.heatmap30d.tools.totalCatalog} (${data.heatmap30d.tools.coveragePct}%) |`,
    '',
    '## Coverage Heatmap (Last 7 Days)',
    '',
  ];

  if (data.heatmap7d.cells.length === 0) {
    lines.push('_No runs recorded in the last 7 days._', '');
  } else {
    lines.push('| OS | Distro | Package Manager | Runs | Pass | Fail | Last Seen |');
    lines.push('| --- | --- | --- | ---: | ---: | ---: | --- |');
    for (const c of data.heatmap7d.cells) {
      lines.push(`| ${escapeMarkdownCell(c.os)} | ${escapeMarkdownCell(c.distro)} | \`${escapeMarkdownCell(c.pkgManager)}\` | ${c.total} | ${c.passed} | ${c.failed} | \`${escapeMarkdownCell(c.lastSeen)}\` |`);
    }
    lines.push('');
  }

  if (data.heatmap7d.untestedPlatforms.length > 0) {
    lines.push(`**Untested platform/PM gaps (7d):** ${data.heatmap7d.untestedPlatforms.map((g) => `\`${g.os}/${g.distro}/${g.pkgManager}\``).join(', ')}`, '');
  }

  lines.push('## Error-to-Issue Tracker', '');
  if (data.errorTracker.length === 0) {
    lines.push('_No recurring failures recorded._', '');
  } else {
    lines.push('| Suite | Oracle | Summary | Issue | Hits | First Seen | Fixed In |');
    lines.push('| --- | --- | --- | --- | ---: | --- | --- |');
    for (const e of data.errorTracker.slice(0, 40)) {
      const issueCell = e.issue && /^#[1-9]\d{0,7}$/.test(e.issue)
        ? `[${e.issue}](https://github.com/${safeRepo}/issues/${e.issue.slice(1)})`
        : 'unlinked';
      const fixedCell = e.fixedInCommit ? `\`${escapeMarkdownCell(e.fixedInCommit.slice(0, 10))}\`` : 'open';
      lines.push(`| \`${escapeMarkdownCell(e.suite)}\` | \`${escapeMarkdownCell(e.oracle)}\` | ${escapeMarkdownCell(e.summary.slice(0, 120))} | ${issueCell} | ${e.count} | \`${escapeMarkdownCell(String(e.firstSeenCommit || 'local').slice(0, 10))}\` | ${fixedCell} |`);
    }
    lines.push('');
  }

  lines.push('## Recent Runs', '');
  if (data.timeline.length === 0) {
    lines.push('_No runs recorded yet._', '');
  } else {
    lines.push('| Timestamp | Suite | Seed | Machine | Profile | Outcome | Duration |');
    lines.push('| --- | --- | ---: | --- | --- | --- | ---: |');
    for (const r of data.timeline.slice(0, 25)) {
      lines.push(`| \`${escapeMarkdownCell(r.ts)}\` | \`${escapeMarkdownCell(r.suite)}\` | ${r.seed} | ${escapeMarkdownCell(`${r.machine?.os || ''}/${r.machine?.distro || ''}`)} | \`${escapeMarkdownCell(r.machine?.envProfile || '')}\` | ${r.outcome === 'pass' ? 'pass' : '**fail**'} | ${r.durationMs}ms |`);
    }
    lines.push('');
  }

  return `${lines.join('\n')}`;
}

/**
 * Read ledger files from `dir` and atomically regenerate `dashboard/index.html` and `README.md`.
 *
 * @param {{ dir: string, outHtml?: string, outReadme?: string, now?: Date | string | number, catalogTools?: string[], issueRepo?: string }} opts
 */
export function generateDashboard({ dir, outHtml, outReadme, now = new Date(), catalogTools = loadCatalogToolIds(), issueRepo = DEFAULT_ISSUE_REPO }) {
  const rootDir = path.resolve(dir);
  const { records, files, invalidLines } = readLedgerDir(rootDir, { order: 'desc' });
  const data = computeDashboardData(records, { now, catalogTools, issueRepo });
  const htmlPath = path.resolve(outHtml || path.join(rootDir, 'dashboard', 'index.html'));
  const readmePath = path.resolve(outReadme || path.join(rootDir, 'README.md'));
  if (!outHtml) assertConfinedPath(rootDir, htmlPath);
  else {
    assertNotSymlink(path.dirname(htmlPath));
    assertNotSymlink(htmlPath);
  }
  if (!outReadme) assertConfinedPath(rootDir, readmePath);
  else {
    assertNotSymlink(path.dirname(readmePath));
    assertNotSymlink(readmePath);
  }
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(readmePath), { recursive: true, mode: 0o700 });
  if (!outHtml) assertConfinedPath(rootDir, htmlPath);
  if (!outReadme) assertConfinedPath(rootDir, readmePath);
  writeFileAtomic(htmlPath, renderDashboardHtml(data), { mode: 0o600 });
  writeFileAtomic(readmePath, renderDashboardMarkdown(data), { mode: 0o600 });
  return { data, files, invalidLines, htmlPath, readmePath };
}

/**
 * Parse CLI arguments for `scripts/qa-history-dashboard.mjs`.
 *
 * @param {string[]} argv
 */
export function parseDashboardArgs(argv) {
  const opts = { help: false, dir: null, outHtml: null, outReadme: null, issueRepo: DEFAULT_ISSUE_REPO, json: false };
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
      if (flag === '-h' || flag === '--help') opts.help = true;
      else if (flag === '--dir') opts.dir = take();
      else if (flag === '--out-html') opts.outHtml = take();
      else if (flag === '--out-readme') opts.outReadme = take();
      else if (flag === '--issue-repo') {
        const repo = take();
        if (!/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repo)) throw new Error('--issue-repo must be <owner>/<name>');
        opts.issueRepo = repo;
      } else if (flag === '--json') {
        if (eq > 0) throw new Error('--json takes no value');
        opts.json = true;
      } else {
        throw new Error(`Unknown option: ${arg.slice(0, 60)}`);
      }
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
  if (!opts.help && !opts.dir) return { ok: false, error: '--dir is required' };
  return { ok: true, ...opts };
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseDashboardArgs(argv);
  if (!opts.ok) {
    process.stderr.write(`${opts.error}\n\n${HELP}`);
    return EXIT_USAGE;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return EXIT_OK;
  }
  try {
    const res = generateDashboard({
      dir: opts.dir,
      outHtml: opts.outHtml || undefined,
      outReadme: opts.outReadme || undefined,
      issueRepo: opts.issueRepo,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, htmlPath: res.htmlPath, readmePath: res.readmePath, summary: res.data.summary, invalidLines: res.invalidLines }, null, 2)}\n`);
    } else {
      process.stdout.write(`Generated dashboard (${res.data.summary.totalRuns} runs): ${res.htmlPath}, ${res.readmePath}\n`);
    }
    return EXIT_OK;
  } catch (err) {
    process.stderr.write(`qa-history-dashboard: ${String(err?.message || err).slice(0, 300)}\n`);
    return EXIT_FAIL;
  }
}

if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
