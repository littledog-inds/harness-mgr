#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { writeCoberturaReport } from './lib/cobertura.mjs';
import { appendTestConcurrencyArg } from './lib/test-concurrency.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

// Cross-OS LCOV baseline: ~91.6% lines, ~80.3% branches, ~91.2% funcs across Ubuntu/macOS/Windows.
// The Node 20 spec fallback weights branches by file length and also clears these floors.
export const DEFAULT_THRESHOLDS = Object.freeze({
  minLines: 90,
  minBranches: 80,
  minFuncs: 89,
});

export const DEFAULT_GAP_THRESHOLDS = Object.freeze({
  gapLines: 75,
  gapBranches: 65,
});

/**
 * Explicit allowlist of production files permitted to stay at 0% line coverage.
 * Every entry MUST map a repo-relative POSIX path to a non-empty rationale string.
 * Currently empty: all production files in src/ and bin/ must have >0% coverage.
 */
export const ZERO_COVERAGE_ALLOWLIST = Object.freeze({});

// Mutators must clear both floors independently on every coverage run.
const MUTATOR_FLOOR = Object.freeze({ lines: 80, branches: 75 });

// Exact file rules override directory rules, so retain both metrics on overlapping files.
const SYNC_FLOOR = Object.freeze({ lines: 80, branches: 70 });
const REMOTE_FLOOR = Object.freeze({ lines: 75, branches: 60 });
const REMOTE_FLOOR_80 = Object.freeze({ ...REMOTE_FLOOR, lines: 80 });
const REMOTE_FLOOR_85 = Object.freeze({ ...REMOTE_FLOOR, lines: 85 });

export const DEFAULT_MODULE_FLOORS = Object.freeze({
  'src/ansi.js': 80,
  'src/text.js': 80,
  'src/arch.js': 80,
  'src/auto-backup.js': MUTATOR_FLOOR,
  'src/backup.js': MUTATOR_FLOOR,
  'src/config.js': MUTATOR_FLOOR,
  'src/dotfiles.js': MUTATOR_FLOOR,
  'src/fs-safe.js': MUTATOR_FLOOR,
  'src/self-update.js': MUTATOR_FLOOR,
  'src/updater.js': MUTATOR_FLOOR,
  'src/doctor.js': 65,
  'src/doctor/diagnostics.js': 65,
  'src/doctor/install-inspect.js': 65,
  'src/doctor/instruction-files.js': 65,
  'src/doctor/locks-cache.js': 65,
  'src/doctor/syntax.js': 65,
  'src/doctor/toml.js': 65,
  'src/doctor/yaml.js': 65,
  'src/registry.js': 75,
  // Core safety, transport, sync, redaction, parser, and remote-control floors (#656).
  'src/file-lock.js': 80,
  'src/atomic-stage.js': 70,
  'src/backup-path-rules.js': 80,
  'src/backup-restore-path.js': 70,
  'src/backup-restore-io.js': 75,
  'src/backup-restore-worker.js': 75,
  'src/jsonc.js': 85,
  'src/toml-scan.js': 85,
  'src/net.js': 80,
  'src/mcp-server.js': Object.freeze({ lines: 85, branches: 80 }),
  'src/mcp-server-tools.js': 85,
  'src/redaction.js': 85,
  'src/redaction-controls.js': 85,
  'src/structured-redaction.js': 80,
  'src/subprocess.js': 75,
  'src/untrusted-text.js': 85,
  'src/win-device-names.js': 85,
  'src/sync/drift-store.js': SYNC_FLOOR,
  'src/sync/index.js': SYNC_FLOOR,
  'src/sync/mcp-sync.js': SYNC_FLOOR,
  'src/sync/rules-managed.js': SYNC_FLOOR,
  'src/sync/rules-sync.js': SYNC_FLOOR,
  'src/remote/animate.js': REMOTE_FLOOR_80,
  'src/remote/ansi-render.js': REMOTE_FLOOR_80,
  'src/remote/capability.js': REMOTE_FLOOR_80,
  'src/remote/client.js': REMOTE_FLOOR,
  'src/remote/geometry.js': REMOTE_FLOOR_85,
  'src/remote/headless.js': REMOTE_FLOOR,
  'src/remote/policy.js': REMOTE_FLOOR_85,
  'src/remote/protocol.js': REMOTE_FLOOR_80,
  'src/remote/recorder.js': REMOTE_FLOOR_80,
  'src/remote/sandbox-fixtures.js': REMOTE_FLOOR_80,
  'src/remote/sandbox.js': REMOTE_FLOOR_80,
  'src/remote/server.js': REMOTE_FLOOR,
  'src/remote/soak-session.js': REMOTE_FLOOR,
  'src/remote/soak.js': REMOTE_FLOOR_85,
  'src/remote/win-security.js': REMOTE_FLOOR,
  'src/cli/backup-auto.js': Object.freeze({ lines: 80, branches: 65 }),
  'src/remote/': REMOTE_FLOOR,
  'src/repro/': Object.freeze({ lines: 75, branches: 55 }),
  'src/mux/': Object.freeze({ lines: 75, branches: 45 }),
  'src/sync/': SYNC_FLOOR,
  'src/shell-profiles/': Object.freeze({ lines: 75, branches: 55 }),
  'src/doctor/fixers/': Object.freeze({ lines: 70, branches: 50 }),
  'src/ecosystem/': Object.freeze({ lines: 70, branches: 50 }),
});

const MAX_COVERAGE_BUFFER = 64 * 1024 * 1024;

function isInsideDir(targetPath, dirPath) {
  const normTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const normDir = process.platform === 'win32' ? dirPath.toLowerCase() : dirPath;
  const rel = path.relative(normDir, normTarget);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function toPosixRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

function resolveIncludedSourceFile(sfRaw, absRepoRoot, realRepoRoot) {
  let candidate = sfRaw.trim();
  if (!candidate) return null;

  if (candidate.startsWith('file://')) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return null;
    }
  }

  const resolved = path.resolve(absRepoRoot, candidate);
  const roots = realRepoRoot && realRepoRoot !== absRepoRoot ? [absRepoRoot, realRepoRoot] : [absRepoRoot];

  for (const root of roots) {
    const srcDir = path.join(root, 'src');
    const binDir = path.join(root, 'bin');
    if (isInsideDir(resolved, srcDir) || isInsideDir(resolved, binDir)) {
      return toPosixRel(root, resolved);
    }
  }

  return null;
}

function parseNonNegativeInt(raw) {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 48 || code > 57) return null;
  }
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) ? value : null;
}

function calcPct(hit, found) {
  if (found <= 0) return 100;
  return (hit / found) * 100;
}

