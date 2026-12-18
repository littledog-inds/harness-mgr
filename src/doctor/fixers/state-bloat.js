// Doctor fixers: harness state bloat fixer.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import {
  isMissingPathError,
  isPathInsideDir,
  lstatSafe,
  realpathSafe,
  writeFileAtomic,
} from '../../fs-safe.js';
import { normalizeFsPath } from '../../platform.js';
import { hasDescendantOrSelfLinuxMount, isPathOrSubtreeWindowsMountInWsl } from '../../checked-removal.js';
import { resolveValidatedBackupStoreDir } from './path-hygiene.js';
import {
  BACKUP_MOD_URL,
  BENIGN_MANIFEST_ONLY_REASONS,
  DEFAULT_DEBUG_RETENTION_DAYS,
  DEFAULT_STATE_MIN_KEEP,
  DEFAULT_STATE_RETENTION_DAYS,
  DIRECT_GIT_OID_RE,
  FIX_TIERS,
  GIT_ENV_OVERRIDES_UPPER,
  GIT_UPDATE_REF_BATCH_SIZE,
  MAX_BACKUP_FILE_BYTES,
  MAX_STATE_PRUNE_DEPTH,
  MAX_STATE_PRUNE_ENTRIES,
  SAFE_CODEX_TURN_DIFF_REF_RE,
  UTILITIES_MOD_URL,
  formatBytes,
  invokeBackupStrict,
  loadLazyMod,
  readFileSingleFd,
  verifyNoSymlinkedAncestors,
} from './shared.js';

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 3: state-bloat (retention-based safe pruning keeping newest entries)
// ═════════════════════════════════════════════════════════════════════════════

function resolveExpectedStateBloatSpec(item, opts = {}) {
  const sb = item?.stateBloat || {};
  const id = String(sb.id || '');
  const harnessId = String(sb.harnessId || item?.harness || '');
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();

  if (harnessId === 'claude' && id === 'file-history') {
    return {
      id,
      harnessId,
      anchor: homeDir,
      expectedDir: path.join(homeDir, '.claude', 'file-history'),
      defaultRetentionDays: DEFAULT_STATE_RETENTION_DAYS,
      isCodexTurnDiffs: false,
    };
  }
  if (harnessId === 'claude' && id === 'debug') {
    return {
      id,
      harnessId,
      anchor: homeDir,
      expectedDir: path.join(homeDir, '.claude', 'debug'),
      defaultRetentionDays: DEFAULT_DEBUG_RETENTION_DAYS,
      isCodexTurnDiffs: false,
    };
  }
  if (harnessId === 'gemini' && id === 'tmp') {
    return {
      id,
      harnessId,
      anchor: homeDir,
      expectedDir: path.join(homeDir, '.gemini', 'tmp'),
      defaultRetentionDays: DEFAULT_STATE_RETENTION_DAYS,
      isCodexTurnDiffs: false,
      // Never prune resumable Gemini CLI conversation transcripts, checkpoints, logs, or shell history in ~/.gemini/tmp (#339)!
      excludeDirNames: new Set(['chats', 'checkpoints']),
      excludeFilePredicate: (fileName) => {
        const lower = String(fileName || '').toLowerCase();
        if (lower === 'logs.json' || lower === 'shell_history') return true;
        if (lower.startsWith('checkpoint-') && lower.endsWith('.json')) return true;
        return false;
      },
    };
  }
  if (harnessId === 'codex' && id === 'turn-diffs') {
    return {
      id,
      harnessId,
      anchor: cwd,
      expectedDir: path.join(cwd, '.git', 'refs', 'codex', 'turn-diffs'),
      defaultRetentionDays: DEFAULT_STATE_RETENTION_DAYS,
      isCodexTurnDiffs: true,
    };
  }
  return null;
}

function collectRegularFilesBounded(
  rootDir,
  {
    maxDepth = MAX_STATE_PRUNE_DEPTH,
    maxEntries = MAX_STATE_PRUNE_ENTRIES,
    excludeDirNames = null,
    excludeFilePredicate = null,
  } = {}
) {
  const files = [];
  let skippedSymlinks = 0;
  let visited = 0;
  const stack = [{ dir: rootDir, depth: 0 }];

  while (stack.length > 0 && visited < maxEntries) {
    const { dir, depth } = stack.pop();
    let dirEntries;
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of dirEntries) {
      if (visited >= maxEntries) break;
      visited++;
      const full = path.join(dir, ent.name);
      const lst = lstatSafe(full);
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        skippedSymlinks++;
        continue;
      }
      if (lst.isDirectory()) {
        if (excludeDirNames && excludeDirNames.has(ent.name.toLowerCase())) {
          continue;
        }
        if (depth < maxDepth) stack.push({ dir: full, depth: depth + 1 });
      } else if (lst.isFile()) {
        if (typeof excludeFilePredicate === 'function' && excludeFilePredicate(ent.name, full)) {
          continue;
        }
        files.push({
          path: full,
          relPath: path.relative(rootDir, full),
          sizeBytes: lst.size,
          mtimeMs: lst.mtimeMs,
          dev: lst.dev,
          ino: lst.ino,
        });
      }
    }
  }
  return { files, skippedSymlinks };
}

