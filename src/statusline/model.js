// Canonical statusline definition, curated presets, and per-harness segment mappings (#667).
//
// One canonical definition (an ordered segment list, plus an optional Claude Code command
// override) renders into each harness's native statusline format:
//   - Claude Code   `statusLine` command in settings.json (`hm statusline render --segments ...`)
//   - Codex         `[tui] status_line` item list in config.toml
//   - Gemini CLI    `ui.footer.items` in settings.json
//   - Hermes        `display.status_bar.fields` in config.yaml
//   - OpenCode      `mini.footer` show/hide in cli.json (its footer is not segment-configurable)

import fs from 'node:fs';
import path from 'node:path';
import { getConfigDir } from '../platform.js';
import { writeFileAtomic } from '../fs-safe.js';

export const CANONICAL_STATUSLINE_FILENAME = 'statusline.json';
export const STATUSLINE_SCHEMA_VERSION = 1;
const MAX_CANONICAL_BYTES = 64 * 1024;
const MAX_COMMAND_LENGTH = 2048;

/** Canonical segment ids, in their default display order. */
export const STATUSLINE_SEGMENTS = Object.freeze(['model', 'context', 'git-branch', 'cwd', 'tokens', 'cost']);

export const STATUSLINE_SEGMENT_LABELS = Object.freeze({
  model: 'Model name',
  context: 'Context window used (%)',
  'git-branch': 'Git branch',
  cwd: 'Working directory',
  tokens: 'Session tokens',
  cost: 'Session cost (USD)',
});

export const STATUSLINE_PRESETS = Object.freeze({
  minimal: Object.freeze(['model', 'cwd']),
  standard: Object.freeze(['model', 'context', 'git-branch', 'cwd']),
  full: Object.freeze(['model', 'context', 'git-branch', 'cwd', 'tokens', 'cost']),
});

export const DEFAULT_STATUSLINE_PRESET = 'standard';

/**
 * Native item ids per harness for each canonical segment; `null` means the harness has no
 * native equivalent and the segment is dropped (reported as `unsupportedSegments`).
 * @type {Readonly<Record<string, Readonly<Record<string, string | null>>>>}
 */
export const HARNESS_SEGMENT_MAP = Object.freeze({
  codex: Object.freeze({
    model: 'model',
    context: 'context-used',
    'git-branch': 'git-branch',
    cwd: 'current-dir',
    tokens: 'used-tokens',
    cost: null,
  }),
  gemini: Object.freeze({
    model: 'model-name',
    context: 'context-used',
    'git-branch': 'git-branch',
    cwd: 'workspace',
    tokens: 'token-count',
    cost: null,
  }),
  hermes: Object.freeze({
    model: 'model',
    context: 'context_pct',
    'git-branch': 'git_branch',
    cwd: null,
    tokens: 'total_tokens',
    cost: null,
  }),
});

/** Segments the OpenCode mini footer shows when `mini.footer` is `"show"`. */
export const OPENCODE_FOOTER_SEGMENTS = Object.freeze(['model', 'context', 'cost']);

/** Codex accepts these legacy aliases for its item ids. */
const CODEX_ITEM_ALIASES = Object.freeze({
  'model-name': 'model',
  'context-usage': 'context-used',
  'session-id': 'thread-id',
  project: 'project-name',
  'project-root': 'project-name',
  status: 'run-state',
  approval: 'approval-mode',
  'model-provider': 'provider',
});

/**
 * Normalize and validate a segment list. Returns the de-duplicated, known segments in input order.
 *
 * @param {unknown} raw Array of ids or a comma-separated string.
 * @returns {{ ok: boolean, segments: string[], unknown: string[] }}
 */
export function normalizeSegments(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  /** @type {string[]} */
  const segments = [];
  /** @type {string[]} */
  const unknown = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const id = item.trim().toLowerCase();
    if (!id) continue;
    if (!STATUSLINE_SEGMENTS.includes(id)) {
      if (!unknown.includes(id)) unknown.push(id.slice(0, 64));
      continue;
    }
    if (!segments.includes(id)) segments.push(id);
  }
  return { ok: unknown.length === 0 && segments.length > 0, segments, unknown };
}

/**
 * Validate an optional Claude Code command override: single line, bounded, no NUL.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeCommand(raw) {
  if (typeof raw !== 'string') return null;
  const cmd = raw.trim();
  if (!cmd || cmd.length > MAX_COMMAND_LENGTH || /[\0\r\n]/.test(cmd)) return null;
  return cmd;
}

/**
 * Build a canonical definition from a preset name.
 *
 * @param {string} name
 * @returns {{ ok: boolean, canonical?: any, error?: string }}
 */
export function canonicalFromPreset(name) {
  const key = String(name || '').trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(STATUSLINE_PRESETS, key)) {
    return {
      ok: false,
      error: `Unknown statusline preset "${key.slice(0, 64)}". Expected one of: ${Object.keys(STATUSLINE_PRESETS).join(', ')}.`,
    };
  }
  return {
    ok: true,
    canonical: { schemaVersion: STATUSLINE_SCHEMA_VERSION, preset: key, segments: [...STATUSLINE_PRESETS[key]], command: null },
  };
}