function getRepoRoots(repoRoot) {
  const absRepoRoot = path.resolve(repoRoot);
  let realRepoRoot;
  try {
    realRepoRoot = fs.realpathSync.native(absRepoRoot);
  } catch {
    realRepoRoot = absRepoRoot;
  }
  return { absRepoRoot, realRepoRoot };
}

function enumerateProductionSourceFiles(absRepoRoot) {
  const results = [];
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
        results.push({
          relFile: toPosixRel(absRepoRoot, full),
          absPath: full,
        });
      }
    }
  }

  for (const dirName of ['src', 'bin']) {
    const absDir = path.join(absRepoRoot, dirName);
    let stat;
    try {
      stat = fs.statSync(absDir);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      walk(absDir);
    }
  }

  return results;
}

function readSourceLines(absPath) {
  let content;
  try {
    content = fs.readFileSync(absPath, 'utf8');
  } catch {
    return [];
  }
  return content ? content.split(/\r?\n/) : [];
}

function countSourceFileLines(absPath) {
  const lines = readSourceLines(absPath);
  let nonEmpty = 0;
  for (const line of lines) {
    if (line.trim().length > 0) nonEmpty++;
  }
  return nonEmpty > 0 ? nonEmpty : lines.length;
}

function appendMissingSourceFiles(files, seenKeys, absRepoRoot) {
  const prodFiles = enumerateProductionSourceFiles(absRepoRoot);
  let missingCount = 0;
  for (const { relFile, absPath } of prodFiles) {
    const dedupKey = process.platform === 'win32' ? relFile.toLowerCase() : relFile;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    missingCount++;
    const linesFound = countSourceFileLines(absPath);
    const hasCode = linesFound > 0;
    files.push({
      file: relFile,
      linesFound,
      linesHit: 0,
      linesUncovered: linesFound,
      linesPct: 0,
      branchesFound: hasCode ? 1 : 0,
      branchesHit: 0,
      branchesUncovered: hasCode ? 1 : 0,
      branchesPct: 0,
      functionsFound: hasCode ? 1 : 0,
      functionsHit: 0,
      functionsPct: 0,
      lineHits: readSourceLines(absPath).flatMap((line, i) => (line.trim() ? [[i + 1, 0]] : [])),
      missingFromReport: true,
    });
  }
  return missingCount;
}

function computeCoverageTotals(files) {
  let totalLinesFound = 0;
  let totalLinesHit = 0;
  let totalBranchesFound = 0;
  let totalBranchesHit = 0;
  let totalFunctionsFound = 0;
  let totalFunctionsHit = 0;

  for (const entry of files) {
    totalLinesFound += entry.linesFound;
    totalLinesHit += entry.linesHit;
    totalBranchesFound += entry.branchesFound;
    totalBranchesHit += entry.branchesHit;
    totalFunctionsFound += entry.functionsFound;
    totalFunctionsHit += entry.functionsHit;
  }

  return {
    linesFound: totalLinesFound,
    linesHit: totalLinesHit,
    linesUncovered: Math.max(0, totalLinesFound - totalLinesHit),
    linesPct: calcPct(totalLinesHit, totalLinesFound),
    branchesFound: totalBranchesFound,
    branchesHit: totalBranchesHit,
    branchesPct: calcPct(totalBranchesHit, totalBranchesFound),
    functionsFound: totalFunctionsFound,
    functionsHit: totalFunctionsHit,
    functionsPct: calcPct(totalFunctionsHit, totalFunctionsFound),
  };
}

function createEmptyRecord() {
  return {
    sfRaw: null,
    lf: null,
    lh: null,
    brf: null,
    brh: null,
    fnf: null,
    fnh: null,
    daEntries: [],
    brdaEntries: [],
    fnDecls: [],
    fndaEntries: [],
  };
}

function countPositiveValues(map) {
  let hits = 0;
  for (const count of map.values()) {
    if (count > 0) hits++;
  }
  return hits;
}

/**
 * Parse LCOV text and return deduplicated coverage metrics filtered strictly
 * to files inside `<repoRoot>/src/` and `<repoRoot>/bin/`.
 */
