// Snapshot reference resolver (`latest`, unique ID prefixes, `-N`, `before:<local-time>`,
// `last-pre-restore`) and pre-op undo snapshot selection (#645).

import os from 'node:os';
import path from 'node:path';
import { IS_WIN } from './platform.js';
import { isCaseInsensitiveDir, resolveClosestPhysicalPath } from './physical-dir.js';
import { parseBeforeLocalTime } from './backup-time.js';

const SNAPSHOT_ID_RE = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6,12}$/;
const SNAPSHOT_PREFIX_RE = /^[0-9][0-9tTzZa-fA-F-]{0,28}$/;
const NEGATIVE_OFFSET_RE = /^-(\d+)$/;

/**
 * Unambiguous dot-prefixed / config-file harness roots for `hm undo --harness <id>`.
 * Bare directory names (like `harness-mgr`, `claude`, `opencode`) are only recognized inside
 * known OS config containers (`~/.config/<name>`, `Library/Application Support/<name>`,
 * `AppData/(Local|Roaming)/<name>`) or explicit env roots so project folders like
 * `~/src/harness-mgr/.claude/settings.json` never misattribute another harness's files.
 */
const UNDO_HARNESS_DOT_SEGMENTS = Object.freeze({
  claude: ['.claude', '.claude.json'],
  codex: ['.codex'],
  opencode: ['.opencode', 'opencode.json', 'opencode.jsonc'],
  gemini: ['.gemini'],
  hermes: ['.hermes'],
  pi: ['.pi'],
  cursor: ['.cursor'],
  grok: ['.grok'],
  copilot: ['.copilot'],
  aider: ['.aider'],
  goose: ['.goose'],
  amp: ['.amp'],
  cline: ['.cline'],
  crush: ['.crush'],
  kilocode: ['.kilocode'],
  droid: ['.droid'],
  herdr: ['.herdr'],
});

const UNDO_HARNESS_CONFIG_DIR_OWNERS = Object.freeze({
  'harness-mgr': 'hm',
  'harness-manager': 'hm',
  opencode: 'opencode',
  claude: 'claude',
  Claude: 'claude',
  codex: 'codex',
  gemini: 'gemini',
  antigravity: 'antigravity',
  'antigravity-cli': 'antigravity',
  hermes: 'hermes',
  cursor: 'cursor',
  Cursor: 'cursor',
  grok: 'grok',
  pi: 'pi',
  copilot: 'copilot',
  aider: 'aider',
  goose: 'goose',
  amp: 'amp',
  cline: 'cline',
  crush: 'crush',
  kilocode: 'kilocode',
  droid: 'droid',
  herdr: 'herdr',
});

const UNDO_HARNESS_CONFIG_DIR_OWNERS_CI = Object.freeze(
  Object.fromEntries(Object.entries(UNDO_HARNESS_CONFIG_DIR_OWNERS).map(([k, v]) => [k.toLowerCase(), v]))
);

const KNOWN_HARNESS_IDS = Object.freeze(new Set([
  'antigravity', 'claude', 'codex', 'opencode', 'gemini', 'hermes', 'pi', 'cursor',
  'grok', 'copilot', 'aider', 'goose', 'amp', 'cline', 'crush', 'kilocode', 'droid', 'herdr', 'hm',
]));

const UNDO_HARNESS_SHARED_FILENAMES = Object.freeze({
  claude: ['CLAUDE.md', 'CLAUDE.local.md'],
  codex: ['AGENTS.md', 'AGENTS.override.md'],
  opencode: ['AGENTS.md', 'AGENTS.override.md'],
  gemini: ['GEMINI.md'],
  cursor: ['.cursorrules'],
  copilot: ['copilot-instructions.md'],
  aider: ['.aider.conf.yml', '.aider.model.settings.yml'],
});

const HARNESS_ALIASES = Object.freeze({
  'claude-code': 'claude',
  'codex-cli': 'codex',
  'gemini-cli': 'gemini',
  'opencode-ai': 'opencode',
  'antigravity-cli': 'antigravity',
  agy: 'antigravity',
  'harness-mgr': 'hm',
  'harness-manager': 'hm',
});

