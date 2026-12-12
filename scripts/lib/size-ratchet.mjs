import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { readRegularFileNoFollowSafe } from '../../src/fs-safe.js';
import { tokenizeJs } from './js-tokenizer.mjs';

/**
 * Downward-only file / function LOC ratchet (#559).
 *
 * - Every `.js` / `.mjs` file under `bin/` and `src/` must stay within DEFAULT_LIMITS.file lines
 *   and every function within DEFAULT_LIMITS.function lines.
 * - Existing offenders are recorded in the committed baseline (`.size-ratchet.json`). A baselined
 *   entry may shrink or disappear, but never grow, and no new offender may be added.
 */

export const DEFAULT_LIMITS = Object.freeze({ file: 1000, function: 200 });
export const SCOPE_DIRS = Object.freeze(['bin', 'src']);
export const BASELINE_FILENAME = '.size-ratchet.json';
export const BASELINE_VERSION = 1;
const SHRINK_MIN_LINES = 20;
const SHRINK_MIN_RATIO = 0.1;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;

const CONTROL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'typeof', 'await']);

function countLines(src) {
  if (src.length === 0) return 0;
  const parts = src.split(/\r\n|\n|\r/);
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.length;
}

function findOpenParen(tokens, closeIdx) {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const t = tokens[i];
    if (t.type !== 'punct') continue;
    if (t.value === ')') depth++;
    else if (t.value === '(') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isIdent(t) {
  return t && t.type === 'ident';
}

/** Classify the `{` at tokens[i]; returns { start, name } when it opens a function body. */
function classifyFunctionBrace(tokens, i) {
  const prev = tokens[i - 1];
  if (!prev || prev.type !== 'punct') return null;
  if (prev.value === '=>') {
    const before = tokens[i - 2];
    let paramOpen = -1;
    if (before && before.type === 'punct' && before.value === ')') {
      paramOpen = findOpenParen(tokens, i - 2);
    }
    const start = paramOpen >= 0 ? tokens[paramOpen].line : prev.line;
    let head = paramOpen >= 0 ? paramOpen - 1 : i - 2;
    if (paramOpen < 0 && isIdent(tokens[head])) head -= 1; // single bare param: `x => {`
    if (isIdent(tokens[head]) && tokens[head].value === 'async') head -= 1;
    const eq = tokens[head];
    const nameTok = tokens[head - 1];
    const name = eq && eq.type === 'punct' && eq.value === '=' && isIdent(nameTok) ? nameTok.value : null;
    return { start, name };
  }
  if (prev.value !== ')') return null;
  const open = findOpenParen(tokens, i - 1);
  if (open < 1) return null;
  const head = tokens[open - 1];
  if (isIdent(head)) {
    if (CONTROL_KEYWORDS.has(head.value)) return null;
    return { start: head.line, name: head.value === 'function' ? null : head.value };
  }
  if (head.type === 'punct' && head.value === ']') {
    return { start: tokens[open].line, name: null };
  }
  return null;
}

/** Measure total physical lines and every function span in a source string. */
export function measureSource(src) {
  const tokens = tokenizeJs(src);
  const stack = []; // entries: null for plain blocks, or a function record
  const functions = [];
  const named = []; // enclosing function names
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'punct') continue;
    if (t.value === '${') {
      stack.push(null);
    } else if (t.value === '{') {
      const fn = classifyFunctionBrace(tokens, i);
      if (fn) {
        const label = fn.name ?? `${named[named.length - 1] ?? '<module>'}>anon`;
        const rec = { name: label, start: fn.start };
        stack.push(rec);
        named.push(label);
      } else {
        stack.push(null);
      }
    } else if (t.value === '}') {
      const rec = stack.pop();
      if (rec) {
        named.pop();
        functions.push({ name: rec.name, start: rec.start, end: t.line, lines: t.line - rec.start + 1 });
      }
    }
  }
  functions.sort((a, b) => a.start - b.start || b.end - a.end);
  const seen = new Map();
  for (const fn of functions) {
    const n = (seen.get(fn.name) ?? 0) + 1;
    seen.set(fn.name, n);
    if (n > 1) fn.name = `${fn.name}#${n}`;
  }
  return { lines: countLines(src), functions };
}

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    // Dirent flags are lstat-based: symlinks are neither files nor directories here, so skipped.
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && /\.(?:m?js)$/.test(entry.name)) out.push(full);
  }
}

/** Collect metrics for all source files. Returns Map<repoRelPath, { lines, functions }>. */
export function collectMetrics(root, dirs = SCOPE_DIRS) {
  const files = [];
  for (const d of dirs) walk(path.join(root, d), files);
  const metrics = new Map();
  for (const abs of files) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    const source = readRegularFileNoFollowSafe(abs, { maxBytes: MAX_SOURCE_BYTES, skipTruncated: true });
    if (source.status === 'invalid') continue;
    if (source.status !== 'ok') throw new Error(`size-ratchet: cannot read ${rel} (${source.status})`);
    if (!source.truncated) metrics.set(rel, measureSource(source.raw));
  }
  return new Map([...metrics].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
}

function fmt(n) {
  return n.toLocaleString('en-US');
}