export function parseLcovReport(lcovText, repoRoot = REPO_ROOT) {
  const { absRepoRoot, realRepoRoot } = getRepoRoots(repoRoot);

  const byFile = new Map();
  let current = createEmptyRecord();

  function flushRecord() {
    if (!current.sfRaw) {
      current = createEmptyRecord();
      return;
    }

    const relFile = resolveIncludedSourceFile(current.sfRaw, absRepoRoot, realRepoRoot);
    if (relFile) {
      const dedupKey = process.platform === 'win32' ? relFile.toLowerCase() : relFile;
      let acc = byFile.get(dedupKey);
      if (!acc) {
        acc = {
          file: relFile,
          recordCount: 0,
          lf: null,
          lh: null,
          brf: null,
          brh: null,
          fnf: null,
          fnh: null,
          lineHits: new Map(),
          branchHits: new Map(),
          funcHits: new Map(),
        };
        byFile.set(dedupKey, acc);
      }

      acc.recordCount += 1;

      if (current.lf !== null) acc.lf = acc.lf === null ? current.lf : Math.max(acc.lf, current.lf);
      if (current.lh !== null) acc.lh = acc.lh === null ? current.lh : Math.max(acc.lh, current.lh);
      if (current.brf !== null) acc.brf = acc.brf === null ? current.brf : Math.max(acc.brf, current.brf);
      if (current.brh !== null) acc.brh = acc.brh === null ? current.brh : Math.max(acc.brh, current.brh);
      if (current.fnf !== null) acc.fnf = acc.fnf === null ? current.fnf : Math.max(acc.fnf, current.fnf);
      if (current.fnh !== null) acc.fnh = acc.fnh === null ? current.fnh : Math.max(acc.fnh, current.fnh);

      for (const [lineNo, hits] of current.daEntries) {
        acc.lineHits.set(lineNo, (acc.lineHits.get(lineNo) || 0) + hits);
      }
      for (const [branchKey, hits] of current.brdaEntries) {
        acc.branchHits.set(branchKey, (acc.branchHits.get(branchKey) || 0) + hits);
      }

      // Keep same-named functions distinct per (line, name) occurrence inside each record
      // and merge across multiple records by stable `${line}:${name}` key.
      const declQueuesByName = new Map();
      const seenBaseKeysInRecord = new Map();
      const namelessLineCountByName = new Map();
      for (const { line, name } of current.fnDecls) {
        let fnKey;
        if (line !== null) {
          const baseKey = `${line}:${name}`;
          const dupIdx = seenBaseKeysInRecord.get(baseKey) || 0;
          seenBaseKeysInRecord.set(baseKey, dupIdx + 1);
          fnKey = dupIdx === 0 ? baseKey : `${baseKey}#${dupIdx}`;
        } else {
          const occIdx = namelessLineCountByName.get(name) || 0;
          namelessLineCountByName.set(name, occIdx + 1);
          fnKey = `#${occIdx}:${name}`;
        }
        if (!acc.funcHits.has(fnKey)) {
          acc.funcHits.set(fnKey, 0);
        }
        let queue = declQueuesByName.get(name);
        if (!queue) {
          queue = [];
          declQueuesByName.set(name, queue);
        }
        queue.push(fnKey);
      }

      const fndaCursorByName = new Map();
      for (const { name, hits } of current.fndaEntries) {
        const cursor = fndaCursorByName.get(name) || 0;
        fndaCursorByName.set(name, cursor + 1);
        const queue = declQueuesByName.get(name);
        const fnKey = queue && cursor < queue.length ? queue[cursor] : `#${cursor}:${name}`;
        acc.funcHits.set(fnKey, (acc.funcHits.get(fnKey) || 0) + hits);
      }
    }

    current = createEmptyRecord();
  }

  const lines = String(lcovText || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line === 'end_of_record') {
      flushRecord();
      continue;
    }

    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;

    const tag = line.slice(0, colonIdx);
    const value = line.slice(colonIdx + 1);

    switch (tag) {
      case 'SF':
        if (current.sfRaw !== null) {
          flushRecord();
        }
        current.sfRaw = value;
        break;
      case 'LF': {
        const n = parseNonNegativeInt(value);
        if (n !== null) current.lf = n;
        break;
      }
      case 'LH': {
        const n = parseNonNegativeInt(value);
        if (n !== null) current.lh = n;
        break;
      }
      case 'BRF': {
        const n = parseNonNegativeInt(value);
        if (n !== null) current.brf = n;
        break;
      }
      case 'BRH': {
        const n = parseNonNegativeInt(value);
        if (n !== null) current.brh = n;
        break;
      }
      case 'FNF': {
        const n = parseNonNegativeInt(value);
        if (n !== null) current.fnf = n;
        break;
      }
      case 'FNH': {
        const n = parseNonNegativeInt(value);
        if (n !== null) current.fnh = n;
        break;
      }
      case 'DA': {
        const commaIdx = value.indexOf(',');
        if (commaIdx > 0) {
          const lineNo = parseNonNegativeInt(value.slice(0, commaIdx));
          const rest = value.slice(commaIdx + 1);
          const secondComma = rest.indexOf(',');
          const hitsStr = secondComma >= 0 ? rest.slice(0, secondComma) : rest;
          const hits = parseNonNegativeInt(hitsStr);
          if (lineNo !== null && hits !== null) {
            current.daEntries.push([lineNo, hits]);
          }
        }
        break;
      }
      case 'BRDA': {
        const parts = value.split(',');
        if (parts.length >= 4) {
          const key = `${parts[0].trim()}:${parts[1].trim()}:${parts[2].trim()}`;
          const takenRaw = parts[3].trim();
          const hits = takenRaw === '-' ? 0 : parseNonNegativeInt(takenRaw);
          if (hits !== null) {
            current.brdaEntries.push([key, hits]);
          }
        }
        break;
      }
      case 'FN': {
        const commaIdx = value.indexOf(',');
        if (commaIdx > 0) {
          const lineNo = parseNonNegativeInt(value.slice(0, commaIdx));
          const fnName = value.slice(commaIdx + 1).trim();
          if (fnName) current.fnDecls.push({ line: lineNo, name: fnName });
        }
        break;
      }
      case 'FNDA': {
        const commaIdx = value.indexOf(',');
        if (commaIdx > 0) {
          const hits = parseNonNegativeInt(value.slice(0, commaIdx));
          const fnName = value.slice(commaIdx + 1).trim();
          if (hits !== null && fnName) {
            current.fndaEntries.push({ name: fnName, hits });
          }
        }
        break;
      }
      default:
        break;
    }
  }

  flushRecord();

  const files = [];
  for (const acc of byFile.values()) {
    const useMergedLines = acc.recordCount > 1 && acc.lineHits.size > 0;
    const useMergedBranches = acc.recordCount > 1 && acc.branchHits.size > 0;
    const useMergedFuncs = acc.recordCount > 1 && acc.funcHits.size > 0;

    const linesFound = useMergedLines
      ? acc.lineHits.size
      : acc.lf !== null
        ? acc.lf
        : acc.lineHits.size;
    const rawLinesHit = useMergedLines
      ? countPositiveValues(acc.lineHits)
      : acc.lh !== null
        ? acc.lh
        : countPositiveValues(acc.lineHits);
    const linesHit = Math.min(linesFound, Math.max(0, rawLinesHit));

    const branchesFound = useMergedBranches
      ? acc.branchHits.size
      : acc.brf !== null
        ? acc.brf
        : acc.branchHits.size;
    const rawBranchesHit = useMergedBranches
      ? countPositiveValues(acc.branchHits)
      : acc.brh !== null
        ? acc.brh
        : countPositiveValues(acc.branchHits);
    const branchesHit = Math.min(branchesFound, Math.max(0, rawBranchesHit));

    const functionsFound = useMergedFuncs
      ? acc.funcHits.size
      : acc.fnf !== null
        ? acc.fnf
        : acc.funcHits.size;
    const rawFunctionsHit = useMergedFuncs
      ? countPositiveValues(acc.funcHits)
      : acc.fnh !== null
        ? acc.fnh
        : countPositiveValues(acc.funcHits);
    const functionsHit = Math.min(functionsFound, Math.max(0, rawFunctionsHit));

    files.push({
      file: acc.file,
      linesFound,
      linesHit,
      linesUncovered: Math.max(0, linesFound - linesHit),
      linesPct: acc.lf !== null || acc.lineHits.size > 0 ? calcPct(linesHit, linesFound) : null,
      branchesFound,
      branchesHit,
      branchesUncovered: Math.max(0, branchesFound - branchesHit),
      branchesPct: acc.brf !== null || acc.branchHits.size > 0 ? calcPct(branchesHit, branchesFound) : null,
      functionsFound,
      functionsHit,
      functionsPct: acc.fnf !== null || acc.funcHits.size > 0 ? calcPct(functionsHit, functionsFound) : null,
      lineHits: [...acc.lineHits].sort((a, b) => a[0] - b[0]),
    });
  }

  const matchedFiles = files.length;
  const missingFiles = appendMissingSourceFiles(files, new Set(byFile.keys()), absRepoRoot);

  files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  const totals = computeCoverageTotals(files);

  return { files, totals, matchedFiles, missingFiles };
}

