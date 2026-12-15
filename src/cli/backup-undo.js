// CLI handlers for `hm undo` (alias for `hm backup rollback`), `hm backup pin`, and `hm backup unpin` (#645).

import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from '../platform.js';
import { asciiVerbatim, c, cErr } from '../ansi.js';
import { formatBytes } from '../updater.js';
import {
  findUndoBackupSnapshot,
  getBackupStoreDir,
  restoreBackupSnapshot,
  setBackupSnapshotPinned,
} from '../backup.js';
import { matchesHarnessEntryPath, matchesUndoPathFilter } from '../backup-refs.js';
import { formatLocalBackupTime } from '../backup-time.js';
import { loadDotfilesState } from '../dotfiles.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { isQuietMode } from './plain.js';
import { findPendingLegacyBackupDir } from './safety.js';
import {
  canPromptInteractively,
  cleanSingleLine,
  CliError,
  isDryRun,
  promptConfirm,
  withCliActivity,
} from './shared.js';

/**
 * Format a CLI trigger badge with distinct `[pre-restore]` and optional `[pinned]` badges.
 *
 * @param {string | null | undefined} trigger
 * @param {boolean} [pinned]
 * @returns {string}
 */
export function formatCliTriggerBadge(trigger, pinned = false) {
  let badge;
  if (trigger === 'manual') badge = c.cyan('[manual]');
  else if (trigger === 'pre-restore') badge = c.yellow('[pre-restore]');
  else if (trigger === 'auto:periodic') badge = c.gray('[auto]');
  else if (typeof trigger === 'string' && trigger.startsWith('auto:')) {
    badge = c.magenta(`[${cleanSingleLine(trigger)}]`);
  } else {
    badge = c.gray(`[${cleanSingleLine(trigger || 'auto')}]`);
  }
  return pinned ? `${badge} ${c.green('[pinned]')}` : badge;
}

/**
 * Format one dry-run restore action tag (`[unchanged]` vs `[overwrite]` vs `[create]` vs `[remove]`).
 *
 * @param {string} action
 * @returns {string}
 */
export function formatDryRunActionTag(action) {
  if (action === 'unchanged') return c.gray('[unchanged]');
  if (action === 'overwrite') return c.yellow('[overwrite]');
  if (action === 'create') return c.green('[create]');
  if (action === 'remove') return c.red('[remove]');
  return `[${cleanSingleLine(action || 'restore')}]`;
}

function formatSkippedSummary(skipped) {
  const list = Array.isArray(skipped) ? skipped : [];
  if (list.length === 0) return '';
  const reasons = [...new Set(list.map((s) => cleanSingleLine(s?.reason || 'skipped')).filter(Boolean))];
  return `${list.length} skipped (${reasons.join(', ')})`;
}

function formatUndoPreviewLines(snap, preview) {
  const lines = [];
  const items = Array.isArray(preview.restored) ? preview.restored : [];
  const skipped = Array.isArray(preview.skipped) ? preview.skipped : [];
  const changed = items.filter((item) => item.action !== 'unchanged');
  const unchangedCount = items.length - changed.length;
  const links = [...new Set(items.map((item) => item.detachLink).filter(Boolean))];
  lines.push(
    `${c.bold(c.cyan(snap.id))}  ${c.gray(formatLocalBackupTime(snap.createdAt))}  ${formatCliTriggerBadge(snap.trigger, snap.pinned === true)}`
  );
  if (snap.note) lines.push(`  Note: ${cleanSingleLine(snap.note)}`);
  for (const link of links) {
    lines.push(`  ${c.yellow('[detach link]')} ${asciiVerbatim(cleanSingleLine(link))}`);
  }
  for (const item of changed) {
    lines.push(`  ${formatDryRunActionTag(item.action)} ${asciiVerbatim(cleanSingleLine(item.path))} (${formatBytes(item.sizeBytes)})`);
  }
  const skippedSummary = formatSkippedSummary(skipped);
  if (changed.length === 0) {
    if (unchangedCount === 0 && skippedSummary) {
      lines.push(c.gray(`  (no restorable files; ${skippedSummary})`));
    } else if (unchangedCount === 0) {
      lines.push(c.gray('  (no restorable files in snapshot)'));
    } else if (skippedSummary) {
      lines.push(c.gray(`  (${unchangedCount} file(s) match live disk; ${skippedSummary})`));
    } else {
      lines.push(c.gray(`  (all ${unchangedCount} file(s) already match live disk)`));
    }
  } else if (unchangedCount > 0 || skippedSummary) {
    const parts = [];
    if (unchangedCount > 0) parts.push(`${unchangedCount} unchanged file(s) omitted`);
    if (skippedSummary) parts.push(skippedSummary);
    lines.push(c.gray(`  (${parts.join('; ')})`));
  }
  return { lines, changed, unchangedCount, links, skipped };
}