function resolveStateBloatBackupBudgetBytes(maxStoreBytesDefault, opts = {}) {
  const storeCap =
    Number.isFinite(Number(opts.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0
      ? Math.floor(Number(opts.maxStoreBytes))
      : maxStoreBytesDefault;
  if (Number.isFinite(Number(opts.backupBudgetBytes)) && Number(opts.backupBudgetBytes) > 0) {
    return Math.min(storeCap, Math.floor(Number(opts.backupBudgetBytes)));
  }
  if (Number.isFinite(Number(opts.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0) {
    return storeCap;
  }
  // Default: cap each state-bloat content backup at 50% of MAX_STORE_BYTES (25 MiB) so
  // large state directories (>500 MB) never abort with ESTORECAP or evict all user snapshots (#341)
  return Math.max(1024, Math.floor(storeCap * 0.5));
}

/**
 * Classify one aged non-ref state file for pruning. Returns null when the file must be kept
 * (protected auth path), otherwise the prune record with its backup eligibility.
 *
 * @param {any} f
 * @param {any} backupMod
 * @param {Function|null} classifyFn
 * @param {any} opts
 * @returns {any|null}
 */
function classifyStateBloatPruneCandidate(f, backupMod, classifyFn, opts) {
  if (backupMod?.isProtectedBackupAuthPath?.(f.path)) return null;
  let cls;
  if (f.sizeBytes > MAX_BACKUP_FILE_BYTES) {
    // Still run path-only classification first so protected auth files are kept, never pruned
    const pathCls = classifyFn
      ? classifyFn(f.path, {
        configDir: opts.configDir,
        backupDir: opts.backupDir,
        checkContent: false,
      })
      : { eligible: true, reason: null };
    cls =
      !pathCls.eligible && pathCls.reason === 'protected-auth'
        ? pathCls
        : { eligible: false, reason: 'exceeds-size-cap' };
  } else {
    cls = classifyFn
      ? classifyFn(f.path, {
        configDir: opts.configDir,
        backupDir: opts.backupDir,
        checkContent: true,
      })
      : { eligible: true, reason: null };
  }
  if (!cls.eligible && cls.reason === 'protected-auth') return null;
  return {
    ...f,
    backupEligible: Boolean(cls.eligible),
    backupSkipReason: cls.eligible ? null : cls.reason || 'ineligible',
  };
}

function checkStateDirMountBlocked(dirPath, opts) {
  const mountOpts = { isWsl: opts.isWsl, mountsText: opts.mountsText };
  return isPathOrSubtreeWindowsMountInWsl(dirPath, mountOpts) || hasDescendantOrSelfLinuxMount(dirPath, mountOpts);
}

export async function planStateBloatFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const sb = item?.stateBloat || {};
  const base = {
    kind: 'state-bloat',
    key: item?.key || `state-bloat:${sb.harnessId || 'harness'}:${sb.id || 'state'}`,
    title: item?.title || 'Prune bloated harness state',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: item?.path || sb.path || null,
    item,
  };

  const spec = resolveExpectedStateBloatSpec(item, opts);
  if (!spec) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: `State bloat target (${sb.id || 'unknown'}) requires manual review or sqlite VACUUM; never auto-pruned`,
    };
  }

  // Packed-only Codex turn-diff refs (no loose directory on disk) -> skip cleanly instead of failing!
  if (spec.isCodexTurnDiffs && (sb.looseRefCount === 0 || !lstatSafe(spec.expectedDir))) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: 'Codex turn-diff refs are stored only in .git/packed-refs (no loose ref mtime available); inspect with `git for-each-ref refs/codex/turn-diffs` and delete reviewed refs manually',
    };
  }

  const check = verifyNoSymlinkedAncestors(spec.anchor, spec.expectedDir, 'harness state directory', platform);
  if (!check.ok) {
    return { ...base, ok: false, status: 'failed', error: check.error };
  }
  if (checkStateDirMountBlocked(check.realDir, opts)) {
    return { ...base, ok: false, status: 'failed', error: `Refusing to prune state directory residing on or containing a mounted filesystem (${check.realDir})` };
  }

  const retentionDays =
    Number.isFinite(opts.retentionDays) && opts.retentionDays > 0
      ? Number(opts.retentionDays)
      : spec.defaultRetentionDays;
  const minKeep =
    Number.isFinite(opts.minKeep) && opts.minKeep >= 0
      ? Math.floor(Number(opts.minKeep))
      : DEFAULT_STATE_MIN_KEEP;
  const nowMs = Number.isFinite(opts.nowMs) ? Number(opts.nowMs) : Date.now();
  const cutoffMs = nowMs - retentionDays * 86400 * 1000;

  const { files, skippedSymlinks } = collectRegularFilesBounded(check.realDir, {
    excludeDirNames: spec.excludeDirNames || null,
    excludeFilePredicate: spec.excludeFilePredicate || null,
  });
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const kept = [];
  const toPrune = [];
  let skippedSymbolicRefs = 0;

  const backupMod = !spec.isCodexTurnDiffs ? await loadLazyMod('backup', BACKUP_MOD_URL) : null;
  const classifyFn = backupMod?.classifyBackupTargetEligibility || null;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (i < minKeep || f.mtimeMs >= cutoffMs) {
      kept.push(f);
      continue;
    }
    if (spec.isCodexTurnDiffs) {
      const refName = `refs/codex/turn-diffs/${f.relPath.replace(/\\/g, '/')}`;
      if (!SAFE_CODEX_TURN_DIFF_REF_RE.test(refName) || refName.includes('..')) {
        skippedSymbolicRefs++;
        continue;
      }
      const refRead = readFileSingleFd(f.path, 256);
      const oid = refRead.ok ? refRead.buf.toString('utf8').trim() : '';
      // Reject symbolic refs (`ref: ...`) and malformed ref files!
      if (!DIRECT_GIT_OID_RE.test(oid)) {
        skippedSymbolicRefs++;
        continue;
      }
      toPrune.push({ ...f, refName, expectedOid: oid });
    } else {
      const candidate = classifyStateBloatPruneCandidate(f, backupMod, classifyFn, opts);
      if (candidate) toPrune.push(candidate);
      else kept.push(f);
    }
  }

  const reclaimableBytes = toPrune.reduce((sum, f) => sum + f.sizeBytes, 0);
  if (toPrune.length === 0) {
    return {
      ...base,
      ok: true,
      status: 'noop',
      pruneCount: 0,
      keptCount: kept.length,
      reclaimableBytes: 0,
      retentionDays,
      reason: `No eligible files older than ${retentionDays} days (keeping newest ${Math.min(minKeep, kept.length)} entries)`,
    };
  }

  const backedUpCount = spec.isCodexTurnDiffs ? 0 : toPrune.filter((f) => f.backupEligible).length;
  const unbackedCount = spec.isCodexTurnDiffs ? toPrune.length : toPrune.length - backedUpCount;
  const eligibleBytes = spec.isCodexTurnDiffs
    ? 0
    : toPrune.filter((f) => f.backupEligible).reduce((sum, f) => sum + f.sizeBytes, 0);
  const maxSnapshotEntries = 2000;
  const estimatedBackupBudgetBytes =
    Number.isFinite(opts.backupBudgetBytes) && opts.backupBudgetBytes > 0
      ? Math.floor(opts.backupBudgetBytes)
      : 25 * 1024 * 1024;
  const mayOverflowBackupBudget =
    !spec.isCodexTurnDiffs && (backedUpCount > maxSnapshotEntries || eligibleBytes > estimatedBackupBudgetBytes);
  const planWarnings = [];
  if (spec.isCodexTurnDiffs) {
    planWarnings.push(
      `Codex turn-diff refs (${toPrune.length}) are recorded in the prune manifest with ref names and commit OIDs (manifest-only; no separate file content backup)`
    );
  } else {
    if (unbackedCount > 0) {
      planWarnings.push(
        `${unbackedCount} file(s) are excluded from content snapshot (> ${formatBytes(MAX_BACKUP_FILE_BYTES)}, binary, or .log/ephemeral) and will be recorded in the prune manifest only`
      );
    }
    if (mayOverflowBackupBudget) {
      planWarnings.push(
        `Eligible files (${backedUpCount} file(s), ${formatBytes(eligibleBytes)}) may exceed snapshot entry/store caps (${maxSnapshotEntries} files / ${formatBytes(estimatedBackupBudgetBytes)} budget); overflow files will be deleted with prune-manifest metadata only`
      );
    }
  }
  const summary = `Prune ${toPrune.length} aged entry(ies) (>${retentionDays}d old, keeping ${kept.length} newest) from ${spec.expectedDir} — reclaim ${formatBytes(reclaimableBytes)}`;
  const previewLines = [
    `Target:    ${spec.expectedDir}`,
    `Retention: >${retentionDays} days old (always keeps newest ${minKeep})`,
    `Prune:     ${toPrune.length} file(s) · reclaim ${formatBytes(reclaimableBytes)}`,
    `Keep:      ${kept.length} file(s)`,
    ...(spec.isCodexTurnDiffs
      ? ['Backup:    Manifest-only (records deleted ref names + commit OIDs; no file content snapshot)']
      : unbackedCount > 0
        ? [`Warning:   ${unbackedCount} file(s) are manifest-only (no content snapshot); ${backedUpCount} file(s) eligible for budgeted snapshot`]
        : ['Backup:    Budgeted content snapshot + prune manifest created before deletion']),
    ...(skippedSymlinks > 0 ? [`Skipped:   ${skippedSymlinks} symlink(s) (never deleted)`] : []),
    ...(skippedSymbolicRefs > 0 ? [`Skipped:   ${skippedSymbolicRefs} symbolic/non-direct ref(s)`] : []),
    ...toPrune.slice(0, 5).map((f) => `  - ${f.relPath} (${formatBytes(f.sizeBytes)})`),
    ...(toPrune.length > 5 ? [`  ... and ${toPrune.length - 5} more`] : []),
  ];

  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath: check.realDir,
    anchorDir: spec.anchor,
    isCodexTurnDiffs: spec.isCodexTurnDiffs,
    retentionDays,
    cutoffMs,
    minKeep,
    pruneCount: toPrune.length,
    keptCount: kept.length,
    reclaimableBytes,
    backupCoverage: { backedUpCount, manifestOnlyCount: unbackedCount },
    largeUnbackedCount: unbackedCount,
    ...(planWarnings.length > 0 ? { warnings: planWarnings } : {}),
    skippedSymlinks,
    toPrune,
    estimatedBytes: reclaimableBytes,
    summary,
    previewLines,
  };
}

