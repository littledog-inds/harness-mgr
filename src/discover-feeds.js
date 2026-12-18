import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from './platform.js';

export const VALID_DISCOVER_TIERS = Object.freeze(['essential', 'recommended']);
const VALID_DISCOVER_TIER_MAP = Object.freeze({
  essential: 'essential',
  recommended: 'recommended',
});

const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_PAIRS_WITH_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const SAFE_REPO_SIGNAL_SEGMENT_RE = /^[A-Za-z0-9._*-]+$/;
const MAX_PAIRS_WITH_ITEMS = 16;
const MAX_REPO_SIGNAL_ITEMS = 16;
const MAX_REPO_SIGNAL_LEN = 80;
const MAX_REPO_SIGNAL_SEGMENTS = 3;
const MAX_ROOT_ENTRIES = 2000;
const MAX_SUBDIR_ENTRIES = 500;
const MAX_NESTED_LOOKUPS = 64;

const ESSENTIAL_GAP_LABELS = Object.freeze({
  'util-gitleaks': 'secret scanner',
  'util-ripgrep': 'code search',
  'util-git': 'git',
  'util-jq': 'json cli',
  'util-fd': 'file finder',
  'util-gh': 'github cli',
  'util-node': 'node runtime',
  'mcp-context7': 'docs mcp',
});

const REPO_SIGNAL_EXACT_LABELS = Object.freeze({
  'cargo.toml': 'rust',
  'pyproject.toml': 'python',
  'requirements.txt': 'python',
  'pyrightconfig.json': 'python',
  'uv.lock': 'python',
  'ruff.toml': 'python',
  '.ruff.toml': 'python',
  'dockerfile': 'docker',
  'docker-compose.yml': 'docker',
  'docker-compose.yaml': 'docker',
  'compose.yml': 'docker',
  'compose.yaml': 'docker',
  'prisma': 'prisma',
  'prisma/schema.prisma': 'prisma',
  'supabase': 'supabase',
  'supabase/config.toml': 'supabase',
  'tsconfig.json': 'typescript',
  'jsconfig.json': 'javascript',
  'package.json': 'node',
  'go.mod': 'go',
  'wrangler.toml': 'cloudflare',
  'wrangler.json': 'cloudflare',
  'wrangler.jsonc': 'cloudflare',
  'terraform.tfvars': 'terraform',
  '.terraform': 'terraform',
  '.github': 'github',
  '.github/workflows': 'github',
  'tests/e2e': 'playwright',
  'build.zig': 'zig',
  'build.zig.zon': 'zig',
  'cmakelists.txt': 'c/c++',
  'compile_commands.json': 'c/c++',
  'makefile': 'c/c++',
  '.sentryclirc': 'sentry',
  'vercel.json': 'vercel',
  'app.json': 'expo',
  'expo.json': 'expo',
  'eas.json': 'expo',
  '.semgrep.yml': 'semgrep',
  '.semgrep.yaml': 'semgrep',
  '.semgrepignore': 'semgrep',
  '.luarc.json': 'lua',
  'index.html': 'web',
});

const REPO_SIGNAL_PREFIX_LABELS = Object.freeze([
  ['playwright.config.', 'playwright'],
  ['vitest.config.', 'vitest'],
  ['next.config.', 'next.js'],
  ['tailwind.config.', 'tailwind'],
  ['drizzle.config.', 'drizzle'],
  ['vite.config.', 'vite'],
  ['svelte.config.', 'svelte'],
  ['nuxt.config.', 'vue'],
  ['dockerfile.', 'docker'],
  ['sentry.', 'sentry'],
]);

const REPO_SIGNAL_EXT_LABELS = Object.freeze({
  '*.tf': 'terraform',
  '*.sqlite': 'sqlite',
  '*.sqlite3': 'sqlite',
  '*.db': 'sqlite',
  '*.sh': 'shell',
  '*.lua': 'lua',
  '*.toml': 'toml',
});

const HARNESS_ALIAS_MAP = Object.freeze({
  'claude-code': 'claude',
  'gemini-cli': 'gemini',
  'cursor-ide': 'cursor',
  'zed-editor': 'zed',
  'windsurf-ide': 'windsurf',
});