/**
 * Normalize a harness ID for `--harness` filtering.
 * Accepts canonical harness IDs and explicit aliases only; returns `''` for unknown IDs so
 * invalid selectors never widen rollback to an unrelated harness.
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeUndoHarnessId(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  if (!lower) return '';
  if (Object.hasOwn(HARNESS_ALIASES, lower)) return HARNESS_ALIASES[lower];
  if (KNOWN_HARNESS_IDS.has(lower)) return lower;
  return '';
}

const NON_PRE_OP_AUTO_TRIGGERS = Object.freeze(new Set(['auto:periodic', 'auto:mcp-backup']));

/**
 * True when `trigger` is a pre-mutation (`auto:<action>`) snapshot, excluding periodic auto-backups
 * and on-demand MCP checkpoints (`auto:mcp-backup`).
 *
 * @param {unknown} trigger
 * @returns {boolean}
 */
export function isPreOpTrigger(trigger) {
  return typeof trigger === 'string' && trigger.startsWith('auto:') && !NON_PRE_OP_AUTO_TRIGGERS.has(trigger);
}

/**
 * Classify a raw reference string syntactically before touching disk.
 * Rejects path traversal, empty values, or malformed selectors with `EINVAL`.
 *
 * @param {unknown} rawRef
 * @param {{ nowMs?: number }} [opts]
 * @returns {
 *   | { ok: true, kind: 'exact', id: string }
 *   | { ok: true, kind: 'latest' }
 *   | { ok: true, kind: 'last-pre-restore' }
 *   | { ok: true, kind: 'offset', offset: number }
 *   | { ok: true, kind: 'before', cutoffMs: number, rawTime: string }
 *   | { ok: true, kind: 'prefix', prefix: string }
 *   | { ok: false, code: 'EINVAL', error: string }
 * }
 */
export function parseSnapshotRef(rawRef, opts = {}) {
  if (typeof rawRef !== 'string') {
    return { ok: false, code: 'EINVAL', error: `Invalid snapshot ID "${String(rawRef ?? '')}"` };
  }
  const ref = rawRef.trim();
  if (!ref || ref !== rawRef || ref.includes('\0')) {
    return { ok: false, code: 'EINVAL', error: `Invalid snapshot ID "${rawRef}"` };
  }
  if (SNAPSHOT_ID_RE.test(ref)) {
    return { ok: true, kind: 'exact', id: ref };
  }
  const lower = ref.toLowerCase();
  if (lower === 'latest') {
    return { ok: true, kind: 'latest' };
  }
  if (lower === 'last-pre-restore') {
    return { ok: true, kind: 'last-pre-restore' };
  }
  const negMatch = NEGATIVE_OFFSET_RE.exec(ref);
  if (negMatch) {
    const offset = Number(negMatch[1]);
    if (!Number.isSafeInteger(offset) || offset < 1) {
      return {
        ok: false,
        code: 'EINVAL',
        error: `Invalid snapshot offset "${ref}". Use "latest" for the newest snapshot, or "-1", "-2", ... for older snapshots.`,
      };
    }
    return { ok: true, kind: 'offset', offset };
  }
  if (lower.startsWith('before:')) {
    const rawTime = ref.slice('before:'.length).trim();
    const parsedTime = parseBeforeLocalTime(rawTime, opts.nowMs);
    if (!parsedTime.ok) return parsedTime;
    return { ok: true, kind: 'before', cutoffMs: parsedTime.cutoffMs, rawTime };
  }
  // Reject path separators or traversal immediately before prefix check.
  if (ref.includes('/') || ref.includes('\\') || ref.includes('..')) {
    return { ok: false, code: 'EINVAL', error: `Invalid snapshot ID "${ref}"` };
  }
  if (SNAPSHOT_PREFIX_RE.test(ref)) {
    return { ok: true, kind: 'prefix', prefix: ref };
  }
  return {
    ok: false,
    code: 'EINVAL',
    error: `Invalid snapshot ID or reference "${ref}". Expected a snapshot ID, unique prefix, "latest", "-N", "before:<local-time>", or "last-pre-restore".`,
  };
}

