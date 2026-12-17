// Skill version-drift resolution (#583): rank diverged copies of one skill, then replace the
// stale copies with a link to the winner (`link`) or a mirrored copy of it (`copy`).
// The Doctor `skill-override` Tier 2 fixer, `hm skills sync` and the TUI Resolve Skill Drift
// modal all go through `planSkillDrift()` / `applySkillDriftPlans()`.
//
// Filesystem helpers that live in doctor-fixers.js arrive through the `io` argument, so this
// module never imports doctor-fixers.js (which imports this module).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { isReadOnlyPluginCacheSkill, skillScopeId } from './skill-roots.js';
import { normalizeFsPath } from './platform.js';
import { isPathInsideDir, lstatSafe, realpathSafe, writeFileAtomic } from './fs-safe.js';
import { compareSemver } from './versions.js';
import { loadConfigReadOnly } from './config.js';
import { isShellSafeSkillName, redactDoctorHomePath, redactDoctorText } from './doctor-tier3.js';
import { buildGitProtectedSkipPlan, findNewerSkillCopy, formatGitApplyAbortError, formatGitProtectedNote, hasGitMetadata } from './skill-drift-git.js';

export const SKILL_SYNC_STRATEGIES = Object.freeze(['link', 'copy']);

const MAX_DIFF_LINES_PER_TARGET = 60;
const MAX_FILE_CHANGES_LISTED = 12;

export { skillScopeId };

function firstSemver(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim() && compareSemver(v.trim(), v.trim()) === 0) return v.trim();
  }
  return null;
}

function semverMajor(v) {
  const m = typeof v === 'string' ? v.trim().replace(/^v/i, '').match(/^(\d+)\.\d+\.\d+/) : null;
  return m ? Number(m[1]) : null;
}

function hasLockProvenance(rec) {
  return Boolean(rec && (rec.lockSource || rec.commit || rec.skillFolderHash || rec.sourceType));
}

function parseTime(v) {
  const t = typeof v === 'string' ? Date.parse(v) : Number.NaN;
  return Number.isFinite(t) ? t : 0;
}

const SCOPE_ORDER = ['agents', 'claude', 'antigravity', 'hermes', 'codex', 'cursor', 'opencode'];

/**
 * Deterministic winner order: lock provenance, then higher semver, then newer lock `updatedAt`,
 * then newer `SKILL.md` mtime, then scope order and path as the final tie-breakers.
 * Negative when `a` ranks ahead of `b`.
 *
 * @param {{hasLock?: boolean, semver?: string|null, lockUpdatedAt?: number, mtimeMs?: number, scopeId?: string, dir?: string}} a
 * @param {{hasLock?: boolean, semver?: string|null, lockUpdatedAt?: number, mtimeMs?: number, scopeId?: string, dir?: string}} b
 */
export function compareSkillCopyRank(a, b) {
  if (Boolean(a.hasLock) !== Boolean(b.hasLock)) return a.hasLock ? -1 : 1;
  if (a.semver && b.semver) {
    const cmp = compareSemver(a.semver, b.semver);
    if (cmp) return -cmp;
  } else if (a.semver || b.semver) {
    return a.semver ? -1 : 1;
  }
  if ((a.lockUpdatedAt || 0) !== (b.lockUpdatedAt || 0)) return (b.lockUpdatedAt || 0) - (a.lockUpdatedAt || 0);
  if ((a.mtimeMs || 0) !== (b.mtimeMs || 0)) return (b.mtimeMs || 0) - (a.mtimeMs || 0);
  const ai = SCOPE_ORDER.indexOf(a.scopeId || '');
  const bi = SCOPE_ORDER.indexOf(b.scopeId || '');
  if (ai !== bi) return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
  return String(a.dir || '').localeCompare(String(b.dir || ''));
}

function describeCopyRecord(rec) {
  const file = typeof rec?.path === 'string' ? rec.path : '';
  const dir = path.basename(file).toLowerCase() === 'skill.md' ? path.dirname(file) : file;
  return {
    dir,
    scope: rec?.scope || null,
    scopeId: skillScopeId(rec?.scope, dir),
    version: rec?.version || rec?.installedVersion || null,
    semver: firstSemver(rec?.version, rec?.installedVersion),
    hasLock: hasLockProvenance(rec),
    lockUpdatedAt: parseTime(rec?.updatedAt),
    hash: rec?.hash || null,
  };
}

/**
 * Rank a scanned skill's physical copies from its `copyHashes` records without touching disk.
 * Symlinked and dangling copies are left out: they follow whatever they point at.
 *
 * @param {any} sk
 */