function reconstructPrintableText(str, maxLen = 80) {
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) continue;
    const next = String.fromCodePoint(cp);
    if (out.length + next.length > maxLen) break;
    out += next;
  }
  return out;
}

/**
 * Validate optional Discover recommendation tier (`'essential' | 'recommended'`).
 * Rejects numeric harness support tiers (`1 | 2`), control characters, and unknown tokens.
 * @param {unknown} raw
 * @returns {'essential' | 'recommended' | null}
 */
export function validateDiscoverTier(raw) {
  if (typeof raw !== 'string' || CTRL_CHAR_RE.test(raw)) return null;
  const norm = raw.trim().toLowerCase();
  if (!norm) return null;
  return Object.hasOwn(VALID_DISCOVER_TIER_MAP, norm) ? VALID_DISCOVER_TIER_MAP[norm] : null;
}

/**
 * Resolve the Discover recommendation tier (`'essential' | 'recommended' | null`) from any catalog entry.
 * Harness entries keep numeric `tier: 1 | 2` for support tier and may use optional `discoverTier`.
 * @param {any} entry
 * @returns {'essential' | 'recommended' | null}
 */
export function getEntryDiscoverTier(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return validateDiscoverTier(entry.discoverTier) || validateDiscoverTier(entry.tier);
}

/**
 * Validate optional `pairsWith` harness/tool ID array.
 * Returns a deduplicated array of clean lowercase IDs or `null` if absent/malformed.
 * @param {unknown} raw
 * @returns {string[] | null}
 */
export function validatePairsWith(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PAIRS_WITH_ITEMS) {
    return null;
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      CTRL_CHAR_RE.test(item) ||
      item.includes('..') ||
      !SAFE_PAIRS_WITH_TOKEN_RE.test(item)
    ) {
      return null;
    }
    const clean = reconstructPrintableText(item, 48);
    if (clean !== item || !SAFE_PAIRS_WITH_TOKEN_RE.test(clean)) return null;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out.length > 0 ? out : null;
}

/**
 * Validate optional `repoSignals` workspace file/dir/glob marker array.
 * Strictly blocks traversal (`..`), absolute paths, backslashes, `**`, and regex syntax.
 * @param {unknown} raw
 * @returns {string[] | null}
 */
export function validateRepoSignals(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_REPO_SIGNAL_ITEMS) {
    return null;
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.length > MAX_REPO_SIGNAL_LEN ||
      CTRL_CHAR_RE.test(item) ||
      item.startsWith('/') ||
      item.includes('\\') ||
      item.includes('..') ||
      item.includes('~') ||
      item.includes(':') ||
      item.includes('**') ||
      /\s/.test(item)
    ) {
      return null;
    }
    const clean = reconstructPrintableText(item, MAX_REPO_SIGNAL_LEN);
    if (clean !== item) return null;
    const isDir = clean.endsWith('/');
    const body = isDir ? clean.slice(0, -1) : clean;
    if (!body || body.endsWith('/')) return null;
    const segments = body.split('/');
    if (segments.length === 0 || segments.length > MAX_REPO_SIGNAL_SEGMENTS) return null;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (!seg || seg === '.' || seg === '..' || !SAFE_REPO_SIGNAL_SEGMENT_RE.test(seg)) {
        return null;
      }
      const firstStar = seg.indexOf('*');
      if (firstStar !== -1) {
        if (seg.indexOf('*', firstStar + 1) !== -1) return null;
        if (seg === '*' && segments.length === 1) return null;
        if (i < segments.length - 1) return null;
      }
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out.length > 0 ? out : null;
}

function isPathInsideDir(targetPath, rootDir) {
  const normTarget = IS_WIN ? targetPath.toLowerCase() : targetPath;
  const normRoot = IS_WIN ? rootDir.toLowerCase() : rootDir;
  if (normTarget === normRoot) return true;
  const sep = normRoot.endsWith(path.sep) ? '' : path.sep;
  return normTarget.startsWith(normRoot + sep);
}

/**
 * Linear-time single-wildcard glob matcher (zero dynamic RegExp, immune to ReDoS).
 * @param {string} pattern
 * @param {string} candidate
 * @param {boolean} [caseInsensitive]
 * @returns {boolean}
 */
