// `hm install skill-*` (#617): after `skills add` puts a skill in the canonical store
// (`~/.agents/skills/<name>`), link it into every selected skill-capable harness.
// Missing harness copies get a new junction/symlink (or copy); stale copies go through the #583
// drift resolver, which takes the #259 pre-mutation backup before it replaces anything.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lstatSafe, readRegularFileNoFollowSafe, realpathSafe } from './fs-safe.js';
import { normalizeFsPath } from './platform.js';
import { resolveLocalPathSafe } from './ecosystem/shared.js';
import { resolveSkillHermesHome } from './skill-roots.js';
import { getAllowedSkillRootSpecs } from './doctor/skill-tree.js';
import { verifyNoSymlinkedAncestors } from './doctor/fixers/shared.js';
import { parseSafeSkillRepo, parseSafeSkillSelector } from './registry.js';
import { isWindowsReservedDeviceName } from './win-device-names.js';

/** Skill roots that `hm install` links into. Every root is also a #583 trusted skill root. */
export const SKILL_INSTALL_TARGETS = Object.freeze([
  Object.freeze({ id: 'claude', label: 'Claude Code', rel: ['.claude', 'skills'], detect: ['.claude'], scanIds: ['claude'] }),
  Object.freeze({ id: 'codex', label: 'Codex CLI', rel: ['.codex', 'skills'], detect: ['.codex'], scanIds: ['codex'] }),
  Object.freeze({ id: 'antigravity', label: 'Antigravity', rel: ['.gemini', 'antigravity', 'skills'], detect: ['.gemini', 'antigravity'], scanIds: ['agy', 'antigravity'] }),
  Object.freeze({ id: 'cursor', label: 'Cursor', rel: ['.cursor', 'skills'], detect: ['.cursor'], scanIds: ['cursor'] }),
  Object.freeze({ id: 'opencode', label: 'OpenCode', rel: ['.config', 'opencode', 'skills'], detect: ['.config', 'opencode'], scanIds: ['opencode'] }),
  Object.freeze({ id: 'hermes', label: 'Hermes', rel: ['.hermes', 'skills'], detect: ['.hermes'], scanIds: ['hermes'] }),
]);

export const SKILL_INSTALL_HARNESS_IDS = Object.freeze(SKILL_INSTALL_TARGETS.map((t) => t.id));

const ALIASES = new Map([
  ...SKILL_INSTALL_HARNESS_IDS.map((id) => /** @type {[string, string]} */ ([id, id])),
  ['claude-code', 'claude'],
  ['codex-cli', 'codex'],
  ['agy', 'antigravity'],
]);

const SAFE_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_LOCK_BYTES = 4 * 1024 * 1024;

const homeOf = (opts) => path.resolve(opts?.homeDir || os.homedir());
const platformOf = (opts) => (typeof opts?.platform === 'string' ? opts.platform : process.platform);
const isSafeSkillName = (name) =>
  typeof name === 'string' && SAFE_SKILL_NAME_RE.test(name) && !name.includes('..') && !isWindowsReservedDeviceName(name);

/** Absolute skill root of a harness. Hermes honors `HERMES_HOME` or `%LOCALAPPDATA%\hermes` on Windows. */
function rootOf(t, opts) {
  if (t.id === 'hermes') {
    const hermesHome = resolveSkillHermesHome(opts);
    return hermesHome ? path.join(hermesHome, 'skills') : null;
  }
  return path.join(homeOf(opts), ...t.rel);
}

/** Replace the home directory with `~` so output never names the user. */
function display(p, home) {
  const abs = path.resolve(p);
  const rel = path.relative(home, abs);
  if (rel === '') return '~';
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return `~/${rel.split(path.sep).join('/')}`;
  return abs;
}

const scrub = (text, home) => {
  const str = String(text ?? '');
  return home ? str.split(home).join('~') : str;
};

