// Local, read-only token & estimated-cost usage aggregation from on-disk AI harness session logs (#299).
//
// Trust boundary (see SECURITY.md): this module never performs network requests, never spawns
// subprocesses, never writes to disk, and never reads credential/auth files. It only opens session
// log files under the same local session stores `src/sessions.js` browses (plus the documented
// Gemini CLI and OpenCode local stores), using a single no-follow file descriptor per file with
// bounded reads. Only numeric token counters, model ids, and timestamps are extracted; prompt and
// response bodies are never retained, returned, or printed.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const USAGE_SCHEMA_VERSION = 1;
export const DEFAULT_USAGE_DAYS = 7;
export const MAX_USAGE_DAYS = 90;
export const USAGE_WEEKS = 4;

/** Hard read bounds. Exported so tests can assert the scan is bounded. */
export const USAGE_LIMITS = Object.freeze({
  maxFilesPerHarness: 5000,
  maxDirEntries: 200000,
  maxJsonlBytesPerFile: 128 * 1024 * 1024,
  maxJsonBytesPerFile: 16 * 1024 * 1024,
  maxSmallJsonBytes: 256 * 1024,
  maxLineBytes: 8 * 1024 * 1024,
  maxBytesPerHarness: 1024 * 1024 * 1024,
  readChunkBytes: 64 * 1024,
});

/**
 * Transparent static rate table: USD per 1M tokens, public list prices. Every figure derived from
 * it is an ESTIMATE (subscriptions, batch/priority tiers, long-context and 1h-cache surcharges, and
 * partner pricing are not modeled). Model ids match exactly after `normalizeModelId()`; anything
 * else is reported as `unpriced` rather than guessed.
 */
export const USAGE_RATE_TABLE = Object.freeze({
  estimated: true,
  currency: 'USD',
  unit: 'per 1M tokens',
  asOf: '2026-11-03',
  rates: Object.freeze(
    [
      // Anthropic (cacheWrite = 5-minute cache write rate)
      ['claude-fable-5-2', 8, 40, 0.2, 10],
      ['claude-mythos-5-2', 8, 40, 0.2, 10],
      ['claude-fable-5-1', 10, 50, 1, 12.5],
      ['claude-mythos-5-1', 10, 50, 1, 12.5],
      ['claude-fable-5', 10, 50, 1, 12.5],
      ['claude-opus-5-5', 4, 20, 0.2, 5],
      ['claude-opus-5', 5, 25, 0.5, 6.25],
      ['claude-opus-4-8', 5, 25, 0.5, 6.25],
      ['claude-opus-4-7', 5, 25, 0.5, 6.25],
      ['claude-opus-4-6', 5, 25, 0.5, 6.25],
      ['claude-opus-4-5', 5, 25, 0.5, 6.25],
      ['claude-opus-4-1', 15, 75, 1.5, 18.75],
      ['claude-opus-4', 15, 75, 1.5, 18.75],
      ['claude-sonnet-5-5', 2, 10, 0.1, 2.5],
      ['claude-sonnet-5', 2, 10, 0.2, 2.5],
      ['claude-sonnet-4-6', 3, 15, 0.3, 3.75],
      ['claude-sonnet-4-5', 3, 15, 0.3, 3.75],
      ['claude-sonnet-4', 3, 15, 0.3, 3.75],
      ['claude-3-7-sonnet', 3, 15, 0.3, 3.75],
      ['claude-3-5-sonnet', 3, 15, 0.3, 3.75],
      ['claude-haiku-5-5', 0.1, 0.5, 0.01, 0.125],
      ['claude-haiku-4-5', 1, 5, 0.1, 1.25],
      ['claude-3-5-haiku', 0.8, 4, 0.08, 1],
      // OpenAI (no separate cache-write charge)
      ['gpt-5', 1.25, 10, 0.125, null],
      ['gpt-5-codex', 1.25, 10, 0.125, null],
      ['gpt-5.1', 1.25, 10, 0.125, null],
      ['gpt-5.1-codex', 1.25, 10, 0.125, null],
      ['gpt-5-mini', 0.25, 2, 0.025, null],
      ['gpt-5-nano', 0.05, 0.4, 0.005, null],
      ['gpt-4.1', 2, 8, 0.5, null],
      ['gpt-4.1-mini', 0.4, 1.6, 0.1, null],
      ['gpt-4o', 2.5, 10, 1.25, null],
      ['gpt-4o-mini', 0.15, 0.6, 0.075, null],
      ['o3', 2, 8, 0.5, null],
      ['o4-mini', 1.1, 4.4, 0.275, null],
      // Google (prompts <= 200k tokens; no separate cache-write charge)
      ['gemini-2.5-pro', 1.25, 10, 0.125, null],
      ['gemini-2.5-flash', 0.3, 2.5, 0.03, null],
      ['gemini-2.5-flash-lite', 0.1, 0.4, 0.01, null],
      ['gemini-3-pro-preview', 2, 12, 0.2, null],
    ].map((row) => {
      const [model, input, output, cacheRead, cacheWrite] = /** @type {[string, number, number, number, number | null]} */ (row);
      return Object.freeze({ model, input, output, cacheRead, cacheWrite });
    })
  ),
});