/**
 * Resolve a snapshot reference against a list of snapshot summaries (sorted newest-first).
 *
 * @param {unknown} rawRef
 * @param {Array<{ id: string, createdAt?: string, trigger?: string }>} snapshots
 * @param {{ nowMs?: number }} [opts]
 * @returns {{ ok: true, id: string, resolvedFrom: string } | { ok: false, code: 'EINVAL' | 'ENOENT' | 'EAMBIGUOUS', error: string, matches?: string[] }}
 */
export function resolveSnapshotRefFromList(rawRef, snapshots, opts = {}) {
  const parsed = parseSnapshotRef(rawRef, opts);
  if (!parsed.ok) return parsed;
  const list = Array.isArray(snapshots) ? snapshots : [];

  if (parsed.kind === 'exact') {
    return { ok: true, id: parsed.id, resolvedFrom: parsed.id };
  }
  if (parsed.kind === 'latest') {
    if (list.length === 0) {
      return { ok: false, code: 'ENOENT', error: 'No backup snapshots found (cannot resolve "latest").' };
    }
    return { ok: true, id: list[0].id, resolvedFrom: 'latest' };
  }
  if (parsed.kind === 'last-pre-restore') {
    const hit = list.find((s) => s?.trigger === 'pre-restore');
    if (!hit) {
      return { ok: false, code: 'ENOENT', error: 'No pre-restore backup snapshot found (cannot resolve "last-pre-restore").' };
    }
    return { ok: true, id: hit.id, resolvedFrom: 'last-pre-restore' };
  }
  if (parsed.kind === 'offset') {
    if (list.length === 0) {
      return { ok: false, code: 'ENOENT', error: `No backup snapshots found (cannot resolve "-${parsed.offset}").` };
    }
    if (parsed.offset >= list.length) {
      return {
        ok: false,
        code: 'ENOENT',
        error: `Snapshot reference "-${parsed.offset}" is out of range (only ${list.length} snapshot${list.length === 1 ? '' : 's'} available; oldest is ${list.length > 1 ? `"-${list.length - 1}"` : '"latest"'}).`,
      };
    }
    return { ok: true, id: list[parsed.offset].id, resolvedFrom: `-${parsed.offset}` };
  }
  if (parsed.kind === 'before') {
    const hit = list.find((s) => {
      const ts = Date.parse(s?.createdAt || '');
      return Number.isFinite(ts) && ts <= parsed.cutoffMs;
    });
    if (!hit) {
      return {
        ok: false,
        code: 'ENOENT',
        error: `No backup snapshot found at or before "${parsed.rawTime}".`,
      };
    }
    return { ok: true, id: hit.id, resolvedFrom: `before:${parsed.rawTime}` };
  }
  // Unique ID prefix match (case-insensitive on T/Z/hex, preserving exact snapshot ID).
  const needle = parsed.prefix.toLowerCase();
  const matches = list.filter((s) => typeof s?.id === 'string' && s.id.toLowerCase().startsWith(needle));
  if (matches.length === 1) {
    return { ok: true, id: matches[0].id, resolvedFrom: parsed.prefix };
  }
  if (matches.length > 1) {
    const preview = matches.slice(0, 6).map((m) => m.id).join(', ') + (matches.length > 6 ? ', ...' : '');
    return {
      ok: false,
      code: 'EAMBIGUOUS',
      error: `Ambiguous snapshot prefix "${parsed.prefix}" matches ${matches.length} snapshots: ${preview}. Specify a longer prefix.`,
      matches: matches.map((m) => m.id),
    };
  }
  return {
    ok: false,
    code: 'ENOENT',
    error: `Snapshot "${parsed.prefix}" not found.`,
  };
}

function expandConfiguredRoot(rawPath, homeDir) {
  const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!raw) return null;
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.resolve(homeDir, raw.slice(2));
  return path.resolve(raw);
}

function normalizeMatchPath(p, caseInsensitive = IS_WIN) {
  const slashed = IS_WIN ? p.replace(/\\/g, '/') : p;
  return (caseInsensitive ? slashed.toLowerCase() : slashed).replace(/\/+$/, '');
}