/**
 * Remove ONLY parent directories that were actually emptied by deleted files during this prune
 * (never touching pre-existing empty directories elsewhere in the state tree).
 * @feature config-writes
 * @boundary Removes only parent directories that a prune left empty.
 * @returns {string[]} warnings for directories that could not be removed (missing or refilled ones are skipped)
 */
export function removeEmptiedParentDirs(rootDir, deletedFilePaths, platform = process.platform) {
  /** @type {string[]} */
  const warnings = [];
  const realRoot = realpathSafe(rootDir) || path.resolve(rootDir);
  const normRoot = normalizeFsPath(realRoot);
  const candidateDirs = new Set();

  for (const fp of deletedFilePaths) {
    let cur = path.dirname(path.resolve(fp));
    let hops = 0;
    while (hops++ < MAX_STATE_PRUNE_DEPTH) {
      const normCur = normalizeFsPath(cur);
      if (normCur === normRoot || !isPathInsideDir(cur, realRoot, platform)) break;
      candidateDirs.add(cur);
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  // Deepest directories first so newly emptied children allow emptying their parent
  const sorted = [...candidateDirs].sort((a, b) => b.length - a.length);
  for (const d of sorted) {
    try {
      const lst = fs.lstatSync(d);
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      const rem = fs.readdirSync(d);
      if (rem.length === 0) fs.rmdirSync(d);
    } catch (err) {
      // #557: a directory that vanished or refilled meanwhile is fine; any other failure is reported.
      const code = err?.code;
      if (!isMissingPathError(err) && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
        warnings.push(`Could not remove emptied directory ${d}: ${err?.message || String(err)}`);
      }
    }
  }
  return warnings;
}

/**
 * Submit batched `delete <ref> <oldOid>` transactions to `git --git-dir <dir> -c core.hooksPath=/dev/null update-ref --no-deref --stdin`
 * using a case-insensitively scrubbed Git environment, stdin EPIPE handler, and AbortSignal support.
 * @feature subprocess
 * @boundary Runs git update-ref --stdin with shell: false and hooks disabled to delete refs in a batch.
 */
async function runGitUpdateRefBatchDelete(gitExePath, gitRoot, gitDir, refEntries, opts = {}) {
  const scrubbedEnv = {};
  for (const [k, v] of Object.entries(opts.env || process.env)) {
    if (GIT_ENV_OVERRIDES_UPPER.has(k.toUpperCase())) continue;
    scrubbedEnv[k] = v;
  }
  const stdinPayload = refEntries.map((r) => `delete ${r.refName} ${r.expectedOid}\n`).join('');

  return new Promise((resolve) => {
    let settled = false;
    let stderr = '';
    let timer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(res);
    };

    const child = spawn(
      gitExePath,
      ['--git-dir', gitDir, '-c', 'core.hooksPath=/dev/null', 'update-ref', '--no-deref', '--stdin'],
      {
        cwd: gitRoot,
        env: scrubbedEnv,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      }
    );

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // Best-effort: the child may have exited already; the abort result stands either way.
      }
      finish({ ok: false, aborted: true, error: 'Aborted by signal' });
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Best-effort: the child may have exited already; the timeout result stands either way.
      }
      finish({ ok: false, error: 'git update-ref timed out' });
    }, 30000);

    // Attach stdin error handler BEFORE writing so asynchronous EPIPE never crashes the process
    child.stdin?.on('error', (err) => {
      finish({ ok: false, error: err?.message || 'git update-ref stdin write failed' });
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      finish({ ok: false, error: err?.message || String(err) });
    });
    child.on('close', (code) => {
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, error: stderr.trim() || `git update-ref exited with code ${code}` });
    });

    try {
      child.stdin?.end(stdinPayload, 'utf8');
    } catch (err) {
      finish({ ok: false, error: err?.message || String(err) });
    }
  });
}