/**
 * Validate a parsed canonical JSON object.
 *
 * @param {any} obj
 * @returns {{ ok: boolean, canonical?: any, error?: string }}
 */
export function validateCanonicalStatusline(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'Canonical statusline must be a JSON object.' };
  }
  let segments = obj.segments;
  let preset = typeof obj.preset === 'string' ? obj.preset.trim().toLowerCase() : null;
  if (segments === undefined && preset) {
    const fromPreset = canonicalFromPreset(preset);
    if (!fromPreset.ok) return fromPreset;
    segments = fromPreset.canonical.segments;
  }
  const norm = normalizeSegments(segments);
  if (norm.unknown.length > 0) {
    return {
      ok: false,
      error: `Unknown statusline segment(s): ${norm.unknown.join(', ')}. Expected: ${STATUSLINE_SEGMENTS.join(', ')}.`,
    };
  }
  if (norm.segments.length === 0) {
    return { ok: false, error: 'Canonical statusline needs at least one segment.' };
  }
  if (obj.command !== undefined && obj.command !== null && normalizeCommand(obj.command) === null) {
    return { ok: false, error: 'Canonical statusline `command` must be a non-empty single-line string (max 2048 chars).' };
  }
  if (preset && !Object.prototype.hasOwnProperty.call(STATUSLINE_PRESETS, preset)) preset = null;
  return {
    ok: true,
    canonical: {
      schemaVersion: STATUSLINE_SCHEMA_VERSION,
      preset,
      segments: norm.segments,
      command: normalizeCommand(obj.command),
    },
  };
}

/**
 * The hm config directory: `opts.configDir`, then `HM_CONFIG_DIR`, then the platform default.
 *
 * @param {{ configDir?: string }} [opts]
 */
export function resolveStatuslineConfigDir(opts = {}) {
  if (typeof opts.configDir === 'string' && opts.configDir.trim()) return path.resolve(opts.configDir.trim());
  const envDir = process.env.HM_CONFIG_DIR;
  if (typeof envDir === 'string' && envDir.trim()) return path.resolve(envDir.trim());
  return path.resolve(getConfigDir());
}

/**
 * @param {{ configDir?: string }} [opts]
 */
export function resolveCanonicalStatuslinePath(opts = {}) {
  return path.join(resolveStatuslineConfigDir(opts), CANONICAL_STATUSLINE_FILENAME);
}

/**
 * Read a canonical definition file (bounded, no symlink leaf).
 *
 * @param {string} filePath
 * @returns {{ ok: boolean, exists: boolean, canonical?: any, error?: string }}
 */
export function readCanonicalStatuslineFile(filePath) {
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
  let fd = null;
  let raw = '';
  try {
    try {
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow | nonBlock);
    } catch (err) {
      // An open can fail for an existing entry, including a dangling link on Windows.
      // Inspect the leaf only to report the failure; never reopen it to read its contents.
      let entry;
      try {
        entry = fs.lstatSync(filePath, { throwIfNoEntry: false });
      } catch {}
      if (!entry && err?.code === 'ENOENT') return { ok: true, exists: false, canonical: null };
      if ((entry && !entry.isFile()) || ['ELOOP', 'EMLINK', 'EISDIR'].includes(err?.code)) {
        return { ok: false, exists: true, error: `${path.basename(filePath)} must be a regular file (symlinks are refused).` };
      }
      return { ok: false, exists: Boolean(entry), error: `Cannot read ${path.basename(filePath)}: ${err?.code || 'error'}` };
    }
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, exists: true, error: `${path.basename(filePath)} must be a regular file (symlinks are refused).` };
    }
    if (!noFollow) {
      const lst = fs.lstatSync(filePath);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.dev !== st.dev || lst.ino !== st.ino) {
        return { ok: false, exists: true, error: `${path.basename(filePath)} must be a regular file (symlinks are refused).` };
      }
    }
    if (st.size > MAX_CANONICAL_BYTES) {
      return { ok: false, exists: true, error: `${path.basename(filePath)} is larger than ${MAX_CANONICAL_BYTES} bytes.` };
    }
    const buf = Buffer.alloc(MAX_CANONICAL_BYTES + 1);
    let len = 0;
    for (let n; len < buf.length && (n = fs.readSync(fd, buf, len, buf.length - len, null)) > 0; ) len += n;
    if (len > MAX_CANONICAL_BYTES) {
      return { ok: false, exists: true, error: `${path.basename(filePath)} is larger than ${MAX_CANONICAL_BYTES} bytes.` };
    }
    raw = buf.toString('utf8', 0, len);
  } catch (err) {
    return { ok: false, exists: true, error: `Cannot read ${path.basename(filePath)}: ${err?.code || 'error'}` };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    return { ok: false, exists: true, error: `${path.basename(filePath)} is not valid JSON.` };
  }
  const valid = validateCanonicalStatusline(obj);
  if (!valid.ok) return { ok: false, exists: true, error: valid.error };
  return { ok: true, exists: true, canonical: valid.canonical };
}