function stripAnsiCodes(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
}

function countUncoveredRanges(raw) {
  let count = 0;
  for (const token of String(raw || '').trim().split(/[\s,]+/)) {
    if (!token) continue;
    const dashIdx = token.indexOf('-');
    if (dashIdx > 0) {
      const start = parseNonNegativeInt(token.slice(0, dashIdx));
      const end = parseNonNegativeInt(token.slice(dashIdx + 1));
      if (start !== null && end !== null && end >= start) {
        count += end - start + 1;
      }
    } else {
      const single = parseNonNegativeInt(token);
      if (single !== null) count += 1;
    }
  }
  return count;
}

/**
 * Detect whether a failed `node --test --test-reporter=lcov` invocation failed specifically
 * because the current Node 20.0–20.x runtime does not ship the built-in `lcov` reporter.
 */
export function isUnsupportedLcovReporterError(res) {
  if (!res || res.status === 0) return false;
  const combined = `${res.stderr || ''}\n${res.stdout || ''}`;
  if (!/lcov/i.test(combined)) return false;
  return (
    /Cannot find (?:package|module) ['"`]?lcov['"`]?/i.test(combined) ||
    /ERR_MODULE_NOT_FOUND[^\n]*['"`]lcov['"`]/i.test(combined) ||
    /(?:unknown|invalid|unsupported)\s+(?:test\s+)?reporter[^\n]*lcov/i.test(combined) ||
    /lcov[^\n]*(?:not\s+found|invalid|unknown|unsupported)\s+(?:test\s+)?reporter/i.test(combined) ||
    /The ['"`]lcov['"`] reporter/i.test(combined)
  );
}

/**
 * Parse Node's built-in `--test --experimental-test-coverage --test-reporter=spec`
 * coverage table (supports both tree-indented Node 20.13+/22+ output and flat
 * relative-path Node 20.0–20.12 output), filtered strictly to `<repoRoot>/src/`
 * and `<repoRoot>/bin/`, and accounting for unimported production files.
 */
export function parseSpecCoverageReport(output, repoRoot = REPO_ROOT) {
  const { absRepoRoot, realRepoRoot } = getRepoRoots(repoRoot);
  const cleaned = stripAnsiCodes(output);
  const rawLines = cleaned.split(/\r?\n/);

  const byFile = new Map();
  let inReport = false;
  const dirStack = [];

  for (const rawLine of rawLines) {
    const marker = rawLine.replace(/^\s*(?:ℹ|#)\s*/, '').trim().toLowerCase();
    if (marker === 'start of coverage report') {
      inReport = true;
      dirStack.length = 0;
      continue;
    }
    if (marker === 'end of coverage report') {
      inReport = false;
      dirStack.length = 0;
      continue;
    }
    if (!inReport) continue;

    // Strip exactly one space after the leading spec/TAP info prefix so tree indentation is preserved.
    const body = rawLine.replace(/^\s*(?:ℹ|#)\s?/, '');
    const trimmedBody = body.trim();
    if (!trimmedBody || /^-+$/.test(trimmedBody) || !body.includes('|')) continue;

    const cols = body.split('|');
    if (cols.length < 4) continue;

    const rawFileCol = cols[0];
    const entryName = rawFileCol.trim();
    if (!entryName) continue;

    const lowerName = entryName.toLowerCase();
    if (lowerName === 'file' && cols[1].trim().toLowerCase().includes('line')) continue;
    if (lowerName === 'all files') continue;

    const indentMatch = rawFileCol.match(/^(\s*)/);
    const indent = indentMatch ? indentMatch[1].length : 0;

    const lineCol = cols[1].trim();
    const branchCol = cols[2].trim();
    const funcCol = cols[3].trim();
    const uncovCol = cols.length >= 5 ? cols.slice(4).join('|').trim() : '';

    // Directory tree row (no metric numbers)
    if (!lineCol && !branchCol && !funcCol) {
      while (dirStack.length > 0 && dirStack[dirStack.length - 1].indent >= indent) {
        dirStack.pop();
      }
      dirStack.push({ indent, name: entryName });
      continue;
    }

    while (dirStack.length > 0 && dirStack[dirStack.length - 1].indent >= indent) {
      dirStack.pop();
    }

    const candidatePath =
      dirStack.length > 0 && !entryName.includes('/') && !entryName.includes('\\')
        ? [...dirStack.map((d) => d.name), entryName].join('/')
        : entryName;

    const relFile = resolveIncludedSourceFile(candidatePath, absRepoRoot, realRepoRoot);
    if (!relFile) continue;

    const linesPct = Number.parseFloat(lineCol);
    const branchesPct = Number.parseFloat(branchCol);
    const functionsPct = Number.parseFloat(funcCol);
    if (!Number.isFinite(linesPct) || !Number.isFinite(branchesPct) || !Number.isFinite(functionsPct)) {
      continue;
    }

    const parsedUncovered = countUncoveredRanges(uncovCol);
    const fileLineCount = countSourceFileLines(path.join(absRepoRoot, relFile));

    let linesFound;
    let linesHit;
    if (parsedUncovered > 0 && linesPct < 100) {
      if (linesPct <= 0) {
        linesFound = parsedUncovered;
        linesHit = 0;
      } else {
        linesFound = Math.max(parsedUncovered, Math.round(parsedUncovered / (1 - linesPct / 100)));
        linesHit = Math.max(0, linesFound - parsedUncovered);
      }
    } else if (linesPct >= 100) {
      linesFound = fileLineCount > 0 ? fileLineCount : 1;
      linesHit = linesFound;
    } else {
      linesFound = fileLineCount > 0 ? fileLineCount : 100;
      linesHit = Math.round((linesPct / 100) * linesFound);
    }

    const linesUncovered = parsedUncovered > 0 ? parsedUncovered : Math.max(0, linesFound - linesHit);
    const weight = Math.max(1, linesFound);
    const dedupKey = process.platform === 'win32' ? relFile.toLowerCase() : relFile;

    byFile.set(dedupKey, {
      file: relFile,
      linesFound,
      linesHit,
      linesUncovered,
      linesPct,
      branchesFound: weight,
      branchesHit: (branchesPct / 100) * weight,
      branchesUncovered: Math.max(0, Math.round(weight - (branchesPct / 100) * weight)),
      branchesPct,
      functionsFound: weight,
      functionsHit: (functionsPct / 100) * weight,
      functionsPct,
    });
  }

  const files = [...byFile.values()];
  const matchedFiles = files.length;
  const missingFiles = appendMissingSourceFiles(files, new Set(byFile.keys()), absRepoRoot);

  files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  const totals = computeCoverageTotals(files);

  return { files, totals, matchedFiles, missingFiles };
}

function parseThresholdValue(flagName, rawValue) {
  const trimmed = String(rawValue ?? '').trim();
  if (!trimmed) {
    throw new Error(`${flagName} requires a numeric value between 0 and 100`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error(`${flagName} must be a number between 0 and 100 (got "${rawValue}")`);
  }
  return value;
}

export function parseCliArgs(argv) {
  const options = {
    minLines: DEFAULT_THRESHOLDS.minLines,
    minBranches: DEFAULT_THRESHOLDS.minBranches,
    minFuncs: DEFAULT_THRESHOLDS.minFuncs,
    noFail: false,
    gaps: false,
    gapLines: DEFAULT_GAP_THRESHOLDS.gapLines,
    gapBranches: DEFAULT_GAP_THRESHOLDS.gapBranches,
    help: false,
    cobertura: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--no-fail') {
      options.noFail = true;
      continue;
    }
    if (arg === '--gaps') {
      options.gaps = true;
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : null;

    if (flag === '--cobertura') {
      const dest = inlineVal !== null ? inlineVal : argv[++i];
      if (!dest || dest.startsWith('-')) throw new Error('--cobertura requires a file path');
      options.cobertura = dest;
      continue;
    }

    if (
      flag === '--min-lines' ||
      flag === '--min-branches' ||
      flag === '--min-funcs' ||
      flag === '--gap-lines' ||
      flag === '--gap-branches'
    ) {
      const rawValue = inlineVal !== null ? inlineVal : argv[++i];
      const parsed = parseThresholdValue(flag, rawValue);
      if (flag === '--min-lines') options.minLines = parsed;
      else if (flag === '--min-branches') options.minBranches = parsed;
      else if (flag === '--min-funcs') options.minFuncs = parsed;
      else if (flag === '--gap-lines') options.gapLines = parsed;
      else options.gapBranches = parsed;
      continue;
    }

    throw new Error(`Unknown option: ${arg}`);
  }

  return options;
}

function formatPct(value) {
  return Number.isFinite(value) ? `${value.toFixed(2)}%` : 'n/a';
}

export function formatCoverageTable(report) {
  const headers = ['File', 'Lines %', 'Branches %', 'Funcs %', 'Uncovered'];
  const rows = report.files.map((entry) => [
    entry.file,
    formatPct(entry.linesPct),
    formatPct(entry.branchesPct),
    formatPct(entry.functionsPct),
    String(entry.linesUncovered),
  ]);
  const totalRow = [
    'TOTAL',
    formatPct(report.totals.linesPct),
    formatPct(report.totals.branchesPct),
    formatPct(report.totals.functionsPct),
    String(report.totals.linesUncovered),
  ];

  const widths = headers.map((h) => h.length);
  for (const row of [...rows, totalRow]) {
    for (let idx = 0; idx < row.length; idx++) {
      if (row[idx].length > widths[idx]) {
        widths[idx] = row[idx].length;
      }
    }
  }

  const formatRow = (cols) =>
    cols
      .map((col, idx) => (idx === 0 ? col.padEnd(widths[idx]) : col.padStart(widths[idx])))
      .join('  ');

  const divider = widths.map((w) => '-'.repeat(w)).join('  ');
  const lines = [
    formatRow(headers),
    divider,
    ...rows.map(formatRow),
    divider,
    formatRow(totalRow),
  ];

  return lines.join('\n');
}

/**
 * Collect files falling below configured line or branch thresholds, sorted by uncovered branches descending.
 */
export function collectCoverageGaps(
  files,
  { gapLines = DEFAULT_GAP_THRESHOLDS.gapLines, gapBranches = DEFAULT_GAP_THRESHOLDS.gapBranches } = {}
) {
  const gaps = [];
  for (const entry of files || []) {
    const branchesUncovered =
      Number.isFinite(entry.branchesFound) && Number.isFinite(entry.branchesHit)
        ? Math.max(0, Math.round(entry.branchesFound - entry.branchesHit))
        : Number.isFinite(entry.branchesUncovered)
          ? Math.max(0, Math.round(entry.branchesUncovered))
          : 0;
    const linesUncovered = Number.isFinite(entry.linesUncovered)
      ? Math.max(0, Math.round(entry.linesUncovered))
      : Number.isFinite(entry.linesFound) && Number.isFinite(entry.linesHit)
        ? Math.max(0, Math.round(entry.linesFound - entry.linesHit))
        : 0;
    const belowLines =
      entry.missingFromReport === true || (Number.isFinite(entry.linesPct) && entry.linesPct < gapLines);
    const belowBranches =
      entry.missingFromReport === true || (Number.isFinite(entry.branchesPct) && entry.branchesPct < gapBranches);
    if (!belowLines && !belowBranches) continue;
    gaps.push({
      file: entry.file,
      linesPct: entry.linesPct ?? null,
      branchesPct: entry.branchesPct ?? null,
      functionsPct: entry.functionsPct ?? null,
      linesUncovered,
      branchesUncovered,
      branchesFound: entry.branchesFound ?? 0,
      branchesHit: entry.branchesHit ?? 0,
      belowLines,
      belowBranches,
    });
  }

  const cmpNumAsc = (a, b) => {
    const va = Number.isFinite(a) ? a : Number.POSITIVE_INFINITY;
    const vb = Number.isFinite(b) ? b : Number.POSITIVE_INFINITY;
    return va - vb;
  };
  gaps.sort(
    (a, b) =>
      b.branchesUncovered - a.branchesUncovered ||
      cmpNumAsc(a.branchesPct, b.branchesPct) ||
      b.linesUncovered - a.linesUncovered ||
      cmpNumAsc(a.linesPct, b.linesPct) ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
  );
  return gaps;
}

/**
 * Format coverage gap entries as an aligned table sorted by uncovered branches.
 */
export function formatCoverageGapsTable(
  gaps,
  { gapLines = DEFAULT_GAP_THRESHOLDS.gapLines, gapBranches = DEFAULT_GAP_THRESHOLDS.gapBranches } = {}
) {
  if (!gaps || gaps.length === 0) {
    return `No files below ${formatPct(gapLines)} lines or ${formatPct(gapBranches)} branches.`;
  }

  const headers = ['File', 'Uncov Br', 'Branches %', 'Lines %', 'Funcs %', 'Uncov Ln'];
  const rows = gaps.map((entry) => [
    entry.file,
    String(entry.branchesUncovered),
    formatPct(entry.branchesPct),
    formatPct(entry.linesPct),
    formatPct(entry.functionsPct),
    String(entry.linesUncovered),
  ]);
  let totalUncovBr = 0;
  let totalUncovLn = 0;
  for (const entry of gaps) {
    totalUncovBr += entry.branchesUncovered;
    totalUncovLn += entry.linesUncovered;
  }
  const totalRow = [`TOTAL (${gaps.length} files)`, String(totalUncovBr), '', '', '', String(totalUncovLn)];

  const widths = headers.map((h) => h.length);
  for (const row of [...rows, totalRow]) {
    for (let idx = 0; idx < row.length; idx++) {
      if (row[idx].length > widths[idx]) {
        widths[idx] = row[idx].length;
      }
    }
  }

  const formatRow = (cols) =>
    cols
      .map((col, idx) => (idx === 0 ? col.padEnd(widths[idx]) : col.padStart(widths[idx])))
      .join('  ');

  const divider = widths.map((w) => '-'.repeat(w)).join('  ');
  return [formatRow(headers), divider, ...rows.map(formatRow), divider, formatRow(totalRow)].join('\n');
}

const SUMMARY_METRIC_RE =
  /^(?:ℹ|#)\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+([0-9]+(?:\.[0-9]+)?)\s*$/;

/**
 * Parse exact top-level test summary counts emitted by `node --test` (`spec` or `tap` reporter).
 * Matches only unindented column-0 summary lines outside the coverage table so nested subtests
 * are never double-counted and `0 tests` is never fabricated on fallback runs.
 */
export function parseTestSummaryCounts(output) {
  const cleaned = stripAnsiCodes(output);
  const rawLines = cleaned.split(/\r?\n/);

  let inCoverageReport = false;
  let cur = null;
  let lastComplete = null;

  for (const rawLine of rawLines) {
    const marker = rawLine.replace(/^\s*(?:ℹ|#)\s*/, '').trim().toLowerCase();
    if (marker === 'start of coverage report') {
      inCoverageReport = true;
      cur = null;
      continue;
    }
    if (marker === 'end of coverage report') {
      inCoverageReport = false;
      continue;
    }
    if (inCoverageReport) continue;

    const match = SUMMARY_METRIC_RE.exec(rawLine);
    if (!match) {
      if (rawLine.trim().length > 0) {
        cur = null;
      }
      continue;
    }

    const key = match[1];
    const rawVal = match[2];

    if (key === 'tests') {
      const n = parseNonNegativeInt(rawVal);
      if (n === null) {
        cur = null;
        continue;
      }
      cur = {
        tests: n,
        suites: 0,
        pass: null,
        fail: null,
        cancelled: null, // A missing count cannot prove a run was free of cancellations.
        skipped: 0,
        todo: 0,
        durationMs: null,
      };
      continue;
    }

    if (!cur) continue;

    if (key === 'duration_ms') {
      const dur = Number.parseFloat(rawVal);
      if (Number.isFinite(dur) && dur >= 0) {
        cur.durationMs = dur;
      }
    } else {
      const n = parseNonNegativeInt(rawVal);
      if (n !== null) {
        cur[key] = n;
      }
    }

    if (cur.tests !== null && cur.pass !== null && cur.fail !== null) {
      lastComplete = { ...cur };
    }
  }

  return lastComplete;
}

export function formatTestSummary(counts) {
  if (!counts) return 'unavailable';
  const parts = [`${counts.pass} pass`, `${counts.fail} fail`, `${counts.skipped} skipped`];
  if (counts.cancelled > 0) parts.push(`${counts.cancelled} cancelled`);
  if (counts.todo > 0) parts.push(`${counts.todo} todo`);
  return `${counts.tests} tests (${parts.join(', ')})`;
}

export function checkThresholds(totals, options) {
  const failures = [];
  if (totals.linesPct < options.minLines) {
    failures.push(`Lines ${formatPct(totals.linesPct)} < ${formatPct(options.minLines)}`);
  }
  if (totals.branchesPct < options.minBranches) {
    failures.push(`Branches ${formatPct(totals.branchesPct)} < ${formatPct(options.minBranches)}`);
  }
  if (totals.functionsPct < options.minFuncs) {
    failures.push(`Functions ${formatPct(totals.functionsPct)} < ${formatPct(options.minFuncs)}`);
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Fail if any production file in `src/` or `bin/` has 0% line coverage unless explicitly
 * listed in `allowlist` with a non-empty rationale string.
 */
export function checkZeroCoverageFiles(files, allowlist = ZERO_COVERAGE_ALLOWLIST) {
  const violations = [];
  const allowlisted = [];

  for (const entry of files) {
    const hasExecutableLines = entry.linesFound > 0 || entry.missingFromReport === true;
    const isZeroCovered = hasExecutableLines && (entry.linesHit === 0 || entry.linesPct <= 0);
    if (!isZeroCovered) continue;

    const reason =
      allowlist && Object.hasOwn(allowlist, entry.file) && typeof allowlist[entry.file] === 'string'
        ? allowlist[entry.file].trim()
        : '';

    if (reason) {
      allowlisted.push({ file: entry.file, reason });
    } else {
      violations.push({
        file: entry.file,
        linesFound: entry.linesFound,
        missingFromReport: Boolean(entry.missingFromReport),
      });
    }
  }

  return { ok: violations.length === 0, violations, allowlisted };
}

function normFloorKey(filePath, platform) {
  const posix = String(filePath || '').replace(/\\/g, '/');
  return platform === 'win32' ? posix.toLowerCase() : posix;
}

function evaluateFloorMetrics(label, entry, floor, failures, floorSuffix = '') {
  const metrics = typeof floor === 'number' ? { lines: floor } : floor;
  for (const [metric, minimum] of Object.entries(metrics)) {
    const actual = entry[`${metric}Pct`];
    if (!Number.isFinite(actual)) {
      failures.push(`${label} missing ${metric} coverage${floorSuffix}`);
    } else if (actual < minimum) {
      failures.push(`${label} ${metric} ${formatPct(actual)} < ${formatPct(minimum)}${floorSuffix}`);
    }
  }
}

/**
 * Check each configured metric for each explicit module or directory-prefix floor.
 * Exact file floors take precedence over directory-prefix floors; among prefixes, longest match wins.
 */
export function checkModuleFloors(files, floors = DEFAULT_MODULE_FLOORS, { platform = process.platform } = {}) {
  const byFile = new Map();
  for (const entry of files || []) {
    byFile.set(normFloorKey(entry.file, platform), entry);
  }

  const exactFloors = new Map();
  const prefixMap = new Map();
  for (const [key, floor] of Object.entries(floors || {})) {
    const normKey = normFloorKey(key, platform);
    if (normKey.endsWith('/')) {
      prefixMap.set(normKey, { key, normPrefix: normKey, floor });
    } else {
      exactFloors.set(normKey, { key, floor });
    }
  }
  const prefixList = [...prefixMap.values()].sort(
    (a, b) => b.normPrefix.length - a.normPrefix.length || (a.normPrefix < b.normPrefix ? -1 : 1)
  );

  const failures = [];
  let checked = 0;

  for (const { key, floor } of exactFloors.values()) {
    checked++;
    const found = byFile.get(normFloorKey(key, platform));
    if (!found || found.missingFromReport) {
      failures.push(`${key} missing from coverage report`);
      continue;
    }
    evaluateFloorMetrics(key, found, floor, failures);
  }

  const matchedPrefixes = new Set();
  for (const entry of files || []) {
    const normFile = normFloorKey(entry.file, platform);
    let bestPrefix = null;
    for (const prefixEntry of prefixList) {
      if (normFile.startsWith(prefixEntry.normPrefix) && normFile.length > prefixEntry.normPrefix.length) {
        matchedPrefixes.add(prefixEntry.normPrefix);
        if (!bestPrefix) bestPrefix = prefixEntry;
      }
    }
    if (exactFloors.has(normFile) || !bestPrefix) continue;
    checked++;
    if (entry.missingFromReport) {
      failures.push(`${entry.file} missing from coverage report (floor ${bestPrefix.key})`);
    } else {
      evaluateFloorMetrics(entry.file, entry, bestPrefix.floor, failures, ` (floor ${bestPrefix.key})`);
    }
  }

  for (const prefixEntry of prefixList) {
    if (!matchedPrefixes.has(prefixEntry.normPrefix)) {
      checked++;
      failures.push(`${prefixEntry.key} matched no files in coverage report`);
    }
  }

  return { ok: failures.length === 0, failures, checked };
}

function printUsage() {
  console.log(
    [
      'Usage: node ./scripts/check-coverage.mjs [options]',
      '',
      'Options:',
      `  --min-lines=<n>     Minimum overall line coverage % (default: ${DEFAULT_THRESHOLDS.minLines})`,
      `  --min-branches=<n>  Minimum overall branch coverage % (default: ${DEFAULT_THRESHOLDS.minBranches})`,
      `  --min-funcs=<n>     Minimum overall function coverage % (default: ${DEFAULT_THRESHOLDS.minFuncs})`,
      '  --gaps              List src/ and bin/ files below gap thresholds, sorted by uncovered branches',
      `  --gap-lines=<n>     Line % cutoff for --gaps report (default: ${DEFAULT_GAP_THRESHOLDS.gapLines})`,
      `  --gap-branches=<n>  Branch % cutoff for --gaps report (default: ${DEFAULT_GAP_THRESHOLDS.gapBranches})`,
      '  --cobertura <path>  Also write line coverage as Cobertura XML (needs the lcov reporter)',
      '  --no-fail           Report coverage without failing on threshold violations',
      '  -h, --help          Show this help message',
    ].join('\n')
  );
}

// Node 24+ names empty files explicitly. Node 26 also names the file when a write
// stops mid-string (#1270) or after an opening brace (#651).
// Keep the older, pathless syntax error Windows-only (#431).
const V8_EMPTY_FILE_RE =
  /Warning:\s*Could not report code coverage\.\s*Error \[ERR_OPERATION_FAILED\]: Operation failed: coverage file is empty:/;
const V8_PARTIAL_JSON_RE =
  /^(?:ℹ )?Warning: Could not report code coverage\. Error \[ERR_OPERATION_FAILED\]: Operation failed: failed to parse coverage file [^\r\n]*[/\\]coverage-\d+-\d+-\d+\.json: (?:Unterminated string|Expected property name or '\}') in JSON at position \d+ \(line \d+ column \d+\)$/m;
const V8_LEGACY_JSON_RE =
  /Warning:\s*Could not report code coverage\.\s*SyntaxError:\s*Unexpected end of JSON input/;

/**
 * Require a normal non-zero exit and a summary with at least one test, no failures and no cancellations.
 * Retry empty files on Windows (#809) and Linux (#1248), and the legacy JSON warning only on Windows (#431).
 * Only the Node 26 warning with a V8 filename and a truncation error applies on every platform.
 *
 * @param {{ status?: number | null, signal?: string | null, error?: Error | null, stdout?: string | null, stderr?: string | null } | null | undefined} res
 * @param {string} reporter `lcov` (test summary on stderr) or `spec` (test summary on stdout)
 * @param {{ platform?: string }} [opts]
 * @returns {boolean}
 */
export function isTransientV8CoverageJsonFlake(res, reporter, { platform = process.platform } = {}) {
  if (!res || res.error || res.signal) return false;
  if (typeof res.status !== 'number' || res.status === 0) return false;

  const stdout = typeof res.stdout === 'string' ? res.stdout : '';
  const stderr = typeof res.stderr === 'string' ? res.stderr : '';
  const output = stripAnsiCodes(`${stderr}\n${stdout}`);
  const emptyFile = (platform === 'win32' || platform === 'linux') && V8_EMPTY_FILE_RE.test(output);
  const legacyWarning = platform === 'win32' && V8_LEGACY_JSON_RE.test(output);
  if (!emptyFile && !legacyWarning && !V8_PARTIAL_JSON_RE.test(output)) return false;

  const counts = parseTestSummaryCounts(reporter === 'lcov' ? stderr : stdout);
  if (!counts) return false;
  return counts.tests > 0 && counts.fail === 0 && counts.cancelled === 0;
}

function runCoverageSubprocess(reporter) {
  const baseArgs =
    reporter === 'lcov'
      ? [
          '--test',
          '--experimental-test-coverage',
          '--test-reporter=lcov',
          '--test-reporter-destination=stdout',
          '--test-reporter=spec',
          '--test-reporter-destination=stderr',
        ]
      : ['--test', '--experimental-test-coverage', `--test-reporter=${reporter}`];
  const args = appendTestConcurrencyArg(baseArgs, process.env);

  return spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: MAX_COVERAGE_BUFFER,
    shell: false,
    windowsHide: true,
  });
}

function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[coverage] ${err.message}`);
    process.exit(1);
  }

  if (options.help) {
    printUsage();
    process.exit(0);
  }

  let reporter = 'lcov';
  let res = runCoverageSubprocess(reporter);

  if (res.error) {
    console.error(`[coverage] Failed to launch test runner: ${res.error.message}`);
    process.exit(1);
  }

  if (res.signal) {
    console.error(`[coverage] Test runner terminated by signal ${res.signal}`);
    process.exit(1);
  }

  if (res.status !== 0 && isUnsupportedLcovReporterError(res)) {
    console.warn(
      `[coverage] Node ${process.version} does not ship the built-in lcov test reporter; falling back to --test-reporter=spec.`
    );
    reporter = 'spec';
    res = runCoverageSubprocess(reporter);

    if (res.error) {
      console.error(`[coverage] Failed to launch test runner: ${res.error.message}`);
      process.exit(1);
    }

    if (res.signal) {
      console.error(`[coverage] Test runner terminated by signal ${res.signal}`);
      process.exit(1);
    }
  }

  if (isTransientV8CoverageJsonFlake(res, reporter, { platform: process.platform })) {
    // #431: at most ONE retry. The result of the retry is final, whatever it is.
    console.warn(
      `[coverage] Node ${process.version} could not report code coverage: a V8 coverage JSON file was empty or truncated. ` +
        'The test summary shows 0 failed and 0 cancelled tests. ' +
        'Retrying the coverage run once (#431, #1192).'
    );
    res = runCoverageSubprocess(reporter);

    if (res.error) {
      console.error(`[coverage] Failed to launch test runner: ${res.error.message}`);
      process.exit(1);
    }

    if (res.signal) {
      console.error(`[coverage] Test runner terminated by signal ${res.signal}`);
      process.exit(1);
    }
  }

  if (res.status !== 0) {
    if (reporter === 'spec') {
      if (res.stdout && res.stdout.trim()) {
        console.error(res.stdout.trim());
      }
      if (res.stderr && res.stderr.trim()) {
        console.error(res.stderr.trim());
      }
      console.error(`[coverage] Test suite failed with exit code ${res.status}.`);
      process.exitCode = res.status || 1;
      return;
    }
    if (res.stderr && res.stderr.trim()) {
      console.error(res.stderr.trim());
      console.error(`[coverage] Test suite failed with exit code ${res.status}.`);
      process.exitCode = res.status || 1;
      return;
    }
    console.error(
      `[coverage] Test suite failed with exit code ${res.status}. Re-running default \`node --test\` for failure diagnostics:`
    );
    spawnSync(process.execPath, appendTestConcurrencyArg(['--test'], process.env), {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      shell: false,
      windowsHide: true,
    });
    process.exitCode = res.status || 1;
    return;
  }

  const report =
    reporter === 'lcov'
      ? parseLcovReport(res.stdout || '', REPO_ROOT)
      : parseSpecCoverageReport(res.stdout || '', REPO_ROOT);

  if (report.matchedFiles === 0) {
    console.error(`[coverage] No ${reporter.toUpperCase()} coverage records matched src/ or bin/ files.`);
    process.exit(1);
  }

  const testCounts = parseTestSummaryCounts(reporter === 'lcov' ? res.stderr || '' : res.stdout || '');
  if (testCounts && (testCounts.tests === 0 || testCounts.fail > 0)) {
    console.error(`[coverage] Test summary sanity check FAILED: ${formatTestSummary(testCounts)}.`);
    process.exit(1);
  }

  // Written before the threshold gate, so a coverage regression still produces the report.
  if (options.cobertura) {
    if (reporter !== 'lcov') {
      console.error(`[coverage] --cobertura needs the lcov reporter, which Node ${process.version} does not ship.`);
      process.exit(1);
    }
    writeCoberturaReport(path.resolve(options.cobertura), report);
    console.log(`[coverage] Wrote Cobertura XML to ${options.cobertura}`);
  }

  console.log(
    `\n[coverage] Coverage report (reporter: ${reporter}; default node --test discovery; ${report.files.length} production file(s)):`
  );
  if (testCounts) {
    console.log(`[coverage] Tests: ${formatTestSummary(testCounts)}\n`);
  } else {
    console.log('');
  }
  if (options.gaps) {
    const gaps = collectCoverageGaps(report.files, options);
    console.log(
      `[coverage] Coverage gaps (${gaps.length} file(s) below ${formatPct(options.gapLines)} lines or ${formatPct(options.gapBranches)} branches, sorted by uncovered branches):`
    );
    console.log(formatCoverageGapsTable(gaps, options));
  } else {
    console.log(formatCoverageTable(report));
  }
  if (report.missingFiles > 0) {
    console.warn(
      `\n[coverage] Note: ${report.missingFiles} production file(s) under src/ or bin/ were not imported during tests (counted at 0.00%).`
    );
  }
  console.log('');

  const thresholdResult = checkThresholds(report.totals, options);
  const zeroCoverageResult = checkZeroCoverageFiles(report.files, ZERO_COVERAGE_ALLOWLIST);
  const moduleFloorsResult = checkModuleFloors(report.files);

  const summary =
    `Lines ${formatPct(report.totals.linesPct)} (min ${formatPct(options.minLines)}), ` +
    `Branches ${formatPct(report.totals.branchesPct)} (min ${formatPct(options.minBranches)}), ` +
    `Functions ${formatPct(report.totals.functionsPct)} (min ${formatPct(options.minFuncs)})`;

  const allFailures = [
    ...thresholdResult.failures,
    ...zeroCoverageResult.violations.map(
      (v) => `0%-covered production file: ${v.file}${v.missingFromReport ? ' (not imported)' : ''}`
    ),
    ...moduleFloorsResult.failures.map((msg) => `Module floor: ${msg}`),
  ];

  if (allFailures.length > 0) {
    console.error(`[coverage] Coverage gate FAILED: ${allFailures.join('; ')}`);
    console.error(`[coverage] Summary: ${summary}`);
    if (options.noFail) {
      console.warn('[coverage] --no-fail specified; exiting with code 0.');
      process.exit(0);
    }
    process.exit(1);
  }

  const coveredCount =
    report.files.length - zeroCoverageResult.violations.length - zeroCoverageResult.allowlisted.length;
  const allowlistNote =
    zeroCoverageResult.allowlisted.length > 0
      ? ` (${zeroCoverageResult.allowlisted.length} allowlisted)`
      : '';
  console.log(
    `[coverage] Threshold check PASSED: ${summary}; 0%-file gate: ${coveredCount}/${report.files.length} covered${allowlistNote}; module floors: ${moduleFloorsResult.checked}/${moduleFloorsResult.checked} passed`
  );
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectExecution()) {
  main();
}