function normPathCmp(p) {
  return (IS_WIN ? String(p || '').replace(/\\/g, '/').toLowerCase() : String(p || '')).replace(/\/+$/, '');
}

function canonicalLeafCmp(p) {
  const abs = path.resolve(String(p || ''));
  try {
    return normPathCmp(path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)));
  } catch {
    return normPathCmp(abs);
  }
}

function canonicalRealCmp(p) {
  const abs = path.resolve(String(p || ''));
  try {
    return normPathCmp(fs.realpathSync(abs));
  } catch {
    return normPathCmp(abs);
  }
}

const SKILL_SYNC_MANIFEST_RE = /^skill-sync-manifest-.*\.json$/;
const MAX_SKILL_MANIFEST_BYTES = 2 * 1024 * 1024;

function findSkillSyncManifestForSnapshot(storeDir, snapshotId) {
  if (!storeDir || !snapshotId) return null;
  let names;
  try {
    names = fs.readdirSync(storeDir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!SKILL_SYNC_MANIFEST_RE.test(name)) continue;
    const full = path.join(storeDir, name);
    let fd = null;
    try {
      fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > MAX_SKILL_MANIFEST_BYTES) continue;
      const parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.backupId === snapshotId) {
        return parsed;
      }
    } catch {
      // ignore malformed, symlinked, or unreadable sidecar manifests
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // best-effort close of read-only manifest fd
        }
      }
    }
  }
  return null;
}

function samePathOrLeaf(a, b) {
  return normPathCmp(a) === normPathCmp(b) || canonicalLeafCmp(a) === canonicalLeafCmp(b);
}

function sameResolvedTarget(a, b) {
  return normPathCmp(path.resolve(a)) === normPathCmp(path.resolve(b)) || canonicalRealCmp(a) === canonicalRealCmp(b);
}

function isPathInsideLinkDir(filePath, linkDir) {
  const fNorm = normPathCmp(filePath);
  const dNorm = normPathCmp(linkDir);
  if (fNorm === dNorm || fNorm.startsWith(`${dNorm}/`)) return true;
  const fLeaf = canonicalLeafCmp(filePath);
  const dLeaf = canonicalLeafCmp(linkDir);
  return fLeaf === dLeaf || fLeaf.startsWith(`${dLeaf}/`);
}