/**
 * Resolve the canonical definition: explicit `--segments` > `--preset` > `--source` file >
 * saved canonical file > default preset.
 *
 * @param {{ segments?: string | string[] | null, preset?: string | null, sourcePath?: string | null, configDir?: string }} [opts]
 * @returns {{ ok: boolean, canonical?: any, origin?: string, path?: string | null, error?: string, code?: string }}
 */
export function resolveCanonicalStatusline(opts = {}) {
  if (opts.segments) {
    const norm = normalizeSegments(opts.segments);
    if (!norm.ok) {
      return {
        ok: false,
        code: 'INVALID_OPTION',
        error: norm.unknown.length
          ? `Unknown statusline segment(s): ${norm.unknown.join(', ')}. Expected: ${STATUSLINE_SEGMENTS.join(', ')}.`
          : 'Pass at least one statusline segment.',
      };
    }
    const base = opts.preset ? canonicalFromPreset(opts.preset) : null;
    if (base && !base.ok) return { ok: false, code: 'INVALID_OPTION', error: base.error };
    return {
      ok: true,
      origin: 'segments',
      path: null,
      canonical: { schemaVersion: STATUSLINE_SCHEMA_VERSION, preset: null, segments: norm.segments, command: null },
    };
  }
  if (opts.preset) {
    const res = canonicalFromPreset(opts.preset);
    if (!res.ok) return { ok: false, code: 'INVALID_OPTION', error: res.error };
    return { ok: true, origin: 'preset', path: null, canonical: res.canonical };
  }
  if (opts.sourcePath) {
    const abs = path.resolve(opts.sourcePath);
    const res = readCanonicalStatuslineFile(abs);
    if (!res.ok) return { ok: false, code: 'SOURCE_INVALID', error: res.error };
    if (!res.exists) return { ok: false, code: 'SOURCE_NOT_FOUND', error: `Statusline source not found: ${path.basename(abs)}` };
    return { ok: true, origin: 'source', path: abs, canonical: res.canonical };
  }
  const savedPath = resolveCanonicalStatuslinePath(opts);
  const saved = readCanonicalStatuslineFile(savedPath);
  if (!saved.ok) return { ok: false, code: 'SOURCE_INVALID', error: saved.error };
  if (saved.exists) return { ok: true, origin: 'saved', path: savedPath, canonical: saved.canonical };
  const def = canonicalFromPreset(DEFAULT_STATUSLINE_PRESET);
  return { ok: true, origin: 'default', path: null, canonical: /** @type {any} */ (def).canonical };
}

/**
 * Save the canonical definition atomically with 0600 permissions.
 *
 * @param {any} canonical
 * @param {{ configDir?: string }} [opts]
 * @returns {string} The written path.
 * @feature config-writes
 * @boundary Atomically writes the canonical statusline.json in the hm config directory with mode 0600.
 */
export function saveCanonicalStatusline(canonical, opts = {}) {
  const filePath = resolveCanonicalStatuslinePath(opts);
  const body = {
    schemaVersion: STATUSLINE_SCHEMA_VERSION,
    ...(canonical.preset ? { preset: canonical.preset } : {}),
    segments: [...canonical.segments],
    ...(canonical.command ? { command: canonical.command } : {}),
  };
  writeFileAtomic(filePath, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600, mkdir: true, fsync: true, tmpPrefix: '.hm-statusline' });
  return filePath;
}

/**
 * Map canonical segments to a harness's native item ids.
 *
 * @param {string} harness
 * @param {string[]} segments
 * @returns {{ items: string[], unsupported: string[] }}
 */
export function mapSegmentsToHarness(harness, segments) {
  const map = HARNESS_SEGMENT_MAP[harness];
  /** @type {string[]} */
  const items = [];
  /** @type {string[]} */
  const unsupported = [];
  for (const seg of segments) {
    const native = map ? map[seg] : null;
    if (native) {
      if (!items.includes(native)) items.push(native);
    } else {
      unsupported.push(seg);
    }
  }
  return { items, unsupported };
}

/**
 * Map native harness items back to canonical segments (unknown items are ignored).
 *
 * @param {string} harness
 * @param {string[]} items
 * @returns {string[]}
 */
export function mapHarnessItemsToSegments(harness, items) {
  const map = HARNESS_SEGMENT_MAP[harness];
  if (!map || !Array.isArray(items)) return [];
  /** @type {string[]} */
  const out = [];
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    const id = harness === 'codex' ? CODEX_ITEM_ALIASES[raw] || raw : raw;
    const seg = Object.keys(map).find((k) => map[k] === id);
    if (seg && !out.includes(seg)) out.push(seg);
  }
  return out;
}

/**
 * The Claude Code `statusLine` command for a canonical definition.
 *
 * @param {{ segments: string[], command?: string | null }} canonical
 */
export function buildClaudeStatuslineCommand(canonical) {
  if (canonical.command) return canonical.command;
  return `hm statusline render --segments ${canonical.segments.join(',')}`;
}
