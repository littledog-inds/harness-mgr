import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installedPluginSkillRoots } from './skill-roots.js';
import { resolveLocalPathSafe } from './ecosystem/shared.js';
import { redactSecretsText } from './redaction.js';
import { sanitizeText } from './text.js';
import { scanSkills } from './ecosystem/skills.js';
import { agentsSkillsDir, harnessSkillDirs, isSafeSkillName, planSkillLockRemoval, applySkillUninstallPlan } from './skill-uninstall.js';
import { snapshotBeforeMutation, treeIdentity } from './auto-backup.js';
import { normalizeFsPath } from './platform.js';
import { writeManagedFileAtomic } from './sync/drift-store.js';
import { keptFile } from './skill-overlap.js';
import { fetchCatalogSkill, installCatalogSkill } from './skill-catalog-replacement.js';
import { realpathSafe, isPathInsideDir } from './fs-safe.js';

const same = (a, b) => Boolean(a && b) && normalizeFsPath(a) === normalizeFsPath(b);
const stat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });

function rootsFor(opts) {
  const { homeDir, cwd } = opts;
  const roots = [{ id: 'universal', dir: agentsSkillsDir(opts) }, ...harnessSkillDirs(opts)]
    .map((r) => ({ ...r, anchor: homeDir }));
  for (const dir of installedPluginSkillRoots(homeDir)) roots.push({ id: 'claude-plugin', dir, anchor: homeDir });
  if (cwd && !same(cwd, homeDir)) {
    for (const agent of ['agents', 'claude']) roots.push({ id: `workspace-${agent}`, dir: path.join(cwd, '.' + agent, 'skills'), anchor: cwd });
  }
  return roots;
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
  const target = { name: sk.id, canonical: null, links: [], kept: [], locked: false };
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
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const p = path.join(root.dir, entry.name);
      if (!same(resolveLocalPathSafe(p, { rejectProtectedAuth: true }).path, physical)) continue;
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
      if (entry.isSymbolicLink()) target.links.push({ path: p, harness: root.id });
      else target.canonical = { path: p, kind: 'dir' };
      used.push(root);
    }
  }
  for (const copy of sk.copyHashes) {
    if (!same(copy.realPath, realFile)) continue;
    const parent = realpathSafe(path.dirname(path.dirname(copy.path)));
    if (!used.some((r) => same(realpathSafe(r.dir), parent))) throw new Error('An indirect skill root cannot be changed safely.');
  }
  if (!used.length) throw new Error('No managed skill directory or link matches this skill.');
  const lockFiles = [];
  for (const [dir, { names, anchor }] of lockDirs) {
    const tracked = planSkillLockRemoval(names, opts, [dir]);
    if (tracked.errors.length) throw new Error('A skill lockfile cannot be read.');
    lockFiles.push(...tracked.lockFiles.map((l) => ({ ...l, anchor, owner: sk.id })));
  }
  return { removal: { home: opts.homeDir, skills: [target], lockFiles, errors: [] }, used };
}

function exactSkill(rows, id) {
  const matches = rows.flatMap((s) => [s, ...(s.largeCopies || [])]).filter((s) => (s.selector || s.id) === id);
  if (matches.length !== 1 || !isSafeSkillName(matches[0].id)) throw new Error('Select one installed skill by its exact directory name.');
  return matches[0];
}

function linkNeeded(dest, source) {
  if (!stat(dest)) return true;
  if (same(realpathSafe(dest), realpathSafe(source))) return false;
  throw new Error('A replacement destination contains a different skill.');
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
  const context = { ...opts, homeDir, cwd };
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
  const snapshot = async (paths) => {
    // Keep the configured backup profile. The scanner can return a Windows
    // long path for a file whose profile and lockfiles use a short home path.
    const extraAllowedRoots = rootsFor(context).map((r) => r.dir);
    const physicalHome = realpathSafe(homeDir);
    if (physicalHome && !same(physicalHome, homeDir)) extraAllowedRoots.push(physicalHome);
    const saved = await (opts.snapshot || snapshotBeforeMutation)(`skill-${action}`, paths, { homeDir, signal: opts.signal, extraAllowedRoots });
    opts.signal?.throwIfAborted();
    if (!saved.ok || !saved.backupId) throw new Error('Pre-mutation backup failed. The skill action stopped.');
    preview.backupId = saved.backupId;
    return saved.backupId;
  };
  if (action === 'keep') {
    const file = keptFile(homeDir, realFile);
    const planId = checkPreview([action, sk.keptLarge]);
    if (!dryRun && !sk.keptLarge) {
      await snapshot([realFile, file]);
      checkRoot({ anchor: homeDir, dir: path.dirname(file) }, true);
      const result = writeManagedFileAtomic(homeDir, file, 'keep\n', { expectedHash: null, mode: 0o600 });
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
  const choice = action === 'replace' && sk.alternatives?.find((a) => a.id === alternative);
  if (action === 'replace' && !choice) throw new Error('Select a suggested leaner skill.');
  const universal = agentsSkillsDir(context);
  const source = !choice ? null : choice.kind === 'catalog' ? path.join(universal, choice.name)
    : installationDir(exactSkill(rows, choice.id));
  if (source && isPathInsideDir(source, oldDir)) throw new Error('The replacement is inside the skill being removed.');
  const targets = choice ? [...new Set(used.map((r) => path.join(r.id === 'claude-plugin' ? path.join(homeDir, '.claude', 'skills') : r.dir, choice.name)))] : [];
  function checkDestinations() {
    used.forEach((root) => checkRoot(root));
    if (choice?.kind === 'catalog') {
      checkRoot({ anchor: homeDir, dir: universal }, true);
      if (stat(source)) throw new Error('Catalog destination is unavailable.');
    } else if (source && !fs.statSync(path.join(source, 'SKILL.md')).isFile()) throw new Error('The replacement skill changed.');
    for (const dest of targets) {
      const anchor = used.find((r) => same(r.dir, path.dirname(dest)))?.anchor || homeDir;
      checkRoot({ anchor, dir: path.dirname(dest) }, true);
    }
    return targets.filter((p) => !same(p, source) && linkNeeded(p, source));
  }
  checkDestinations();
  const old = removal.skills[0];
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
  const applied = await applySkillUninstallPlan(removal, {
    signal: opts.signal,
    snapshot: async (paths) => {
      const backupId = await snapshot(paths);
      await actOnLargeSkill(action, id, alternative, { ...context, dryRun: true, expected: report });
      const links = checkDestinations();
      if (!same(realpathSafe(sk.path), realFile)) throw new Error('The selected skill changed.');
      let undoInstall;
      const created = [];
      try {
        if (files) {
          fs.mkdirSync(universal, { recursive: true, mode: 0o700 });
          checkRoot({ anchor: homeDir, dir: universal });
          undoInstall = installCatalogSkill(universal, source, files);
        }
        for (const p of links) {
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
  return { ...report, ok: applied.ok, backupId: applied.backupId,
    ...(applied.ok ? {} : { error: 'A skill entry changed or could not be removed. Check the backup and preview the remaining changes.' }) };
}