function inspectHmManagedLinkOwnership(linkPath, snap, storeDir) {
  let rawTarget;
  try {
    rawTarget = fs.readlinkSync(linkPath);
  } catch {
    return { managed: false, missingAssets: [], canonicalDir: null };
  }
  const resolvedTarget = path.resolve(path.dirname(linkPath), rawTarget);
  const trigger = String(snap?.trigger || '').toLowerCase();

  if (trigger === 'auto:dotfiles-link') {
    const state = loadDotfilesState();
    if (!state.error && state.entries && typeof state.entries === 'object') {
      for (const rec of Object.values(state.entries)) {
        if (!rec || (rec.method !== 'symlink' && rec.method !== 'junction')) continue;
        if (typeof rec.targetPath !== 'string' || typeof rec.sourcePath !== 'string') continue;
        if (!samePathOrLeaf(rec.targetPath, linkPath)) continue;
        if (sameResolvedTarget(resolvedTarget, rec.sourcePath)) {
          return { managed: true, missingAssets: [], canonicalDir: rec.sourcePath };
        }
      }
    }
    return { managed: false, missingAssets: [], canonicalDir: null };
  }

  if (trigger === 'auto:skills-sync' || trigger === 'auto:doctor-fix-skill-override') {
    const manifest = findSkillSyncManifestForSnapshot(storeDir, snap?.id);
    if (!manifest || !Array.isArray(manifest.skills)) {
      return { managed: false, missingAssets: [], canonicalDir: null };
    }
    for (const sk of manifest.skills) {
      if (!sk || typeof sk.canonicalDir !== 'string' || !Array.isArray(sk.targets)) continue;
      const targetMatched = sk.targets.some((t) => typeof t === 'string' && samePathOrLeaf(t, linkPath));
      if (!targetMatched) continue;
      if (!sameResolvedTarget(resolvedTarget, sk.canonicalDir)) continue;
      const missingAssets = Array.isArray(manifest.manifestOnlyFiles)
        ? manifest.manifestOnlyFiles
            .filter((m) => typeof m?.path === 'string' && isPathInsideLinkDir(m.path, linkPath))
            .map((m) => String(m.relPath || path.basename(m.path)))
        : [];
      return { managed: missingAssets.length === 0, missingAssets, canonicalDir: sk.canonicalDir };
    }
    return { managed: false, missingAssets: [], canonicalDir: null };
  }

  return { managed: false, missingAssets: [], canonicalDir: null };
}

function mergeSkippedEntries(a, b) {
  const out = [];
  const seen = new Set();
  for (const list of [a, b]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const key = `${item.path || ''}\0${item.reason || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function stripPreviewState(items) {
  return (Array.isArray(items) ? items : []).map(({ previewState: _ps, ...rest }) => rest);
}

/**
 * Refuse undo when restoring a file would detach an unmanaged symlink (leaf or ancestor directory
 * not verified in hm's operation ownership record), drop manifest-only skill assets, or detach a
 * parent directory symlink outside the requested scope.
 */
function assertScopedDetachSafe(snap, changed, { harness, targetPath, cwd, storeDir }) {
  const changedKeys = new Set(changed.map((item) => normPathCmp(item.path)));
  for (const item of changed) {
    if (!item?.detachLink) continue;
    const linkKey = normPathCmp(item.detachLink);
    const itemKey = normPathCmp(item.path);
    if (!linkKey) continue;
    const isLeafLink = linkKey === itemKey;
    const ownership = inspectHmManagedLinkOwnership(item.detachLink, snap, storeDir);
    if (ownership.missingAssets.length > 0) {
      const preview = ownership.missingAssets.slice(0, 4).join(', ') + (ownership.missingAssets.length > 4 ? ', ...' : '');
      throw new CliError(
        `Refused undo: detaching skill symlink "${asciiVerbatim(cleanSingleLine(item.detachLink))}" would omit ${ownership.missingAssets.length} manifest-only asset(s) not stored in the snapshot (${cleanSingleLine(preview)}).`,
        {
          exitCode: 1,
          code: 'EACCES',
          hint: `Copy those asset(s) from "${asciiVerbatim(cleanSingleLine(ownership.canonicalDir || ''))}" first, or run \`hm backup restore ${cleanSingleLine(snap?.id || '')} --yes\` explicitly.`,
        }
      );
    }
    if (!ownership.managed) {
      const kindLabel = isLeafLink ? 'symlink' : 'parent directory symlink';
      throw new CliError(
        `Refused undo: restoring "${asciiVerbatim(cleanSingleLine(item.path))}" would detach unmanaged ${kindLabel} "${asciiVerbatim(cleanSingleLine(item.detachLink))}" (not verified in hm's ownership record).`,
        {
          exitCode: 1,
          code: 'EACCES',
          hint: `Move the symlink aside first, or run \`hm backup restore ${cleanSingleLine(snap?.id || '')} --yes\` explicitly if you intend to replace it.`,
        }
      );
    }
    if (isLeafLink) continue;
    const linkOutsidePath = Boolean(targetPath) && !matchesUndoPathFilter(item.detachLink, targetPath, { cwd });
    const linkOutsideHarness = Boolean(harness) && !matchesHarnessEntryPath(item.detachLink, harness);
    const hasExcludedSibling = (snap?.entries || []).some((e) => {
      if (!e || e.kind !== 'file' || typeof e.path !== 'string') return false;
      const eKey = normPathCmp(e.path);
      return eKey.startsWith(`${linkKey}/`) && !changedKeys.has(eKey);
    });
    if (linkOutsidePath || linkOutsideHarness || hasExcludedSibling) {
      throw new CliError(
        `Refused scoped undo: restoring "${asciiVerbatim(cleanSingleLine(item.path))}" requires detaching parent directory symlink "${asciiVerbatim(cleanSingleLine(item.detachLink))}" outside the requested scope.`,
        {
          exitCode: 1,
          code: 'EACCES',
          hint: `Re-run without the narrower file filter, or pass \`--path ${asciiVerbatim(cleanSingleLine(item.detachLink))}\` to restore the full directory safely.`,
        }
      );
    }
  }
}