const RATE_BY_MODEL = new Map(USAGE_RATE_TABLE.rates.map((r) => [r.model, r]));

/**
 * Harnesses whose local logs carry token metadata in a format this module parses, plus the stores
 * `hm sessions` lists that carry none (reported as `unsupported`, never an error).
 */
export const USAGE_HARNESSES = Object.freeze([
  Object.freeze({ id: 'claude', name: 'Claude Code', format: 'claude-jsonl' }),
  Object.freeze({ id: 'codex', name: 'OpenAI Codex', format: 'codex-jsonl' }),
  Object.freeze({ id: 'gemini', name: 'Gemini CLI', format: 'gemini-json' }),
  Object.freeze({ id: 'opencode', name: 'OpenCode', format: 'opencode-json' }),
  Object.freeze({ id: 'agy', name: 'Antigravity CLI', format: null }),
  Object.freeze({ id: 'hermes', name: 'Hermes Agent', format: null }),
]);

const MAX_TOKEN_VALUE = 1e12;

/** Coerce an untrusted token counter into a safe non-negative integer (0 for anything else). */
function num(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > MAX_TOKEN_VALUE) return 0;
  return Math.floor(v);
}

/**
 * Model ids come from untrusted log content: allow only a conservative id charset and length so a
 * log can never smuggle prompt text or terminal escapes into output through the model field.
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeModelId(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const s = raw.trim();
  if (!s || s.length > 80 || !/^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]*$/.test(s)) return 'unknown';
  return s;
}

/**
 * Normalize a logged model id to its rate-table key: lowercase, drop provider/path prefixes
 * (`anthropic/`, `models/`, `us.anthropic.`), Bedrock `-v1:0`, date snapshots, `-latest`, `[1m]`.
 * @param {string} model
 * @returns {string}
 */
export function normalizeModelId(model) {
  let s = String(model || '').toLowerCase();
  s = s.slice(s.lastIndexOf('/') + 1);
  s = s.replace(/^(?:[a-z]{2,6}\.)?anthropic\./, '');
  s = s.replace(/\[[a-z0-9]+\]$/, '');
  s = s.replace(/-v\d+(?::\d+)?$/, '');
  s = s.replace(/(?:-|@)20\d{6}$/, '');
  s = s.replace(/-20\d{2}-\d{2}-\d{2}$/, '');
  s = s.replace(/-latest$/, '');
  return s;
}

/**
 * @param {string} model
 * @returns {{ model: string, input: number, output: number, cacheRead: number, cacheWrite: number | null } | null}
 */
export function lookupModelRate(model) {
  return RATE_BY_MODEL.get(normalizeModelId(model)) || null;
}

function emptyTokens() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

function addTokens(into, t) {
  into.input += t.input;
  into.output += t.output;
  into.cacheRead += t.cacheRead;
  into.cacheWrite += t.cacheWrite;
  into.total += t.input + t.output + t.cacheRead + t.cacheWrite;
}

