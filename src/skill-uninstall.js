// Remove installed skills (#614): the canonical `~/.agents/skills/<name>` copy, every harness link
// (symlink or junction) that points at it, and its `.skill-lock.json` entry. Physical copies in a
// harness directory and links to other places are kept and reported, never deleted.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeFsPath } from './platform.js';
import { resolveLocalPathSafe } from './ecosystem/shared.js';
import { resolveSkillHermesHome } from './skill-roots.js';
import { readFileUtf8Safe, writeManagedFileAtomic } from './sync/drift-store.js';

/** A skill directory name: one plain path component, never `.`/`..`, a separator, or a drive. */
export const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const isSafeSkillName = (name) => typeof name === 'string' && SKILL_NAME_RE.test(name) && !name.includes('..');

const LOCK_FILE_NAMES = ['.skill-lock.json', '.skills-lock.json', 'skills-lock.json'];

const homeOf = (opts) => path.resolve(opts?.homeDir || opts?.home || os.homedir());
/** `~/...` for a path inside `home`, so output never names the user. */
const tilde = (p, home) => {
  const rel = path.relative(home, p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${rel.replaceAll('\\', '/')}` : p;
};

/** The canonical skills directory `skills.sh` installs into. */
export const agentsSkillsDir = (opts = {}) => path.join(homeOf(opts), '.agents', 'skills');

/**
 * Harness skill directories that may hold a link to a canonical skill.
 *
 * @param {{ homeDir?: string, home?: string, platform?: string, localAppData?: string, localAppDataDir?: string, hermesHome?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {{ id: string, dir: string }[]}
 */
export function harnessSkillDirs(opts = {}) {
  const home = homeOf(opts);
  const hermesHome = resolveSkillHermesHome(opts);
  const isWin = (opts.platform || process.platform) === 'win32';
  const isCustomHome = Boolean(opts.homeDir || opts.home) && !sameFsPath(home, os.homedir());
  const defaultLocal = opts.localAppData || opts.localAppDataDir || (!isCustomHome ? process.env.LOCALAPPDATA : null) || path.join(home, 'AppData', 'Local');
  const defaultHermes = isWin ? path.join(defaultLocal, 'hermes') : path.join(home, '.hermes');
  const hermesDirs = [];
  if (hermesHome) {
    hermesDirs.push({ id: 'hermes', dir: path.join(hermesHome, 'skills') });
  }
  if (!hermesHome || !sameFsPath(hermesHome, defaultHermes)) {
    hermesDirs.push({ id: 'hermes', dir: path.join(defaultHermes, 'skills') });
  }
  return [
    { id: 'claude', dir: path.join(home, '.claude', 'skills') },
    { id: 'codex', dir: path.join(home, '.codex', 'skills') },
    { id: 'cursor', dir: path.join(home, '.cursor', 'skills') },
    { id: 'gemini', dir: path.join(home, '.gemini', 'skills') },
    { id: 'antigravity', dir: path.join(home, '.gemini', 'antigravity', 'skills') },
    { id: 'opencode', dir: path.join(home, '.config', 'opencode', 'skills') },
    { id: 'opencode', dir: path.join(home, '.config', 'opencode', 'skill') },
    ...hermesDirs,
  ];
}

/** Validated external harness skill roots referenced by a skill uninstall plan (e.g. custom `HERMES_HOME`). */
export function skillUninstallExtraRoots(plan) {
  if (!plan || !Array.isArray(plan.skills)) return [];
  const roots = new Set();
  for (const s of plan.skills) {
    for (const l of s.links || []) {
      const parent = path.dirname(l.path);
      const res = resolveLocalPathSafe(parent, { rejectProtectedAuth: true });
      if (res.ok && res.isDirectory && res.path) roots.add(parent);
    }
  }
  return [...roots];
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function realOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** Where a link points, resolved against its directory; `\\?\` prefixes of Windows junctions dropped. */
function linkTarget(p) {
  try {
    const raw = fs.readlinkSync(p).replace(/^\\\\\?\\/, '');
    return path.resolve(path.dirname(p), raw);
  } catch {
    return null;
  }
}

const sameFsPath = (a, b) => Boolean(a && b) && normalizeFsPath(path.resolve(a)) === normalizeFsPath(path.resolve(b));

/** `owner/repo` from a lock `source` / `sourceUrl` value, lower-cased; null when it is not a GitHub repo. */
export function normalizeSkillSource(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^(?:https?:\/\/github\.com\/|git@github\.com:|github:)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  return m ? m[1].toLowerCase() : null;
}

/** Each lock file that exists, with its parsed skills map (name -> record). Unparseable files are reported. */
function readLockFiles(opts, directories = null) {
  const agents = path.dirname(agentsSkillsDir(opts));
  const out = [];
  const seen = new Set();
  for (const dir of directories || [agents, path.join(agents, 'skills')]) {
    for (const file of LOCK_FILE_NAMES) {
      const abs = path.join(dir, file);
      const key = normalizeFsPath(abs);
      if (seen.has(key)) continue;
      seen.add(key);
      const read = readFileUtf8Safe(abs, { allowSymlink: false });
      if (read.ok && !read.exists) continue;
      if (!read.ok) {
        out.push({ absPath: abs, error: String(read.error || 'unreadable'), doc: null, entries: [] });
        continue;
      }
      let doc = null;
      try {
        doc = JSON.parse(read.content);
      } catch {
        // Treated as non-object below so malformed lockfiles report cleanly.
      }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        out.push({ absPath: abs, error: 'not a JSON object', doc: null, entries: [] });
        continue;
      }
      out.push({ absPath: abs, error: null, doc, sha256: read.sha256, entries: lockEntries(doc) });
    }
  }
  return out;
}

/** `[{ name, source }]` from a lock document (`skills` / `packages` map or array, or a top-level map). */
function lockEntries(doc) {
  const container = doc.skills ?? doc.packages ?? null;
  const pick = (name, rec) => ({ name, source: normalizeSkillSource(rec?.source) || normalizeSkillSource(rec?.repo) || normalizeSkillSource(rec?.sourceUrl) });
  if (Array.isArray(container)) return container.filter((r) => r && typeof r.name === 'string').map((r) => pick(r.name, r));
  const map = container && typeof container === 'object' ? container : doc;
  return Object.keys(map).filter((k) => map[k] && typeof map[k] === 'object' && !Array.isArray(map[k])).map((k) => pick(k, map[k]));
}

/** The lock document without `names` (case-insensitive), or null when nothing changes. */
function withoutLockNames(doc, names) {
  const drop = (n) => typeof n === 'string' && names.has(n.toLowerCase());
  const next = { ...doc };
  const key = Array.isArray(doc.skills) || (doc.skills && typeof doc.skills === 'object') ? 'skills' : doc.packages && typeof doc.packages === 'object' ? 'packages' : null;
  const container = key ? doc[key] : doc;
  let changed = false;
  let pruned;
  if (Array.isArray(container)) {
    pruned = container.filter((r) => !(r && drop(r.name)));
    changed = pruned.length !== container.length;
  } else {
    pruned = {};
    for (const k of Object.keys(container)) {
      if (drop(k) && container[k] && typeof container[k] === 'object') changed = true;
      else Object.defineProperty(pruned, k, { value: container[k], enumerable: true, writable: true, configurable: true });
    }
  }
  if (!changed) return null;
  return key ? Object.assign(next, { [key]: pruned }) : pruned;
}

/**
 * Skill names a catalog skill pack installed: lock entries whose source is the pack's repo, plus its
 * listed `skillIds` that exist in the canonical directory.
 *
 * @param {any} entry
 * @param {{ homeDir?: string }} [opts]
 * @returns {string[]}
 */
export function installedSkillNamesForEntry(entry, opts = {}) {
  const names = new Map();
  const add = (n) => {
    if (isSafeSkillName(n) && !names.has(n.toLowerCase())) names.set(n.toLowerCase(), n);
  };
  const repo = normalizeSkillSource(entry?.skillRepo);
  if (repo) {
    for (const lock of readLockFiles(opts)) for (const e of lock.entries) if (e.source === repo) add(e.name);
  }
  const root = agentsSkillsDir(opts);
  for (const id of Array.isArray(entry?.skillIds) ? entry.skillIds : []) {
    if (isSafeSkillName(id) && lstatOrNull(path.join(root, id))) add(id);
  }
  return [...names.values()];
}

/**
 * Plan removing `names`. Reads only. Paths in the plan are absolute; `publicSkillPlan` makes them `~/`.
 *
 * @param {string[]} names
 * @param {{ homeDir?: string, home?: string, platform?: string, localAppData?: string, localAppDataDir?: string, hermesHome?: string, env?: Record<string, string | undefined> }} [opts]
 */
export function planSkillUninstall(names, opts = {}) {
  const home = homeOf(opts);
  const root = agentsSkillsDir(opts);
  const rootReal = realOrNull(root);
  const safe = names.filter(isSafeSkillName);
  const skills = safe.map((name) => {
    const canonical = path.join(root, name);
    const st = lstatOrNull(canonical);
    const kind = !st ? null : st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'other';
    const canonicalReal = realOrNull(canonical);
    const links = [];
    const kept = [];
    const seenHarnessRoots = new Set();
    for (const h of harnessSkillDirs(opts)) {
      const hRes = resolveLocalPathSafe(h.dir, { rejectProtectedAuth: false });
      if (!hRes.ok || !hRes.isDirectory || !hRes.path) continue;
      const hKey = normalizeFsPath(hRes.path);
      if (seenHarnessRoots.has(hKey)) continue;
      seenHarnessRoots.add(hKey);
      // A harness directory that is itself a link to ~/.agents/skills shows the canonical copy.
      if (rootReal && sameFsPath(hRes.path, rootReal)) continue;
      const p = path.join(h.dir, name);
      const ls = lstatOrNull(p);
      if (!ls) continue;
      if (ls.isSymbolicLink()) {
        const target = linkTarget(p);
        const real = realOrNull(p);
        if (sameFsPath(target, canonical) || (canonicalReal && sameFsPath(real, canonicalReal)) || (rootReal && sameFsPath(target, path.join(rootReal, name)))) {
          let rawLinkTarget = null;
          try {
            rawLinkTarget = fs.readlinkSync(p);
          } catch {
            // Unreadable link target; skip unsafe removal.
          }
          if (typeof rawLinkTarget === 'string') {
            links.push({ harness: h.id, path: p, linkTarget: rawLinkTarget, parentReal: hRes.path });
          }
        } else {
          kept.push({ harness: h.id, path: p, reason: 'links somewhere else' });
        }
      } else {
        kept.push({ harness: h.id, path: p, reason: 'a separate copy, not a link' });
      }
    }
    return { name, canonical: kind === 'dir' || kind === 'link' ? { path: canonical, kind } : null, links, kept, locked: false };
  });
  const { lockFiles, errors } = planSkillLockRemoval(safe, opts);
  const locked = new Set(lockFiles.flatMap((l) => l.names.map((n) => n.toLowerCase())));
  for (const s of skills) s.locked = locked.has(s.name.toLowerCase());
  return { home, skills, lockFiles, errors };
}

export function planSkillLockRemoval(names, opts, directories = null) {
  const lower = new Set(names.map((n) => n.toLowerCase()));
  const lockFiles = [];
  const errors = [];
  for (const lock of readLockFiles(opts, directories)) {
    if (lock.error) {
      if (lock.entries.length === 0 && lock.doc === null) errors.push({ path: lock.absPath, reason: lock.error });
      continue;
    }
    const next = withoutLockNames(lock.doc, lower);
    if (!next) continue;
    const removed = lock.entries.filter((e) => lower.has(e.name.toLowerCase())).map((e) => e.name);
    lockFiles.push({ absPath: lock.absPath, names: removed, content: `${JSON.stringify(next, null, 2)}\n`, expectedHash: lock.sha256, doc: lock.doc });
  }
  return { lockFiles, errors };
}

/** True when the plan removes anything. */
export const skillPlanHasWork = (plan) => plan.lockFiles.length > 0 || plan.skills.some((s) => s.canonical || s.links.length > 0);

/** The plan with `~/` paths and no file contents or hashes, for output. */
export function publicSkillPlan(plan, results = null) {
  const t = (p) => tilde(p, plan.home);
  return {
    skills: plan.skills.map((s) => ({
      name: s.name,
      canonical: s.canonical ? t(s.canonical.path) : null,
      links: s.links.map((l) => ({ harness: l.harness, path: t(l.path) })),
      kept: s.kept.map((k) => ({ harness: k.harness, path: t(k.path), reason: k.reason })),
      lockEntry: Boolean(s.locked),
      ...(results ? { status: results.get(s.name) || 'unchanged' } : {}),
    })),
    lockFiles: plan.lockFiles.map((l) => ({ path: t(l.absPath), removes: l.names })),
    errors: plan.errors.map((e) => ({ path: t(e.path), reason: e.reason })),
  };
}

/**
 * Remove the planned links, canonical directories and lock entries. `snapshot(paths)` runs once first
 * (the #259 backup) and throws to abort. Each tree is fingerprinted before the backup and removed only
 * if it is unchanged afterwards, entry by entry, never following a link.
 *
 * @feature config-writes
 * @boundary Deletes ~/.agents/skills/<name> trees and the harness skill links that point at them, and rewrites ~/.agents/.skill-lock.json atomically with mode 0600, after one pre-mutation backup; separate copies and foreign links are kept.
 * @param {ReturnType<typeof planSkillUninstall>} plan
 * @param {{ snapshot: (paths: string[]) => Promise<string | null>, signal?: AbortSignal | null, checkParents?: () => void }} opts
 */
export async function applySkillUninstallPlan(plan, opts) {
  const { treeIdentity, removeListedTree } = await import('./auto-backup.js');
  const paths = [
    ...plan.skills.flatMap((s) => [...s.links.map((l) => l.path), ...(s.canonical ? [s.canonical.path] : [])]),
    ...plan.lockFiles.map((l) => l.absPath),
  ];
  if (paths.length === 0) return { ok: plan.errors.length === 0, backupId: null, status: new Map(), errors: [] };
  const t = (p) => tilde(p, plan.home);
  const verifyPlannedLink = (l) => {
    const ls = lstatOrNull(l.path);
    if (!ls || !ls.isSymbolicLink()) {
      throw Object.assign(new Error(`${t(l.path)} is no longer a symbolic link; kept it`), { code: 'ECHANGED' });
    }
    if (l.parentReal) {
      const parentRes = resolveLocalPathSafe(path.dirname(l.path), { rejectProtectedAuth: false });
      if (!parentRes.ok || !parentRes.isDirectory || !sameFsPath(parentRes.path, l.parentReal)) {
        throw Object.assign(new Error(`${t(l.path)} parent changed after planning; kept it`), { code: 'ECHANGED' });
      }
    }
    if (typeof l.linkTarget === 'string') {
      let liveRaw = null;
      try {
        liveRaw = fs.readlinkSync(l.path);
      } catch {
        // Unreadable link target fails verification below.
      }
      if (liveRaw !== l.linkTarget) {
        throw Object.assign(new Error(`${t(l.path)} link target changed after planning; kept it`), { code: 'ECHANGED' });
      }
    }
  };
  const status = new Map();
  const errors = [];
  const plannedLinks = plan.skills.flatMap((s) => s.links);
  for (const l of plannedLinks) {
    try {
      verifyPlannedLink(l);
    } catch (err) {
      errors.push({ path: t(l.path), reason: String(err?.message || err).replaceAll(plan.home, '~') });
    }
  }
  if (errors.length > 0) return { ok: false, backupId: null, status, errors };
  const before = new Map();
  for (const p of paths.slice(0, paths.length - plan.lockFiles.length)) before.set(p, await treeIdentity(p));
  const backupId = await opts.snapshot(paths);
  const removeTree = async (p, linkSpec = null) => {
    const listed = [];
    const now = await treeIdentity(p, listed);
    if (!now || now !== before.get(p)) throw Object.assign(new Error(`${t(p)} changed after the backup; kept it`), { code: 'ECHANGED' });
    if (linkSpec) {
      verifyPlannedLink(linkSpec);
      if (listed.length !== 1 || listed[0].isDirectory) {
        throw Object.assign(new Error(`${t(p)} is no longer a symbolic link; kept it`), { code: 'ECHANGED' });
      }
    }
    opts.checkParents?.();
    removeListedTree(listed);
  };
  for (const s of plan.skills) {
    opts.signal?.throwIfAborted();
    let failed = false;
    // Links first: a link is never left pointing at a removed directory.
    const items = [
      ...s.links.map((l) => ({ path: l.path, linkSpec: l })),
      ...(s.canonical ? [{ path: s.canonical.path, linkSpec: null }] : []),
    ];
    for (const item of items) {
      try {
        await removeTree(item.path, item.linkSpec);
      } catch (err) {
        failed = true;
        errors.push({ path: t(item.path), reason: String(err?.message || err).replaceAll(plan.home, '~') });
        break;
      }
    }
    status.set(s.name, failed ? 'error' : s.canonical || s.links.length ? 'removed' : 'unchanged');
  }
  // A skill that could not be removed keeps its lock entry; the others lose theirs.
  const failedNames = new Set(plan.skills.filter((s) => status.get(s.name) === 'error').map((s) => s.name.toLowerCase()));
  const nameOf = new Map(plan.skills.map((s) => [s.name.toLowerCase(), s.name]));
  for (const lock of plan.lockFiles) {
    const drop = lock.names.filter((n) => !failedNames.has((lock.owner || n).toLowerCase()));
    if (drop.length === 0) continue;
    const next = drop.length === lock.names.length ? null : withoutLockNames(lock.doc, new Set(drop.map((n) => n.toLowerCase())));
    const content = next ? `${JSON.stringify(next, null, 2)}\n` : lock.content;
    const res = writeManagedFileAtomic(lock.anchor || plan.home, lock.absPath, content, {
      expectedHash: lock.expectedHash,
      mode: 0o600,
      preserveMode: false,
      tmpPrefix: '.hm-skill-lock',
      signal: opts.signal || null,
    });
    if (!res.ok) errors.push({ path: t(lock.absPath), reason: String(res.error || res.code || 'write failed').replaceAll(lock.absPath, t(lock.absPath)) });
    else for (const n of drop) status.set(nameOf.get(n.toLowerCase()) || n, 'removed');
  }
  return { ok: errors.length === 0 && plan.errors.length === 0, backupId, status, errors };
}