const SAFE_UNQUOTED_PATH_RE = /^[A-Za-z0-9._/\\:-]+$/;

function formatUndoRedoHint(preRestoreSnapshotId, links, changed, projectCwd = null) {
  const cleanCwd = projectCwd ? cleanSingleLine(projectCwd) : '';
  const safeInlineCwd = cleanCwd && SAFE_UNQUOTED_PATH_RE.test(cleanCwd);
  const cwdPart = safeInlineCwd ? ` --cwd ${cleanCwd}` : cleanCwd ? ' --cwd <project-dir>' : '';
  const cwdNote = cleanCwd && !safeInlineCwd ? `; pass project dir: ${asciiVerbatim(cleanCwd)}` : '';
  const cmd = `hm backup restore ${preRestoreSnapshotId}${cwdPart} --yes`;
  if (links.length > 0) {
    return `(contains recovery symlink(s); move restored paths aside before running \`${cmd}\`${cwdNote})`;
  }
  const created = changed.filter((item) => item.action === 'create' && !item.detachLink);
  if (created.length > 0) {
    return `(redo existing files with \`${cmd}\`; ${created.length} recreated file(s) will remain on disk${cwdNote})`;
  }
  return `(redo with \`${cmd}\`${cwdNote})`;
}

function parseUndoSelectors(ctx, opts) {
  const { flags } = ctx;
  const aliasCommand = opts.aliasCommand || 'hm backup rollback';
  if (opts.hasExplicitRef && (typeof opts.ref !== 'string' || !opts.ref.trim())) {
    throw new CliError(`Snapshot reference for \`${aliasCommand}\` cannot be empty or whitespace.`, {
      exitCode: 2,
      code: 'EINVAL',
      hint: 'Omit [ref] to target the latest pre-op snapshot, or pass a valid snapshot ID/ref.',
    });
  }
  if (flags.has('--harness') && (typeof ctx.cliHarness !== 'string' || !ctx.cliHarness.trim())) {
    throw new CliError('Option `--harness` cannot be empty or whitespace.', { exitCode: 2, code: 'EINVAL' });
  }
  if (flags.has('--action') && (typeof ctx.cliAction !== 'string' || !ctx.cliAction.trim())) {
    throw new CliError('Option `--action` cannot be empty or whitespace.', { exitCode: 2, code: 'EINVAL' });
  }
  if (flags.has('--path') && (typeof ctx.cliPath !== 'string' || !ctx.cliPath.trim())) {
    throw new CliError('Option `--path` cannot be empty or whitespace.', { exitCode: 2, code: 'EINVAL' });
  }
  return {
    aliasCommand,
    harness: flags.has('--harness') ? ctx.cliHarness.trim() : null,
    action: flags.has('--action') ? ctx.cliAction.trim() : null,
    // Preserve significant leading/trailing spaces in non-blank POSIX paths.
    targetPath: flags.has('--path') ? ctx.cliPath : null,
    ref: opts.hasExplicitRef ? opts.ref : null,
  };
}