/**
 * Re-check each planned prune entry (ancestors, identity, retention) right before backup and deletion.
 *
 * @param {any} plan
 * @param {string} realDir
 * @param {string} platform
 * @returns {{ verifiedEntries: any[], skippedChanged: string[] }}
 */
function revalidateStatePruneEntries(plan, realDir, platform) {
  const verifiedEntries = [];
  const skippedChanged = [];
  for (const entry of plan.toPrune) {
    const abs = path.resolve(entry.path);
    const anc = verifyNoSymlinkedAncestors(realDir, abs, 'state file', platform);
    if (!anc.ok) {
      skippedChanged.push(`${entry.relPath}: ${anc.error}`);
      continue;
    }
    const lst = lstatSafe(abs);
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) {
      skippedChanged.push(`${entry.relPath}: no longer a regular file`);
      continue;
    }
    const unchanged =
      lst.mtimeMs === entry.mtimeMs &&
      lst.size === entry.sizeBytes &&
      (entry.ino === 0 || (lst.ino === entry.ino && lst.dev === entry.dev)) &&
      (plan.cutoffMs === undefined || lst.mtimeMs < plan.cutoffMs);
    if (!unchanged) {
      skippedChanged.push(`${entry.relPath}: modified since preview`);
      continue;
    }
    verifiedEntries.push({ ...entry, abs });
  }
  return { verifiedEntries, skippedChanged };
}