function roundUsd(n) {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * Estimated USD cost for a token bundle on one model. Unknown models are `unpriced` (usd: null).
 * @param {string} model
 * @param {{ input: number, output: number, cacheRead: number, cacheWrite: number }} tokens
 * @returns {{ usd: number | null, estimated: true, unpriced: boolean }}
 */
export function estimateCostUsd(model, tokens) {
  const rate = lookupModelRate(model);
  if (!rate) return { usd: null, estimated: true, unpriced: true };
  const usd =
    (tokens.input * rate.input +
      tokens.output * rate.output +
      tokens.cacheRead * rate.cacheRead +
      tokens.cacheWrite * (rate.cacheWrite ?? rate.input)) /
    1e6;
  return { usd: roundUsd(usd), estimated: true, unpriced: false };
}

// ---------------------------------------------------------------------------------------------
// Bounded, symlink-safe file access
// ---------------------------------------------------------------------------------------------

/**
 * Open a regular file read-only on a single descriptor without following a final symlink.
 * Returns `null` for symlinks, non-files, and unreadable paths. The caller must `closeSync(fd)`.
 * @param {string} filePath
 * @param {typeof fs} [fsOps]
 * @returns {{ fd: number, size: number } | null}
 */
export function openRegularFileNoFollow(filePath, fsOps = fs) {
  let fd = null;
  try {
    const noFollow = typeof fs.constants?.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    // Where O_NOFOLLOW is unavailable (Windows), classify before the open and re-check identity after.
    const pre = noFollow ? null : fsOps.lstatSync(filePath);
    if (pre && (pre.isSymbolicLink() || !pre.isFile())) return null;
    // O_NONBLOCK: a path swapped for a FIFO after discovery must fail the fstat check, not block the open.
    const nonBlock = typeof fs.constants?.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
    fd = fsOps.openSync(filePath, fs.constants.O_RDONLY | noFollow | nonBlock);
    const st = fsOps.fstatSync(fd);
    if (!st.isFile() || (pre && pre.ino && st.ino && (pre.ino !== st.ino || pre.dev !== st.dev))) {
      fsOps.closeSync(fd);
      return null;
    }
    return { fd, size: st.size };
  } catch {
    if (fd !== null) {
      try { fsOps.closeSync(fd); } catch { /* best-effort fd close */ }
    }
    return null;
  }
}

/**
 * Collect regular files under `dir` (never following symlinked files or directories).
 * @returns {{ path: string, name: string, mtimeMs: number, sizeBytes: number }[]}
 */
function walkFiles(dir, maxDepth, accept, stats, budget, out = [], newestDirsFirst = false) {
  if (maxDepth < 0 || budget.entries <= 0) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  if (newestDirsFirst) {
    // Spend the entry budget on the most recently touched directories first. Ordering only:
    // nothing is pruned, so an unreliable directory mtime can never hide usage.
    const mtimeOf = new Map();
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        mtimeOf.set(entry.name, fs.lstatSync(path.join(dir, entry.name)).mtimeMs);
      } catch { /* dir vanished or unreadable; sort with mtime 0 */ }
    }
    entries.sort((a, b) => (mtimeOf.get(b.name) || 0) - (mtimeOf.get(a.name) || 0));
  }
  for (const entry of entries) {
    if (--budget.entries < 0) {
      stats.truncated = true;
      break;
    }
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      stats.symlinksSkipped++;
    } else if (entry.isDirectory()) {
      walkFiles(full, maxDepth - 1, accept, stats, budget, out, newestDirsFirst);
    } else if (entry.isFile() && accept(entry.name, dir)) {
      try {
        const st = fs.lstatSync(full);
        if (st.isFile()) out.push({ path: full, name: entry.name, mtimeMs: st.mtimeMs, sizeBytes: st.size });
      } catch { /* file vanished or unreadable during walk; skip */ }
    }
  }
  return out;
}

/**
 * Stream newline-delimited records from an open fd with bounded memory. Over-long lines are
 * dropped (never buffered); at most `maxBytes` of the file is read.
 * @returns {boolean} true when the byte cap stopped the read before EOF
 */