function emitUndoNoopResult(snap, { jsonMode, quiet, unchangedCount, previewSkipped }) {
  if (jsonMode) {
    console.log(JSON.stringify({
      schemaVersion: JSON_SCHEMA_VERSION,
      ok: true,
      dryRun: false,
      snapshotId: snap.id,
      trigger: snap.trigger,
      createdAt: snap.createdAt,
      note: snap.note || '',
      changedFiles: [],
      unchangedCount,
      detachLinks: [],
      restored: [],
      skipped: previewSkipped,
      preRestoreSnapshotId: null,
    }, null, 2));
    return;
  }
  if (!quiet) {
    const skippedSummary = formatSkippedSummary(previewSkipped);
    if (unchangedCount === 0 && skippedSummary) {
      console.log(c.gray(`No restorable changes to undo in snapshot ${snap.id} (${skippedSummary}).`));
    } else if (unchangedCount === 0) {
      console.log(c.gray(`No restorable files to undo in snapshot ${snap.id}.`));
    } else if (skippedSummary) {
      console.log(c.gray(`No changes to undo in snapshot ${snap.id} (${unchangedCount} file(s) match; ${skippedSummary}).`));
    } else {
      console.log(c.gray(`No changes to undo — all ${unchangedCount} file(s) already match snapshot ${snap.id}.`));
    }
  }
}

/**
 * Execute `hm undo` or `hm backup rollback`.
 * Locates the latest pre-op snapshot matching `--harness`, `--action`, `--path` (or optional `[ref]`),
 * previews changed files, takes a `pre-restore` snapshot, and safely detaches hm-managed symlinks.
 *
 * @param {any} ctx
 * @param {{ aliasCommand?: string, hasExplicitRef?: boolean, ref?: string | null, resolveCwd?: (flags: Set<string>, cliCwd: string | null) => string | null, reportError: (ctx: any, res: any, fallbackCode?: number) => void }} opts
 */