/**
 * Write the 0600 prune manifest into the validated backup store before any deletion.
 *
 * @param {any} plan
 * @param {string} realDir
 * @param {any[]} verifiedEntries
 * @param {{ backupId: string|null, backedUpCount: number, manifestOnlyCount: number, manifestReasonByPath: Map<string, string> }} coverage
 * @param {any} opts
 * @param {string} platform
 * @returns {Promise<{ ok: boolean, manifestPath?: string, error?: string }>}
 */
async function writeStatePruneManifest(plan, realDir, verifiedEntries, coverage, opts, platform) {
  const { backupId, backedUpCount, manifestOnlyCount, manifestReasonByPath } = coverage;
  const storeRes = await resolveValidatedBackupStoreDir(opts);
  if (!storeRes.ok) return { ok: false, error: `Aborted: ${storeRes.error}` };
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const tok = crypto.randomBytes(4).toString('hex');
  const manifestPath = path.join(storeRes.backupDir, `state-bloat-prune-${ts}-${tok}.json`);

  try {
    writeFileAtomic(
      manifestPath,
      JSON.stringify(
        {
          action: 'doctor-fix-state-bloat',
          timestamp: new Date().toISOString(),
          targetDir: realDir,
          retentionDays: plan.retentionDays,
          keptCount: plan.keptCount,
          backupId,
          backupCoverage: { backedUpCount, manifestOnlyCount },
          plannedPruneCount: verifiedEntries.length,
          entries: verifiedEntries.map((f) => {
            const skipReason = plan.isCodexTurnDiffs ? 'git-ref' : manifestReasonByPath.get(normalizeFsPath(f.abs)) || null;
            return {
              relPath: f.relPath,
              sizeBytes: f.sizeBytes,
              mtimeMs: f.mtimeMs,
              backupCoverage: skipReason ? 'manifest-only' : 'snapshot',
              ...(skipReason ? { skipReason } : {}),
              ...(f.refName ? { refName: f.refName, expectedOid: f.expectedOid } : {}),
            };
          }),
        },
        null,
        2
      ) + '\n',
      { mode: 0o600, platform, tmpPrefix: '.hm-prune-bak', expectedHash: null }
    );
  } catch (err) {
    return { ok: false, error: `Failed to write prune manifest (no files deleted): ${err?.message || String(err)}` };
  }
  return { ok: true, manifestPath };
}