export function matchSegmentGlob(pattern, candidate, caseInsensitive = false) {
  const pat = caseInsensitive ? pattern.toLowerCase() : pattern;
  const name = caseInsensitive ? candidate.toLowerCase() : candidate;
  const starIdx = pat.indexOf('*');
  if (starIdx === -1) return pat === name;
  const prefix = pat.slice(0, starIdx);
  const suffix = pat.slice(starIdx + 1);
  return name.length >= prefix.length + suffix.length && name.startsWith(prefix) && name.endsWith(suffix);
}

function createEmptyRepoSnapshot(cwd = null, caseInsensitive = IS_WIN || process.platform === 'darwin') {
  return {
    cwd,
    files: new Set(),
    dirs: new Set(),
    nested: new Map(),
    caseInsensitive,
    synthetic: false,
    _lookupCount: 0,
  };
}

/**
 * Build an in-memory repo snapshot from an explicit list of workspace relative file/dir paths (offline test seam).
 * @param {readonly string[]} repoFiles
 * @param {{ caseInsensitive?: boolean, cwd?: string | null }} [opts]
 */
export function buildSyntheticRepoSnapshot(repoFiles, opts = {}) {
  const caseInsensitive = typeof opts.caseInsensitive === 'boolean' ? opts.caseInsensitive : IS_WIN || process.platform === 'darwin';
  const snap = createEmptyRepoSnapshot(opts.cwd ?? null, caseInsensitive);
  snap.synthetic = true;
  for (const raw of Array.isArray(repoFiles) ? repoFiles : []) {
    if (typeof raw !== 'string') continue;
    const norm = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm || norm.startsWith('/') || norm.includes('..')) continue;
    const isDir = norm.endsWith('/');
    const body = isDir ? norm.slice(0, -1) : norm;
    const parts = body.split('/').filter(Boolean);
    if (parts.length === 0 || parts.length > MAX_REPO_SIGNAL_SEGMENTS) continue;
    if (parts.length === 1) {
      if (isDir) snap.dirs.add(parts[0]);
      else snap.files.add(parts[0]);
      continue;
    }
    snap.dirs.add(parts[0]);
    let curRel = parts[0];
    for (let i = 1; i < parts.length; i++) {
      let bucket = snap.nested.get(curRel);
      if (!bucket) {
        bucket = { files: new Set(), dirs: new Set() };
        snap.nested.set(curRel, bucket);
      }
      const isLast = i === parts.length - 1;
      if (isLast && !isDir) {
        bucket.files.add(parts[i]);
      } else {
        bucket.dirs.add(parts[i]);
        curRel = `${curRel}/${parts[i]}`;
      }
    }
  }
  return snap;
}

function readBoundedDirEntries(realRoot, targetDir, maxEntries) {
  const files = new Set();
  const dirs = new Set();
  let dirHandle = null;
  try {
    dirHandle = fs.opendirSync(targetDir);
    for (let count = 0; count < maxEntries; count++) {
      const ent = dirHandle.readSync();
      if (!ent) break;
      if (typeof ent.name !== 'string' || !ent.name) continue;
      if (ent.isDirectory()) {
        dirs.add(ent.name);
      } else if (ent.isFile()) {
        files.add(ent.name);
      } else if (ent.isSymbolicLink()) {
        try {
          const full = path.join(targetDir, ent.name);
          const realTarget = fs.realpathSync.native(full);
          if (!isPathInsideDir(realTarget, realRoot)) continue;
          const st = fs.statSync(realTarget);
          if (st.isDirectory()) dirs.add(ent.name);
          else if (st.isFile()) files.add(ent.name);
        } catch {
          // Broken or unreadable symlink — fail closed
        }
      }
    }
  } catch {
    return { files, dirs };
  } finally {
    if (dirHandle) {
      try {
        dirHandle.closeSync();
      } catch {
        // Ignore close error
      }
    }
  }
  return { files, dirs };
}

/**
 * Safely inspect a workspace directory for repo-stack markers without network calls or symlink escapes.
 * @param {string | null | undefined} cwd
 * @param {{ hostProbes?: boolean, repoFiles?: readonly string[], caseInsensitive?: boolean }} [opts]
 */