export async function runBackupRollback(ctx, opts) {
  const { flags } = ctx;
  const { aliasCommand, harness, action, targetPath, ref } = parseUndoSelectors(ctx, opts);
  const jsonMode = flags.has('--json');
  const quiet = isQuietMode(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  const dryRun = isDryRun(ctx);
  const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));
  const projectCwd = opts.resolveCwd ? opts.resolveCwd(flags, ctx.cliCwd) : null;
  const legacyStore = dryRun ? findPendingLegacyBackupDir() : null;

  /** @type {any} */
  const found = findUndoBackupSnapshot({
    ...(legacyStore ? { backupDir: legacyStore } : {}),
    ...(ref ? { ref } : {}),
    ...(harness ? { harness } : {}),
    ...(action ? { action } : {}),
    ...(targetPath ? { targetPath } : {}),
    ...(projectCwd ? { cwd: projectCwd } : {}),
  });
  if (!found.ok) {
    const exitCode = found.code === 'EINVAL' || found.code === 'EAMBIGUOUS' ? 2 : 1;
    throw new CliError(cleanSingleLine(found.error || 'No pre-op backup snapshot found.'), {
      exitCode,
      code: found.code || 'ENOENT',
      hint: "Run 'hm backup list' to inspect available snapshots, or 'hm backup restore <ref>' to restore a specific snapshot.",
      ...(Array.isArray(found.matches) ? { details: { matches: found.matches } } : {}),
    });
  }

  const { snapshot: snap, matchedPaths } = found;
  const restoreScope = {
    ...(legacyStore ? { backupDir: legacyStore } : {}),
    ...(Array.isArray(matchedPaths) && matchedPaths.length > 0 ? { targetPaths: matchedPaths } : {}),
    ...(projectCwd ? { extraAllowedRoots: [projectCwd] } : {}),
  };

  const preview = restoreBackupSnapshot(snap.id, { ...restoreScope, dryRun: true });
  if (!preview.ok) {
    opts.reportError(ctx, preview, 1);
    return;
  }

  const { lines: previewLines, changed, unchangedCount, links, skipped: previewSkipped } = formatUndoPreviewLines(snap, preview);
  const storeDir = getBackupStoreDir(legacyStore ? { backupDir: legacyStore } : {});
  assertScopedDetachSafe(snap, changed, { harness, targetPath, cwd: projectCwd, storeDir });
  const unhashable = changed.find((item) => item?.previewState?.liveReadError);
  if (!dryRun && unhashable) {
    throw new CliError(
      `Refused undo: preview could not read existing file "${asciiVerbatim(cleanSingleLine(unhashable.path))}" (${cleanSingleLine(unhashable.previewState.liveReadError)}).`,
      {
        exitCode: 1,
        code: 'ECONFLICT',
        hint: `Inspect or move the file aside first, or run \`hm backup restore ${cleanSingleLine(snap.id)} --yes\` explicitly.`,
      }
    );
  }

  if (dryRun) {
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: JSON_SCHEMA_VERSION,
            ok: true,
            dryRun: true,
            snapshotId: snap.id,
            trigger: snap.trigger,
            createdAt: snap.createdAt,
            note: snap.note || '',
            changedFiles: stripPreviewState(changed),
            unchangedCount,
            detachLinks: links,
            restored: stripPreviewState(preview.restored),
            skipped: previewSkipped,
            preRestoreSnapshotId: null,
          },
          null,
          2
        )
      );
      return;
    }
    if (!quiet) {
      console.log(c.cyan(`Dry run — ${aliasCommand} would restore ${changed.length} changed file(s) from snapshot:`));
      for (const line of previewLines) console.log(`  ${line}`);
    }
    return;
  }

  if (changed.length === 0) {
    emitUndoNoopResult(snap, { jsonMode, quiet, unchangedCount, previewSkipped });
    return;
  }

  if (!autoYes) {
    if (jsonMode || !canPromptInteractively(ctx)) {
      const reason = noInputFlag ? 'Interactive input disabled (`--no-input`)' : 'Non-interactive terminal detected';
      throw new CliError(
        `${reason}; re-run the same \`${aliasCommand}\` command (keeping its snapshot ref and selectors) with \`--yes\` (-y) appended to confirm or \`--dry-run\` (-n) to preview.`,
        {
          exitCode: 2,
          code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
          hint: `Append --yes (-y) to your command to confirm non-interactively, or --dry-run (-n) to preview (snapshot ${snap.id}).`,
        }
      );
    }
    const outStream = ctx?.stderr || process.stderr;
    for (const line of previewLines) outStream.write(`  ${line}\n`);
    const willCreatePreRestore = links.length > 0 || changed.some((item) => item?.previewState?.liveExists === true);
    const safetyNote = willCreatePreRestore
      ? 'A pre-restore safety snapshot will be created first'
      : 'No pre-restore snapshot will be created; reversing this undo requires removing the recreated file(s) manually';
    const ok = await promptConfirm(
      `Undo by restoring ${changed.length} changed file(s) from snapshot ${cleanSingleLine(snap.id)}? (${safetyNote}) [y/N]: `,
      {
        input: ctx?.stdin || process.stdin,
        output: outStream,
        signal: ctx?.signal || null,
      }
    );
    if (!ok) {
      ctx.activity?.set({ outcome: 'cancelled', targets: [snap.id] });
      if (!quiet) console.log(c.gray('Cancelled.'));
      return;
    }
  }

  // Only restore the previewed changed paths and bind apply to the previewed file/link states
  // so concurrent creations, edits, or symlink swaps during confirmation abort with ECONFLICT.
  const changedPaths = changed.map((item) => item.path);
  const res = restoreBackupSnapshot(snap.id, {
    ...restoreScope,
    targetPaths: changedPaths,
    allowedDetachLinks: links,
    expectedPreviewState: changed,
    dryRun: false,
  });
  if (!res.ok) {
    opts.reportError(ctx, res, 1);
    return;
  }

  const mergedSkipped = mergeSkippedEntries(previewSkipped, res.skipped);
  ctx.activity?.set?.({
    targets: [res.snapshotId],
    backupId: res.preRestoreSnapshotId || res.snapshotId,
    summary: `${aliasCommand} (${res.snapshotId})`,
  });

  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          ...res,
          trigger: snap.trigger,
          createdAt: snap.createdAt,
          changedFiles: stripPreviewState(changed),
          unchangedCount,
          detachLinks: links,
          skipped: mergedSkipped,
        },
        null,
        2
      )
    );
    return;
  }

  if (!quiet) {
    console.log(
      c.green(`Undid changes by restoring ${res.restored.length} file(s) from snapshot ${res.snapshotId}`) +
        ` ${c.gray(`(${formatLocalBackupTime(snap.createdAt)})`)}.`
    );
    if (links.length > 0) {
      console.log(`  Detached ${links.length} managed symlink(s) safely before restoring.`);
    }
    const skippedSummary = formatSkippedSummary(mergedSkipped);
    if (skippedSummary) {
      console.log(`  ${c.gray(`Skipped: ${skippedSummary}.`)}`);
    }
    if (res.preRestoreSnapshotId) {
      console.log(`  Pre-restore backup: ${c.cyan(res.preRestoreSnapshotId)} ${c.gray(formatUndoRedoHint(res.preRestoreSnapshotId, links, changed, projectCwd))}`);
    }
  }
  if (res.retentionWarning) {
    console.error(cErr.yellow(`  Warning: undo succeeded, but retention prune reported a problem: ${cleanSingleLine(res.retentionWarning)}`));
  }
}