/**
 * Delete planned Codex turn-diff refs through `git update-ref --stdin` batches; never raw-unlinks refs.
 *
 * @param {any} plan
 * @param {any[]} verifiedEntries
 * @param {any} opts
 * @param {string} platform
 * @returns {Promise<{ ok: boolean, error?: string, prunedCount?: number, freedBytes?: number, errors?: string[] }>}
 */
async function pruneCodexTurnDiffRefs(plan, verifiedEntries, opts, platform) {
  let prunedCount = 0;
  let freedBytes = 0;
  const errors = [];
  // NEVER fall back to raw unlinkSync for Codex turn-diff refs in real Git mode!
  const gitRoot = plan.anchorDir;
  const gitDirCheck = verifyNoSymlinkedAncestors(gitRoot, path.join(gitRoot, '.git'), 'git directory', platform);
  const gitHeadStat = gitDirCheck.ok ? lstatSafe(path.join(gitDirCheck.realDir, 'HEAD')) : null;
  if (!gitDirCheck.ok || !gitHeadStat || gitHeadStat.isSymbolicLink() || !gitHeadStat.isFile()) {
    return { ok: false, error: 'Aborted: verified .git repository directory/HEAD not found (refusing raw ref unlink)' };
  }

  const { resolveStandaloneInstallerCommand } = await loadLazyMod('utilities', UTILITIES_MOD_URL);
  const gitResolved = resolveStandaloneInstallerCommand('git', {
    platform,
    env: opts.env,
    homeDir: opts.homeDir,
    cwd: gitRoot,
    processCwd: process.cwd(),
  });
  if (!gitResolved.ok || !gitResolved.path) {
    return { ok: false, error: gitResolved.error || 'Trusted git executable not found to safely prune turn-diff refs' };
  }

  for (let offset = 0; offset < verifiedEntries.length; offset += GIT_UPDATE_REF_BATCH_SIZE) {
    const batch = verifiedEntries.slice(offset, offset + GIT_UPDATE_REF_BATCH_SIZE);
    const batchRes = await runGitUpdateRefBatchDelete(gitResolved.path, gitRoot, gitDirCheck.realDir, batch, {
      env: gitResolved.env,
      signal: opts.signal,
    });
    if (batchRes.ok) {
      prunedCount += batch.length;
      freedBytes += batch.reduce((s, e) => s + e.sizeBytes, 0);
    } else {
      errors.push(batchRes.error || 'git update-ref batch failed');
      if (batchRes.aborted) break;
    }
  }
  return { ok: true, prunedCount, freedBytes, errors };
}

/**
 * Unlink verified state files after a last identity check, then remove emptied parent directories.
 *
 * @param {any[]} verifiedEntries
 * @param {string} realDir
 * @param {string} platform
 * @param {string[]} warnings  receives skip notices and parent-dir cleanup warnings
 * @returns {{ prunedCount: number, freedBytes: number, errors: string[], deletedFiles: string[] }}
 */