function forEachLine(fd, size, maxBytes, stats, onLine) {
  const limit = Math.min(size, maxBytes);
  const chunk = Buffer.allocUnsafe(USAGE_LIMITS.readChunkBytes);
  let carry = [];
  let carryLen = 0;
  let skipping = false;
  let pos = 0;
  while (pos < limit) {
    const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, limit - pos), pos);
    if (n <= 0) break;
    pos += n;
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(10, start);
      if (nl === -1 || nl >= n) break;
      if (skipping) {
        skipping = false;
      } else if (carryLen + (nl - start) > USAGE_LIMITS.maxLineBytes) {
        stats.oversizedLines++;
      } else {
        const piece = chunk.subarray(start, nl);
        onLine(carryLen ? Buffer.concat([...carry, piece]) : piece);
      }
      carry = [];
      carryLen = 0;
      start = nl + 1;
    }
    if (start < n && !skipping) {
      carryLen += n - start;
      if (carryLen > USAGE_LIMITS.maxLineBytes) {
        skipping = true;
        carry = [];
        carryLen = 0;
        stats.oversizedLines++;
      } else {
        carry.push(Buffer.from(chunk.subarray(start, n)));
      }
    }
  }
  const truncated = size > limit;
  if (!truncated && !skipping && carryLen) onLine(Buffer.concat(carry));
  return truncated;
}

/** Read a whole small file through an open fd, or `null` when it exceeds `maxBytes`. */
function readAllBounded(fd, size, maxBytes) {
  if (size > maxBytes) return null;
  const buf = Buffer.allocUnsafe(size);
  let pos = 0;
  while (pos < size) {
    const n = fs.readSync(fd, buf, pos, size - pos, pos);
    if (n <= 0) break;
    pos += n;
  }
  return buf.subarray(0, pos);
}

// ---------------------------------------------------------------------------------------------
// Per-harness parsers. Each emits { ts, model, input, output, cacheRead, cacheWrite } events and
// touches only numeric token counters, model ids, and timestamps.
// ---------------------------------------------------------------------------------------------

function parseTs(v) {
  const ts = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ts) && ts > 0 ? ts : null;
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Parse a JSONL record only when its raw bytes contain one of the metadata markers. */
function parseMarkedLine(line, markers, stats) {
  if (!markers.some((m) => line.includes(m))) return null;
  try {
    const obj = JSON.parse(line.toString('utf8'));
    return isObj(obj) ? obj : null;
  } catch {
    stats.malformedLines++;
    return null;
  }
}

/**
 * Claude Code JSONL: `{type:"assistant", timestamp, requestId, message:{id, model, usage}}`.
 * Streamed content blocks and resumed sessions repeat the same message id, so events are
 * de-duplicated across files (keeping the record with the largest output count).
 */
function scanClaudeFile(fd, size, stats, ctx) {
  return forEachLine(fd, size, USAGE_LIMITS.maxJsonlBytesPerFile, stats, (line) => {
    const obj = parseMarkedLine(line, ['"usage"'], stats);
    if (!obj || obj.type !== 'assistant' || !isObj(obj.message) || !isObj(obj.message.usage)) return;
    const ts = parseTs(obj.timestamp);
    if (ts === null || obj.message.model === '<synthetic>') return;
    const u = obj.message.usage;
    const ev = {
      ts,
      model: sanitizeModelId(obj.message.model),
      input: num(u.input_tokens),
      output: num(u.output_tokens),
      cacheRead: num(u.cache_read_input_tokens),
      cacheWrite: num(u.cache_creation_input_tokens),
    };
    const id = typeof obj.message.id === 'string' ? obj.message.id : null;
    if (!id) {
      ctx.emit(ev);
      return;
    }
    const key = `${id}:${typeof obj.requestId === 'string' ? obj.requestId : ''}`.slice(0, 200);
    if (!ctx.inWindow(ts)) return;
    const prev = ctx.dedupe.get(key);
    if (!prev || ev.output > prev.output) ctx.dedupe.set(key, ev);
  });
}

const CODEX_FIELDS = ['input_tokens', 'cached_input_tokens', 'output_tokens'];