export function loadBaseline(baselinePath) {
  let raw;
  try {
    raw = fs.readFileSync(baselinePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { baseline: null, error: null };
    return { baseline: null, error: `cannot read ${path.basename(baselinePath)}: ${err.message}` };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return { baseline: null, error: `${path.basename(baselinePath)} is not valid JSON: ${err.message}` };
  }
  const isCounts = (o) =>
    o && typeof o === 'object' && !Array.isArray(o) &&
    Object.values(o).every((v) => Number.isInteger(v) && v > 0);
  const keysOk = (o, fn) => Object.keys(o ?? {}).every((k) => /^(?:bin|src)\//.test(k) && k.includes('::') === fn);
  if (!data || data.version !== BASELINE_VERSION || !isCounts(data.files) || !isCounts(data.functions) ||
      !keysOk(data.files, false) || !keysOk(data.functions, true)) {
    return {
      baseline: null,
      error: `${path.basename(baselinePath)} must be {"version":${BASELINE_VERSION},"files":{path:lines},"functions":{"path::name":lines}} with bin/ or src/ paths`,
    };
  }
  return { baseline: { version: data.version, files: { ...data.files }, functions: { ...data.functions } }, error: null };
}

function flatten(metrics) {
  const files = new Map();
  const functions = new Map();
  for (const [rel, m] of metrics) {
    files.set(rel, m.lines);
    for (const fn of m.functions) functions.set(`${rel}::${fn.name}`, fn.lines);
  }
  return { files, functions };
}

function shrankSignificantly(base, now) {
  const drop = base - now;
  return drop >= SHRINK_MIN_LINES && drop / base >= SHRINK_MIN_RATIO;
}

function evaluateGroup({ kind, current, baselineEntries, cap, errors, warnings, hint }) {
  for (const [key, now] of current) {
    const base = baselineEntries[key];
    if (base === undefined) {
      if (now > cap) {
        errors.push(
          `${key}: new ${kind} is ${fmt(now)} lines, over the ${fmt(cap)}-line cap. ` +
            `Split it into smaller ${hint}. Do not add it to .size-ratchet.json.`,
        );
      }
      continue;
    }
    if (now > base) {
      errors.push(
        `${key}: ${kind} grew to ${fmt(now)} lines, above its baseline of ${fmt(base)} ` +
          `(cap ${fmt(cap)}). Move the new code into a new module or shrink the ${kind}; never raise the baseline.`,
      );
    } else if (now <= cap) {
      warnings.push(
        `${key}: ${kind} is now ${fmt(now)} lines, within the ${fmt(cap)}-line cap. ` +
          'Remove its entry with `npm run lint:size:update`.',
      );
    } else if (shrankSignificantly(base, now)) {
      warnings.push(
        `${key}: ${kind} shrank from ${fmt(base)} to ${fmt(now)} lines. ` +
          'Lower the baseline with `npm run lint:size:update`.',
      );
    }
  }
  for (const key of Object.keys(baselineEntries)) {
    if (!current.has(key)) {
      warnings.push(`${key}: baselined ${kind} no longer exists. Remove its entry with \`npm run lint:size:update\`.`);
    }
  }
}

/** Compare metrics against a baseline. Returns { errors, warnings }. */
export function evaluateRatchet(metrics, baseline, limits = DEFAULT_LIMITS) {
  const errors = [];
  const warnings = [];
  const { files, functions } = flatten(metrics);
  evaluateGroup({
    kind: 'file', current: files, baselineEntries: baseline.files, cap: limits.file,
    errors, warnings, hint: 'modules',
  });
  evaluateGroup({
    kind: 'function', current: functions, baselineEntries: baseline.functions, cap: limits.function,
    errors, warnings, hint: 'helpers',
  });
  return { errors, warnings };
}

/** Build a baseline from scratch: every entry currently over its cap. */
export function buildBaseline(metrics, limits = DEFAULT_LIMITS) {
  const { files, functions } = flatten(metrics);
  const pick = (map, cap) => Object.fromEntries([...map].filter(([, n]) => n > cap));
  return { version: BASELINE_VERSION, files: pick(files, limits.file), functions: pick(functions, limits.function) };
}

/** Lower or remove baseline entries to match reality. Never raises a value or adds an entry. */
export function lowerBaseline(metrics, baseline, limits = DEFAULT_LIMITS) {
  const { files, functions } = flatten(metrics);
  const lower = (entries, current, cap) => {
    const out = {};
    for (const [key, base] of Object.entries(entries)) {
      const now = current.get(key);
      if (now === undefined || now <= cap) continue;
      out[key] = Math.min(base, now);
    }
    return out;
  };
  return {
    version: BASELINE_VERSION,
    files: lower(baseline.files, files, limits.file),
    functions: lower(baseline.functions, functions, limits.function),
  };
}

export function serializeBaseline(baseline) {
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return `${JSON.stringify({ version: baseline.version, files: sorted(baseline.files), functions: sorted(baseline.functions) }, null, 2)}\n`;
}

/** Write via a temp file in the same directory, then rename. */
export function writeBaselineAtomic(baselinePath, baseline) {
  const tmp = `${baselinePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, serializeBaseline(baseline), { flag: 'wx' });
    fs.renameSync(tmp, baselinePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
}

/** Lint entry point. */
export function checkSizeRatchet({ root, baselinePath = path.join(root, BASELINE_FILENAME), dirs = SCOPE_DIRS, limits = DEFAULT_LIMITS } = {}) {
  const { baseline, error } = loadBaseline(baselinePath);
  if (error) return { ok: false, count: 0, errors: [`size-ratchet: ${error}`], warnings: [] };
  const metrics = collectMetrics(root, dirs);
  const effective = baseline ?? { version: BASELINE_VERSION, files: {}, functions: {} };
  const { errors, warnings } = evaluateRatchet(metrics, effective, limits);
  if (!baseline) {
    errors.unshift(`size-ratchet: ${BASELINE_FILENAME} is missing. Create it with \`npm run lint:size:init\`.`);
  }
  const tracked = Object.keys(effective.files).length + Object.keys(effective.functions).length;
  return { ok: errors.length === 0, count: metrics.size, tracked, errors: errors.map((e) => (e.startsWith('size-ratchet:') ? e : `size-ratchet: ${e}`)), warnings };
}