export function detectWorkspaceRepoSignals(cwd, opts = {}) {
  const caseInsensitive = typeof opts.caseInsensitive === 'boolean' ? opts.caseInsensitive : IS_WIN || process.platform === 'darwin';
  if (Array.isArray(opts.repoFiles)) {
    return buildSyntheticRepoSnapshot(opts.repoFiles, { caseInsensitive, cwd: typeof cwd === 'string' ? cwd : null });
  }
  if (opts.hostProbes === false || typeof cwd !== 'string' || !cwd.trim()) {
    return createEmptyRepoSnapshot(null, caseInsensitive);
  }
  let realCwd;
  try {
    const resolved = path.resolve(cwd);
    const st = fs.statSync(resolved);
    if (!st.isDirectory()) return createEmptyRepoSnapshot(null, caseInsensitive);
    realCwd = fs.realpathSync.native(resolved);
  } catch {
    return createEmptyRepoSnapshot(null, caseInsensitive);
  }
  const { files, dirs } = readBoundedDirEntries(realCwd, realCwd, MAX_ROOT_ENTRIES);
  return {
    cwd: realCwd,
    files,
    dirs,
    nested: new Map(),
    caseInsensitive,
    synthetic: false,
    _lookupCount: 0,
  };
}

function findMatchingEntryName(nameSet, segment, caseInsensitive) {
  if (nameSet.has(segment)) return segment;
  if (!caseInsensitive) return null;
  const lower = segment.toLowerCase();
  for (const name of nameSet) {
    if (name.toLowerCase() === lower) return name;
  }
  return null;
}

function getNestedDirEntries(snapshot, dirSegments) {
  let curRel = '';
  let curDirs = snapshot.dirs;
  let actualParts = [];
  for (const seg of dirSegments) {
    const matched = findMatchingEntryName(curDirs, seg, snapshot.caseInsensitive);
    if (!matched) return null;
    actualParts.push(matched);
    curRel = actualParts.join('/');
    if (!snapshot.nested.has(curRel)) {
      if (snapshot.synthetic || !snapshot.cwd || snapshot._lookupCount >= MAX_NESTED_LOOKUPS) {
        return null;
      }
      snapshot._lookupCount += 1;
      const targetDir = path.join(snapshot.cwd, ...actualParts);
      try {
        const realTarget = fs.realpathSync.native(targetDir);
        if (!isPathInsideDir(realTarget, snapshot.cwd)) {
          snapshot.nested.set(curRel, { files: new Set(), dirs: new Set() });
          return null;
        }
        snapshot.nested.set(curRel, readBoundedDirEntries(snapshot.cwd, realTarget, MAX_SUBDIR_ENTRIES));
      } catch {
        snapshot.nested.set(curRel, { files: new Set(), dirs: new Set() });
        return null;
      }
    }
    const nextBucket = snapshot.nested.get(curRel);
    curDirs = nextBucket.dirs;
  }
  return snapshot.nested.get(curRel) || null;
}

/**
 * Test whether a single validated `repoSignals` marker matches the detected workspace snapshot.
 * @param {string} signal
 * @param {any} snapshot
 * @returns {boolean}
 */
export function matchRepoSignal(signal, snapshot) {
  if (!signal || typeof signal !== 'string' || !snapshot) return false;
  const isDir = signal.endsWith('/');
  const body = isDir ? signal.slice(0, -1) : signal;
  const segments = body.split('/');
  if (segments.length === 0 || segments.length > MAX_REPO_SIGNAL_SEGMENTS) return false;
  const caseInsensitive = Boolean(snapshot.caseInsensitive);

  let bucket = { files: snapshot.files, dirs: snapshot.dirs };
  if (segments.length > 1) {
    const parent = getNestedDirEntries(snapshot, segments.slice(0, -1));
    if (!parent) return false;
    bucket = parent;
  }
  const leaf = segments[segments.length - 1];
  const candidates = isDir ? bucket.dirs : bucket.files;
  if (!(candidates instanceof Set) || candidates.size === 0) return false;
  if (!leaf.includes('*')) {
    return findMatchingEntryName(candidates, leaf, caseInsensitive) !== null;
  }
  for (const name of candidates) {
    if (matchSegmentGlob(leaf, name, caseInsensitive)) return true;
  }
  return false;
}

/**
 * Format a repo signal marker (e.g. `playwright.config.*`, `Cargo.toml`, `prisma/`) into a concise badge label.
 * @param {string} signal
 * @returns {string}
 */