/**
 * Codex CLI rollout JSONL: `turn_context` records carry the model; `event_msg` / `token_count`
 * records carry cumulative `total_token_usage` (and per-turn `last_token_usage`). Deltas of the
 * cumulative total are used so repeated token_count events are never double counted.
 * OpenAI `input_tokens` includes cached tokens and `output_tokens` includes reasoning tokens.
 */
function scanCodexFile(fd, size, stats, ctx) {
  let model = 'unknown';
  let prev = null;
  return forEachLine(fd, size, USAGE_LIMITS.maxJsonlBytesPerFile, stats, (line) => {
    const obj = parseMarkedLine(line, ['"token_count"', '"turn_context"'], stats);
    if (!obj || !isObj(obj.payload)) return;
    const p = obj.payload;
    if (obj.type === 'turn_context') {
      if (typeof p.model === 'string') model = sanitizeModelId(p.model);
      return;
    }
    if (obj.type !== 'event_msg' || p.type !== 'token_count' || !isObj(p.info)) return;
    const ts = parseTs(obj.timestamp);
    const total = isObj(p.info.total_token_usage) ? p.info.total_token_usage : null;
    const last = isObj(p.info.last_token_usage) ? p.info.last_token_usage : null;
    let delta = null;
    if (total) {
      const cur = Object.fromEntries(CODEX_FIELDS.map((f) => [f, num(total[f])]));
      if (prev) {
        const d = Object.fromEntries(CODEX_FIELDS.map((f) => [f, cur[f] - prev[f]]));
        // A shrinking cumulative total means the counter was reset: fall back to the per-turn usage.
        delta = CODEX_FIELDS.some((f) => d[f] < 0) ? last || cur : d;
      } else {
        delta = cur;
      }
      prev = cur;
    } else if (last) {
      delta = last;
    }
    if (!delta || ts === null) return;
    const cached = Math.min(num(delta.cached_input_tokens), num(delta.input_tokens));
    const ev = {
      ts,
      model,
      input: num(delta.input_tokens) - cached,
      output: num(delta.output_tokens),
      cacheRead: cached,
      cacheWrite: 0,
    };
    if (ev.input || ev.output || ev.cacheRead) ctx.emit(ev);
  });
}

/**
 * Gemini CLI chat JSON: `{messages:[{type:"gemini", timestamp, model, tokens:{input, output,
 * cached, thoughts, tool}}]}`. `input` includes cached tokens; thoughts are billed as output.
 */
function scanGeminiFile(fd, size, stats, ctx) {
  const buf = readAllBounded(fd, size, USAGE_LIMITS.maxJsonBytesPerFile);
  if (!buf) return true;
  let doc;
  try {
    doc = JSON.parse(buf.toString('utf8'));
  } catch {
    stats.malformedFiles++;
    return false;
  }
  const messages = isObj(doc) && Array.isArray(doc.messages) ? doc.messages : null;
  if (!messages) {
    stats.unrecognizedFiles++;
    return false;
  }
  for (const m of messages) {
    if (!isObj(m) || !isObj(m.tokens)) continue;
    const ts = parseTs(m.timestamp);
    if (ts === null) continue;
    const cached = Math.min(num(m.tokens.cached), num(m.tokens.input));
    ctx.emit({
      ts,
      model: sanitizeModelId(m.model),
      input: num(m.tokens.input) - cached + num(m.tokens.tool),
      output: num(m.tokens.output) + num(m.tokens.thoughts),
      cacheRead: cached,
      cacheWrite: 0,
    });
  }
  return false;
}

/**
 * OpenCode message JSON (metadata only; bodies live in separate part files that are never opened):
 * `{role:"assistant", modelID, time:{created}, tokens:{input, output, reasoning, cache:{read, write}}}`.
 */
