import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyDirentSync } from './dirent-kind.js';
import { hermesAnchorFor, installedPluginSkillRoots, resolveSkillHermesHome } from './skill-roots.js';
import { resolveLocalPathSafe } from './ecosystem/shared.js';
import { redactSecretsText } from './redaction.js';
import { sanitizeText } from './text.js';
import { scanSkills } from './ecosystem/skills.js';
import { agentsSkillsDir, harnessSkillDirs, isSafeSkillName, planSkillLockRemoval, applySkillUninstallPlan } from './skill-uninstall.js';
import { snapshotBeforeMutation, treeIdentity } from './auto-backup.js';
import { normalizeFsPath } from './platform.js';
import { readFileUtf8Safe, writeManagedFileAtomic } from './sync/drift-store.js';
import { keepRecordContent, keptFile } from './skill-overlap.js';
import { fetchCatalogSkill, installCatalogSkill } from './skill-catalog-replacement.js';
import { realpathSafe, isPathInsideDir } from './fs-safe.js';
import { hasDistinctWorkspaceDir } from './wsl-workspace.js';

const same = (a, b) => Boolean(a && b) && normalizeFsPath(a) === normalizeFsPath(b);
const stat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });

function statIdentity(p) {
  const st = fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}` : '';
}

function rootsFor(opts) {
  const { homeDir, cwd } = opts;
  const hermesHome = opts.hermesHome !== undefined ? opts.hermesHome : resolveSkillHermesHome(opts);
  const roots = [{ id: 'universal', dir: agentsSkillsDir(opts) }, ...harnessSkillDirs({ ...opts, ...(hermesHome ? { hermesHome } : {}) })]
    .map((r) => ({ ...r, anchor: r.id === 'hermes' ? hermesAnchorFor(path.dirname(r.dir), homeDir) : homeDir }));
  for (const dir of installedPluginSkillRoots(homeDir)) roots.push({ id: 'claude-plugin', dir, anchor: homeDir });
  if (hasDistinctWorkspaceDir(cwd, homeDir, opts)) {
    for (const agent of ['agents', 'claude']) roots.push({ id: `workspace-${agent}`, dir: path.join(cwd, '.' + agent, 'skills'), anchor: cwd });
  }
  return roots;
}

function externalAllowedRoots(oldDir, linkPaths = []) {
  const extra = [];
  const check = resolveLocalPathSafe(oldDir, { rejectProtectedAuth: true });
  if (!check.ok || !check.isDirectory || !check.path) return extra;
  extra.push(check.path);
  for (const linkPath of linkPaths) {
    let raw;
    try {
      raw = fs.readlinkSync(linkPath).replace(/^\\\\\?\\/, '');
    } catch {
      continue;
    }
    const target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(path.dirname(linkPath), raw);
    const res = resolveLocalPathSafe(target, { rejectProtectedAuth: true });
    if (!res.ok || !res.path) continue;
    if (res.isDirectory && same(res.path, check.path)) extra.push(target);
    else if (res.isFile && same(path.dirname(res.path), check.path)) extra.push(path.dirname(target));
  }
  return extra;
}

function checkRoot(root, allowMissing = false) {
  const relative = path.relative(root.anchor, root.dir);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Skill root is outside the managed directory.');
  if (allowMissing) {
    let current = root.anchor;
    for (const part of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      const st = stat(current);
      if (!st) return;
      if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('Unsafe skill directory.');
    }
  }
  const expected = path.join(fs.realpathSync.native(root.anchor), relative);
  if (!same(realpathSafe(root.dir), expected)) throw new Error('Skill root changed or uses an indirect directory.');
}

// Enumerate aliases by their physical directory, including differently named junctions.
function removalFor(sk, opts) {
  const roots = rootsFor(opts);
  const realFile = sk.copyHashes[0].realPath;
  const physical = path.dirname(realFile);
  const targetName = path.basename(physical);
  const target = { name: targetName, canonical: null, links: [], kept: [], locked: false };
  const used = [];
  const visited = new Set();
  const lockDirs = new Map();
  for (const root of roots) {
    const resolved = resolveLocalPathSafe(root.dir, { rejectProtectedAuth: true });
    if (!resolved.ok || !resolved.isDirectory || visited.has(normalizeFsPath(resolved.path))) continue;
    const expected = path.join(realpathSafe(root.anchor) || root.anchor, path.relative(root.anchor, root.dir));
    if (!same(expected, resolved.path)) continue;
    visited.add(normalizeFsPath(resolved.path));
    for (const entry of fs.readdirSync(root.dir, { withFileTypes: true })) {
      const p = path.join(root.dir, entry.name);
      const kind = classifyDirentSync(entry, p);
      if (!kind.isDirectory && !kind.isSymbolicLink) continue;
      if (!same(resolveLocalPathSafe(p, { rejectProtectedAuth: true }).path, physical)) {
        if (kind.isDirectory) {
          const sf = path.join(p, 'SKILL.md');
          if (stat(sf)?.isSymbolicLink() && same(resolveLocalPathSafe(sf, { rejectProtectedAuth: true }).path, realFile)) {
            throw new Error('A SKILL.md file symlink cannot be removed safely.');
          }
        }
        continue;
      }
      checkRoot(root);
      if (root.id !== 'claude-plugin') {
        // A lock inside a skills directory owns its own entries. Ancestor
        // locks can be shared: only the canonical name owns those records.
        const dirs = [root.dir];
        if (entry.name === path.basename(physical)) {
          const parent = path.dirname(root.dir);
          const sharesName = roots.some((r) => r.dir !== root.dir && same(path.dirname(r.dir), parent) &&
            stat(path.join(r.dir, entry.name)) && !same(realpathSafe(path.join(r.dir, entry.name)), physical));
          if (!sharesName) dirs.push(parent);
          if (root.id === 'workspace-agents') dirs.push(root.anchor);
        }
        for (const dir of dirs) {
          if (!lockDirs.has(dir)) lockDirs.set(dir, { names: [], anchor: root.anchor });
          lockDirs.get(dir).names.push(entry.name);
        }
      }
      if (kind.isSymbolicLink) {
        let rawTarget = null;
        try {
          rawTarget = fs.readlinkSync(p);
        } catch {
          throw new Error('Could not verify skill symbolic link.');
        }
        target.links.push({ path: p, harness: root.id, linkTarget: rawTarget, parentReal: resolved.path });
      } else {
        target.canonical = { path: p, kind: 'dir' };
      }
      used.push(root);
    }
  }
  const plannedDirs = [...(target.canonical ? [target.canonical.path] : []), ...target.links.map((l) => l.path)];
  const matchesPlanned = (copyDir) => plannedDirs.some(
    (p) => same(p, copyDir) || (same(realpathSafe(path.dirname(p)), realpathSafe(path.dirname(copyDir))) && same(path.basename(p), path.basename(copyDir)))
  );
  for (const copy of sk.copyHashes) {
    if (!same(copy.realPath, realFile)) continue;
    const copyDir = path.dirname(copy.path);
    if (!matchesPlanned(copyDir)) throw new Error('An indirect or file-symlink skill entry cannot be changed safely.');
    if (target.canonical && same(copyDir, target.canonical.path) && stat(copy.path)?.isSymbolicLink()) {
      throw new Error('A SKILL.md file symlink cannot be removed safely.');
    }
  }
  if (!used.length) throw new Error('No managed skill directory or link matches this skill.');
  const lockFiles = [];
  for (const [dir, { names, anchor }] of lockDirs) {
    const tracked = planSkillLockRemoval(names, opts, [dir]);
    if (tracked.errors.length) throw new Error('A skill lockfile cannot be read.');
    lockFiles.push(...tracked.lockFiles.map((l) => ({ ...l, anchor, owner: targetName })));
  }
  return { removal: { home: opts.homeDir, skills: [target], lockFiles, errors: [] }, used };
}

function exactSkill(rows, id) {
  const matches = rows.flatMap((s) => [s, ...(s.largeCopies || [])]).filter((s) => (s.selector || s.id) === id);
  const dirName = matches[0]?.dir ? path.basename(matches[0].dir) : matches[0]?.id;
  if (matches.length !== 1 || !isSafeSkillName(dirName)) throw new Error('Select one installed skill by its exact directory name.');
  return matches[0];
}

function linkNeeded(dest, source, scheduledRemovals = null) {
  if (scheduledRemovals?.has(normalizeFsPath(dest))) return true;
  if (!stat(dest)) return true;
  if (same(realpathSafe(dest), realpathSafe(source))) return false;
  throw new Error('A replacement destination contains a different skill.');
}

function installInPlaceLinks(inPlaceLinks, source, roots, homeDir) {
  if (!inPlaceLinks.length) return true;
  if (!fs.statSync(path.join(source, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) return false;
  for (const p of inPlaceLinks) {
    const root = roots.find((r) => same(r.dir, path.dirname(p)));
    checkRoot({ anchor: root?.anchor || homeDir, dir: path.dirname(p) }, true);
    if (stat(p)) return false;
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    fs.symlinkSync(source, p, process.platform === 'win32' ? 'junction' : 'dir');
  }
  return true;
}

/**
 * @feature config-writes
 * @boundary Previews or applies an explicit Tier 2 skill action. Checks the pre-mutation backup before creating links, removing managed skill entries or writing an owner-only keep record.
 * @param {'remove'|'replace'|'keep'} action
 * @param {string} id
 * @param {string|null} alternative
 * @param {any} opts
 */
export async function actOnLargeSkill(action, id, alternative = null, opts = {}) {
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const cwd = opts.cwd === undefined ? process.cwd() : opts.cwd;
  const hermesHome = resolveSkillHermesHome(opts);
  const context = { ...opts, homeDir, cwd, hermesHome };
  const rows = scanSkills(context);
  const sk = exactSkill(rows, id);
  if (!sk.footprint?.bloated) throw new Error('This skill does not exceed the size guideline.');
  const realFile = sk.copyHashes[0].realPath;
  const dryRun = Boolean(opts.dryRun);
  const signature = createHash('sha256').update(realFile).update(String(sk.contentHash || await treeIdentity(realFile)));
  const checkPreview = (details) => {
    const planId = signature.update(JSON.stringify(details)).digest('hex');
    if (opts.expected && opts.expected.planId !== planId) throw new Error('The skill plan changed. Preview it again.');
    return planId;
  };
  const preview = { action, skill: id, dryRun, footprint: sk.footprint, backupId: null, ok: true };
  const physicalHome = realpathSafe(homeDir);
  const snapshot = async (paths, extraRoots = []) => {
    // Keep the configured backup profile. The scanner can return a Windows
    // long path for a file whose profile and lockfiles use a short home path.
    const extraAllowedRoots = [...new Set([...rootsFor(context).map((r) => r.dir), ...extraRoots])];
    if (physicalHome && !same(physicalHome, homeDir)) extraAllowedRoots.push(physicalHome);
    const saved = await (opts.snapshot || snapshotBeforeMutation)(`skill-${action}`, paths, {
      homeDir, signal: opts.signal, extraAllowedRoots, ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
    });
    opts.signal?.throwIfAborted();
    if (!saved.ok || !saved.backupId) throw new Error('Pre-mutation backup failed. The skill action stopped.');
    preview.backupId = saved.backupId;
    return saved.backupId;
  };
  if (action === 'keep') {
    const file = keptFile(homeDir, realFile);
    const existingKeep = readFileUtf8Safe(file, { allowSymlink: false });
    if (!existingKeep.ok) throw new Error('Could not read the existing keep record.');
    const expectedKeepHash = existingKeep.exists ? existingKeep.sha256 : null;
    const keepText = keepRecordContent(realFile, sk);
    if (!keepText) throw new Error('This skill file is too large or unreadable to save a verified keep record.');
    const keepStat = statIdentity(realFile);
    const planId = checkPreview([action, sk.keptLarge, expectedKeepHash, keepText, keepStat]);
    if (!dryRun && !sk.keptLarge) {
      const managedRoots = [...rootsFor(context).map((r) => r.dir), homeDir, ...(physicalHome ? [physicalHome] : [])];
      if (managedRoots.some((r) => isPathInsideDir(realFile, r))) {
        await snapshot([realFile, file]);
      } else {
        const keepTarget = stat(sk.dir)?.isSymbolicLink() ? sk.dir : sk.path;
        await snapshot([keepTarget, file], externalAllowedRoots(path.dirname(realFile), [keepTarget]));
      }
      if (!same(realpathSafe(sk.path), realFile) || statIdentity(realFile) !== keepStat || keepRecordContent(realFile, sk) !== keepText) {
        throw new Error('The selected skill changed. Preview it again.');
      }
      checkRoot({ anchor: homeDir, dir: path.dirname(file) }, true);
      const result = writeManagedFileAtomic(homeDir, file, keepText, { expectedHash: expectedKeepHash, mode: 0o600 });
      if (!result.ok) throw new Error('Could not save the keep record.');
    }
    return { ...preview, planId };
  }
  if (action !== 'remove' && action !== 'replace') throw new Error('Unknown skill action.');
  function installationDir(row) {
    const real = resolveLocalPathSafe(row.dir, { rejectProtectedAuth: true });
    const file = row.copyHashes[0].realPath;
    if (!real.isDirectory || !same(path.join(real.path, 'SKILL.md'), file)) {
      throw new Error('The skill file points outside its installation directory.');
    }
    return real.path;
  }
  const oldDir = installationDir(sk);
  const { removal, used } = removalFor(sk, context);
  const old = removal.skills[0];
  const scheduledRemovals = new Set(
    [...(old.canonical ? [old.canonical.path] : []), ...old.links.map((l) => l.path)].map((p) => normalizeFsPath(p))
  );
  const choice = action === 'replace' && sk.alternatives?.find((a) => a.id === alternative);
  if (action === 'replace' && !choice) throw new Error('Select a suggested leaner skill.');
  const universal = agentsSkillsDir(context);
  const source = !choice ? null : choice.kind === 'catalog' ? path.join(universal, choice.name)
    : installationDir(exactSkill(rows, choice.id));
  if (source && isPathInsideDir(source, oldDir)) throw new Error('The replacement is inside the skill being removed.');
  const targets = choice ? [...new Set(used.map((r) => path.join(r.id === 'claude-plugin' ? path.join(homeDir, '.claude', 'skills') : r.dir, choice.name)))] : [];
  function checkDestinations() {
    used.forEach((root) => checkRoot(root));
    for (const l of removal.lockFiles) checkRoot({ anchor: l.anchor || homeDir, dir: path.dirname(l.absPath) });
    if (choice?.kind === 'catalog') {
      checkRoot({ anchor: homeDir, dir: universal }, true);
      if (stat(source)) throw new Error('Catalog destination is unavailable.');
    } else if (source && !fs.statSync(path.join(source, 'SKILL.md')).isFile()) throw new Error('The replacement skill changed.');
    for (const dest of targets) {
      const anchor = used.find((r) => same(r.dir, path.dirname(dest)))?.anchor || homeDir;
      checkRoot({ anchor, dir: path.dirname(dest) }, true);
    }
    return targets.filter((p) => !same(p, source) && linkNeeded(p, source, scheduledRemovals));
  }
  checkDestinations();
  const roots = rootsFor(context);
  const display = (p) => {
    const root = roots.find((r) => same(r.dir, path.dirname(p)));
    const leaf = redactSecretsText(sanitizeText(path.basename(p)));
    return root ? `${root.id}/${leaf}` : leaf;
  };
  const planId = checkPreview([action, old.canonical, old.links, removal.lockFiles.map((l) => l.expectedHash),
    await Promise.all([...(old.canonical ? [old.canonical.path] : []), ...old.links.map((l) => l.path)].map((p) => treeIdentity(p))),
    source, choice?.kind === 'installed' ? await treeIdentity(source) : null, targets]);
  const report = { ...preview, planId, replacement: choice || null, canonical: old.canonical ? display(old.canonical.path) : null,
    removeLinks: old.links.map((l) => display(l.path)), linkTo: targets.map(display), lockFiles: removal.lockFiles.map((l) => path.basename(l.absPath)) };
  if (dryRun) return report;
  const files = choice?.kind === 'catalog' ? await (opts.download || fetchCatalogSkill)(choice.id, opts.signal, opts.fetchFn) : null;
  const kept = keptFile(homeDir, realFile);
  const hasKept = Boolean(stat(kept)?.isFile() && !stat(kept)?.isSymbolicLink());
  const backupExtraRoots = [
    ...removal.lockFiles.map((l) => path.dirname(l.absPath)),
    ...externalAllowedRoots(oldDir, old.links.map((l) => l.path)),
  ];
  let inPlaceLinks = [];
  const applied = await applySkillUninstallPlan(removal, {
    signal: opts.signal,
    snapshot: async (paths) => {
      const backupId = await snapshot(hasKept ? [...paths, kept] : paths, backupExtraRoots);
      await actOnLargeSkill(action, id, alternative, { ...context, dryRun: true, expected: report });
      const links = checkDestinations();
      const preRemoveLinks = links.filter((p) => !scheduledRemovals.has(normalizeFsPath(p)));
      inPlaceLinks = links.filter((p) => scheduledRemovals.has(normalizeFsPath(p)));
      if (!same(realpathSafe(sk.path), realFile)) throw new Error('The selected skill changed.');
      let undoInstall;
      const created = [];
      try {
        if (files) {
          fs.mkdirSync(universal, { recursive: true, mode: 0o700 });
          checkRoot({ anchor: homeDir, dir: universal });
          undoInstall = installCatalogSkill(universal, source, files);
        }
        for (const p of preRemoveLinks) {
          fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
          fs.symlinkSync(source, p, process.platform === 'win32' ? 'junction' : 'dir');
          created.push(p);
        }
      } catch (err) {
        for (const p of created.reverse()) {
          const root = roots.find((r) => same(r.dir, path.dirname(p)));
          if (root) checkRoot(root);
          if (stat(p)?.isSymbolicLink() && same(realpathSafe(p), realpathSafe(source))) fs.unlinkSync(p);
        }
        undoInstall?.();
        throw new Error(`Could not prepare the replacement (backup ${backupId}).`, { cause: err });
      }
      return backupId;
    },
    checkParents: () => used.forEach((root) => checkRoot(root)),
  });
  const removedOk = applied.status.get(old.name) === 'removed';
  if (removedOk) {
    try {
      if (!installInPlaceLinks(inPlaceLinks, source, roots, homeDir)) {
        return { ...report, ok: false, backupId: applied.backupId, error: 'Could not link the replacement in place. Check the backup to restore.' };
      }
    } catch {
      return { ...report, ok: false, backupId: applied.backupId, error: 'Could not link the replacement in place. Check the backup to restore.' };
    }
    if (applied.ok && hasKept) {
      try {
        checkRoot({ anchor: homeDir, dir: path.dirname(kept) });
        if (stat(kept)?.isFile() && !stat(kept)?.isSymbolicLink()) fs.unlinkSync(kept);
      } catch {
        return { ...report, ok: false, backupId: applied.backupId, error: 'Skill updated, but could not clear its keep record. Check the backup if needed.' };
      }
    }
  }
  return { ...report, ok: applied.ok, backupId: applied.backupId,
    ...(applied.ok ? {} : { error: 'A skill entry changed or could not be removed. Check the backup and preview the remaining changes.' }) };
}
