import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { discoverProjectManifest } from '../project-manifest.js';
import { lstatSafe } from '../fs-safe.js';
import { removeVerifiedEntry } from '../remove-verified-entry.js';
import { prependImport } from '../doctor-fix-dup-paragraph.js';
import { extractCanonicalBodyFromTarget, renderRulesTargetContent } from '../sync/rules-sync.js';
import { projectAuditRoots, repoClaudeSettingsReadAgents } from '../project-audit.js';
import { readInstructionFileNoFollowSafe } from './instruction-files.js';
import { createInstructionScanContext } from './instruction-context.js';
import { claudeInstructionChainReachesTarget, extractAtImportsFromMarkdown } from './instruction-imports.js';
import { DANGLING_BACKUP_ACTION, ROOT_INSTRUCTIONS, createCheckedInstructionLink, instructionLinkRoot, isGitTrackedInstructionPath, readUtf8LinkTarget, safeDanglingTarget } from './dangling-links.js';

const SHADOW_FILES = ['CLAUDE.md', 'CLAUDE.local.md', path.join('.claude', 'CLAUDE.md')];

export function instructionFixTier(item) {
  if (item?.kind === 'instruction-shadowing' && item.missingAgentsImport) return 'confirm-with-diff';
  if (item?.kind === 'project-instruction-missing' && item.missingInstructionSibling) return 'confirm-with-diff';
  if (item?.kind === 'instruction-hygiene' && item.danglingInstructionLink) {
    if (item.gitTracked === true) return null;
    if (typeof item.path === 'string' && isGitTrackedInstructionPath(item.path, path.dirname(item.path))) return null;
    return 'safe-auto';
  }
  return null;
}

function skipped(item, reason) {
  return { ok: true, status: 'skipped', kind: item.kind, key: item.key, title: item.title,
    fixTier: instructionFixTier(item), targetPath: item.path, reason };
}

function repoImportContext(cwd, target) {
  const allowedRoots = projectAuditRoots(cwd);
  return {
    hasWsAgents: true, wsAgentsPath: path.join(cwd, 'AGENTS.md'), loadedClaudeFiles: [target],
    allowedRoots, homeOnlyRoots: [], claudeSettingsReadAgents: repoClaudeSettingsReadAgents(cwd, allowedRoots),
    claudeChainReadFile: (file) => readInstructionFileNoFollowSafe(file, { allowedRoots }),
  };
}

function needsImport(cwd, homeDir, target, opts, repoOnly) {
  const c = repoOnly ? repoImportContext(cwd, target) : createInstructionScanContext({ ...opts, cwd, homeDir });
  if (!c?.hasWsAgents || c.claudeSettingsReadAgents || !lstatSafe(c.wsAgentsPath)?.isFile()) return false;
  const optsForChain = { homeDir: repoOnly ? null : homeDir, allowedRoots: c.allowedRoots, homeOnlyRoots: c.homeOnlyRoots, readFile: c.claudeChainReadFile };
  const loaded = claudeInstructionChainReachesTarget(c.loadedClaudeFiles, c.wsAgentsPath, optsForChain);
  const cycle = claudeInstructionChainReachesTarget([c.wsAgentsPath], target, optsForChain);
  return !loaded.reached && !loaded.uncertain && !cycle.reached && !cycle.uncertain;
}

function requiredRoot(cwd, item) {
  const result = discoverProjectManifest(cwd);
  if (!result.valid || !result.manifest || !ROOT_INSTRUCTIONS.includes(item.relPath)) return null;
  const { instructions, rules } = result.manifest;
  const required = instructions.length ? instructions : rules.requireCanonical ? ['AGENTS.md'] : [];
  return required.includes(item.relPath) && path.join(result.projectRoot, item.relPath) === item.path
    ? result.projectRoot : null;
}

function generatedInstruction(root, targetName, io) {
  const sources = [];
  for (const name of ROOT_INSTRUCTIONS) {
    if (name === targetName) continue;
    const source = path.join(root, name);
    if (!io.verifyNoSymlinkedAncestors(root, source).ok) continue;
    const read = io.readFileSingleFd(source);
    if (!read.ok || read.buf.includes(0)) continue;
    const text = read.buf.toString('utf8');
    if (!Buffer.from(text).equals(read.buf)) continue;
    const imports = extractAtImportsFromMarkdown(text);
    const bridge = name === 'CLAUDE.md' && (imports.length || /^<!--\s*hm-managed:/m.test(text));
    const extracted = extractCanonicalBodyFromTarget(
      { format: bridge ? 'claude-import' : 'managed-copy', relPath: name }, text, targetName
    );
    // Do not copy an import graph into a new entry point that could import itself.
    if (!extracted.ok || extractAtImportsFromMarkdown(extracted.body).length) continue;
    const body = targetName === 'CLAUDE.md' && name === 'AGENTS.md'
      ? renderRulesTargetContent({ format: 'claude-import' }, extracted.body, name) : extracted.body;
    sources.push({ name, body, hash: read.sha256 });
    if (name === 'AGENTS.md') break;
  }
  const [first] = sources;
  return first && sources.every((s) => s.body === first.body) ? first : null;
}

function anchors(opts) {
  return [path.resolve(opts.cwd || process.cwd()), path.resolve(opts.homeDir || os.homedir())];
}