function scanOpenCodeFile(fd, size, stats, ctx) {
  const buf = readAllBounded(fd, size, USAGE_LIMITS.maxSmallJsonBytes);
  if (!buf) return true;
  let m;
  try {
    m = JSON.parse(buf.toString('utf8'));
  } catch {
    stats.malformedFiles++;
    return false;
  }
  if (!isObj(m) || !isObj(m.tokens)) {
    if (!isObj(m) || m.role === 'assistant') stats.unrecognizedFiles++;
    return false;
  }
  const ts = parseTs(isObj(m.time) ? m.time.created : null);
  if (ts === null) return false;
  const cache = isObj(m.tokens.cache) ? m.tokens.cache : {};
  ctx.emit({
    ts,
    model: sanitizeModelId(m.modelID),
    input: num(m.tokens.input),
    output: num(m.tokens.output) + num(m.tokens.reasoning),
    cacheRead: num(cache.read),
    cacheWrite: num(cache.write),
  });
  return false;
}

const FILE_SCANNERS = {
  'claude-jsonl': scanClaudeFile,
  'codex-jsonl': scanCodexFile,
  'gemini-json': scanGeminiFile,
  'opencode-json': scanOpenCodeFile,
};

/**
 * Resolve each harness's local session store root and file-discovery rule.
 * @param {string} home
 * @param {Record<string, string | undefined>} env
 * @param {string} platform
 */
function resolveSessionStores(home, env, platform) {
  const isWin = platform === 'win32';
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const xdgData = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME
    : path.join(home, '.local', 'share');
  const claudeRoot = path.join(home, '.claude', 'projects');
  const openCodeRoots = [path.join(xdgData, 'opencode', 'storage', 'message')];
  if (isWin) openCodeRoots.push(path.join(localAppData, 'opencode', 'storage', 'message'));
  return {
    claude: {
      roots: [claudeRoot],
      // <project>/<session>.jsonl plus <project>/<session>/subagents/agent-*.jsonl transcripts.
      depth: 3,
      accept: (n, dir) => n.endsWith('.jsonl') && (path.dirname(dir) === claudeRoot || path.basename(dir) === 'subagents'),
    },
    codex: {
      roots: [path.join(home, '.codex', 'sessions')],
      depth: 4,
      accept: (n) => n.endsWith('.jsonl'),
    },
    gemini: {
      roots: [path.join(home, '.gemini', 'tmp')],
      depth: 2,
      accept: (n, dir) => path.basename(dir) === 'chats' && n.startsWith('session-') && n.endsWith('.json'),
    },
    opencode: {
      roots: openCodeRoots,
      depth: 1,
      accept: (n) => n.endsWith('.json'),
      newestDirsFirst: true,
    },
    agy: { roots: [path.join(home, '.gemini', 'antigravity-cli', 'brain')] },
    hermes: { roots: [path.join(isWin ? path.join(localAppData, 'hermes') : path.join(home, '.hermes'), 'sessions')] },
  };
}

// ---------------------------------------------------------------------------------------------
// Time buckets (local calendar days; weeks start Monday)
// ---------------------------------------------------------------------------------------------

function pad2(n) {
  return String(n).padStart(2, '0');
}