export function rankSkillCopyRecords(sk) {
  const seen = new Set();
  const out = [];
  for (const rec of Array.isArray(sk?.copyHashes) ? sk.copyHashes : []) {
    if (!rec || rec.isSymlink || rec.isDanglingSymlink || typeof rec.path !== 'string') continue;
    const key = normalizeFsPath(rec.realPath || rec.path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(describeCopyRecord(rec));
  }
  return out.sort(compareSkillCopyRank);
}

function lookupPin(pins, name) {
  if (!pins || typeof pins !== 'object' || typeof name !== 'string') return null;
  const key = name.trim().toLowerCase();
  if (!key || !Object.prototype.hasOwnProperty.call(pins, key)) return null;
  const pin = pins[key];
  return pin && typeof pin === 'object' ? pin : null;
}

/**
 * Decide whether a `pinnedSkillOverrides` entry hides a skill's drift.
 * A pin covers the drifting scopes it lists (all of them when `scopes` is empty). It stops
 * hiding the finding once the canonical copy's major version rises above the pinned major.
 *
 * @param {any} sk scanned skill (with `copyHashes`)
 * @param {Record<string, any>|null|undefined} pins
 * @returns {{ pinned: boolean, suppressed: boolean, reason?: string, pinnedVersion?: string|null, canonicalVersion?: string|null }}
 */
export function evaluateSkillOverridePin(sk, pins) {
  const pin = lookupPin(pins, sk?.name);
  if (!pin) return { pinned: false, suppressed: false };
  const ranked = rankSkillCopyRecords(sk);
  const pinScopes = Array.isArray(pin.scopes) ? pin.scopes : [];
  let canonical = ranked[0] || null;
  if (pinScopes.length > 0) {
    // The copies outside the pinned scopes must all hold one content: that content is the
    // canonical copy. This does not depend on which copy a ranking would pick as the winner.
    const unpinned = ranked.filter((c) => !pinScopes.includes(c.scopeId));
    if (new Set(unpinned.map((c) => c.hash || c.dir)).size > 1) {
      return { pinned: true, suppressed: false, reason: 'scope-not-pinned' };
    }
    canonical = unpinned[0] || canonical;
  }
  const pinnedVersion = typeof pin.canonicalVersion === 'string' ? pin.canonicalVersion : null;
  const canonicalVersion = canonical?.semver || canonical?.version || null;
  const pinnedMajor = semverMajor(pinnedVersion);
  const currentMajor = semverMajor(canonicalVersion);
  if (pinnedMajor !== null && currentMajor !== null && currentMajor > pinnedMajor) {
    return { pinned: true, suppressed: false, reason: 'canonical-major-bump', pinnedVersion, canonicalVersion };
  }
  return { pinned: true, suppressed: true, pinnedVersion, canonicalVersion };
}

/**
 * Drop `skill-override` findings that a pin hides; annotate the ones a major bump re-opened.
 * Returns a new array; other items pass through unchanged.
 *
 * @param {any[]} items
 * @param {Record<string, any>|null|undefined} pins
 */
export function applySkillOverridePins(items, pins) {
  if (!Array.isArray(items) || !pins || typeof pins !== 'object' || Object.keys(pins).length === 0) return items;
  const out = [];
  for (const it of items) {
    if (it?.kind !== 'skill-override' || !it.skill) {
      out.push(it);
      continue;
    }
    const state = evaluateSkillOverridePin(it.skill, pins);
    if (state.suppressed) continue;
    if (state.reason === 'canonical-major-bump') {
      out.push({
        ...it,
        pinnedOverride: { pinnedVersion: state.pinnedVersion, canonicalVersion: state.canonicalVersion },
        detail: `Pinned override re-opened: the canonical copy moved from ${state.pinnedVersion} to ${state.canonicalVersion} (major bump). ${it.detail || ''}`.trim(),
      });
      continue;
    }
    out.push(it);
  }
  return out;
}

/**
 * Read `pinnedSkillOverrides` from config without writing anything; `{}` on any error.
 */
export function loadSkillOverridePins() {
  try {
    const pins = loadConfigReadOnly()?.pinnedSkillOverrides;
    return pins && typeof pins === 'object' ? pins : {};
  } catch {
    return {};
  }
}

/**
 * Build the pin entry that "Keep separate" stores for a skill under `pinnedSkillOverrides`.
 *
 * @param {any} sk scanned skill
 * @param {{ now?: Date }} [opts]
 * @returns {{ name: string, pin: { scopes: string[], canonicalVersion: string|null, pinnedAt: string } } | null}
 */
export function buildSkillOverridePin(sk, opts = {}) {
  const name = typeof sk?.name === 'string' ? sk.name.trim().toLowerCase() : '';
  if (!name) return null;
  const ranked = rankSkillCopyRecords(sk);
  const canonical = ranked[0] || null;
  const scopes = [...new Set(ranked.slice(1).filter((c) => !canonical || c.hash !== canonical.hash).map((c) => c.scopeId))].sort();
  return {
    name,
    pin: {
      scopes,
      canonicalVersion: canonical?.semver || canonical?.version || null,
      pinnedAt: (opts.now instanceof Date ? opts.now : new Date()).toISOString(),
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Disk-backed planning
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Walk a skill directory: every entry with its SHA-256, size and exec bit.
 * Refuses internal symlinks, special files and trees over the safety caps. The `treeHash`
 * format matches `fingerprintSkillTree()` in doctor-fixers.js.
 *
 * @param {string} dirPath
 * @param {any} io
 * @param {{ withContent?: boolean, platform?: string }} [opts]
 */
export function readSkillTree(dirPath, io, opts = {}) {
  const platform = opts.platform || process.platform;
  const entries = [];
  let bytes = 0;
  let files = 0;
  let hasGit = false;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let dirents;
    try {
      dirents = fs.readdirSync(cur, { withFileTypes: true });
    } catch (err) {
      const relDir = path.relative(dirPath, cur).replace(/\\/g, '/') || '.';
      return { ok: false, error: `Unable to read skill directory ${relDir}: ${err?.code || 'read error'}`, hasGit };
    }
    for (const ent of dirents) {
      const full = path.join(cur, ent.name);
      const rel = path.relative(dirPath, full).replace(/\\/g, '/');
      const lst = lstatSafe(full);
      if (!lst) return { ok: false, error: `Unable to stat ${rel}`, hasGit };
      if (lst.isSymbolicLink()) return { ok: false, error: `Skill directory contains an internal symlink (${rel})`, hasGit };
      if (ent.name.toLowerCase() === '.git' && (lst.isDirectory() || lst.isFile())) {
        hasGit = true;
        continue;
      }
      if (lst.isDirectory()) {
        entries.push({ rel, type: 'dir' });
        stack.push(full);
        continue;
      }
      if (!lst.isFile()) return { ok: false, error: `Unsupported file type in skill directory (${rel})`, hasGit };
      files++;
      bytes += lst.size;
      if (files > io.maxTreeFiles || bytes > io.maxTreeBytes) {
        return { ok: false, error: 'Skill directory exceeds the safety cap for tree comparison', hasGit };
      }
      const read = io.readFileSingleFd(full, io.maxFileBytes);
      if (!read.ok) return { ok: false, error: `Cannot read skill file ${rel}: ${read.error}`, hasGit };
      const exec = platform !== 'win32' && (read.mode & 0o111) !== 0;
      entries.push({ rel, type: 'file', sha256: read.sha256, size: read.buf.length, exec, ...(opts.withContent ? { buf: read.buf } : {}) });
    }
  }
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const lines = entries
    .map((e) => (e.type === 'dir' ? `D:${e.rel}` : `F:${e.rel}:${e.exec ? '1' : '0'}:${e.sha256}`))
    .sort();
  const treeHash = crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
  return { ok: true, treeHash, entries, bytes, files, hasGit };
}

function compareTrees(fromTree, toTree) {
  const fromFiles = new Map(fromTree.entries.filter((e) => e.type === 'file').map((e) => [e.rel, e]));
  const toFiles = new Map(toTree.entries.filter((e) => e.type === 'file').map((e) => [e.rel, e]));
  const added = [];
  const removed = [];
  const changed = [];
  for (const [rel, e] of toFiles) {
    const prev = fromFiles.get(rel);
    if (!prev) added.push(rel);
    else if (prev.sha256 !== e.sha256 || prev.exec !== e.exec) changed.push(rel);
  }
  for (const rel of fromFiles.keys()) if (!toFiles.has(rel)) removed.push(rel);
  return { added, removed, changed };
}

function readSkillMdText(dir, io) {
  const read = io.readFileSingleFd(path.join(dir, 'SKILL.md'), io.maxFileBytes);
  return read.ok ? read.buf.toString('utf8') : '';
}

function matchesSource(copy, source) {
  const raw = String(source || '').trim();
  if (!raw) return false;
  const lower = raw.toLowerCase();
  if (copy.scopeId === lower) return true;
  if (copy.scope && copy.scope.toLowerCase() === lower) return true;
  if (/[\\/]/.test(raw) || raw.startsWith('~') || raw.startsWith('.')) {
    let abs = raw.startsWith('~') ? path.join(copy.homeDir, raw.slice(1)) : path.resolve(raw);
    if (path.basename(abs).toLowerCase() === 'skill.md') abs = path.dirname(abs);
    const norm = normalizeFsPath(abs);
    if (norm === normalizeFsPath(copy.dir)) return true;
    const real = realpathSafe(abs);
    return Boolean(real && normalizeFsPath(real) === copy.normReal);
  }
  return false;
}

function shellHint(name) {
  return isShellSafeSkillName(name) ? `hm skills sync ${name} --source <scope>` : 'hm skills sync <name> --source <scope>';
}

function failExplicitSource({ base, explicitSource, name, trusted, copies, notes, summarizeCopies, scrub }) {
  const anyMatch = copies.find((c) => matchesSource(c, explicitSource));
  const extra = notes.length ? { warnings: notes } : {};
  if (anyMatch?.inTrustedRoot) {
    return {
      ...base,
      ok: false,
      status: 'failed',
      code: 'SOURCE_READ_ERROR',
      error: scrub(`--source ${explicitSource} cannot be read (${anyMatch.reason})`),
      copies: summarizeCopies(),
      ...extra,
    };
  }
  if (anyMatch) {
    return {
      ...base,
      ok: false,
      status: 'failed',
      code: 'SOURCE_NOT_FOUND',
      error: scrub(`--source ${explicitSource} names a copy outside the trusted skill roots (${anyMatch.reason})`),
      copies: summarizeCopies(),
      ...extra,
    };
  }
  const scopeList = (trusted.length > 0 ? trusted : copies).map((c) => c.scopeId).join(', ') || 'none';
  return {
    ...base,
    ok: false,
    status: 'failed',
    code: 'SOURCE_NOT_FOUND',
    error: scrub(`--source ${explicitSource} matches no copy of ${name} (scopes: ${scopeList})`),
    copies: summarizeCopies(),
    ...extra,
  };
}

/**
 * Plan how to resolve one drifted skill. Pure with respect to disk writes.
 *
 * Options: `strategy` (`link`|`copy`), `source` (scope id, scope label or skill directory that
 * wins), `confirmAmbiguous` (the caller showed the diff and the user accepted it), `homeDir`,
 * `platform`, `allowedSkillRoots`.
 *
 * @param {any} item Doctor `skill-override` item, or `{ skill }`
 * @param {any} opts
 * @param {any} io helpers from doctor-fixers.js
 */
export function planSkillDrift(item, opts, io) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const strategy = opts.strategy === 'copy' ? 'copy' : 'link';
  const sk = item?.skill || {};
  const name = typeof sk.name === 'string' && sk.name ? sk.name : 'skill';
  const display = (p) => redactDoctorHomePath(p, { homeDir }) || p;
  const scrub = (text) => redactDoctorText(text, { homeDir });
  const base = {
    kind: 'skill-override',
    key: item?.key || `skill-override:${name}`,
    title: item?.title || `Resolve skill drift ${name}`,
    fixTier: io.fixTier,
    strategy,
    skillName: name,
    targetPath: item?.path || null,
    item,
  };

  const records =
    Array.isArray(sk.copyHashes) && sk.copyHashes.length > 0
      ? sk.copyHashes
      : (Array.isArray(sk.paths) ? sk.paths : []).map((p) => ({ path: p }));
  const rootSpecs = io.getAllowedSkillRootSpecs(opts);
  const copies = [];
  const notes = [];
  const seen = new Set();
  for (const rec of records) {
    if (!rec || typeof rec.path !== 'string' || !rec.path.trim()) continue;
    const info = describeCopyRecord({ ...rec, path: path.resolve(rec.path.trim()) });
    const lst = lstatSafe(info.dir);
    if (!lst) continue;
    if (lst.isSymbolicLink()) {
      notes.push(`Linked: ${display(info.dir)} (follows its link target)`);
      continue;
    }
    if (!lst.isDirectory()) continue;
    const real = realpathSafe(info.dir);
    if (!real) continue;
    const normReal = normalizeFsPath(real);
    if (seen.has(normReal)) continue;
    seen.add(normReal);
    const copy = { ...info, normReal, homeDir, trusted: false, inTrustedRoot: false, readOnlyPluginCache: false, hasGit: false, mtimeMs: 0, tree: null, reason: null };
    const check = io.validateSkillDirInsideAllowedRoots(info.dir, rootSpecs, platform);
    if (!check.ok) {
      copy.readOnlyPluginCache = isReadOnlyPluginCacheSkill(info.scope, info.dir);
      copy.reason = copy.readOnlyPluginCache
        ? 'read-only Claude plugin cache (managed by plugin updates)'
        : scrub(check.error);
    } else {
      copy.inTrustedRoot = true;
      const tree = readSkillTree(check.dir, io, { platform });
      copy.hasGit = hasGitMetadata(check.dir, tree);
      if (!tree.ok) {
        copy.reason = scrub(tree.error);
      } else {
        copy.trusted = true;
        copy.dir = check.dir;
        copy.tree = tree;
        copy.mtimeMs = lstatSafe(check.skillMd)?.mtimeMs || 0;
      }
    }
    copies.push(copy);
  }

  const trusted = copies.filter((c) => c.trusted).sort(compareSkillCopyRank);
  const untrusted = copies.filter((c) => !c.trusted);
  for (const c of untrusted) notes.push(`Left alone: ${display(c.dir)} (${c.reason})`);
  const summarizeCopies = () =>
    [...trusted, ...untrusted].map((c) => ({
      scope: c.scope, scopeId: c.scopeId, path: display(c.dir), version: c.version,
      lockProvenance: c.hasLock, linkType: 'directory', trusted: c.trusted,
      ...(c.hasGit ? { hasGit: true } : {}), ...(c.reason ? { reason: c.reason } : {}),
    }));

  const explicitSource = typeof opts.source === 'string' && opts.source.trim() ? opts.source.trim() : null;
  let explicitMatch = null;
  if (explicitSource) {
    explicitMatch = trusted.find((c) => matchesSource(c, explicitSource)) || null;
    if (!explicitMatch) {
      return failExplicitSource({ base, explicitSource, name, trusted, copies, notes, summarizeCopies, scrub });
    }
  }

  if (trusted.length < 2) {
    const hasPluginCache = untrusted.some((c) => c.readOnlyPluginCache);
    const readFailed = untrusted.filter((c) => c.inTrustedRoot);
    const reason = copies.length < 2
      ? 'Fewer than 2 physical copies; nothing to resolve'
      : hasPluginCache
        ? 'The conflicting copy lives in the read-only Claude plugin cache and cannot be synced; keep one copy, remove the local copy, or disable the duplicate plugin'
        : readFailed.length > 0
          ? `Could not read ${readFailed.length === 1 ? 'a copy' : `${readFailed.length} copies`} in a trusted global skill root (${readFailed.map((c) => `${c.scopeId}: ${c.reason}`).join('; ')}); resolve by hand`
          : 'Fewer than 2 copies sit in a trusted global skill root; resolve the others by hand';
    return { ...base, ok: true, status: copies.length < 2 ? 'noop' : 'skipped', reason, copies: summarizeCopies(), ...(notes.length ? { warnings: notes } : {}) };
  }

  // Same content as the winner: keep the copy in the most central scope (the universal store
  // first), so a link never points the shared store into one harness's directory.
  const canonical = explicitMatch || trusted
    .filter((c) => c.tree.treeHash === trusted[0].tree.treeHash)
    .sort((a, b) => compareSkillCopyRank({ scopeId: a.scopeId, dir: a.dir }, { scopeId: b.scopeId, dir: b.dir }))[0];

  const targets = [];
  const gitProtected = [];
  let needsConfirmation = false;
  for (const c of trusted) {
    if (c === canonical) continue;
    if (isPathInsideDir(c.dir, canonical.dir, platform) || isPathInsideDir(canonical.dir, c.dir, platform)) {
      notes.push(`Left alone: ${display(c.dir)} (nested inside another copy)`);
      continue;
    }
    if (c.hasGit) {
      gitProtected.push(c);
      notes.push(formatGitProtectedNote(c, name, display, findNewerSkillCopy(c, trusted, canonical)));
      continue;
    }
    const identical = c.tree.treeHash === canonical.tree.treeHash;
    if (identical && strategy === 'copy') continue;
    const olderVersion = Boolean(canonical.semver && c.semver && compareSemver(canonical.semver, c.semver) === 1);
    const newerVersion = Boolean(canonical.semver && c.semver && compareSemver(canonical.semver, c.semver) === -1);
    if (!identical && !olderVersion) needsConfirmation = true;
    targets.push({ copy: c, identical, olderVersion, newerVersion });
  }

  if (targets.length === 0) {
    if (gitProtected.length > 0) {
      return buildGitProtectedSkipPlan({ base, canonical, gitProtected, copies: summarizeCopies(), trustedCopies: trusted, notes, display, name });
    }
    return { ...base, ok: true, status: 'noop', reason: 'Every trusted copy already matches the canonical copy', canonicalDir: canonical.dir, copies: summarizeCopies(), ...(notes.length ? { warnings: notes } : {}) };
  }

  const canonText = readSkillMdText(canonical.dir, io);
  const diffLines = [];
  for (const t of targets) {
    if (t.identical) continue;
    const changes = compareTrees(t.copy.tree, canonical.tree);
    diffLines.push(`=== ${t.copy.scopeId} (${t.copy.version || 'no version'}) -> ${canonical.scopeId} (${canonical.version || 'no version'})`);
    const d = io.buildRedactedUnifiedDiff(readSkillMdText(t.copy.dir, io), canonText, {
      filePath: 'SKILL.md',
      maxLines: MAX_DIFF_LINES_PER_TARGET,
    });
    diffLines.push(...d.diffLines);
    /** @type {Array<[string, string[]]>} */
    const groups = [['added', changes.added], ['removed', changes.removed], ['changed', changes.changed]];
    for (const [label, list] of groups) {
      if (list.length === 0) continue;
      const shown = list.slice(0, MAX_FILE_CHANGES_LISTED).join(', ');
      const more = list.length > MAX_FILE_CHANGES_LISTED ? ` (+${list.length - MAX_FILE_CHANGES_LISTED} more)` : '';
      diffLines.push(`Files ${label}: ${shown}${more}`);
    }
  }

  const linkKind = isWin ? 'junction' : 'symlink';
  const verb = strategy === 'link' ? `replace with a ${linkKind} to` : 'overwrite with a copy of';
  const summary = `Skill ${name}: ${verb} ${display(canonical.dir)} (${canonical.version || 'no version'}${canonical.hasLock ? ', lock' : ''}) in ${targets.length} cop${targets.length === 1 ? 'y' : 'ies'}`;
  const previewLines = [
    `Skill:     ${name}`,
    `Canonical: ${display(canonical.dir)} [${canonical.scopeId}] ${canonical.version || 'no version'}${canonical.hasLock ? ' (lock provenance)' : ''}`,
    ...targets.map(
      (t) =>
        `${strategy === 'link' ? 'Link:     ' : 'Copy:     '} ${display(t.copy.dir)} [${t.copy.scopeId}] ${t.copy.version || 'no version'}${t.identical ? ' (identical)' : t.olderVersion ? ' (older)' : t.newerVersion ? ' (NEWER version)' : ' (equal or unknown version)'}`
    ),
    ...notes.map((n) => `Note:      ${n}`),
    'Backup:    a pre-mutation snapshot of every replaced copy is taken first',
  ];

  const planned = {
    ...base,
    ok: true,
    status: 'planned',
    canonicalDir: canonical.dir,
    canonicalTreeHash: canonical.tree.treeHash,
    canonical: { scope: canonical.scope, scopeId: canonical.scopeId, path: display(canonical.dir), version: canonical.version, lockProvenance: canonical.hasLock },
    targets: targets.map((t) => ({
      dir: t.copy.dir, path: display(t.copy.dir), scope: t.copy.scope, scopeId: t.copy.scopeId, version: t.copy.version,
      treeHash: t.copy.tree.treeHash, bytes: t.copy.tree.bytes, identical: t.identical, olderVersion: t.olderVersion, newerVersion: t.newerVersion,
    })),
    copies: summarizeCopies(),
    needsConfirmation,
    explicitSource,
    summary,
    previewLines,
    diffLines,
    diffText: diffLines.join('\n'),
    ...(gitProtected.length ? {
      protectedGitCopies: gitProtected.map((c) => {
        const newer = findNewerSkillCopy(c, trusted, canonical);
        return { scope: c.scope, scopeId: c.scopeId, path: display(c.dir), version: c.version, ...(newer ? { olderThan: { scopeId: newer.scopeId, version: newer.semver } } : {}) };
      }),
    } : {}),
    ...(notes.length ? { warnings: notes } : {}),
  };
  if (needsConfirmation && !explicitSource && opts.confirmAmbiguous !== true) {
    return {
      ...planned,
      status: 'skipped',
      needsSource: true,
      reason: `A copy of ${name} that would be replaced is not older than the canonical copy (equal, unknown, or newer version), so hm will not pick a winner silently. Review the diff, then confirm it or run \`${shellHint(name)}\`.`,
    };
  }
  return planned;
}

// ─────────────────────────────────────────────────────────────────────────────
// Apply
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Sort the files of a skill directory into backup-eligible paths and manifest-only records.
 *
 * @param {string} rootDir
 * @param {(file: string) => { eligible: boolean, reason?: string }} classify
 * @param {Set<string>} benignReasons
 * @param {{ eligible: string[], manifestOnly: any[] }} out
 */
export function collectSkillBackupFiles(rootDir, classify, benignReasons, out) {
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch (err) {
      return { ok: false, error: `Unable to read skill directory ${cur}: ${err?.message || err}` };
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const lst = lstatSafe(full);
      if (!lst) return { ok: false, error: `Unable to stat ${full}` };
      if (lst.isSymbolicLink()) return { ok: false, error: `Skill directory contains internal symlink (${full})` };
      if (lst.isDirectory()) {
        stack.push(full);
      } else if (lst.isFile()) {
        const cls = classify(full);
        if (cls.eligible) {
          out.eligible.push(full);
        } else if (benignReasons.has(cls.reason)) {
          out.manifestOnly.push({
            path: full,
            relPath: path.relative(rootDir, full).replace(/\\/g, '/'),
            sizeBytes: lst.size,
            mtimeMs: lst.mtimeMs,
            reason: cls.reason,
          });
        } else {
          return { ok: false, error: `Refusing skill companion file (${full}): backup ineligible (${cls.reason})` };
        }
      }
    }
  }
  return { ok: true };
}

function stagingPath(dir, tag) {
  const token = crypto.randomBytes(5).toString('hex');
  return path.join(path.dirname(dir), `.${path.basename(dir)}.hm-${tag}-${process.pid}-${token}`);
}

function removeTreeQuiet(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** Write the canonical tree into a fresh private staging directory next to `targetDir`. */
function buildMirror(canonTree, targetDir) {
  const staging = stagingPath(targetDir, 'sync');
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    for (const e of canonTree.entries.filter((x) => x.type === 'dir').sort((a, b) => a.rel.length - b.rel.length)) {
      fs.mkdirSync(path.join(staging, ...e.rel.split('/')), { mode: 0o700 });
    }
    for (const e of canonTree.entries) {
      if (e.type !== 'file') continue;
      const fd = fs.openSync(path.join(staging, ...e.rel.split('/')), 'wx', e.exec ? 0o700 : 0o600);
      try {
        let off = 0;
        while (off < e.buf.length) off += fs.writeSync(fd, e.buf, off, e.buf.length - off);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (err) {
    removeTreeQuiet(staging);
    throw err;
  }
  return staging;
}

/** Restore `original` from `staging` after a failed swap. True when the original is back. */
function restoreFromStaging(staging, original) {
  try {
    fs.renameSync(staging, original);
    return true;
  } catch {
    return false;
  }
}

function swapTarget(plan, target, canonReal, canonTree, opts, io) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const dir = target.dir;
  let mirror = null;
  if (plan.strategy === 'copy') {
    try {
      mirror = buildMirror(canonTree, dir);
    } catch (err) {
      return { ok: false, error: `Failed to stage a copy for ${target.path}: ${err?.message || err}` };
    }
  }
  const old = stagingPath(dir, 'swap');
  try {
    fs.renameSync(dir, old);
  } catch (err) {
    if (mirror) removeTreeQuiet(mirror);
    return { ok: false, error: `Failed to move ${target.path} aside: ${err?.message || err}` };
  }
  // Act, then check: the copy now sits at a private name, so nothing can change it between this
  // check and the delete below. Anything written since the backup puts it back untouched.
  const moved = readSkillTree(old, io, { platform });
  const movedHasGit = hasGitMetadata(old, moved);
  if (!moved.ok || moved.treeHash !== target.treeHash || movedHasGit) {
    if (mirror) removeTreeQuiet(mirror);
    const errMsg = moved.ok && movedHasGit
      ? formatGitApplyAbortError(target.path)
      : `Aborted: ${target.path} changed while the backup ran`;
    return restoreFromStaging(old, dir)
      ? { ok: false, error: moved.ok && movedHasGit ? errMsg : `${errMsg} (left as it was)` }
      : { ok: false, error: `${errMsg}; it is kept at ${old}` };
  }
  let placed = false;
  try {
    if (mirror) {
      fs.renameSync(mirror, dir);
      placed = true;
      mirror = null;
      const written = readSkillTree(dir, io, { platform });
      if (!written.ok || written.treeHash !== plan.canonicalTreeHash) {
        throw new Error('the copied tree does not match the canonical skill directory');
      }
    } else {
      // Windows: a directory junction needs no Developer Mode; POSIX: a plain directory symlink.
      fs.symlinkSync(plan.canonicalDir, dir, isWin ? 'junction' : 'dir');
      placed = true;
      const linked = realpathSafe(dir);
      if (!linked || normalizeFsPath(linked) !== normalizeFsPath(canonReal)) {
        throw new Error('the new link does not resolve to the canonical skill directory');
      }
    }
  } catch (err) {
    let restored = true;
    if (placed) {
      try {
        if (plan.strategy === 'copy') fs.rmSync(dir, { recursive: true, force: false });
        else fs.unlinkSync(dir);
      } catch {
        restored = false;
      }
    }
    if (mirror) removeTreeQuiet(mirror);
    restored = restored && restoreFromStaging(old, dir);
    return {
      ok: false,
      error: restored
        ? `Failed to update ${target.path} (original restored): ${err?.message || err}`
        : `Failed to update ${target.path}; the original is kept at ${old}: ${err?.message || err}`,
    };
  }
  const warnings = [];
  if (!removeTreeQuiet(old)) warnings.push(`Updated ${target.path}, but could not remove the old copy at ${old}`);
  return { ok: true, warnings };
}

/**
 * Apply one or more planned skill-drift resolutions behind ONE pre-mutation snapshot.
 *
 * @param {any[]} plans plans with `status: 'planned'`
 * @param {any} opts `action`, `note`, plus backup options passed through to `invokeBackupStrict`
 * @param {any} io helpers from doctor-fixers.js
 * @feature config-writes
 * @boundary Replaces stale skill directories with a link to, or a copy of, the canonical skill after a verified backup.
 */
export async function applySkillDriftPlans(plans, opts, io) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const rootSpecs = io.getAllowedSkillRootSpecs(opts);
  const results = new Map();
  const ready = [];
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const scrub = (text) => redactDoctorText(text, { homeDir });
  const fail = (plan, error) => results.set(plan, { ...plan, ok: false, status: 'failed', error: scrub(error) });

  const { classifyBackupTargetEligibility } = await io.loadBackupMod();
  const classify = (file) =>
    classifyBackupTargetEligibility(file, { configDir: opts.configDir, backupDir: opts.backupDir, checkContent: true });
  const files = { eligible: [], manifestOnly: [] };

  for (const plan of plans) {
    if (!plan || plan.status !== 'planned') continue;
    const canonCheck = io.validateSkillDirInsideAllowedRoots(plan.canonicalDir, rootSpecs, platform);
    if (!canonCheck.ok) {
      fail(plan, canonCheck.error);
      continue;
    }
    const canonTree = readSkillTree(plan.canonicalDir, io, { platform, withContent: plan.strategy === 'copy' });
    if (!canonTree.ok || canonTree.treeHash !== plan.canonicalTreeHash) {
      fail(plan, 'Aborted: the canonical skill directory changed since the preview');
      continue;
    }
    let bad = null;
    const own = { eligible: [], manifestOnly: [] };
    const canonSha = new Map(canonTree.entries.filter((e) => e.type === 'file').map((e) => [e.rel, e.sha256]));
    for (const t of plan.targets) {
      const check = io.validateSkillDirInsideAllowedRoots(t.dir, rootSpecs, platform);
      if (!check.ok) {
        bad = check.error;
        break;
      }
      if (normalizeFsPath(check.realDir) === normalizeFsPath(canonCheck.realDir)) {
        bad = `${t.path} resolves to the canonical directory`;
        break;
      }
      const tree = readSkillTree(t.dir, io, { platform });
      if (!tree.ok || tree.treeHash !== t.treeHash) {
        bad = `Aborted: ${t.path} changed since the preview`;
        break;
      }
      if (hasGitMetadata(t.dir, tree)) {
        bad = formatGitApplyAbortError(t.path);
        break;
      }
      const before = own.manifestOnly.length;
      const collected = collectSkillBackupFiles(t.dir, classify, io.benignManifestReasons, own);
      if (!collected.ok) {
        bad = `Aborted: ${collected.error}`;
        break;
      }
      // The snapshot only lists binary, oversized and `.git`/`node_modules` files. Replacing the
      // copy would lose them unless the canonical copy holds the same bytes.
      const targetSha = new Map(tree.entries.filter((e) => e.type === 'file').map((e) => [e.rel, e.sha256]));
      const lost = own.manifestOnly
        .slice(before)
        .find((m) => !canonSha.has(m.relPath) || canonSha.get(m.relPath) !== targetSha.get(m.relPath));
      if (lost) {
        bad = `Aborted: ${t.path} holds ${lost.relPath} (${lost.reason}), which the backup cannot store and the canonical copy does not match. Move it out first, or keep this copy with --source.`;
        break;
      }
    }
    if (bad) {
      fail(plan, bad);
      continue;
    }
    files.eligible.push(...own.eligible);
    files.manifestOnly.push(...own.manifestOnly);
    ready.push({ plan, canonReal: canonCheck.realDir, canonTree });
  }

  let backupId = null;
  let manifestPath = null;
  const batchWarnings = [];
  if (ready.length > 0 && files.eligible.length > 0) {
    const roots = io.mergeExtraAllowedRoots(opts.extraAllowedRoots, ...rootSpecs.map((s) => s.rootPath));
    const names = ready.map((r) => r.plan.skillName);
    const backup = await io.invokeBackupStrict(opts.action || 'skills-sync', files.eligible, {
      ...opts,
      extraAllowedRoots: roots,
      note: opts.note || `Before syncing skill${names.length === 1 ? '' : 's'} ${names.slice(0, 5).join(', ')}${names.length > 5 ? ', ...' : ''}`,
    });
    if (!backup.ok) {
      for (const r of ready) fail(r.plan, `Aborted: ${backup.error}`);
      ready.length = 0;
    } else {
      backupId = backup.backupId;
    }
  }
  if (ready.length > 0 && (files.manifestOnly.length > 0 || ready.some((r) => r.plan.strategy === 'link'))) {
    const store = await io.resolveValidatedBackupStoreDir(opts);
    if (!store.ok) {
      for (const r of ready) fail(r.plan, `Aborted: ${store.error}`);
      ready.length = 0;
    } else {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      manifestPath = path.join(store.backupDir, `skill-sync-manifest-${ts}-${crypto.randomBytes(4).toString('hex')}.json`);
      try {
        const body = {
          action: opts.action || 'skills-sync',
          timestamp: new Date().toISOString(),
          backupId,
          skills: ready.map((r) => ({ name: r.plan.skillName, strategy: r.plan.strategy, canonicalDir: r.plan.canonicalDir, targets: r.plan.targets.map((t) => t.dir) })),
          backedUpFileCount: files.eligible.length,
          manifestOnlyFiles: files.manifestOnly,
        };
        writeFileAtomic(manifestPath, JSON.stringify(body, null, 2) + '\n', { mode: 0o600, platform, tmpPrefix: '.hm-skill-bak', expectedHash: null });
        if (files.manifestOnly.length > 0) batchWarnings.push(`${files.manifestOnly.length} binary or oversized skill file(s) recorded manifest-only (${path.basename(manifestPath)})`);
      } catch (err) {
        for (const r of ready) fail(r.plan, `Failed to write the skill sync manifest (no files changed): ${err?.message || err}`);
        ready.length = 0;
        manifestPath = null;
      }
    }
  }

  for (const { plan, canonReal, canonTree } of ready) {
    const warnings = [...(plan.warnings || []), ...batchWarnings];
    const updated = [];
    let error = null;
    for (const t of plan.targets) {
      // Re-check after the backup ran: nothing may have moved or changed underneath us.
      const canonCheck = io.validateSkillDirInsideAllowedRoots(plan.canonicalDir, rootSpecs, platform);
      const canonNow = readSkillTree(plan.canonicalDir, io, { platform });
      if (!canonCheck.ok || normalizeFsPath(canonCheck.realDir) !== normalizeFsPath(canonReal) || !canonNow.ok || canonNow.treeHash !== plan.canonicalTreeHash) {
        error = 'Aborted after backup: the canonical skill directory changed';
        break;
      }
      const check = io.validateSkillDirInsideAllowedRoots(t.dir, rootSpecs, platform);
      const tree = check.ok ? readSkillTree(t.dir, io, { platform }) : null;
      const postGit = check.ok && hasGitMetadata(t.dir, tree);
      if (!check.ok || !tree?.ok || tree.treeHash !== t.treeHash || postGit) {
        error = postGit ? formatGitApplyAbortError(t.path) : `Aborted after backup: ${t.path} changed while the backup ran`;
        break;
      }
      const swapped = swapTarget(plan, t, canonReal, canonTree, opts, io);
      if (!swapped.ok) {
        error = swapped.error;
        break;
      }
      warnings.push(...swapped.warnings);
      updated.push(t.path);
    }
    const tail = `${backupId ? ` (backup: ${backupId})` : ''}${manifestPath ? ` (manifest: ${path.basename(manifestPath)})` : ''}`;
    results.set(plan, {
      ...plan,
      ok: !error,
      status: error ? (updated.length ? 'partial' : 'failed') : 'applied',
      updated,
      backupId,
      ...(manifestPath ? { manifestPath } : {}),
      ...(warnings.length ? { warnings: warnings.map(scrub) } : {}),
      ...(error ? { error: scrub(error) } : { message: `${plan.summary}${tail}` }),
    });
  }

  const ordered = plans.filter((p) => p?.status === 'planned').map((p) => results.get(p));
  return { ok: ordered.every((r) => r?.ok), backupId, ...(manifestPath ? { manifestPath } : {}), results: ordered };
}

/**
 * Create a new link to (or a copy of) the canonical skill at `targetDir`, which must not exist (#617).
 * `targetDir` must sit directly inside a trusted skill root; the root is created (0700) when missing.
 * Never replaces anything: `symlink` and the staged-copy rename both fail when the name is taken.
 *
 * @param {string} canonicalDir
 * @param {string} targetDir
 * @param {{ strategy?: 'link'|'copy', platform?: string, homeDir?: string }} opts
 * @param {any} io helpers from doctor-fixers.js
 * @returns {{ ok: true, linkType: 'junction'|'symlink'|'copy' } | { ok: false, code: string, error: string }}
 * @feature config-writes
 * @boundary Creates a skill link or copy in a trusted harness skill root; never overwrites an existing entry.
 */
export function placeSkillLink(canonicalDir, targetDir, opts, io) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const strategy = opts.strategy === 'copy' ? 'copy' : 'link';
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const fail = (code, error) => ({ ok: /** @type {false} */ (false), code, error: redactDoctorText(String(error), { homeDir }) });
  const rootSpecs = io.getAllowedSkillRootSpecs(opts);
  const canon = io.validateSkillDirInsideAllowedRoots(canonicalDir, rootSpecs, platform);
  if (!canon.ok) return fail('CANONICAL_INVALID', canon.error);
  const target = path.resolve(targetDir);
  const root = path.dirname(target);
  const spec = rootSpecs.find((s) => normalizeFsPath(path.resolve(s.rootPath)) === normalizeFsPath(root));
  if (!spec) return fail('OUTSIDE_SKILL_ROOTS', `Refusing a skill link outside known skill roots (${target})`);
  // Check the nearest existing ancestor first, so mkdir never creates a directory through a link.
  let existing = root;
  while (!lstatSafe(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  // A missing anchor (a custom root, or `%LOCALAPPDATA%`) leaves nothing to check yet; the check
  // after mkdir still covers the whole chain.
  if (normalizeFsPath(existing) !== normalizeFsPath(path.resolve(spec.anchor)) && isPathInsideDir(existing, spec.anchor, platform)) {
    const pre = io.verifyNoSymlinkedAncestors(spec.anchor, existing, 'skill root', platform);
    if (!pre.ok) return fail('ROOT_UNSAFE', pre.error);
  }
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch (err) {
    return fail('ROOT_CREATE_FAILED', `Cannot create ${root}: ${err?.code || err?.message || err}`);
  }
  const anc = io.verifyNoSymlinkedAncestors(spec.anchor, root, 'skill root', platform);
  if (!anc.ok) return fail('ROOT_UNSAFE', anc.error);
  if (strategy === 'link') {
    try {
      // Windows: a directory junction needs no Developer Mode; POSIX: a plain directory symlink.
      fs.symlinkSync(canon.dir, target, isWin ? 'junction' : 'dir');
    } catch (err) {
      return fail(err?.code === 'EEXIST' ? 'TARGET_EXISTS' : 'LINK_FAILED', `Cannot link ${target}: ${err?.code || err?.message || err}`);
    }
    const linked = realpathSafe(target);
    if (!linked || normalizeFsPath(linked) !== normalizeFsPath(canon.realDir)) {
      try {
        fs.unlinkSync(target);
      } catch {
        // Best-effort cleanup of mismatched link before returning LINK_MISMATCH.
      }
      return fail('LINK_MISMATCH', `The new link at ${target} does not resolve to the canonical skill directory`);
    }
    return { ok: true, linkType: isWin ? 'junction' : 'symlink' };
  }
  const tree = readSkillTree(canon.dir, io, { platform, withContent: true });
  if (!tree.ok) return fail('CANONICAL_INVALID', tree.error);
  let mirror;
  try {
    mirror = buildMirror(tree, target);
  } catch (err) {
    return fail('COPY_FAILED', `Failed to stage a copy for ${target}: ${err?.message || err}`);
  }
  try {
    // Claim the name first: mkdir fails on any existing entry, even an empty directory, which a
    // directory rename on POSIX would silently replace. Then move the staged entries in.
    fs.mkdirSync(target, { mode: 0o700 });
  } catch (err) {
    removeTreeQuiet(mirror);
    return fail(err?.code === 'EEXIST' ? 'TARGET_EXISTS' : 'COPY_FAILED', `Cannot copy into ${target}: ${err?.code || err?.message || err}`);
  }
  try {
    for (const name of fs.readdirSync(mirror)) fs.renameSync(path.join(mirror, name), path.join(target, name));
    fs.rmdirSync(mirror);
  } catch (err) {
    removeTreeQuiet(mirror);
    removeTreeQuiet(target);
    return fail('COPY_FAILED', `Cannot copy into ${target}: ${err?.code || err?.message || err}`);
  }
  const written = readSkillTree(target, io, { platform });
  if (!written.ok || written.treeHash !== tree.treeHash) {
    removeTreeQuiet(target);
    return fail('COPY_MISMATCH', `The copy at ${target} does not match the canonical skill directory`);
  }
  return { ok: true, linkType: 'copy' };
}