/**
 * Parse a `--harnesses` list for skills. Accepts ids and the aliases `claude-code`, `codex-cli`, `agy`.
 *
 * @param {string | null | undefined} raw
 * @returns {{ ids: string[], unknown: string[] }}
 */
export function parseSkillHarnessList(raw) {
  const ids = [];
  const unknown = [];
  for (const part of String(raw || '').split(',')) {
    const key = part.trim().toLowerCase();
    if (!key) continue;
    const id = ALIASES.get(key);
    if (!id) unknown.push(part.trim());
    else if (!ids.includes(id)) ids.push(id);
  }
  return { ids, unknown };
}

/**
 * Skill-capable harnesses, each marked `detected` when its CLI is installed or its home directory
 * or skill root exists. Paths are shown as `~/...`.
 *
 * @param {{ homeDir?: string, platform?: string, localAppDataDir?: string, installedHarnessIds?: Iterable<string> }} [opts]
 */
export function detectSkillInstallHarnesses(opts = {}) {
  const home = homeOf(opts);
  const installed = new Set([...(opts.installedHarnessIds || [])].map((id) => String(id).toLowerCase()));
  return SKILL_INSTALL_TARGETS.map((t) => {
    const root = rootOf(t, opts);
    if (!root) {
      return { id: t.id, label: t.label, path: 'remote (unsupported)', detected: false };
    }
    const detected =
      t.scanIds.some((id) => installed.has(id)) ||
      Boolean(lstatSafe(root)) ||
      Boolean(lstatSafe(t.id === 'hermes' ? path.dirname(root) : path.join(home, ...t.detect)));
    return { id: t.id, label: t.label, path: display(root, home), detected };
  });
}