function segmentEquals(a, b, caseInsensitive = IS_WIN) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function lookupConfigDirOwner(name, caseInsensitive = IS_WIN) {
  if (typeof name !== 'string' || !name) return null;
  if (caseInsensitive) {
    const key = name.toLowerCase();
    return Object.hasOwn(UNDO_HARNESS_CONFIG_DIR_OWNERS_CI, key) ? UNDO_HARNESS_CONFIG_DIR_OWNERS_CI[key] : null;
  }
  return Object.hasOwn(UNDO_HARNESS_CONFIG_DIR_OWNERS, name) ? UNDO_HARNESS_CONFIG_DIR_OWNERS[name] : null;
}

function isEqualOrUnderDir(entryPath, rootDir, caseInsensitive = IS_WIN) {
  const e = normalizeMatchPath(entryPath, caseInsensitive);
  const r = normalizeMatchPath(rootDir, caseInsensitive);
  return Boolean(r) && (e === r || e.startsWith(`${r}/`));
}

function detectConfiguredHarnessOwner(entryPath, homeDir, env, caseInsensitive = IS_WIN) {
  const srcEnv = env && typeof env === 'object' ? env : process.env;
  const configured = [
    ['codex', srcEnv.CODEX_HOME],
    ['claude', srcEnv.CLAUDE_CONFIG_DIR],
    ['opencode', srcEnv.OPENCODE_CONFIG_DIR],
    ['opencode', srcEnv.OPENCODE_CONFIG],
    ['hm', srcEnv.HM_CONFIG_DIR],
  ];
  /** @type {{ harness: string, len: number, priority: number } | null} */
  let best = null;
  const consider = (harness, rootPath, priority) => {
    const normRoot = normalizeMatchPath(rootPath, caseInsensitive);
    if (!normRoot) return;
    if (!best || normRoot.length > best.len || (normRoot.length === best.len && priority > best.priority)) {
      best = { harness, len: normRoot.length, priority };
    }
  };
  for (const [harness, rawRoot] of configured) {
    const resolved = expandConfiguredRoot(rawRoot, homeDir);
    if (resolved && isEqualOrUnderDir(entryPath, resolved, caseInsensitive)) {
      consider(harness, resolved, 2);
    }
  }
  const configContainers = [srcEnv.XDG_CONFIG_HOME, srcEnv.APPDATA, srcEnv.LOCALAPPDATA]
    .map((raw) => expandConfiguredRoot(raw, homeDir))
    .filter(Boolean);
  for (const base of configContainers) {
    if (!isEqualOrUnderDir(entryPath, base, caseInsensitive)) continue;
    const normEntry = normalizeMatchPath(entryPath, false);
    const normBase = normalizeMatchPath(base, false);
    if (normEntry.length <= normBase.length) continue;
    const rel = normEntry.slice(normBase.length + 1);
    const first = rel.split('/').filter(Boolean)[0] || '';
    const owner = lookupConfigDirOwner(first, caseInsensitive);
    if (owner) {
      consider(owner, path.join(base, first), 1);
    }
  }
  return best ? best.harness : null;
}

function detectOwningHarness(parts, isUnderHome, caseInsensitive = IS_WIN) {
  // Check known OS config containers under homeDir first (`~/.config/<app>`, `~/Library/Application Support/<app>`,
  // `~/AppData/(Local|Roaming)/<app>`) before generic path scanning.
  if (isUnderHome) {
    if (parts.length === 3 && segmentEquals(parts[0], '.gemini', caseInsensitive) &&
        segmentEquals(parts[1], 'config', caseInsensitive) && segmentEquals(parts[2], 'mcp_config.json', caseInsensitive)) {
      return 'antigravity';
    }
    if (segmentEquals(parts[0], '.config', caseInsensitive)) {
      const owner = lookupConfigDirOwner(parts[1], caseInsensitive);
      if (owner) return owner;
    }
    if (segmentEquals(parts[0], 'Library', caseInsensitive) && segmentEquals(parts[1], 'Application Support', caseInsensitive)) {
      const owner = lookupConfigDirOwner(parts[2], caseInsensitive);
      if (owner) return owner;
    }
    if (
      segmentEquals(parts[0], 'AppData', caseInsensitive) &&
      (segmentEquals(parts[1], 'Local', caseInsensitive) || segmentEquals(parts[1], 'Roaming', caseInsensitive))
    ) {
      const owner = lookupConfigDirOwner(parts[2], caseInsensitive);
      if (owner) return owner;
    }
  }
  // Scan dot-prefixed / config-file harness roots outermost-to-innermost so `.codex` in
  // `~/.codex/skills/claude/SKILL.md` wins over descendant names, while project dirs like
  // `~/src/harness-mgr/.claude/settings.json` match `.claude` (not `hm`).
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (segmentEquals(seg, '.gemini', caseInsensitive)) {
      const next = parts[i + 1] || '';
      if (segmentEquals(next, 'antigravity', caseInsensitive) || segmentEquals(next, 'antigravity-cli', caseInsensitive)) {
        return 'antigravity';
      }
      return 'gemini';
    }
    for (const [harness, segments] of Object.entries(UNDO_HARNESS_DOT_SEGMENTS)) {
      if (segments.some((s) => segmentEquals(seg, s, caseInsensitive))) return harness;
    }
  }
  return null;
}