export function formatRepoSignalLabel(signal) {
  if (typeof signal !== 'string' || !signal.trim()) return '';
  const cleaned = signal.trim().replace(/\/+$/, '').toLowerCase();
  if (Object.hasOwn(REPO_SIGNAL_EXACT_LABELS, cleaned)) return REPO_SIGNAL_EXACT_LABELS[cleaned];
  if (Object.hasOwn(REPO_SIGNAL_EXT_LABELS, cleaned)) return REPO_SIGNAL_EXT_LABELS[cleaned];
  for (const [prefix, label] of REPO_SIGNAL_PREFIX_LABELS) {
    if (cleaned.startsWith(prefix)) return label;
  }
  const base = cleaned.split('/').pop() || cleaned;
  const stripped = base
    .replace(/\.config\..*$/, '')
    .replace(/\.\*$/, '')
    .replace(/^\*\./, '')
    .replace(/^\./, '');
  return stripped || base;
}

/**
 * Match a catalog entry's `repoSignals` against a workspace snapshot (or array of relative paths).
 * @param {any} entry
 * @param {any} repoContext
 * @returns {{ matchedSignals: string[], labels: string[] }}
 */
export function matchEntryRepoSignals(entry, repoContext) {
  const signals = Array.isArray(entry?.repoSignals) ? entry.repoSignals : [];
  if (signals.length === 0 || !repoContext) return { matchedSignals: [], labels: [] };
  const snapshot = Array.isArray(repoContext) ? buildSyntheticRepoSnapshot(repoContext) : repoContext;
  const matchedSignals = [];
  const labels = [];
  const seenLabels = new Set();
  for (const sig of signals) {
    if (!matchRepoSignal(sig, snapshot)) continue;
    matchedSignals.push(sig);
    const lbl = formatRepoSignalLabel(sig);
    if (lbl && !seenLabels.has(lbl)) {
      seenLabels.add(lbl);
      labels.push(lbl);
    }
  }
  return { matchedSignals, labels };
}

/**
 * Collect normalized installed harness/app/tool IDs for `pairsWith` matching.
 * @param {{ installedIds?: Iterable<string> | null, harnesses?: any[], desktopInfo?: any, allItems?: any[] }} [context]
 * @returns {Set<string>}
 */
export function collectInstalledPairIds(context = {}) {
  const ids = new Set();
  const addId = (raw) => {
    if (typeof raw !== 'string') return;
    const norm = raw.trim().toLowerCase();
    if (!norm) return;
    ids.add(norm);
    if (Object.hasOwn(HARNESS_ALIAS_MAP, norm)) ids.add(HARNESS_ALIAS_MAP[norm]);
  };
  if (context.installedIds) {
    for (const id of context.installedIds) addId(id);
  }
  for (const h of Array.isArray(context.harnesses) ? context.harnesses : []) {
    if (h && h.installed) addId(h.id);
  }
  for (const app of Array.isArray(context.desktopInfo?.installed) ? context.desktopInfo.installed : []) {
    if (!app) continue;
    addId(app.id);
    if (app.harnessId) addId(app.harnessId);
  }
  for (const it of Array.isArray(context.allItems) ? context.allItems : []) {
    if (it && it.alreadyInstalled && typeof it.id === 'string') {
      addId(it.id);
    }
  }
  return ids;
}

/**
 * Resolve a concrete setup-gap label for a missing essential item (e.g. `secret scanner`, `code search`, `docs mcp`).
 * @param {any} item
 * @returns {string | null}
 */
export function getSetupGapLabel(item) {
  if (!item || item.alreadyInstalled || getEntryDiscoverTier(item) !== 'essential') return null;
  const id = typeof item.id === 'string' ? item.id.trim().toLowerCase() : '';
  if (id && Object.hasOwn(ESSENTIAL_GAP_LABELS, id)) return ESSENTIAL_GAP_LABELS[id];
  const cat = typeof item.category === 'string' ? item.category.trim().toLowerCase() : '';
  return cat || 'essential tool';
}

/**
 * Evaluate all recommendation signals (essential tier, `pairsWith`, `repoSignals`, setup gap) for a Discover item.
 * @param {any} item
 * @param {{ installedIds?: Set<string> | Iterable<string>, repoSnapshot?: any }} [context]
 */
