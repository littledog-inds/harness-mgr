// Contributor tooling only. Run from the repository root, on code you trust to test.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readRegularFileNoFollowSafe, writeFileAtomic } from '../src/fs-safe.js';
import { buildExternalEnv, resolveExternalTool } from './external-tool.mjs';
import { appendTestConcurrencyArg } from './lib/test-concurrency.mjs';
import { redactSmokeText } from './lib/smoke-remote-core.mjs';

const MODEL = 'jev-1.14.0';
const MAX_DIFF = 48 * 1024;
const MAX_CAPTURE_DIFF = 4 * 1024 * 1024;
const MAX_BODY = 64 * 1024;
const MAX_REQUEST = 96 * 1024;
const VERIFIED_THRESHOLD = 0.8;
const MISSING_THRESHOLD = 0.2;
const REPO = 'littledog-inds/harness-mgr';
export const DEFAULT_FALLBACK_BASE = Object.freeze(['origin/main', 'main']);

const GENERATED_FILES = new Set([
  'types/types.d.ts',
  'docs/api.md',
  'docs/trust-index.md',
  'man/hm.1',
  '.size-ratchet.json',
  'package-lock.json',
]);

// Match headings with plain string operations so long issue text cannot cause regex backtracking.
function isCriteriaHeading(text) {
  const title = text.trim().toLowerCase();
  return title.startsWith('acceptance criteria') && /^[\s:#]*$/u.test(title.slice('acceptance criteria'.length));
}

export function uncheckedCriteria(body) {
  let section = 0;
  let fence = '';
  let current = -1;
  const result = [];
  for (const line of body.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = '';
      continue;
    }
    if (marker) {
      fence = marker[1];
      current = -1;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s(.*)$/.exec(line);
    if (heading) {
      if (isCriteriaHeading(heading[2])) section = heading[1].length;
      else if (heading[1].length <= section) section = 0;
      current = -1;
      continue;
    }
    if (!section) continue;
    const task = /^\s*- \[ \]\s(.*)$/.exec(line);
    if (task?.[1].trim()) {
      current = result.push(task[1].trim()) - 1;
    } else if (current >= 0 && /^\s+\S/.test(line) && !/^\s*[-*+]\s/.test(line)) {
      result[current] += ' ' + line.trim();
    } else {
      current = -1;
    }
  }
  return result;
}

function scrub(text, key) {
  const localNames = [key, os.hostname(), process.env.USER, process.env.USERNAME];
  return redactSmokeText(text, { extraTokens: localNames.filter(Boolean) });
}

// Only match a checklist item when the entire item names deterministic checks we know how to verify.
// Keep mixed items (for example, "add a regression test and run npm test").
function parseCheckOnlyNames(ac) {
  let text = ac.toLowerCase().replaceAll('`', '').trim();
  while (text && '.,;'.includes(text.at(-1) ?? '')) text = text.slice(0, -1).trimEnd();
  const suffix = [' passes', ' pass'].find(end => text.endsWith(end));
  if (suffix) text = text.slice(0, -suffix.length);
  const checks = text.split(/&&|,| and /u).map(check => check.trim()).filter(Boolean)
    .map(check => check.startsWith('run ') ? check.slice(4).trim() : check);
  if (checks.length === 0) return null;
  const names = [];
  for (const check of checks) {
    if (check === 'npm test' || check === 'npm run test') names.push('tests');
    else if (check === 'npm run lint') names.push('lint');
    else if (check === 'npm run typecheck') names.push('typecheck');
    else if (check === 'npm run man:check') names.push('man:check');
    else if (check === 'npm run api:check') names.push('api:check');
    else if (check === 'npm run trust:check') names.push('trust:check');
    else return null;
  }
  return names;
}

// Recognize full-suite invocations even when npm options precede the command.
// Named scripts (test:affected, test:unit, etc.) and Node's test-* flags are distinct.
function mentionsFullSuite(text) {
  // Keep a quoted option value in one token, even across spaces or command delimiters.
  const normalized = text.toLowerCase()
    .replace(/((?:--(?:prefix|workspace|userconfig|loglevel|registry|cache)|-w)(?:=|\s+))(?:"[^"\r\n]*"|'[^'\r\n]*')/gu, '$1value')
    .replace(/[`*'"]/gu, '').replaceAll('__', '').replaceAll('\\', '/');
  if (/\b(?:all|every|entire|full|complete)\s+(?:[\d,]+\s+)?(?:tests?\b|suite\b)/u.test(normalized)) return true;
  if (/\btest suite\b/u.test(normalized)) return true;
  for (const command of normalized.split(/[;&|()[\]\n]+|\b(?:and|then|or)\b/u)) {
    const args = command.trim().split(/\s+/u).map(word => word.replace(/[.,:;!?]+$/u, ''));
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--test' || /(?:^|\/)scripts\/run-tests\.mjs$/u.test(arg)) return true;
      if (arg === 'test:affected' || /(?:^|\/)scripts\/test-affected\.mjs$/u.test(arg)) {
        if (args.includes('--all', i + 1)) return true;
      }
      if (!/(?:^|\/)npm(?:\.cmd|\.exe|\.ps1)?$/u.test(arg)) continue;
      // Stop at the first subcommand or script name. A later word like "test" may be prose.
      for (let j = i + 1; j < args.length; j++) {
        const next = args[j];
        if (/^(?:--(?:prefix|workspace|userconfig|loglevel|registry|cache)|-w)$/u.test(next)) {
          j++;
          continue;
        }
        if (next.startsWith('-') || next === 'run' || next === 'run-script') continue;
        if (next === 'test' || next === 't' || next === 'tst') return true;
        break;
      }
    }
  }
  return false;
}

function passedCheckSet(tests) {
  const passed = new Set();
  if (!Array.isArray(tests)) return passed;
  let apiTypes = false;
  let apiDocs = false;
  for (const entry of tests) {
    const line = String(entry || '').trim().toLowerCase();
    if (!line.endsWith(' passed')) continue;
    const name = line.slice(0, -' passed'.length).trim();
    if (name === 'lint') passed.add('lint');
    else if (name === 'typecheck') passed.add('typecheck');
    else if (name === 'man:check') passed.add('man:check');
    else if (name === 'trust:check') passed.add('trust:check');
    else if (name === 'api:check') passed.add('api:check');
    else if (name === 'api:check (types)') apiTypes = true;
    else if (name === 'api:check (docs)') apiDocs = true;
    else if (name === 'tests (includes docs-sync)') passed.add('tests');
  }
  if (apiTypes && apiDocs) passed.add('api:check');
  return passed;
}

function filePriority(filePath) {
  const normalized = filePath.replace(/\\/g, '/').replace(/^b\//, '');
  if (GENERATED_FILES.has(normalized)) return 3;
  if (/^(?:src|bin|scripts|\.github|catalog|lib)\//.test(normalized) || normalized === 'package.json') return 0;
  if (/^(?:docs|types)\//.test(normalized) || /^(?:README|CONTRIBUTING)\.md$/.test(normalized)) return 1;
  if (normalized.startsWith('test/')) return 2;
  return 1;
}

function unquoteGitPath(raw) {
  let text = raw.trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    text = text.slice(1, -1).replace(/\\(["\\tnr]|[0-7]{3})/g, (_, seq) => {
      if (seq === '"') return '"';
      if (seq === '\\') return '\\';
      if (seq === 't') return '\t';
      if (seq === 'n') return '\n';
      if (seq === 'r') return '\r';
      return String.fromCharCode(Number.parseInt(seq, 8));
    });
  }
  return text.replace(/^[ab]\//, '');
}

function parseDiffHeaderPath(line) {
  const prefixed = /^diff --git (?:"a\/(.+?)"|a\/(.+?)) (?:"b\/(.+?)"|b\/(.+))$/.exec(line);
  if (prefixed) {
    return unquoteGitPath(prefixed[3] ? `"${prefixed[3]}"` : prefixed[4]);
  }
  const rest = line.slice('diff --git '.length).trim();
  const quoted = /^"((?:[^"\\]|\\.)+)"\s+"((?:[^"\\]|\\.)+)"$/.exec(rest);
  if (quoted) return unquoteGitPath(`"${quoted[2]}"`);
  const parts = rest.split(/\s+/);
  if (parts.length === 2 && parts[0] === parts[1]) return unquoteGitPath(parts[1]);
  return unquoteGitPath(rest);
}

function parseDiffSections(diff) {
  const lines = diff.split('\n');
  const sections = [];
  let current = null;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current) sections.push(current);
      const filePath = parseDiffHeaderPath(line);
      current = { filePath, lines: [line], added: 0, removed: 0, index: sections.length };
      continue;
    }
    if (!current) continue;
    current.lines.push(line);
    if (line.startsWith('+++ ') && !line.startsWith('+++ /dev/null')) {
      const target = unquoteGitPath(line.slice(4));
      if (target) current.filePath = target;
    } else if (line.startsWith('+') && !line.startsWith('+++ ')) current.added++;
    else if (line.startsWith('-') && !line.startsWith('--- ')) current.removed++;
  }
  if (current) sections.push(current);
  return sections;
}

function truncateUtf8AtNewline(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes so we never split a multi-byte character.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  let sliced = buf.subarray(0, end).toString('utf8');
  const lastNl = sliced.lastIndexOf('\n');
  if (lastNl > 0 && lastNl >= sliced.length * 0.5) {
    sliced = sliced.slice(0, lastNl);
  }
  return sliced;
}

export function compactDiff(diff, maxBytes = MAX_DIFF) {
  const rawBytes = Buffer.byteLength(diff, 'utf8');
  if (rawBytes <= maxBytes) return diff;
  const sections = parseDiffSections(diff);
  if (sections.length === 0) return diff;

  const summaryLines = [
    `[compacted diff: ${sections.length} files, ${rawBytes} bytes -> budget ${maxBytes} bytes]`,
    ...sections.map(s => `- ${s.filePath} (+${s.added}/-${s.removed})`),
    '',
  ];
  let header = summaryLines.join('\n');
  if (Buffer.byteLength(header, 'utf8') > Math.floor(maxBytes * 0.25)) {
    const cap = Math.max(256, Math.floor(maxBytes * 0.25) - 64);
    header = truncateUtf8AtNewline(header, cap) + '\n... [file list truncated]\n\n';
  }
  const headerBytes = Buffer.byteLength(header, 'utf8');
  const remaining = maxBytes - headerBytes;
  if (remaining <= 0) return truncateUtf8AtNewline(header, maxBytes);

  const ordered = sections
    .map(s => {
      const text = s.lines.join('\n') + '\n';
      return { ...s, priority: filePriority(s.filePath), text, bytes: Buffer.byteLength(text, 'utf8') };
    })
    .sort((a, b) => a.priority - b.priority || a.index - b.index);

  const minSlice = 256;
  const allocations = Array.from({ length: ordered.length }, () => 0);
  let active = ordered.map((_, idx) => idx);
  let leftover = remaining;

  // Water-fill budget: small files claim their exact size and redistribute unused bytes
  // to higher-priority larger files; drop lowest-priority files if share falls below minSlice.
  while (active.length > 0 && leftover > 0) {
    const share = Math.floor(leftover / active.length);
    if (share < minSlice && active.length > 1) {
      active.pop();
      continue;
    }
    const fitting = active.filter(idx => ordered[idx].bytes <= share);
    if (fitting.length > 0) {
      for (const idx of fitting) {
        allocations[idx] = ordered[idx].bytes;
        leftover -= ordered[idx].bytes;
      }
      active = active.filter(idx => ordered[idx].bytes > share);
      continue;
    }
    const remainder = leftover - share * active.length;
    for (let k = 0; k < active.length; k++) {
      const idx = active[k];
      allocations[idx] = share + (k === 0 ? remainder : 0);
    }
    break;
  }

  const parts = [];
  for (let i = 0; i < ordered.length; i++) {
    const item = ordered[i];
    const budget = allocations[i];
    if (budget <= 0) continue;
    if (item.bytes <= budget) {
      parts.push(item.text);
      continue;
    }
    const marker = `\n... [truncated from ${item.filePath}]\n`;
    const markerBytes = Buffer.byteLength(marker, 'utf8');
    if (budget <= markerBytes + 64) continue;
    const body = truncateUtf8AtNewline(item.text, budget - markerBytes);
    parts.push(body + marker);
  }

  return header + parts.join('');
}

const skip = (reason) => ({ verdict: 'skip', reason });

export async function evaluate({ issue, body, diff, tests, key, fetchImpl = fetch, timeoutMs = 5000 }) {
  if (!key || !diff.trim() || Buffer.byteLength(diff) > MAX_DIFF || Buffer.byteLength(body) > MAX_BODY) {
    return skip('no key or incomplete context');
  }
  try {
    const criteria = uncheckedCriteria(body);
    if (!criteria.length) return skip('no remaining criteria');
    const passedChecks = passedCheckSet(tests);
    const scrubbedCriteria = criteria.map((ac, index) => {
      const requiredChecks = parseCheckOnlyNames(ac);
      const checkVerified = Boolean(
        requiredChecks && requiredChecks.every(name => passedChecks.has(name)),
      );
      return {
        ac: 'ac' + (index + 1),
        text: scrub(ac, key),
        checkOnly: checkVerified,
        needsFullSuite: !passedChecks.has('tests') && mentionsFullSuite(ac),
      };
    });
    const questions = Object.fromEntries(scrubbedCriteria.flatMap((entry) => entry.checkOnly ? [] : [[
      entry.ac, { type: 'noul', instructions: 'Does the change satisfy this acceptance criterion? ' + entry.text },
    ]]));
    if (!Object.keys(questions).length) {
      return {
        issue,
        verdict: 'pass',
        criteria: scrubbedCriteria.map(({ ac, text }) => ({ ac, text, noul: null, method: 'checks' })),
        elapsedMs: 0,
        tokens: 0,
      };
    }
    const payload = JSON.stringify({ model: MODEL, state: { diff: scrub(diff, key), tests }, questions });
    if (Buffer.byteLength(payload) > MAX_REQUEST) return skip('request too large');
    const start = performance.now();
    const response = await fetchImpl('https://api.typesafe.ai/v1/systemone', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: payload,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return skip('API unavailable');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > MAX_BODY) return skip('response too large');
      chunks.push(chunk);
    }
    const { answers, usage } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (Object.keys(answers).length !== Object.keys(questions).length) return skip('incomplete batch');
    const rows = scrubbedCriteria.map((entry) => {
      if (entry.checkOnly) {
        return { ac: entry.ac, text: entry.text, noul: null, method: 'checks' };
      }
      const answer = answers?.[entry.ac];
      if (answer?.type !== 'noul' || !Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1) {
        throw new Error('Invalid answer');
      }
      // A low score can still flag missing implementation work in a mixed criterion.
      if (entry.needsFullSuite && answer.noul >= MISSING_THRESHOLD) {
        return { ac: entry.ac, text: entry.text, noul: null, method: 'unverified' };
      }
      return { ac: entry.ac, text: entry.text, noul: answer.noul, method: 'jev' };
    });
    const counts = [usage?.input_tokens, usage?.output_tokens];
    if (!counts.every(n => Number.isSafeInteger(n) && n >= 0)) return skip('invalid token usage');
    const hasMissing = rows.some(row => row.method === 'jev' && row.noul < MISSING_THRESHOLD);
    return {
      issue, verdict: hasMissing ? 'missing' : rows.some(row => row.method === 'unverified') ? 'incomplete' : 'pass',
      criteria: rows, elapsedMs: Math.round(performance.now() - start), tokens: counts[0] + counts[1],
    };
  } catch {
    return skip('API or evidence unavailable');
  }
}

export function formatPrEvidence(result, { threshold = VERIFIED_THRESHOLD } = {}) {
  const issueLabel = result?.issue ? ` (#${result.issue})` : '';
  const lines = ['<!-- hm-ac-evidence -->', `### Acceptance Criteria Verification${issueLabel}`];
  const rows = Array.isArray(result?.criteria) ? result.criteria : [];
  if (rows.length === 0) {
    const reason = String(result?.reason || 'verification skipped').replace(/[\r\n]+/g, ' ').trim();
    lines.push(`- Verification skipped: ${reason}`);
  } else {
    for (const row of rows) {
      const label = String(row.text || row.ac || 'criterion').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
      if (row.method === 'checks') {
        lines.push(`- [x] ${label} (checks: pass)`);
      } else if (typeof row.noul === 'number' && Number.isFinite(row.noul)) {
        const checked = row.noul >= threshold ? 'x' : ' ';
        lines.push(`- [${checked}] ${label} (jev: ${row.noul.toFixed(2)})`);
      } else {
        lines.push(`- [ ] ${label} (unverified)`);
      }
    }
    if (result?.compacted && result?.verdict === 'incomplete' && rows.some(row => row.method === 'jev' && row.noul < MISSING_THRESHOLD)) {
      lines.push('- Note: diff was compacted to fit request budget; review unchecked items manually.');
    }
  }
  lines.push('<!-- /hm-ac-evidence -->');
  return lines.join('\n');
}

const CHECKS = [
  ['lint', 'scripts/lint.mjs'], ['typecheck', 'scripts/typecheck.mjs', '--require-tsc'],
  ['man:check', 'scripts/generate-man.mjs', '--check'],
  ['api:check (types)', 'scripts/generate-api-types.mjs', '--check'],
  ['api:check (docs)', 'scripts/generate-api-docs.mjs', '--check'],
  ['trust:check', 'scripts/generate-trust-index.mjs', '--check'],
  ['tests (includes docs-sync)', '--test'],
];

function childOptions() {
  const env = buildExternalEnv(process.cwd());
  for (const name of Object.keys(env)) {
    if (name.toUpperCase() === 'TYPESAFE_API_KEY') delete env[name];
  }
  return { env, encoding: 'utf8', shell: false, windowsHide: true };
}

function runTool(name, args, opts = {}) {
  const bin = resolveExternalTool(name, process.cwd()).path;
  if (!bin) throw new Error('Missing tool');
  return spawnSync(bin, args, { ...childOptions(), timeout: 8000, maxBuffer: MAX_BODY, ...opts });
}

function capture(name, args, maxBuffer = MAX_BODY) {
  const result = runTool(name, args, { maxBuffer });
  if (result.error?.code === 'ENOBUFS') {
    const err = new Error('Output too large');
    err.code = 'ENOBUFS';
    throw err;
  }
  if (result.error || result.status !== 0) throw new Error('Evidence unavailable');
  return result.stdout;
}

function resolveCommitOid(ref, git) {
  const oid = git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw new Error('Invalid revision');
  return oid;
}

function buildRangeSpec(ref, git) {
  if (ref.includes('...')) {
    const parts = ref.split('...');
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('Invalid revision');
    const left = resolveCommitOid(parts[0], git);
    const right = resolveCommitOid(parts[1], git);
    return { range: `${left}...${right}`, rightOid: right };
  }
  return { range: `${resolveCommitOid(ref, git)}...HEAD`, rightOid: null };
}

function resolveValidatedRange(ref, git = (...args) => capture('git', args, MAX_BODY)) {
  const headOid = resolveCommitOid('HEAD', git);
  if (ref.includes('...')) {
    const parts = ref.split('...');
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('Invalid revision');
    const left = resolveCommitOid(parts[0], git);
    const right = resolveCommitOid(parts[1], git);
    if (right !== headOid) return null;
    return `${left}...${right}`;
  }
  return `${resolveCommitOid(ref, git)}...${headOid}`;
}

export function resolveValidatedFallback(fallbackBase, git = (...args) => capture('git', args, MAX_BODY)) {
  if (!fallbackBase) return { status: 'none', range: null };
  if (!Array.isArray(fallbackBase)) {
    const range = resolveValidatedRange(fallbackBase, git);
    return range ? { status: 'ok', range } : { status: 'mismatch', range: null };
  }
  for (const ref of fallbackBase) {
    let range;
    try {
      range = resolveValidatedRange(ref, git);
    } catch {
      // Candidate ref does not exist; try the next fallback candidate.
      continue;
    }
    if (!range) return { status: 'mismatch', range: null };
    return { status: 'ok', range };
  }
  return { status: 'none', range: null };
}

export function rangeMatchesHead(ref, git = (...args) => capture('git', args, MAX_BODY)) {
  if (!ref || !ref.includes('...')) return true;
  return resolveValidatedRange(ref, git) !== null;
}

const CANONICAL_DIFF_ARGS = [
  '-c', 'diff.noprefix=false', '-c', 'core.quotepath=false',
  'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/',
];

export function collectDiff(base, git = (...args) => capture('git', args, MAX_CAPTURE_DIFF), { fallbackBase = null } = {}) {
  if (base) {
    const { range } = buildRangeSpec(base, git);
    return git(...CANONICAL_DIFF_ARGS, range, '--');
  }
  const staged = git(...CANONICAL_DIFF_ARGS, '--cached', '--');
  if (staged.trim() || !fallbackBase) return staged;
  const candidates = Array.isArray(fallbackBase) ? fallbackBase : [fallbackBase];
  for (const ref of candidates) {
    let range;
    try {
      ({ range } = buildRangeSpec(ref, git));
    } catch {
      // Candidate ref does not exist; try next fallback candidate.
      continue;
    }
    // Let diff capture failures (such as ENOBUFS) propagate to the caller instead of silently skipping.
    return git(...CANONICAL_DIFF_ARGS, range, '--');
  }
  return staged;
}

function canonicalPathForAliasCheck(filePath) {
  const resolved = path.resolve(filePath);
  const missing = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync.native(cursor);
      const full = missing.length ? path.join(real, ...missing.reverse()) : real;
      return process.platform === 'win32' || process.platform === 'darwin' ? full.toLowerCase() : full;
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
      }
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function sameOutputTarget(pathA, pathB) {
  if (!pathA || !pathB) return false;
  if (canonicalPathForAliasCheck(pathA) === canonicalPathForAliasCheck(pathB)) {
    return true;
  }
  try {
    const statA = fs.statSync(path.resolve(pathA), { bigint: true });
    const statB = fs.statSync(path.resolve(pathB), { bigint: true });
    if (statA.ino !== 0n && statA.dev === statB.dev && statA.ino === statB.ino) {
      return true;
    }
  } catch {
    // One or both paths do not exist yet; canonical ancestor comparison above covers directory aliases.
  }
  return false;
}

function writeSafeOutputFile(filePath, content, { append = false } = {}) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  if (!append) {
    // Use repo's atomic, symlink-safe writer (never opens existing destination with O_TRUNC).
    writeFileAtomic(resolved, content, { mode: 0o600 });
    return;
  }
  if (fs.constants.O_NOFOLLOW) {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW;
    const fd = fs.openSync(resolved, flags, 0o600);
    try {
      fs.writeFileSync(fd, content, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return;
  }
  // On Windows (where O_NOFOLLOW is 0), read through a single no-follow descriptor and publish atomically.
  const prior = readRegularFileNoFollowSafe(resolved, { maxBytes: 16 * 1024 * 1024 });
  if (prior.status === 'invalid' || prior.status === 'error' || (prior.status === 'ok' && prior.truncated)) {
    throw new Error('Refusing to append to unsafe or oversized output target');
  }
  const existing = prior.status === 'ok' ? prior.raw : '';
  writeFileAtomic(resolved, existing + content, { mode: 0o600 });
}

export function finalizeCompactedVerdict(result, { diffBytes, compacted }) {
  const verdict = compacted && result.verdict === 'missing' ? 'incomplete' : result.verdict;
  return {
    ...result,
    verdict,
    diffBytes,
    ...(compacted ? { compacted: true } : {}),
  };
}

export function collectValidatedDiff(
  base,
  {
    commit = false,
    fallbackBase = undefined,
    git = (...args) => capture('git', args, MAX_CAPTURE_DIFF),
    isWorktreeClean = (diffBase) =>
      runTool('git', ['diff', '--no-ext-diff', '--no-textconv', '--quiet', ...(diffBase ? ['HEAD'] : []), '--']).status === 0,
  } = {},
) {
  const effectiveFallback = commit || base
    ? null
    : (fallbackBase === undefined ? DEFAULT_FALLBACK_BASE : fallbackBase);
  let validatedBase = base;
  let validatedFallback = null;
  try {
    // The test summary describes the working tree. Discard it if tracked files or the requested
    // range's right endpoint differ from HEAD, and pin the validated OID range once.
    if (!isWorktreeClean(base)) return { ok: false, reason: 'test worktree differs from review scope' };
    if (base) {
      validatedBase = resolveValidatedRange(base, git);
      if (!validatedBase) return { ok: false, reason: 'test worktree differs from review scope' };
    } else if (effectiveFallback) {
      const resolved = resolveValidatedFallback(effectiveFallback, git);
      if (resolved.status === 'mismatch') return { ok: false, reason: 'test worktree differs from review scope' };
      validatedFallback = resolved.range;
    }
  } catch {
    return { ok: false, reason: 'git diff failed' };
  }
  let rawDiff;
  try {
    rawDiff = collectDiff(validatedBase, git, { fallbackBase: validatedFallback });
  } catch (err) {
    return { ok: false, reason: err?.code === 'ENOBUFS' ? 'diff too large' : 'git diff failed' };
  }
  if (!rawDiff.trim()) return { ok: false, reason: 'empty diff' };
  return { ok: true, diff: rawDiff };
}

async function assess(issue, base, tests, { commit = false, fallbackBase = undefined, testedDiff } = {}) {
  const key = process.env.TYPESAFE_API_KEY;
  if (!key) return skip('no API key');
  const diffResult = testedDiff ?? collectValidatedDiff(base, { commit, fallbackBase });
  if (!diffResult.ok) return skip(diffResult.reason);
  const rawDiff = diffResult.diff;

  let body;
  try {
    body = capture('gh', ['issue', 'view', issue, '--repo', REPO, '--json', 'body', '--jq', '.body']);
  } catch {
    return skip('issue fetch failed');
  }

  // Always scan the FULL raw diff (including deleted lines and tail context) before scrubbing or compaction.
  try {
    const scanned = runTool('gitleaks', ['stdin', '--redact', '--no-banner', '--ignore-gitleaks-allow'], {
      input: [rawDiff, ...uncheckedCriteria(body)].join('\n'),
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 30_000,
    });
    if (scanned.error) return skip('gitleaks unavailable');
    if (scanned.status !== 0) return skip('diff did not clear secret scan');
  } catch {
    return skip('gitleaks unavailable');
  }

  const diffBytes = Buffer.byteLength(rawDiff, 'utf8');
  // Scrub BEFORE compaction so truncation cannot slice a hostname, username, or credential in half.
  const scrubbedDiff = scrub(rawDiff, key);
  const diff = compactDiff(scrubbedDiff, MAX_DIFF);
  const compacted = diff !== scrubbedDiff;
  const result = await evaluate({ issue, body, diff, tests, key });
  return finalizeCompactedVerdict(result, { diffBytes, compacted });
}

export function runCheck(args, env = process.env) {
  const finalArgs = appendTestConcurrencyArg(args, env);
  return spawnSync(process.execPath, finalArgs, { ...childOptions(), stdio: ['inherit', 2, 2] }).status;
}

export function runCommit() {
  return runTool('git', ['commit'], { stdio: ['inherit', 2, 2], timeout: 0 }).status;
}

export function resolveAffectedTestArgs(
  { base, commit = false, fallbackBase = null },
  git = (...args) => capture('git', args, MAX_BODY),
) {
  if (base) return ['scripts/test-affected.mjs', '--base', base];
  if (commit) return ['scripts/test-affected.mjs', '--base', 'HEAD'];
  try {
    const staged = git('-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--no-textconv', '--cached', '--name-only', '--');
    if (staged.trim()) return ['scripts/test-affected.mjs', '--base', 'HEAD'];
    if (fallbackBase) {
      const resolved = resolveValidatedFallback(fallbackBase, git);
      if (resolved.status === 'ok' && resolved.range) {
        return ['scripts/test-affected.mjs', '--base', resolved.range];
      }
      return ['scripts/test-affected.mjs', '--all'];
    }
    return ['scripts/test-affected.mjs', '--base', 'HEAD'];
  } catch {
    return ['scripts/test-affected.mjs', '--all'];
  }
}

export async function preflight({ issue, base, diffRef, fallbackBase, commit, affected = false, jsonOut, formatPrEvidence: printPrEvidence, evidenceOut }, {
  check = runCheck,
  resolveAffectedArgs = resolveAffectedTestArgs,
  captureScope = collectValidatedDiff,
  assessChange = assess, log = console.log, warn = console.error,
  writeOutput = writeSafeOutputFile,
  commitStaged = runCommit,
} = {}) {
  const effectiveBase = diffRef ?? base;
  if (
    !/^[1-9][0-9]{0,9}$/.test(issue) ||
    (base && diffRef && base !== diffRef) ||
    (commit && (effectiveBase || fallbackBase)) ||
    (effectiveBase && fallbackBase) ||
    sameOutputTarget(jsonOut, evidenceOut)
  ) {
    warn('Usage: node scripts/ac-preflight-jev.mjs --issue NUMBER [--base REF | --diff-ref REF | --fallback-base REF | --commit] [--affected] [--json-out FILE] [--format-pr-evidence] [--evidence-out FILE]');
    return 2;
  }
  const effectiveFallbackBase = commit || effectiveBase
    ? null
    : (fallbackBase || DEFAULT_FALLBACK_BASE);
  const scope = { commit: Boolean(commit), fallbackBase: effectiveFallbackBase };
  const testedDiff = affected ? captureScope(effectiveBase, scope) : null;
  if (affected && commit && !testedDiff.ok) {
    warn('Cannot check the staged diff for affected tests: ' + testedDiff.reason);
    return 1;
  }
  function scopeChanged() {
    if (!affected || !testedDiff.ok) return false;
    const current = captureScope(effectiveBase, scope);
    if (current.ok && current.diff === testedDiff.diff) return false;
    warn('Review scope changed during affected preflight. Run preflight again.');
    return true;
  }
  const tests = [];
  for (const [name, ...args] of CHECKS) {
    const isFullTestCheck = args.length === 1 && args[0] === '--test';
    const checkName = affected && isFullTestCheck ? 'affected tests' : name;
    const checkArgs = affected && isFullTestCheck
      ? resolveAffectedArgs({ base: effectiveBase, ...scope })
      : args;
    if (check(checkArgs) !== 0) {
      warn('Failed deterministic check: ' + checkName);
      return 1;
    }
    tests.push(checkName + ' passed');
  }
  // A newly staged change can replace a branch diff while the worktree stays clean.
  // Compare the actual diff, not just the ref names, and assess only the tested snapshot.
  if (scopeChanged()) return 1;
  const result = affected && !testedDiff.ok
    ? skip(testedDiff.reason)
    : await assessChange(issue, effectiveBase, tests, affected ? { ...scope, testedDiff } : scope);
  if (scopeChanged()) return 1;
  const record = { issue, ...result };
  const jsonLine = JSON.stringify(record);
  if (jsonOut) {
    writeOutput(jsonOut, jsonLine + '\n', { append: true });
  }
  const prEvidence = (printPrEvidence || evidenceOut) ? formatPrEvidence(record) : null;
  if (evidenceOut && prEvidence) {
    writeOutput(evidenceOut, prEvidence + '\n', { append: false });
  }
  log(printPrEvidence ? prEvidence : jsonLine);
  if (result.verdict === 'missing' || result.verdict === 'incomplete') {
    const missing = result.criteria.filter(row => row.method === 'jev' && row.noul < MISSING_THRESHOLD);
    if (missing.length) {
      const action = result.verdict === 'missing' ? 'Check issue #' : 'Review compacted diff for issue #';
      warn(action + issue + ': ' + missing.map(row => row.ac).join(', '));
    }
    const unchecked = result.criteria.filter(row => row.method === 'unverified');
    if (unchecked.length) warn('Run full preflight for issue #' + issue + ': ' + unchecked.map(row => row.ac).join(', '));
    if (result.verdict === 'missing') return 1;
  }
  if (commit && scopeChanged()) return 1;
  return commit ? commitStaged() ?? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      issue: { type: 'string' },
      base: { type: 'string' },
      'diff-ref': { type: 'string' },
      'fallback-base': { type: 'string' },
      commit: { type: 'boolean' },
      affected: { type: 'boolean' },
      'json-out': { type: 'string' },
      'format-pr-evidence': { type: 'boolean' },
      'evidence-out': { type: 'string' },
    } });
    process.exitCode = await preflight({
      issue: values.issue,
      base: values.base,
      diffRef: values['diff-ref'],
      fallbackBase: values['fallback-base'],
      commit: values.commit,
      affected: values.affected,
      jsonOut: values['json-out'],
      formatPrEvidence: values['format-pr-evidence'],
      evidenceOut: values['evidence-out'],
    });
  } catch {
    console.error('Could not run AC preflight. Use --issue NUMBER [--base REF | --diff-ref REF | --fallback-base REF | --commit] [--affected] [--json-out FILE] [--format-pr-evidence] [--evidence-out FILE].');
    process.exitCode = 2;
  }
}