/**
 * True when `entryPath` belongs to `harnessId`.
 * Checks configured harness roots (choosing the longest/most specific matching root among
 * `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `OPENCODE_CONFIG*`, `HM_CONFIG_DIR`, and OS config containers),
 * known OS config containers under homeDir, and dot-prefixed harness roots outermost-first.
 * Preserves case sensitivity on POSIX filesystems.
 *
 * @param {string} entryPath
 * @param {string} harnessId
 * @param {{ homeDir?: string, env?: Record<string, string | undefined>, caseInsensitive?: boolean }} [opts]
 * @returns {boolean}
 */
export function matchesHarnessEntryPath(entryPath, harnessId, opts = {}) {
  const normHarness = normalizeUndoHarnessId(harnessId);
  if (!normHarness || typeof entryPath !== 'string' || !entryPath) return false;
  const caseInsensitive = opts.caseInsensitive !== undefined ? Boolean(opts.caseInsensitive) : IS_WIN;
  const home = path.resolve(opts.homeDir || os.homedir());
  const envOwner = detectConfiguredHarnessOwner(entryPath, home, opts.env, caseInsensitive);
  if (envOwner !== null) return envOwner === normHarness;

  const isUnderHome = isEqualOrUnderDir(entryPath, home, caseInsensitive);
  const normEntry = normalizeMatchPath(entryPath, false);
  const normHome = normalizeMatchPath(home, false);
  const target = isUnderHome && normEntry.length > normHome.length ? normEntry.slice(normHome.length + 1) : normEntry;
  const parts = target.split('/').filter(Boolean);
  if (parts.length === 0) return false;

  const owner = detectOwningHarness(parts, isUnderHome, caseInsensitive);
  if (owner !== null) return owner === normHarness;

  const base = parts[parts.length - 1];
  const sharedNames = Object.hasOwn(UNDO_HARNESS_SHARED_FILENAMES, normHarness)
    ? UNDO_HARNESS_SHARED_FILENAMES[normHarness]
    : [];
  if (sharedNames.some((name) => segmentEquals(base, name, caseInsensitive))) return true;
  return false;
}

function normUndoPathForVolume(p, caseInsensitive) {
  const slashed = IS_WIN ? String(p || '').replace(/\\/g, '/') : String(p || '');
  return (caseInsensitive ? slashed.toLowerCase() : slashed).replace(/\/+$/, '');
}

function resolveParentPhysicalLeaf(p) {
  const abs = path.resolve(String(p || ''));
  return path.join(resolveClosestPhysicalPath(path.dirname(abs)), path.basename(abs));
}

function matchesRawLexicalDestination(entryPath, resolvedQuery, caseInsensitive) {
  const cmpEntry = normUndoPathForVolume(entryPath, caseInsensitive);
  const cmpResolved = normUndoPathForVolume(resolvedQuery, caseInsensitive);
  return cmpEntry === cmpResolved || cmpEntry.startsWith(`${cmpResolved}/`);
}

function matchesParentPhysicalDestination(entryPath, resolvedQuery, caseInsensitive) {
  const leafEntry = normUndoPathForVolume(resolveParentPhysicalLeaf(entryPath), caseInsensitive);
  const leafQuery = normUndoPathForVolume(resolveParentPhysicalLeaf(resolvedQuery), caseInsensitive);
  return leafEntry === leafQuery || leafEntry.startsWith(`${leafQuery}/`);
}