export function evaluateDiscoverFeedItem(item, context = {}) {
  const discoverTier = getEntryDiscoverTier(item);
  const installedIds = context.installedIds instanceof Set ? context.installedIds : collectInstalledPairIds(context);
  const selfId = typeof item?.id === 'string' ? item.id.trim().toLowerCase() : '';

  const pairsList = Array.isArray(item?.pairsWith) ? item.pairsWith : [];
  const matchedPairs = [];
  for (const rawTok of pairsList) {
    if (typeof rawTok !== 'string') continue;
    const tok = rawTok.trim().toLowerCase();
    if (!tok || tok === selfId) continue;
    if (installedIds.has(tok) && !matchedPairs.includes(tok)) {
      matchedPairs.push(tok);
    }
  }

  const { matchedSignals: matchedRepoSignals, labels: matchedRepoLabels } = matchEntryRepoSignals(
    item,
    context.repoSnapshot || null
  );
  const gapLabel = getSetupGapLabel(item);

  /** @type {Array<{ kind: 'repo' | 'gap' | 'pairs' | 'essential', label: string, badge: string }>} */
  const reasons = [];
  let score = 0;

  if (matchedRepoLabels.length > 0) {
    score += 50 + Math.min(matchedRepoLabels.length - 1, 3) * 10;
    reasons.push({ kind: 'repo', label: matchedRepoLabels[0], badge: `[repo: ${matchedRepoLabels[0]}]` });
  }
  if (gapLabel) {
    score += 45;
    reasons.push({ kind: 'gap', label: gapLabel, badge: `[gap: ${gapLabel}]` });
  }
  if (matchedPairs.length > 0) {
    score += 35 + Math.min(matchedPairs.length - 1, 3) * 8;
    if (discoverTier === 'recommended') score += 10;
    reasons.push({ kind: 'pairs', label: matchedPairs[0], badge: `[pairs: ${matchedPairs[0]}]` });
  }

  return {
    discoverTier,
    matchedPairs,
    matchedRepoSignals,
    matchedRepoLabels,
    gapLabel,
    reasons,
    score,
  };
}

/**
 * Extract validated `tier` (or `discoverTier` for harnesses), `pairsWith`, and `repoSignals`
 * for `validateEntry` / `buildCleanEntryRecord` in `src/registry.js`.
 * @param {any} raw
 * @param {string} kind
 */
export function extractDiscoverFeedMeta(raw, kind) {
  /** @type {Record<string, any>} */
  const out = {
    pairsWith: validatePairsWith(raw?.pairsWith),
    repoSignals: validateRepoSignals(raw?.repoSignals),
  };
  if (kind === 'harness') {
    const dt = validateDiscoverTier(raw?.discoverTier);
    if (dt) out.discoverTier = dt;
  } else {
    out.tier = validateDiscoverTier(raw?.tier);
  }
  return out;
}

/**
 * Preserve bundled `tier` / `discoverTier`, `pairsWith`, and `repoSignals` when a remote registry entry omits them.
 * @param {any} prev
 * @param {any} merged
 * @param {string | undefined} regType
 */
export function mergeDiscoverFeedMeta(prev, merged, regType) {
  let next = merged;
  if (regType === 'harnesses') {
    if (validateDiscoverTier(prev?.discoverTier) && !validateDiscoverTier(next?.discoverTier)) {
      next = { ...next, discoverTier: prev.discoverTier };
    }
  } else if (validateDiscoverTier(prev?.tier) && !validateDiscoverTier(next?.tier)) {
    next = { ...next, tier: prev.tier };
  }
  if (Array.isArray(prev?.pairsWith) && prev.pairsWith.length > 0 && !next?.pairsWith) {
    next = { ...next, pairsWith: prev.pairsWith };
  }
  if (Array.isArray(prev?.repoSignals) && prev.repoSignals.length > 0 && !next?.repoSignals) {
    next = { ...next, repoSignals: prev.repoSignals };
  }
  return next;
}

function tierRankValue(tier) {
  if (tier === 'essential') return 0;
  if (tier === 'recommended') return 1;
  return 2;
}