function readDangling(link, opts, io) {
  const roots = anchors(opts);
  const root = instructionLinkRoot(link, roots);
  if (!root || !lstatSafe(root)?.isDirectory() || !io.verifyNoSymlinkedAncestors(root, path.dirname(link)).ok) return null;
  const st = lstatSafe(link);
  if (!st?.isSymbolicLink()) return null;
  try {
    const raw = readUtf8LinkTarget(link);
    if (!safeDanglingTarget(link, raw, roots)) return null;
    return { root, raw, hash: crypto.createHash('sha256').update(raw).digest('hex'), dev: st.dev, ino: st.ino, ctimeMs: st.ctimeMs };
  } catch {
    return null;
  }
}

export function planInstructionFinding(item, opts, io) {
  const [cwd, homeDir] = anchors(opts);
  if (item.kind === 'instruction-shadowing') {
    const target = item.path;
    if (!SHADOW_FILES.some((rel) => path.join(cwd, rel) === target)) return skipped(item, 'Outside the workspace instruction files');
    const validate = () => needsImport(cwd, homeDir, target, opts, item.missingAgentsImport === 'repo');
    if (!validate()) return skipped(item, 'Import already satisfied, unsafe, or circular');
    const spec = path.relative(path.dirname(target), path.join(cwd, 'AGENTS.md')).split(path.sep).join('/');
    return io.planText(item, opts, { path: target, root: cwd, summary: `Add @${spec} to ${path.relative(cwd, target)}`,
      validate, transform: (text) => prependImport(text, spec, text.endsWith('\n')) });
  }

  if (item.kind === 'project-instruction-missing') {
    const root = requiredRoot(cwd, item);
    if (!root || lstatSafe(item.path)) return skipped(item, 'Required instruction file is no longer missing');
    const source = generatedInstruction(root, item.relPath, io);
    if (!source) return skipped(item, 'No unambiguous instruction body in a readable sibling file');
    const validate = () => {
      if (requiredRoot(cwd, item) !== root) return false;
      const live = generatedInstruction(root, item.relPath, io);
      return live?.name === source.name && live.hash === source.hash;
    };
    return io.planText(item, opts, { path: item.path, root, allowMissing: true, requireMissing: true, validate,
      summary: `Create ${item.relPath} from ${source.name}`, transform: () => source.body });
  }

  const live = readDangling(item.path, opts, io);
  if (!live) return skipped(item, 'Link is absent, live, or outside the safe instruction and skill directories');
  if (isGitTrackedInstructionPath(item.path, live.root)) {
    return { ...skipped(item, 'Dangling symlink is tracked by Git; remove or update it manually with `git rm`'), fixTier: 'manual-guided', gitProtected: true };
  }
  const summary = 'Remove the dangling symlink after a backup of its link target';
  return { kind: item.kind, key: item.key, title: item.title, fixTier: 'safe-auto', targetPath: item.path,
    operation: 'unlink-dangling-instruction', ok: true, status: 'planned', deletesFiles: true,
    linkHash: live.hash, dev: live.dev, ino: live.ino, ctimeMs: live.ctimeMs, summary, previewLines: [summary] };
}

/**
 * @feature config-writes
 * @boundary Removes only a dangling instruction symlink whose identity and link target still match the snapshot.
 */
export async function applyDanglingFix(plan, opts, io) {
  const fail = (error) => ({ ...plan, ok: false, status: 'failed', error });
  const check = () => {
    const live = readDangling(plan.targetPath, opts, io);
    if (!live || isGitTrackedInstructionPath(plan.targetPath, live.root)) return null;
    return live.hash === plan.linkHash && live.dev === plan.dev && live.ino === plan.ino &&
      live.ctimeMs === plan.ctimeMs ? live : null;
  };
  const live = check();
  if (!live) return fail('Dangling symlink changed or became Git-tracked since preview');
  if (opts.dryRun) return { ...plan, ok: true, status: 'planned' };
  const backup = await io.invokeBackupStrict(DANGLING_BACKUP_ACTION, [plan.targetPath], {
    ...opts, extraAllowedRoots: io.mergeExtraAllowedRoots(opts.extraAllowedRoots, live.root),
  });
  if (!backup.ok) return fail('Backup failed before symlink removal');
  const saved = backup.snapshot?.entries?.find((e) => e.path === plan.targetPath && e.kind === 'symlink');
  if (saved?.symlinkTarget !== live.raw || (process.platform === 'win32' && !saved.restoreLinkType)) {
    return fail('Backup did not capture a restorable copy of the planned symlink');
  }
  if (opts.signal?.aborted || !check()) return fail('Dangling symlink changed, became Git-tracked, or removal was cancelled after backup');
  const matchesOriginalLink = (heldPath) => {
    if (!lstatSafe(live.root)?.isDirectory() ||
        !io.verifyNoSymlinkedAncestors(live.root, path.dirname(plan.targetPath)).ok) return false;
    const held = lstatSafe(heldPath);
    return held?.isSymbolicLink() && held.dev === live.dev && held.ino === live.ino &&
      readUtf8LinkTarget(heldPath) === live.raw;
  };
  const removed = removeVerifiedEntry(plan.targetPath,
    (heldPath) => !opts.signal?.aborted && matchesOriginalLink(heldPath) &&
      !isGitTrackedInstructionPath(plan.targetPath, live.root) &&
      safeDanglingTarget(plan.targetPath, live.raw, anchors(opts)),
    (heldPath, originalPath) => {
      if (!matchesOriginalLink(heldPath)) return false;
      // symlinkSync never overwrites a new entry at the original name.
      return createCheckedInstructionLink(originalPath, live.raw, live.root, process.platform === 'win32' ? saved.restoreLinkType : undefined);
    });
  if (!removed.ok) return { ...fail(removed.error || 'Unable to remove dangling symlink'), backupId: backup.backupId };
  return { ...plan, ok: true, status: 'applied', backupId: backup.backupId, message: 'Removed dangling symlink' };
}