function matchesLexicalDestination(entryPath, resolvedQuery, caseInsensitive) {
  return (
    matchesRawLexicalDestination(entryPath, resolvedQuery, caseInsensitive) ||
    matchesParentPhysicalDestination(entryPath, resolvedQuery, caseInsensitive)
  );
}

function matchesPhysicalDestination(entryPath, physQuery, caseInsensitive) {
  if (!physQuery) return false;
  const physEntry = normUndoPathForVolume(resolveClosestPhysicalPath(entryPath), caseInsensitive);
  const cmpPhysQuery = normUndoPathForVolume(physQuery, caseInsensitive);
  return physEntry === cmpPhysQuery || physEntry.startsWith(`${cmpPhysQuery}/`);
}

function resolveUndoQueryMatches(entryPath, resolvedQuery, physQuery, caseInsensitive, followTargetLink = true) {
  if (matchesLexicalDestination(entryPath, resolvedQuery, caseInsensitive)) return true;
  if (!followTargetLink) return false;
  return matchesPhysicalDestination(entryPath, physQuery, caseInsensitive);
}

/**
 * True when `entryPath` matches a `--path` filter (exact path, resolved relative path/descendant,
 * or trailing path suffix). Preserves significant whitespace in non-blank POSIX paths and respects
 * actual filesystem case sensitivity on the target volume.
 *
 * @param {string} entryPath
 * @param {string} rawQuery
 * @param {{ cwd?: string | null, followTargetLink?: boolean }} [opts]
 * @returns {boolean}
 */
export function matchesUndoPathFilter(entryPath, rawQuery, opts = {}) {
  if (typeof entryPath !== 'string' || !entryPath || typeof rawQuery !== 'string' || !rawQuery.trim()) return false;
  const q = rawQuery;
  const baseCwd = opts.cwd || process.cwd();
  const followTargetLink = opts.followTargetLink !== false;
  const isAbs = path.isAbsolute(q) || (IS_WIN && /^[A-Za-z]:[\\/]/.test(q));
  const resolvedQuery = isAbs ? path.resolve(q) : path.resolve(baseCwd, q);
  const physQuery = followTargetLink ? resolveClosestPhysicalPath(resolvedQuery) : null;
  const caseInsensitive = IS_WIN || isCaseInsensitiveDir(path.dirname(resolvedQuery));
  if (resolveUndoQueryMatches(entryPath, resolvedQuery, physQuery, caseInsensitive, followTargetLink)) return true;
  if (isAbs) return false;
  const norm = (p) => normUndoPathForVolume(p, IS_WIN);
  const cmpEntry = norm(entryPath);
  const cmpQuery = norm(q).replace(/^\/+/, '');
  if (!cmpQuery) return false;
  return cmpEntry === cmpQuery || cmpEntry.endsWith(`/${cmpQuery}`);
}

/**
 * True when a snapshot's trigger matches `--action <action>`.
 *
 * @param {string} trigger
 * @param {string} actionFilter
 * @returns {boolean}
 */
export function matchesUndoActionFilter(trigger, actionFilter) {
  const normTrig = String(trigger || '').trim().toLowerCase();
  const normAct = String(actionFilter || '').trim().toLowerCase();
  if (!normTrig || !normAct) return false;
  if (normTrig === normAct || normTrig === `auto:${normAct}`) return true;
  if (normTrig.startsWith(`auto:${normAct}-`) || normTrig.startsWith(`auto:${normAct}:`)) return true;
  return false;
}

/**
 * Filter a snapshot's entries by optional `--harness` and `--path` constraints, preferring resolved
 * cwd/absolute matches (using actual volume case sensitivity and physical paths) over suffix matches
 * and rejecting ambiguous relative suffixes (`EAMBIGUOUS`).
 *
 * @param {Array<{ path: string, kind?: string }>} entries
 * @param {{ harness?: string | null, targetPath?: string | null, homeDir?: string, cwd?: string | null, resolvedOnly?: boolean }} [opts]
 * @returns {{ ok: true, entries: Array<{ path: string, kind?: string }>, matchKind?: 'resolved' | 'suffix' | 'all' } | { ok: false, code: 'EAMBIGUOUS', error: string, matches: string[] }}
 */