/**
 * Build the `essential` Discover lens: all `tier: "essential"` items with missing essentials pinned first,
 * annotated with concrete `[essential]` badges.
 * @param {any[]} items
 * @param {{ installedIds?: Iterable<string>, harnesses?: any[], desktopInfo?: any, allItems?: any[], repoSnapshot?: any }} [context]
 */
export function buildEssentialFeed(items, context = {}) {
  const list = Array.isArray(items) ? items : [];
  const installedIds = collectInstalledPairIds({ allItems: list, ...context });
  const evalCtx = { installedIds, repoSnapshot: context.repoSnapshot || null };

  const out = [];
  for (const item of list) {
    if (!item || item.archived === true) continue;
    if (getEntryDiscoverTier(item) !== 'essential') continue;
    const ev = evaluateDiscoverFeedItem(item, evalCtx);
    const missing = !item.alreadyInstalled;
    const secondary = ev.reasons.filter((r) => r.kind === 'repo' || r.kind === 'pairs');
    const feedReasons = [
      { kind: 'essential', label: missing ? 'missing' : 'installed', badge: '[essential]' },
      ...secondary,
    ];
    out.push({
      ...item,
      discoverTier: 'essential',
      feedLens: 'essential',
      essentialMissing: missing,
      whyBadge: '[essential]',
      whyShown: feedReasons.map((r) => r.badge),
      feedReasons,
      feedScore: (missing ? 100 : 10) + ev.score,
      matchedPairs: ev.matchedPairs,
      matchedRepoSignals: ev.matchedRepoSignals,
      matchedRepoLabels: ev.matchedRepoLabels,
    });
  }

  out.sort(
    (a, b) =>
      (a.alreadyInstalled ? 1 : 0) - (b.alreadyInstalled ? 1 : 0) ||
      (a.popularRank ?? 99) - (b.popularRank ?? 99) ||
      (b.stars || 0) - (a.stars || 0) ||
      String(a.name || '').localeCompare(String(b.name || ''))
  );
  return out;
}

/**
 * Build the `for-you` Discover lens: missing items tailored to installed harnesses (`pairsWith`),
 * current workspace stack (`repoSignals`), and setup gaps (missing essentials), sorted by composite score.
 * @param {any[]} items
 * @param {{ installedIds?: Iterable<string>, harnesses?: any[], desktopInfo?: any, allItems?: any[], repoSnapshot?: any }} [context]
 */
export function buildForYouFeed(items, context = {}) {
  const list = Array.isArray(items) ? items : [];
  const installedIds = collectInstalledPairIds({ allItems: list, ...context });
  const evalCtx = { installedIds, repoSnapshot: context.repoSnapshot || null };

  const out = [];
  for (const item of list) {
    if (!item || item.archived === true || item.alreadyInstalled === true) continue;
    const ev = evaluateDiscoverFeedItem(item, evalCtx);
    if (ev.score <= 0 || ev.reasons.length === 0) continue;
    out.push({
      ...item,
      discoverTier: ev.discoverTier,
      feedLens: 'for-you',
      whyBadge: ev.reasons[0].badge,
      whyShown: ev.reasons.map((r) => r.badge),
      feedReasons: ev.reasons,
      feedScore: ev.score,
      matchedPairs: ev.matchedPairs,
      matchedRepoSignals: ev.matchedRepoSignals,
      matchedRepoLabels: ev.matchedRepoLabels,
    });
  }

  out.sort(
    (a, b) =>
      (b.feedScore || 0) - (a.feedScore || 0) ||
      tierRankValue(a.discoverTier) - tierRankValue(b.discoverTier) ||
      (a.popularRank ?? 99) - (b.popularRank ?? 99) ||
      (b.stars || 0) - (a.stars || 0) ||
      String(a.name || '').localeCompare(String(b.name || ''))
  );
  return out;
}

/**
 * Apply a Discover lens (`'essential' | 'for-you'`) if requested; otherwise return `items` unchanged.
 * @param {any[]} items
 * @param {string | null | undefined} lens
 * @param {{ installedIds?: Iterable<string>, harnesses?: any[], desktopInfo?: any, allItems?: any[], repoSnapshot?: any }} [context]
 */
export function applyDiscoverLens(items, lens, context = {}) {
  if (lens === 'essential') return buildEssentialFeed(items, context);
  if (lens === 'for-you') return buildForYouFeed(items, context);
  return Array.isArray(items) ? items : [];
}