/**
 * Execute `hm backup pin <ref>` or `hm backup unpin <ref>`.
 */
export function runBackupPinCommand(ctx, pinned, { reportError, failUsage, throwMissingBackupArg }) {
  const { flags, positional } = ctx;
  const sub = pinned ? 'pin' : 'unpin';
  const jsonMode = flags.has('--json');
  const quiet = isQuietMode(ctx);
  if (positional.length > 2) {
    failUsage(ctx, `Too many arguments for \`hm backup ${sub} <ref>\`.`);
    return;
  }
  const ref = positional[1];
  if (!ref) {
    throwMissingBackupArg(
      `hm backup ${sub} <ref> [--json]`,
      [`hm backup ${sub} latest`, `hm backup ${sub} -1`],
      `Missing required snapshot <ref> for \`hm backup ${sub} <ref>\`.`
    );
  }
  const res = setBackupSnapshotPinned(ref, pinned);
  if (!res.ok) {
    reportError(ctx, res, 1);
    return;
  }
  ctx.activity?.set?.({
    targets: [res.id],
    backupId: res.id,
    summary: `hm backup ${sub} (${res.id})`,
  });
  if (jsonMode) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
    return;
  }
  if (!quiet) {
    console.log(c.green(`${pinned ? 'Pinned' : 'Unpinned'} backup snapshot ${c.bold(c.cyan(res.id))}.`));
  }
}

/**
 * Top-level `hm undo` command (alias for `hm backup rollback`).
 *
 * @param {any} ctx
 * @param {{ resolveCwd: (flags: Set<string>, cliCwd: string | null) => string | null, reportError: (ctx: any, res: any, fallbackCode?: number) => void }} helpers
 */
export async function runUndoCommand(ctx, helpers) {
  const hasExplicitRef = ctx.positional.length >= 1;
  const ref = hasExplicitRef ? ctx.positional[0] : null;
  return withCliActivity(ctx, { action: 'restore', targets: ref && ref.trim() ? [ref.trim()] : [], summary: 'hm undo' }, () =>
    runBackupRollback(ctx, { aliasCommand: 'hm undo', hasExplicitRef, ref, ...helpers })
  );
}