function dayKeyOf(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function weekStartOf(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
}

function newBucket() {
  return { tokens: emptyTokens(), harnesses: new Map() };
}

function addToBucket(bucket, harnessId, ev) {
  addTokens(bucket.tokens, ev);
  let h = bucket.harnesses.get(harnessId);
  if (!h) bucket.harnesses.set(harnessId, (h = { tokens: emptyTokens(), models: new Map() }));
  addTokens(h.tokens, ev);
  let m = h.models.get(ev.model);
  if (!m) h.models.set(ev.model, (m = emptyTokens()));
  addTokens(m, ev);
}

function finalizeBucket(bucket) {
  const nameOf = new Map(USAGE_HARNESSES.map((h) => [h.id, h.name]));
  let bucketUsd = 0;
  let bucketUnpriced = 0;
  const harnesses = [...bucket.harnesses.entries()]
    .map(([harnessId, h]) => {
      let usd = 0;
      let unpricedTokens = 0;
      const models = [...h.models.entries()]
        .map(([model, tokens]) => {
          const cost = estimateCostUsd(model, tokens);
          if (cost.unpriced) unpricedTokens += tokens.total;
          else usd += cost.usd;
          return { model, tokens, cost };
        })
        .sort((a, b) => b.tokens.total - a.tokens.total || a.model.localeCompare(b.model));
      bucketUsd += usd;
      bucketUnpriced += unpricedTokens;
      return {
        harnessId,
        harnessName: nameOf.get(harnessId) || harnessId,
        tokens: h.tokens,
        cost: { usd: roundUsd(usd), estimated: true, unpricedTokens },
        models,
      };
    })
    .sort((a, b) => b.tokens.total - a.tokens.total || a.harnessId.localeCompare(b.harnessId));
  return {
    tokens: bucket.tokens,
    cost: { usd: roundUsd(bucketUsd), estimated: true, unpricedTokens: bucketUnpriced },
    harnesses,
  };
}

/**
 * Validate a `--days` value.
 * @param {unknown} raw
 * @returns {number | null} integer in [1, MAX_USAGE_DAYS], or null when invalid
 */
export function parseUsageDays(raw) {
  const s = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!/^\d{1,3}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= MAX_USAGE_DAYS ? n : null;
}

/**
 * Aggregate local token usage and estimated USD cost per harness & model by day and by week.
 * Strictly read-only and offline.
 *
 * @param {{
 *   days?: number,
 *   harnessId?: string | null,
 *   now?: number | Date,
 *   home?: string,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 * }} [opts]
 */
export function collectSessionUsage(opts = {}) {
  const days = parseUsageDays(opts.days ?? DEFAULT_USAGE_DAYS) ?? DEFAULT_USAGE_DAYS;
  const now = new Date(opts.now ?? Date.now());
  const home = opts.home || os.homedir();
  const env = opts.env || process.env;
  const filter = opts.harnessId ? String(opts.harnessId).toLowerCase() : null;
  const stores = resolveSessionStores(home, env, opts.platform || process.platform);

  const y = now.getFullYear();
  const mo = now.getMonth();
  const d = now.getDate();
  const daily = new Map();
  for (let i = days - 1; i >= 0; i--) daily.set(dayKeyOf(new Date(y, mo, d - i)), newBucket());
  const thisWeek = weekStartOf(now);
  const weekly = new Map();
  for (let i = USAGE_WEEKS - 1; i >= 0; i--) {
    weekly.set(dayKeyOf(new Date(thisWeek.getFullYear(), thisWeek.getMonth(), thisWeek.getDate() - 7 * i)), newBucket());
  }
  const dailyStart = new Date(y, mo, d - (days - 1)).getTime();
  const weeklyStart = new Date(thisWeek.getFullYear(), thisWeek.getMonth(), thisWeek.getDate() - 7 * (USAGE_WEEKS - 1)).getTime();
  const since = Math.min(dailyStart, weeklyStart);
  const until = new Date(y, mo, d + 1).getTime();
  const totals = newBucket();

  const sources = [];

  for (const harness of USAGE_HARNESSES) {
    if (filter && harness.id !== filter) continue;
    const store = stores[harness.id];
    const stats = {
      filesScanned: 0,
      filesSkipped: 0,
      malformedFiles: 0,
      unrecognizedFiles: 0,
      malformedLines: 0,
      oversizedLines: 0,
      symlinksSkipped: 0,
      truncated: false,
      events: 0,
    };
    const source = { harnessId: harness.id, harnessName: harness.name, status: 'ok', ...stats };
    sources.push(source);

    // Resolve candidate roots to real directories and drop aliases of the same store (no double counting).
    const seenRoots = new Set();
    const roots = store.roots.filter((root) => {
      try {
        if (!fs.statSync(root).isDirectory()) return false;
        const resolved = fs.realpathSync(root);
        const real = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        if (seenRoots.has(real)) return false;
        seenRoots.add(real);
        return true;
      } catch {
        return false;
      }
    });
    if (roots.length === 0) {
      source.status = 'missing';
      continue;
    }
    if (!harness.format) {
      source.status = 'unsupported';
      continue;
    }

    // Each harness gets its own byte budget so one heavy store cannot starve the others.
    let bytesBudget = USAGE_LIMITS.maxBytesPerHarness;
    const emit = (ev) => {
      if (ev.ts < since || ev.ts >= until) return;
      if (ev.input + ev.output + ev.cacheRead + ev.cacheWrite === 0) return;
      const when = new Date(ev.ts);
      const dayBucket = daily.get(dayKeyOf(when));
      if (dayBucket) {
        addToBucket(dayBucket, harness.id, ev);
        addToBucket(totals, harness.id, ev);
      }
      const weekBucket = weekly.get(dayKeyOf(weekStartOf(when)));
      if (weekBucket) addToBucket(weekBucket, harness.id, ev);
      stats.events++;
    };
    const ctx = { emit, dedupe: new Map(), inWindow: (ts) => ts >= since && ts < until };
    const scanFile = FILE_SCANNERS[harness.format];

    const walkBudget = { entries: USAGE_LIMITS.maxDirEntries };
    const files = roots
      .flatMap((root) => walkFiles(root, store.depth, store.accept, stats, walkBudget, [], Boolean(store.newestDirsFirst)))
      // A log last modified before the window cannot contain events inside it.
      .filter((f) => f.mtimeMs >= since)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (files.length > USAGE_LIMITS.maxFilesPerHarness) {
      stats.truncated = true;
      stats.filesSkipped += files.length - USAGE_LIMITS.maxFilesPerHarness;
      files.length = USAGE_LIMITS.maxFilesPerHarness;
    }

    for (const file of files) {
      if (bytesBudget <= 0) {
        stats.truncated = true;
        stats.filesSkipped++;
        continue;
      }
      const opened = openRegularFileNoFollow(file.path);
      if (!opened) {
        stats.filesSkipped++;
        continue;
      }
      try {
        if (scanFile(opened.fd, opened.size, stats, ctx)) stats.truncated = true;
        stats.filesScanned++;
        bytesBudget -= Math.min(opened.size, USAGE_LIMITS.maxJsonlBytesPerFile);
      } catch {
        stats.filesSkipped++;
      } finally {
        try { fs.closeSync(opened.fd); } catch { /* best-effort fd close */ }
      }
    }
    for (const ev of ctx.dedupe.values()) emit(ev);
    Object.assign(source, stats);
  }

  const usedModels = new Set();
  for (const h of totals.harnesses.values()) for (const m of h.models.keys()) usedModels.add(m);
  for (const b of weekly.values()) for (const h of b.harnesses.values()) for (const m of h.models.keys()) usedModels.add(m);
  const usedRates = new Map();
  const unpricedModels = [];
  for (const m of [...usedModels].sort()) {
    const rate = lookupModelRate(m);
    if (rate) usedRates.set(rate.model, rate);
    else unpricedModels.push(m);
  }

  const weekEndOf = (key) => {
    const [yy, mm, dd] = key.split('-').map(Number);
    return dayKeyOf(new Date(yy, mm - 1, dd + 6));
  };

  return {
    schemaVersion: USAGE_SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    estimated: true,
    currency: USAGE_RATE_TABLE.currency,
    window: {
      days,
      weeks: USAGE_WEEKS,
      since: new Date(since).toISOString(),
      until: new Date(until).toISOString(),
      timeZone: 'local',
      weekStartsOn: 'monday',
    },
    totals: finalizeBucket(totals),
    daily: [...daily.entries()].map(([date, b]) => ({ date, ...finalizeBucket(b) })),
    weekly: [...weekly.entries()].map(([weekStart, b]) => ({ weekStart, weekEnd: weekEndOf(weekStart), ...finalizeBucket(b) })),
    rates: {
      estimated: true,
      source: 'static-table',
      asOf: USAGE_RATE_TABLE.asOf,
      unit: `${USAGE_RATE_TABLE.currency} ${USAGE_RATE_TABLE.unit}`,
      models: [...usedRates.values()],
      unpricedModels,
    },
    sources,
    notes: [
      'Costs are estimates from a static public list-price table, not billing data; subscription plans and discounts are not modeled.',
      'Usage is read only from local session logs on this machine; no network requests or credential reads are made.',
    ],
  };
}