function unlinkVerifiedStateFiles(verifiedEntries, realDir, platform, warnings, opts = {}) {
  let prunedCount = 0;
  let freedBytes = 0;
  const errors = [];
  const deletedFiles = [];
  for (const entry of verifiedEntries) {
    const anc = verifyNoSymlinkedAncestors(realDir, entry.abs, 'state file', platform);
    if (!anc.ok) {
      warnings.push(`Skipped ${entry.relPath}: ${anc.error}`);
      continue;
    }
    if (isPathOrSubtreeWindowsMountInWsl(entry.abs, { isWsl: opts.isWsl, mountsText: opts.mountsText, checkSubtree: false })) {
      warnings.push(`Skipped ${entry.relPath}: file resides on a Windows-backed WSL mount`);
      continue;
    }
    const lst = lstatSafe(entry.abs);
    if (
      !lst ||
      lst.isSymbolicLink() ||
      !lst.isFile() ||
      lst.mtimeMs !== entry.mtimeMs ||
      lst.size !== entry.sizeBytes ||
      (entry.ino !== 0 && (lst.ino !== entry.ino || lst.dev !== entry.dev))
    ) {
      warnings.push(`Skipped ${entry.relPath}: file changed before deletion`);
      continue;
    }
    try {
      fs.unlinkSync(entry.abs);
      prunedCount++;
      freedBytes += lst.size;
      deletedFiles.push(entry.abs);
    } catch (err) {
      errors.push(`${entry.relPath}: ${err?.message || String(err)}`);
    }
  }
  if (deletedFiles.length > 0) {
    warnings.push(...removeEmptiedParentDirs(realDir, deletedFiles, platform));
  }
  return { prunedCount, freedBytes, errors, deletedFiles };
}

/**
 * @feature config-writes
 * @boundary Deletes planned stale state files and atomically writes the related records.
 */