export function filterUndoEntriesDetailed(entries, opts = {}) {
  let matched = Array.isArray(entries) ? entries : [];
  if (opts.harness) {
    matched = matched.filter((e) => matchesHarnessEntryPath(e?.path, opts.harness, opts));
  }
  if (!opts.targetPath) return { ok: true, entries: matched, matchKind: 'all' };
  const q = opts.targetPath;
  if (typeof q !== 'string' || !q.trim()) return { ok: true, entries: [], matchKind: 'resolved' };
  const baseCwd = opts.cwd || process.cwd();
  const isAbs = path.isAbsolute(q) || (IS_WIN && /^[A-Za-z]:[\\/]/.test(q));
  const resolvedQuery = isAbs ? path.resolve(q) : path.resolve(baseCwd, q);
  const physQuery = resolveClosestPhysicalPath(resolvedQuery);
  const caseInsensitive = IS_WIN || isCaseInsensitiveDir(path.dirname(resolvedQuery));

  // Stage 1a: exact raw lexical match first so files beneath shared symlinked parent dirs
  // (e.g. ~/.claude/skills/foo/SKILL.md vs ~/.codex/skills/foo/SKILL.md) never leak across scope.
  const rawLexicalHits = matched.filter((e) => {
    if (typeof e?.path !== 'string' || !e.path) return false;
    return matchesRawLexicalDestination(e.path, resolvedQuery, caseInsensitive);
  });
  if (rawLexicalHits.length > 0) {
    return { ok: true, entries: rawLexicalHits, matchKind: 'resolved' };
  }

  // Stage 1b: parent-alias fallback (e.g. macOS /var -> /private/var) without following leaf links.
  const parentLexicalHits = matched.filter((e) => {
    if (typeof e?.path !== 'string' || !e.path) return false;
    return matchesParentPhysicalDestination(e.path, resolvedQuery, caseInsensitive);
  });
  if (parentLexicalHits.length > 0) {
    return { ok: true, entries: parentLexicalHits, matchKind: 'resolved' };
  }

  // Stage 1c: full physical-alias fallback only when no lexical destination matched.
  const resolvedHits = matched.filter((e) => {
    if (typeof e?.path !== 'string' || !e.path) return false;
    return matchesPhysicalDestination(e.path, physQuery, caseInsensitive);
  });
  if (resolvedHits.length > 0 || isAbs || opts.resolvedOnly) {
    return { ok: true, entries: resolvedHits, matchKind: 'resolved' };
  }

  // Stage 2: relative trailing suffix match only when no resolved path matched.
  const norm = (p) => normUndoPathForVolume(p, IS_WIN);
  const cmpQuery = norm(q).replace(/^\/+/, '');
  if (!cmpQuery) return { ok: true, entries: [], matchKind: 'suffix' };
  const suffixHits = matched.filter((e) => {
    if (typeof e?.path !== 'string' || !e.path) return false;
    const cmpEntry = norm(e.path);
    return cmpEntry === cmpQuery || cmpEntry.endsWith(`/${cmpQuery}`);
  });
  if (suffixHits.length > 1) {
    const paths = suffixHits.map((e) => e.path);
    const preview = paths.slice(0, 6).join(', ') + (paths.length > 6 ? ', ...' : '');
    return {
      ok: false,
      code: 'EAMBIGUOUS',
      error: `Ambiguous --path "${q}" matches ${suffixHits.length} entries: ${preview}. Specify a fuller path.`,
      matches: paths,
    };
  }
  return { ok: true, entries: suffixHits, matchKind: 'suffix' };
}

/**
 * Filter a snapshot's entries by optional `--harness` and `--path` constraints.
 *
 * @param {Array<{ path: string, kind?: string }>} entries
 * @param {{ harness?: string | null, targetPath?: string | null, homeDir?: string }} [opts]
 * @returns {Array<{ path: string, kind?: string }>}
 */
export function filterUndoEntries(entries, opts = {}) {
  const res = filterUndoEntriesDetailed(entries, opts);
  return res.ok ? res.entries : [];
}