/** Lower-case `owner/repo` of a lock `source`/`sourceUrl` value, or null. */
function repoKey(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw
    .trim()
    .toLowerCase()
    .replace(/^git\+/, '')
    .replace(/^(?:https?:\/\/|ssh:\/\/git@|git@)?(?:www\.)?github\.com[/:]/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
    .match(/^([a-z0-9_.-]+)\/([a-z0-9_.-]+)$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Skill names that the canonical `skills` lockfile records for `owner/repo`. */
function lockedSkillNames(home, wantRepo) {
  const names = [];
  for (const file of ['.skill-lock.json', '.skills-lock.json', 'skills-lock.json']) {
    const read = readRegularFileNoFollowSafe(path.join(home, '.agents', file), { maxBytes: MAX_LOCK_BYTES });
    if (read.status !== 'ok' || read.truncated) continue;
    let parsed;
    try {
      parsed = JSON.parse(read.raw);
    } catch {
      continue;
    }
    const container = parsed?.skills && typeof parsed.skills === 'object' ? parsed.skills : null;
    if (!container) continue;
    const entries = Array.isArray(container)
      ? container.map((v) => /** @type {[string, any]} */ ([v?.name, v]))
      : Object.entries(container);
    for (const [name, val] of entries) {
      if (!isSafeSkillName(name) || !val || typeof val !== 'object') continue;
      if ([val.source, val.sourceUrl, val.repo].some((s) => repoKey(s) === wantRepo) && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

/**
 * Names of the skills a catalog skill entry installs into `~/.agents/skills`.
 * A selector (`owner/repo@skill` or `skillSelector`) names one skill. A whole-repo install uses the
 * lockfile records for that repo, else the catalog `skillIds`.
 *
 * @param {any} entry
 * @param {{ homeDir?: string }} [opts]
 * @returns {string[]}
 */
export function resolveCatalogSkillNames(entry, opts = {}) {
  const parsed = parseSafeSkillRepo(entry?.skillRepo);
  const selector = parsed?.skill || (entry?.skillSelector != null ? parseSafeSkillSelector(entry.skillSelector) : null);
  if (selector) return isSafeSkillName(selector) ? [selector] : [];
  const repo = parsed ? repoKey(parsed.slug || parsed.url) : null;
  const locked = repo ? lockedSkillNames(homeOf(opts), repo) : [];
  if (locked.length > 0) return locked.sort();
  return (Array.isArray(entry?.skillIds) ? entry.skillIds : []).filter(isSafeSkillName);
}

function scanRecordFor(skill, dir) {
  const want = normalizeFsPath(dir);
  for (const rec of Array.isArray(skill?.copyHashes) ? skill.copyHashes : []) {
    if (!rec || typeof rec.path !== 'string') continue;
    const recDir = path.basename(rec.path).toLowerCase() === 'skill.md' ? path.dirname(rec.path) : rec.path;
    if (normalizeFsPath(recDir) === want) return rec;
  }
  return null;
}

function canonicalInfo(name, skill, opts) {
  const home = homeOf(opts);
  const dir = path.join(home, '.agents', 'skills', name);
  const lst = lstatSafe(dir);
  const real = lst ? realpathSafe(dir) : null;
  const present = Boolean(lst?.isDirectory() && !lst.isSymbolicLink() && real && lstatSafe(path.join(dir, 'SKILL.md'))?.isFile());
  const rec = present ? scanRecordFor(skill, dir) : null;
  return {
    dir,
    real,
    present,
    record: rec,
    path: display(dir, home),
    version: rec?.version || null,
    lockVersion: rec?.installedVersion || null,
  };
}

const linkTypeOf = (lst, platform) => (lst?.isSymbolicLink() ? (platform === 'win32' ? 'junction' : 'symlink') : 'shared-root');

function isHermesHomeSafe(hermesHome, home, platform) {
  if (!hermesHome) return false;
  const absHermes = path.resolve(hermesHome);
  const absHome = path.resolve(home);
  const relToHome = path.relative(absHome, absHermes);
  const insideHome = relToHome === '' || (!relToHome.startsWith('..') && !path.isAbsolute(relToHome));
  if (insideHome) {
    let existing = absHermes;
    while (!lstatSafe(existing) && normalizeFsPath(existing) !== normalizeFsPath(absHome) && path.dirname(existing) !== existing) {
      existing = path.dirname(existing);
    }
    if (lstatSafe(existing)?.isSymbolicLink()) return false;
    return verifyNoSymlinkedAncestors(absHome, existing, 'Hermes home', platform).ok;
  }
  let existing = absHermes;
  const fsRoot = path.parse(existing).root;
  while (!lstatSafe(existing) && normalizeFsPath(existing) !== normalizeFsPath(fsRoot) && path.dirname(existing) !== existing) {
    existing = path.dirname(existing);
  }
  const res = resolveLocalPathSafe(existing, { rejectProtectedAuth: true });
  if (!res.ok || !res.isDirectory) return false;
  const parts = path.relative(fsRoot, existing).split(path.sep).filter(Boolean);
  let cur = fsRoot;
  for (const part of parts) {
    cur = path.join(cur, part);
    const st = lstatSafe(cur);
    if (!st) return false;
    if (st.isSymbolicLink()) {
      const isDarwinSystemAlias = platform === 'darwin' && (cur === '/var' || cur === '/tmp');
      if (!isDarwinSystemAlias) return false;
    }
  }
  return true;
}

/**
 * Plan how each skill reaches each harness. Pure with respect to disk writes.
 *
 * Target `status`: `link` (nothing there yet), `present` (already the canonical copy: a link to it,
 * a shared root, or an identical copy under `--strategy copy`), `replace` (an identical or strictly
 * older plain copy), `conflict` (local edits, a newer or unversioned copy, or a link elsewhere; kept
 * unless forced), `blocked` (cannot be replaced safely), `pending` (dry run before the install).
 *
 * @param {string[]} names
 * @param {string[]} harnessIds
 * @param {{ homeDir?: string, platform?: string, localAppDataDir?: string, hermesHome?: string, strategy?: 'link'|'copy',
 *   preview?: boolean, skills?: any[], fixers?: any }} opts
 */
export async function planSkillHarnessLinks(names, harnessIds, opts = {}) {
  const home = homeOf(opts);
  const platform = platformOf(opts);
  const strategy = opts.strategy === 'copy' ? 'copy' : 'link';
  const fixers = opts.fixers || (await import('./doctor-fixers.js'));
  const hermesHome = resolveSkillHermesHome(opts);
  const hermesHomeSafe = isHermesHomeSafe(hermesHome, home, platform);
  const hermesSkillsDir = hermesHome && hermesHomeSafe ? path.join(hermesHome, 'skills') : null;
  const skills = Array.isArray(opts.skills)
    ? opts.skills
    : (await import('./ecosystem/skills.js')).scanSkills({
        home,
        hermesHome,
        cwd: home,
        ...(opts.localAppDataDir ? { localAppData: opts.localAppDataDir } : {}),
      });
  const fixOpts = {
    homeDir: home,
    platform,
    strategy,
    ...(hermesSkillsDir ? { allowedSkillRoots: [hermesSkillsDir] } : {}),
    ...(opts.localAppDataDir ? { localAppDataDir: opts.localAppDataDir } : {}),
  };
  const targets = SKILL_INSTALL_TARGETS.filter((t) => harnessIds.includes(t.id));
  const out = [];
  for (const name of names.filter(isSafeSkillName)) {
    const skill = skills.find((s) => String(s?.name || '').toLowerCase() === name.toLowerCase()) || null;
    const canon = canonicalInfo(name, skill, opts);
    const rows = [];
    for (const t of targets) {
      const rootDir = rootOf(t, opts);
      if (!rootDir) {
        rows.push({ id: t.id, label: t.label, path: 'remote (unsupported)', status: 'blocked', reason: 'HERMES_HOME points to an unsupported remote path', version: null, _dir: null, _plan: null, _relink: false });
        continue;
      }
      const dir = path.join(rootDir, name);
      const row = { id: t.id, label: t.label, path: display(dir, home), status: 'link', reason: '', version: null, _dir: dir, _plan: null, _relink: false };
      rows.push(row);
      if (t.id === 'hermes' && !hermesHomeSafe) {
        Object.assign(row, { status: 'blocked', reason: 'Hermes home uses a symbolic link' });
        continue;
      }
      if (!canon.present) {
        Object.assign(row, opts.preview ? { status: 'pending', reason: 'linked after the install' } : { status: 'blocked', reason: `no canonical copy at ${canon.path}` });
        continue;
      }
      const lst = lstatSafe(dir);
      if (!lst) {
        row.reason = strategy === 'link' ? `new ${platform === 'win32' ? 'junction' : 'symlink'} to ${canon.path}` : `new copy of ${canon.path}`;
        continue;
      }
      const real = realpathSafe(dir);
      if (real && normalizeFsPath(real) === normalizeFsPath(canon.real)) {
        Object.assign(row, { status: 'present', reason: 'already resolves to the canonical copy', linkType: linkTypeOf(lst, platform), version: canon.version });
        continue;
      }
      if (lst.isSymbolicLink()) {
        let relinkTarget = null;
        try {
          relinkTarget = fs.readlinkSync(dir);
        } catch {
          // Unreadable link target is recorded as null and refused on apply if link verification fails.
        }
        Object.assign(row, {
          status: 'conflict',
          reason: real ? 'links to a different directory' : 'is a broken link',
          _relink: true,
          _relinkTarget: relinkTarget,
          _relinkParentReal: realpathSafe(path.dirname(dir)),
        });
        continue;
      }
      if (!lst.isDirectory()) {
        Object.assign(row, { status: 'blocked', reason: 'is not a directory' });
        continue;
      }
      const copyRec = scanRecordFor(skill, dir);
      row.version = copyRec?.version || null;
      const canonRec = canon.record || { path: path.join(canon.dir, 'SKILL.md') };
      const item = { kind: 'skill-override', key: `skill-install:${name}:${t.id}`, skill: { name, copyHashes: [canonRec, copyRec || { path: path.join(dir, 'SKILL.md') }] } };
      const plan = fixers.planSkillDriftResolution(item, { ...fixOpts, source: canon.dir, confirmAmbiguous: true });
      if (plan.status === 'noop') {
        Object.assign(row, { status: 'present', reason: 'identical copy', linkType: 'copy' });
      } else if (plan.status !== 'planned') {
        const why = plan.copies?.find((c) => c.reason)?.reason || plan.error || plan.reason || 'cannot be compared safely';
        Object.assign(row, { status: 'blocked', reason: scrub(why, home) });
      } else {
        const pt = plan.targets[0];
        row._plan = plan;
        if (pt.identical) Object.assign(row, { status: 'replace', reason: 'identical copy' });
        else if (pt.olderVersion) Object.assign(row, { status: 'replace', reason: `older copy (${pt.version} < ${plan.canonical.version})` });
        else
          Object.assign(row, {
            status: 'conflict',
            reason: pt.newerVersion
              ? `newer copy (${pt.version} > ${plan.canonical.version})`
              : 'differs from the canonical copy with an equal or unknown version (local edits?)',
          });
      }
    }
    out.push({ name, canonical: { path: canon.path, present: canon.present, version: canon.version, lockVersion: canon.lockVersion }, targets: rows });
  }
  return { ok: true, strategy, home, platform, hermesHome, skills: out, _fixOpts: fixOpts };
}

/** Plan without internal fields, for `--json` and previews. */
export function publicSkillPlan(plan) {
  return {
    strategy: plan.strategy,
    skills: plan.skills.map((s) => ({
      name: s.name,
      canonical: s.canonical,
      harnesses: s.targets.map(publicRow),
    })),
  };
}

function publicRow(r) {
  const { _dir, _plan, _relink, _relinkTarget, _relinkParentReal, ...rest } = r;
  return rest;
}

/**
 * Apply a plan: one #259 backup for every replaced copy, then new links. Conflicts are replaced
 * only when `forceKeys` holds `<skill>:<harness>` (or `force` is true); a backup failure replaces nothing.
 *
 * @param {any} plan from planSkillHarnessLinks
 * @param {{ force?: boolean, forceKeys?: Set<string>, createBackup?: Function, configDir?: string, backupDir?: string, fixers?: any }} [opts]
 * @feature config-writes
 * @boundary Links catalog skills into harness skill roots; replaced copies are backed up first.
 */
export async function applySkillHarnessLinks(plan, opts = {}) {
  const fixers = opts.fixers || (await import('./doctor-fixers.js'));
  const forced = (s, r) => Boolean(opts.force || opts.forceKeys?.has(`${s.name}:${r.id}`));
  const fixOpts = {
    ...plan._fixOpts,
    action: 'install',
    ...(opts.createBackup ? { createBackup: opts.createBackup } : {}),
    ...(opts.configDir ? { configDir: opts.configDir } : {}),
    ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
  };
  const rows = plan.skills.flatMap((s) => s.targets.map((r) => ({ s, r })));
  const replace = rows.filter(({ s, r }) => r._plan && (r.status === 'replace' || (r.status === 'conflict' && forced(s, r))));
  let backupId = null;
  const results = new Map();
  const appliedByDir = new Map();
  if (replace.length > 0) {
    const uniqueReplace = [];
    const groupedReplace = new Map();
    for (const entry of replace) {
      const key = entry.r._dir ? normalizeFsPath(path.resolve(entry.r._dir)) : null;
      if (key && groupedReplace.has(key)) {
        groupedReplace.get(key).push(entry.r);
      } else {
        uniqueReplace.push({ key, row: entry.r });
        if (key) groupedReplace.set(key, [entry.r]);
      }
    }
    const applied = await fixers.applySkillDriftResolutions(uniqueReplace.map(({ row }) => row._plan), fixOpts);
    backupId = applied.backupId || null;
    uniqueReplace.forEach(({ key, row }, i) => {
      const res = applied.results[i];
      const outcome = res?.ok
        ? { status: 'replaced', reason: `${row.reason}; replaced${backupId ? ` (backup: ${backupId})` : ''}`, linkType: plan.strategy === 'copy' ? 'copy' : plan.platform === 'win32' ? 'junction' : 'symlink' }
        : { status: 'error', reason: scrub(res?.error || 'replace failed', plan.home) };
      if (key) appliedByDir.set(key, outcome);
      for (const targetRow of key ? groupedReplace.get(key) : [row]) {
        results.set(targetRow, outcome);
      }
    });
  }
  for (const { s, r } of rows) {
    if (results.has(r)) continue;
    if (r.status === 'link' || (r.status === 'conflict' && r._relink && forced(s, r))) {
      const dirKey = r._dir ? normalizeFsPath(path.resolve(r._dir)) : null;
      if (dirKey && appliedByDir.has(dirKey)) {
        results.set(r, appliedByDir.get(dirKey));
        continue;
      }
      const canonDir = path.join(plan.home, '.agents', 'skills', s.name);
      if (r.id === 'hermes' && !isHermesHomeSafe(path.dirname(path.dirname(path.resolve(r._dir))), plan.home, plan.platform)) {
        results.set(r, { status: 'error', reason: 'Hermes home uses a symbolic link' });
        continue;
      }
      if (r._relink) {
        const parentDir = path.dirname(path.resolve(r._dir));
        const rootNorm = normalizeFsPath(parentDir);
        const spec = getAllowedSkillRootSpecs(plan._fixOpts).find(
          (sp) => normalizeFsPath(path.resolve(sp.rootPath)) === rootNorm
        );
        if (!spec) {
          results.set(r, { status: 'error', reason: scrub(`Refusing a skill link outside known skill roots (${r._dir})`, plan.home) });
          continue;
        }
        const parentCheck = verifyNoSymlinkedAncestors(spec.anchor, parentDir, 'skill root', plan.platform);
        const liveParentReal = realpathSafe(parentDir);
        const liveLst = lstatSafe(r._dir);
        let liveTarget = null;
        if (liveLst?.isSymbolicLink()) {
          try {
            liveTarget = fs.readlinkSync(r._dir);
          } catch {
            // Unreadable link target fails the identity check below and keeps the entry intact.
          }
        }
        if (
          !parentCheck.ok ||
          !liveParentReal ||
          !r._relinkParentReal ||
          normalizeFsPath(liveParentReal) !== normalizeFsPath(r._relinkParentReal) ||
          !liveLst?.isSymbolicLink() ||
          typeof r._relinkTarget !== 'string' ||
          typeof liveTarget !== 'string' ||
          liveTarget !== r._relinkTarget
        ) {
          results.set(r, { status: 'error', reason: 'existing link changed before replacement; kept it' });
          continue;
        }
        try {
          // A link holds no data; it is removed only after re-verifying its parent and link identity.
          fs.unlinkSync(r._dir);
        } catch (err) {
          results.set(r, { status: 'error', reason: `cannot remove the old link: ${err?.code || err?.message || err}` });
          continue;
        }
      }
      const made = fixers.createSkillHarnessLink(canonDir, r._dir, plan._fixOpts);
      const outcome = made.ok
        ? { status: 'linked', reason: r._relink ? 'replaced a link to another directory' : r.reason, linkType: made.linkType }
        : { status: 'error', reason: scrub(made.error, plan.home) };
      if (dirKey) appliedByDir.set(dirKey, outcome);
      results.set(r, outcome);
    }
  }
  const skills = plan.skills.map((s) => ({
    ...s,
    targets: s.targets.map((r) => ({ ...r, ...results.get(r) })),
  }));
  const ok = skills.every((s) => s.targets.every((r) => r.status !== 'error' && r.status !== 'blocked'));
  return { ...plan, ok, backupId, skills };
}

/**
 * Re-scan after the writes: each harness is `configured` when its entry resolves to the canonical
 * copy (or is an identical copy), and each skill reports whether `hm skills` still sees version drift.
 *
 * @param {any} applied from applySkillHarnessLinks
 * @param {{ skills?: any[], fixers?: any, localAppDataDir?: string }} [opts]
 */
export async function verifySkillHarnessLinks(applied, opts = {}) {
  const names = applied.skills.map((s) => s.name);
  const ids = [...new Set(applied.skills.flatMap((s) => s.targets.map((r) => r.id)))];
  const hermesOpt = applied.hermesHome !== undefined ? { hermesHome: applied.hermesHome } : {};
  const scanned = Array.isArray(opts.skills)
    ? opts.skills
    : (await import('./ecosystem/skills.js')).scanSkills({ home: applied.home, ...hermesOpt, cwd: applied.home, ...(opts.localAppDataDir ? { localAppData: opts.localAppDataDir } : {}) });
  const fresh = await planSkillHarnessLinks(names, ids, {
    homeDir: applied.home,
    platform: applied.platform,
    strategy: applied.strategy,
    ...hermesOpt,
    skills: scanned,
    ...(opts.localAppDataDir ? { localAppDataDir: opts.localAppDataDir } : {}),
    ...(opts.fixers ? { fixers: opts.fixers } : {}),
  });
  return {
    strategy: applied.strategy,
    backupId: applied.backupId || null,
    skills: applied.skills.map((s, i) => {
      const now = fresh.skills[i];
      const sk = scanned.find((x) => String(x?.name || '').toLowerCase() === s.name.toLowerCase());
      return {
        name: s.name,
        canonical: now.canonical,
        versionDrift: Boolean(sk?.versionMismatch || sk?.isOverride),
        harnesses: s.targets.map((r, j) => {
          const cur = now.targets[j];
          const configured = cur.status === 'present';
          return { ...publicRow(r), configured, ...(configured ? { version: now.canonical.version } : {}), ...(configured && cur.linkType ? { linkType: cur.linkType } : {}) };
        }),
      };
    }),
  };
}

/**
 * TUI Discover path: link the installed skills into `harnessIds` without prompting. Conflicts are kept.
 *
 * @param {any} entry
 * @param {string[]} harnessIds
 * @param {{ onLine?: (line: string, isErr: boolean) => void, homeDir?: string, strategy?: 'link'|'copy', createBackup?: Function, skills?: any[], fixers?: any }} [opts]
 */
export async function runSkillHarnessLink(entry, harnessIds, opts = {}) {
  const onLine = opts.onLine || (() => {});
  const names = resolveCatalogSkillNames(entry, opts.homeDir ? { homeDir: opts.homeDir } : {});
  if (names.length === 0 || harnessIds.length === 0) return { ok: true, skills: [] };
  onLine(`\n=== Linking ${names.length} skill${names.length === 1 ? '' : 's'} into ${harnessIds.join(', ')} ===`, false);
  try {
    const plan = await planSkillHarnessLinks(names, harnessIds, { ...opts, strategy: opts.strategy || 'link' });
    const applied = await applySkillHarnessLinks(plan, { ...(opts.createBackup ? { createBackup: opts.createBackup } : {}), ...(opts.fixers ? { fixers: opts.fixers } : {}) });
    const verified = await verifySkillHarnessLinks(applied, opts);
    for (const s of verified.skills) {
      for (const h of s.harnesses) onLine(`${s.name} → ${h.label}: ${h.status} (${h.path}${h.reason ? `: ${h.reason}` : ''})`, h.status === 'error');
    }
    if (verified.skills.some((s) => s.harnesses.some((h) => h.status === 'conflict'))) {
      onLine(`Kept copies marked "conflict". Run 'hm install ${entry.id} --force' to replace them (backup first).`, false);
    }
    return { ok: applied.ok, skills: verified.skills };
  } catch (err) {
    onLine(String(err?.message || err), true);
    return { ok: false, skills: [] };
  }
}