export async function applyStateBloatFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const check = verifyNoSymlinkedAncestors(plan.anchorDir, plan.targetPath, 'harness state directory', platform);
  if (!check.ok) {
    return { ...plan, ok: false, status: 'failed', error: check.error };
  }
  if (checkStateDirMountBlocked(check.realDir, opts)) {
    return { ...plan, ok: false, status: 'failed', error: `Refusing to prune state directory residing on or containing a mounted filesystem (${check.realDir})` };
  }

  // Revalidate EVERY candidate file's ancestor chain, identity, and retention eligibility before backup & deletion!
  const { verifiedEntries, skippedChanged } = revalidateStatePruneEntries(plan, check.realDir, platform);

  if (verifiedEntries.length === 0) {
    return {
      ...plan,
      ok: true,
      status: 'noop',
      warnings: skippedChanged,
      message: 'No eligible unchanged state files remained to prune',
    };
  }

  const warnings = [...skippedChanged];
  let backupId = null;
  const manifestReasonByPath = new Map();
  let backedUpCount = 0;
  let manifestOnlyCount = 0;

  // For non-git state files (file-history, debug, tmp), pre-classify with backup.js's own rules
  // and size content backup within the store budget, recording binary/oversized/overflow files manifest-only (#341)
  if (!plan.isCodexTurnDiffs) {
    const backupMod = await loadLazyMod('backup', BACKUP_MOD_URL);
    const classifyFn = backupMod.classifyBackupTargetEligibility;
    const backupable = [];
    const safeVerified = [];
    let preIneligibleCount = 0;

    for (const f of verifiedEntries) {
      if (backupMod.isProtectedBackupAuthPath?.(f.abs)) {
        warnings.push(`Skipped ${f.relPath}: protected auth file`);
        continue;
      }
      const cls = classifyFn(f.abs, {
        configDir: opts.configDir,
        backupDir: opts.backupDir,
        checkContent: true,
        isWsl: opts.isWsl,
        mountsText: opts.mountsText,
      });
      if (!cls.eligible && cls.reason === 'protected-auth') {
        warnings.push(`Skipped ${f.relPath}: protected auth file`);
        continue;
      }
      safeVerified.push(f);
      if (cls.eligible) {
        backupable.push(f);
      } else if (BENIGN_MANIFEST_ONLY_REASONS.has(cls.reason)) {
        preIneligibleCount++;
        manifestReasonByPath.set(normalizeFsPath(f.abs), cls.reason);
      } else {
        return {
          ...plan,
          ok: false,
          status: 'failed',
          error: `Aborted: state file ${f.relPath} is not backup-eligible (${cls.reason})`,
        };
      }
    }

    verifiedEntries.length = 0;
    verifiedEntries.push(...safeVerified);
    if (verifiedEntries.length === 0) {
      return {
        ...plan,
        ok: true,
        status: 'noop',
        warnings,
        message: 'No eligible unchanged state files remained to prune',
      };
    }

    if (preIneligibleCount > 0) {
      warnings.push(
        `Skipped full content backup for ${preIneligibleCount} manifest-only file(s) (binary, > ${formatBytes(MAX_BACKUP_FILE_BYTES)}, or .log/ephemeral); prune manifest recorded`
      );
    }

    if (backupable.length > 0 && opts.skipContentBackup !== true) {
      const contentBackupBudgetBytes = resolveStateBloatBackupBudgetBytes(backupMod.MAX_STORE_BYTES, opts);
      const backup = await invokeBackupStrict(
        'doctor-fix-state-bloat',
        backupable.map((f) => f.abs),
        {
          ...opts,
          maxSnapshotCompressedBytes: contentBackupBudgetBytes,
          stopAtStoreCap: true,
          note: `Before pruning ${backupable.length} aged state file(s) in ${path.basename(check.realDir)}`,
        }
      );
      if (!backup.ok) {
        return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
      }
      backupId = backup.backupId;
      const storeCapSkipped = Array.isArray(backup.storeCapSkipped) ? backup.storeCapSkipped : [];
      for (const sk of storeCapSkipped) {
        if (typeof sk?.path === 'string') {
          manifestReasonByPath.set(normalizeFsPath(path.resolve(sk.path)), 'store-cap');
        }
      }
      if (storeCapSkipped.length > 0) {
        warnings.push(
          `Content backup reached store budget (${formatBytes(contentBackupBudgetBytes)}); ${storeCapSkipped.length} additional aged file(s) recorded manifest-only`
        );
      }
      backedUpCount = Math.max(0, backupable.length - storeCapSkipped.length);
      manifestOnlyCount = verifiedEntries.length - backedUpCount;
    } else {
      for (const f of backupable) {
        manifestReasonByPath.set(normalizeFsPath(f.abs), 'skip-content-backup');
      }
      backedUpCount = 0;
      manifestOnlyCount = verifiedEntries.length;
    }
  } else {
    backedUpCount = 0;
    manifestOnlyCount = verifiedEntries.length;
  }

  // Validate backup store (honoring HM_BACKUP_DIR and rejecting symlinked backup dirs) and catch manifest write errors cleanly
  const manifest = await writeStatePruneManifest(plan, check.realDir, verifiedEntries, {
    backupId, backedUpCount, manifestOnlyCount, manifestReasonByPath,
  }, opts, platform);
  if (!manifest.ok) return { ...plan, ok: false, status: 'failed', backupId, error: manifest.error };
  const manifestPath = manifest.manifestPath;

  let prunedCount = 0;
  let freedBytes = 0;
  const errors = [];
  let deletedFiles = [];

  if (plan.isCodexTurnDiffs && opts.useGit !== false) {
    const gitRes = await pruneCodexTurnDiffRefs(plan, verifiedEntries, opts, platform);
    if (!gitRes.ok) return { ...plan, ok: false, status: 'failed', manifestPath, error: gitRes.error };
    prunedCount = gitRes.prunedCount;
    freedBytes = gitRes.freedBytes;
    errors.push(...gitRes.errors);
  } else {
    const unlinkRes = unlinkVerifiedStateFiles(verifiedEntries, check.realDir, platform, warnings, opts);
    prunedCount = unlinkRes.prunedCount;
    freedBytes = unlinkRes.freedBytes;
    errors.push(...unlinkRes.errors);
    deletedFiles = unlinkRes.deletedFiles;
  }

  if (errors.length > 0 && prunedCount === 0) {
    return {
      ...plan,
      ok: false,
      status: 'failed',
      prunedCount: 0,
      freedBytes: 0,
      backupId,
      manifestPath,
      warnings: [...warnings, ...errors],
      error: `Failed to prune state entries: ${errors.slice(0, 3).join('; ')}`,
    };
  }

  const allWarnings = [...warnings, ...errors];
  return {
    ...plan,
    ok: errors.length === 0,
    status: errors.length === 0 ? 'applied' : 'failed',
    prunedCount, freedBytes, backupId, manifestPath,
    backupCoverage: { backedUpCount, manifestOnlyCount },
    ...(deletedFiles.length > 0 ? { targetPaths: deletedFiles, afterSha256ByPath: Object.fromEntries(deletedFiles.map((p) => [path.resolve(p), '__ABSENT__'])) } : {}),
    ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}),
    ...(errors.length > 0 ? { error: `Pruned ${prunedCount}, failed ${errors.length}: ${errors[0]}` } : {}),
    message: `Pruned ${prunedCount} aged entry(ies), freed ${formatBytes(freedBytes)}${backupId ? ` (backup: ${backupId})` : ''} (manifest: ${path.basename(manifestPath)})`,
  };
}
