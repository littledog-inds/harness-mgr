// Target planning, drift conflict resolution, and write-queue preparation for MCP sync.

import {
  assertSafeProjectPath,
  buildSyncDiffPreview,
  checkSyncOutputSize,
  classifyTargetDrift,
  getBaselineEntry,
  isSameFilePath,
  normalizeDriftPolicy,
  readFileUtf8Safe,
  sha256Hex,
  summarizeSyncDiff,
} from '../drift-store.js';
import { mcpServerHash } from './normalize.js';
import {
  listTargetServerNames,
  parseServersFromTarget,
  renderMcpTargetContent,
  sanitizeMcpContentForDiff,
} from './render.js';

/**
 * Strip raw contents and guarantee redacted diff previews in operation summaries.
 *
 * @param {any[]} items
 */
export function summarizeMcpOperations(items) {
  return items.map((item) => ({
    targetId: item.targetId,
    label: item.label,
    relPath: item.relPath,
    absPath: item.absPath,
    status: item.status,
    reason: item.reason,
    hasDrift: Boolean(item.hasDrift),
    resolution: item.resolution || null,
    plannedAction: item.plannedAction || null,
    appliedAction: item.appliedAction || null,
    currentHash: item.currentHash || null,
    desiredHash: item.desiredHash || null,
    baselineHash: item.baselineHash || null,
    diff: summarizeSyncDiff(item.diff),
    error: item.error || null,
  }));
}

/**
 * Names that an earlier sync wrote to a target (`managedServers`) and that the canonical source no
 * longer has: they are removed from that target. Target-only servers were never managed, and a
 * server that is still in the source but refused (plaintext secret) is left alone.
 *
 * @param {any} baselineEntry
 * @param {Set<string>} activeNames
 * @param {Set<string>} protectedNames
 * @returns {string[]}
 */
export function staleManagedNames(baselineEntry, activeNames, protectedNames) {
  return Array.isArray(baselineEntry?.managedServers)
    ? baselineEntry.managedServers.filter((n) => !activeNames.has(n) && !protectedNames.has(n))
    : [];
}

/**
 * Baselines written before `managedServers` existed only have `servers` (every name in the target).
 *
 * @param {any} baselineEntry
 * @returns {string[]}
 */
export function managedNamesOf(baselineEntry) {
  return Array.isArray(baselineEntry?.managedServers)
    ? baselineEntry.managedServers
    : Array.isArray(baselineEntry?.servers)
      ? baselineEntry.servers
      : [];
}

/**
 * Plan a single MCP sync target against the canonical server list and baseline store.
 *
 * @param {any} ctx
 * @param {any} targetDef
 * @param {any[]} serversToSync
 * @param {Set<string>} syncNameSet
 */
function planTargetItem(ctx, targetDef, serversToSync, syncNameSet) {
  const { projectRoot, safeSource, initialSourceHash, store, refusedSourceNames, refusedSourceSet, warnings, explicitPolicy, opts } = ctx;
  const safeTarget = assertSafeProjectPath(projectRoot, targetDef.relPath, { allowLeafSymlinkInsideRoot: false });
  if (!safeTarget.ok || !safeTarget.absPath || !safeTarget.relPath) {
    return {
      targetDef,
      targetId: targetDef.id,
      label: targetDef.label,
      relPath: targetDef.relPath,
      absPath: null,
      status: 'error',
      reason: safeTarget.reason || 'unsafe-path',
      hasDrift: false,
      desiredContent: null,
      currentContent: null,
      currentHash: null,
      expectedHash: null,
      desiredHash: null,
      baselineHash: null,
      diff: null,
      error: safeTarget.error || 'Unsafe target path',
      resolution: null,
      plannedAction: null,
      appliedAction: null,
    };
  }

  if (isSameFilePath(safeTarget.absPath, safeSource.absPath)) {
    return {
      targetDef,
      targetId: targetDef.id,
      label: targetDef.label,
      relPath: safeTarget.relPath,
      absPath: safeTarget.absPath,
      status: 'source',
      reason: 'is-canonical-source',
      hasDrift: false,
      desiredContent: null,
      currentContent: null,
      currentHash: initialSourceHash,
      expectedHash: initialSourceHash,
      desiredHash: initialSourceHash,
      baselineHash: null,
      diff: null,
      error: null,
      resolution: null,
      plannedAction: null,
      appliedAction: 'skipped-source',
    };
  }

  const baselineEntry = getBaselineEntry(store, safeTarget.absPath);
  const staleManaged = staleManagedNames(baselineEntry, syncNameSet, refusedSourceSet);
  // No server to sync: only a target with a stale managed server has work to do.
  if (serversToSync.length === 0 && staleManaged.length === 0) return null;

  const currentRead = readFileUtf8Safe(safeTarget.absPath, { allowSymlink: false });
  if (serversToSync.length === 0 && currentRead.ok && !currentRead.exists) return null;
  if (!currentRead.ok) {
    return {
      targetDef,
      targetId: targetDef.id,
      label: targetDef.label,
      relPath: safeTarget.relPath,
      absPath: safeTarget.absPath,
      status: 'error',
      reason: 'read-error',
      hasDrift: false,
      desiredContent: null,
      currentContent: null,
      currentHash: null,
      expectedHash: null,
      desiredHash: null,
      baselineHash: null,
      diff: null,
      error: currentRead.error || 'Failed to read target file',
      resolution: null,
      plannedAction: null,
      appliedAction: null,
    };
  }

  const rendered = renderMcpTargetContent(
    targetDef,
    currentRead.exists ? currentRead.content : null,
    serversToSync,
    { removeNames: staleManaged, managedNames: managedNamesOf(baselineEntry), deferJsoncRefusal: true }
  );
  for (const w of rendered.warnings) {
    if (!warnings.includes(w)) warnings.push(w);
  }
  if (!rendered.ok || rendered.content === null) {
    return {
      targetDef,
      targetId: targetDef.id,
      label: targetDef.label,
      relPath: safeTarget.relPath,
      absPath: safeTarget.absPath,
      status: 'error',
      reason: 'invalid-target-format',
      hasDrift: false,
      desiredContent: null,
      currentContent: currentRead.content,
      currentHash: currentRead.sha256,
      expectedHash: currentRead.exists ? currentRead.sha256 : null,
      desiredHash: null,
      baselineHash: null,
      diff: null,
      error: rendered.error || 'Failed to render target file',
      errorCode: rendered.code || null,
      resolution: null,
      plannedAction: null,
      appliedAction: null,
    };
  }

  const drift = classifyTargetDrift({
    desiredContent: rendered.content,
    baselineEntry,
    currentRead,
  });
  // Target-only servers added since the last sync survive a render untouched, so the render matches
  // and the target looks `unchanged`. Compare against the baseline's recorded server names so that
  // `--on-drift pull` still sees (and pulls) them.
  /** @type {string[]} */
  let localAdditions = [];
  if (currentRead.exists && Array.isArray(baselineEntry?.servers)) {
    const known = new Set([...baselineEntry.servers, ...serversToSync.map((s) => s.name), ...refusedSourceNames]);
    localAdditions = listTargetServerNames(targetDef, currentRead.content).filter((n) => !known.has(n));
  }
  if (drift.status === 'unchanged' && localAdditions.length > 0 && explicitPolicy === 'pull') {
    drift.status = 'conflict';
    drift.reason = 'local-server-added';
    drift.hasDrift = true;
  }
  const diff =
    drift.status === 'create' || drift.status === 'update' || drift.status === 'conflict'
      ? buildSyncDiffPreview({
          targetLabel: safeTarget.relPath,
          currentContent: currentRead.exists ? sanitizeMcpContentForDiff(targetDef, currentRead.content) : null,
          desiredContent: sanitizeMcpContentForDiff(targetDef, rendered.content) || '',
          redact: true,
          width: opts.diffWidth ?? null,
          sideBySide: Boolean(opts.sideBySide),
          ascii: Boolean(opts.ascii),
        })
      : null;

  return {
    targetDef,
    targetId: targetDef.id,
    label: targetDef.label,
    relPath: safeTarget.relPath,
    absPath: safeTarget.absPath,
    status: drift.status,
    reason: drift.reason,
    hasDrift: drift.hasDrift,
    desiredContent: rendered.content,
    currentContent: currentRead.exists ? currentRead.content : null,
    currentHash: drift.currentHash,
    expectedHash: currentRead.exists ? drift.currentHash : null,
    desiredHash: drift.desiredHash,
    baselineHash: drift.baselineHash,
    diff,
    error: drift.error,
    resolution: null,
    plannedAction: null,
    appliedAction: null,
    localAdditions,
    writtenNames: rendered.written,
    jsoncRefusal: rendered.jsoncRefusal || null,
  };
}

/**
 * Build the per-target sync plan and validate rendered output sizes.
 *
 * @param {any} ctx
 * @param {any[]} targets
 * @param {any[]} serversToSync
 */
export function buildSyncPlan(ctx, targets, serversToSync) {
  const items = [];
  const syncNameSet = new Set(serversToSync.map((s) => s.name));
  for (const targetDef of targets) {
    const item = planTargetItem(ctx, targetDef, serversToSync, syncNameSet);
    if (item) items.push(item);
  }
  // Refuse oversized rendered output BEFORE any write or successful dry-run (the next run could not read it back).
  for (const item of items) {
    if (item.status === 'error' || item.status === 'source') continue;
    const sizeError = checkSyncOutputSize(item.desiredContent, item.relPath);
    if (sizeError) {
      item.status = 'error';
      item.reason = 'output-too-large';
      item.error = sizeError;
      item.diff = null;
    }
  }
  return items;
}

/**
 * Resolve drift conflicts via explicit `--on-drift` policy or interactive `resolveDrift` callback.
 *
 * @param {any} ctx
 * @param {any[]} plan
 * @param {any[]} conflicts
 * @returns {Promise<{ earlyResult: any, resolvedConflicts: Array<{ item: any, policy: 'keep-local' | 'pull' | 'overwrite' }> }>}
 */
export async function resolvePlanConflicts(ctx, plan, conflicts) {
  const { projectRoot, safeSource, dryRun, explicitPolicy, signal, opts, safeServers, refusedServers, warnings, store, abortedResult } = ctx;

  // Dry-run WITHOUT explicit --on-drift: return raw plan + conflicts preview with zero writes.
  if (dryRun && conflicts.length > 0 && !explicitPolicy) {
    return {
      earlyResult: {
        ok: true,
        exitCode: 0,
        code: null,
        error: null,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun: true,
        pulledFrom: null,
        canonicalUpdated: false,
        canonicalDiff: null,
        syncedServers: safeServers.map((s) => s.name),
        refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: null,
        baselinesPath: store.filePath,
      },
      resolvedConflicts: [],
    };
  }

  /** @type {Array<{ item: any, policy: 'keep-local' | 'pull' | 'overwrite' }>} */
  const resolvedConflicts = [];
  if (conflicts.length === 0) {
    return { earlyResult: null, resolvedConflicts };
  }

  if (explicitPolicy) {
    for (const item of conflicts) {
      item.resolution = explicitPolicy;
      resolvedConflicts.push({ item, policy: explicitPolicy });
    }
    return { earlyResult: null, resolvedConflicts };
  }

  if (typeof opts.resolveDrift === 'function' && !opts.noInput) {
    for (const item of conflicts) {
      if (signal?.aborted) {
        return {
          earlyResult: abortedResult({
            sourcePath: safeSource.absPath,
            sourceRelPath: safeSource.relPath,
            syncedServers: safeServers.map((s) => s.name),
            refusedServers,
            warnings,
            operations: summarizeMcpOperations(plan),
            conflicts: summarizeMcpOperations(conflicts),
            baselinesPath: store.filePath,
          }),
          resolvedConflicts,
        };
      }
      const choice = await opts.resolveDrift({
        targetId: item.targetId,
        label: item.label,
        relPath: item.relPath,
        absPath: item.absPath,
        reason: item.reason,
        diff: item.diff,
      });
      if (signal?.aborted) {
        return {
          earlyResult: abortedResult({
            sourcePath: safeSource.absPath,
            sourceRelPath: safeSource.relPath,
            syncedServers: safeServers.map((s) => s.name),
            refusedServers,
            warnings,
            operations: summarizeMcpOperations(plan),
            conflicts: summarizeMcpOperations(conflicts),
            baselinesPath: store.filePath,
          }),
          resolvedConflicts,
        };
      }
      const normChoice = normalizeDriftPolicy(choice);
      if (!normChoice) {
        return {
          earlyResult: {
            ok: false,
            exitCode: 1,
            code: 'DRIFT_CONFLICT',
            error: `Sync aborted: unresolved drift conflict in ${item.relPath}.`,
            projectRoot,
            sourcePath: safeSource.absPath,
            sourceRelPath: safeSource.relPath,
            dryRun: false,
            syncedServers: safeServers.map((s) => s.name),
            refusedServers,
            warnings,
            operations: summarizeMcpOperations(plan),
            conflicts: summarizeMcpOperations(conflicts),
            backup: null,
            baselinesPath: store.filePath,
          },
          resolvedConflicts,
        };
      }
      item.resolution = normChoice;
      resolvedConflicts.push({ item, policy: normChoice });
    }
    return { earlyResult: null, resolvedConflicts };
  }

  const conflictList = conflicts.map((c) => c.relPath).join(', ');
  return {
    earlyResult: {
      ok: false,
      exitCode: 1,
      code: 'DRIFT_CONFLICT',
      error: `Drift conflict detected in ${conflicts.length} MCP target(s): ${conflictList}. Refusing to overwrite local edits without --on-drift <keep-local|pull|overwrite>.`,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun: false,
      syncedServers: safeServers.map((s) => s.name),
      refusedServers,
      warnings,
      operations: summarizeMcpOperations(plan),
      conflicts: summarizeMcpOperations(conflicts),
      backup: null,
      baselinesPath: store.filePath,
    },
    resolvedConflicts,
  };
}

/**
 * Compute baseline metadata (`servers`, `managedServers`, `serverHashes`) for a target file.
 * Local additions that were NOT pulled stay out so a later `--on-drift pull` still sees them.
 *
 * @param {any} item
 * @param {string} content
 * @param {any} prevBaseline
 * @param {{ pullIds: Set<string>, safeNameSet: Set<string>, refusedSourceSet: Set<string>, refusedPullNames: Set<string> }} sets
 */
function buildBaselineMeta(item, content, prevBaseline, sets) {
  const unpulled = new Set(sets.pullIds.has(item.targetId) ? [] : item.localAdditions || []);
  const parsed = typeof content === 'string' && content.trim() ? parseServersFromTarget(item.targetDef, content) : null;
  const presentServers = parsed?.ok ? parsed.servers : [];
  const present = [...new Set(presentServers.map((s) => s.name))].sort();
  const written = new Set(item.writtenNames || []);
  const prevManaged = new Set(Array.isArray(prevBaseline?.managedServers) ? prevBaseline.managedServers : []);
  const inSource = (n) => sets.safeNameSet.has(n) || sets.refusedSourceSet.has(n) || sets.refusedPullNames.has(n);
  return {
    servers: present.filter((n) => !unpulled.has(n)),
    managedServers: present.filter((n) => written.has(n) || (prevManaged.has(n) && inSource(n))),
    serverHashes: Object.fromEntries(
      presentServers
        .filter((srv) => !unpulled.has(srv.name))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((srv) => [srv.name, mcpServerHash(srv)])
    ),
  };
}

/**
 * Validate prepared write queue for re-render errors, JSONC comment refusals, and output size limits.
 *
 * @param {any} ctx
 * @param {any[]} plan
 * @param {any[]} conflicts
 * @param {any} pullState
 * @param {any[]} writeQueue
 * @param {string[]} rerenderErrors
 * @param {string[]} jsoncRefusals
 */
function validatePreparedQueue(ctx, plan, conflicts, pullState, writeQueue, rerenderErrors, jsoncRefusals) {
  const { projectRoot, safeSource, dryRun, store, safeServers, refusedServers, warnings, failResult } = ctx;
  const { pulledFrom, canonicalNewContent, canonicalWillChange } = pullState;

  if (rerenderErrors.length > 0) {
    for (const w of writeQueue) w.item.appliedAction = null;
    return failResult('RENDER_FAILED', `${rerenderErrors.join('; ')}. No file was changed.`, {
      pulledFrom,
      operations: summarizeMcpOperations(plan),
      conflicts: summarizeMcpOperations(conflicts),
    });
  }

  if (jsoncRefusals.length > 0) {
    for (const w of writeQueue) w.item.appliedAction = null;
    return failResult('JSONC_COMMENTS_PRESENT', `${jsoncRefusals.join('; ')} No file was changed.`, {
      pulledFrom,
      operations: summarizeMcpOperations(plan),
      conflicts: summarizeMcpOperations(conflicts),
    });
  }

  const oversized = [
    canonicalWillChange ? checkSyncOutputSize(canonicalNewContent, safeSource.relPath) : null,
    ...writeQueue.map((w) => checkSyncOutputSize(w.desired, w.item.relPath)),
  ].filter(Boolean);
  if (oversized.length > 0) {
    for (const w of writeQueue) w.item.appliedAction = null;
    return {
      ok: false,
      exitCode: 1,
      code: 'OUTPUT_TOO_LARGE',
      error: oversized.join('; '),
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      pulledFrom,
      syncedServers: safeServers.map((s) => s.name),
      refusedServers,
      warnings,
      operations: summarizeMcpOperations(plan),
      conflicts: summarizeMcpOperations(conflicts),
      backup: null,
      baselinesPath: store.filePath,
    };
  }
  return null;
}

/**
 * Re-render targets after any pull, assemble the final write queue and baseline updates,
 * and validate render errors, JSONC comment refusals, and output size limits.
 *
 * @param {any} ctx
 * @param {any[]} plan
 * @param {any[]} conflicts
 * @param {Array<{ item: any, policy: 'keep-local' | 'pull' | 'overwrite' }>} resolvedConflicts
 * @param {{
 *   pullItems: any[],
 *   pulledFrom: string | null,
 *   canonicalNewContent: string | null,
 *   canonicalWillChange: boolean,
 *   refusedPullNames: Set<string>,
 *   removedPullNames: string[],
 * }} pullState
 */
export function prepareWriteQueue(ctx, plan, conflicts, resolvedConflicts, pullState) {
  const { safeSource, dryRun, store, safeServers, refusedSourceSet, warnings, opts } = ctx;
  const { pullItems, canonicalWillChange, refusedPullNames, removedPullNames } = pullState;

  const keepLocalIds = new Set(resolvedConflicts.filter((rc) => rc.policy === 'keep-local').map((rc) => rc.item.targetId));
  const overwriteIds = new Set(resolvedConflicts.filter((rc) => rc.policy === 'overwrite').map((rc) => rc.item.targetId));
  const pullIds = new Set(pullItems.map((p) => p.targetId));
  const safeNameSet = new Set(safeServers.map((s) => s.name));
  const metaSets = { pullIds, safeNameSet, refusedSourceSet, refusedPullNames };

  /** @type {Array<{ item: any, desired: string, desiredHash: string, action: string, skipBaseline?: boolean, baselineMeta: { servers: string[], managedServers: string[], serverHashes: Record<string, string> } }>} */
  const writeQueue = [];
  /** @type {Array<{ path: string, kind: string, targetId: string, sourcePath: string, sha256: string, servers?: string[], managedServers?: string[], serverHashes?: Record<string, string> }>} */
  const baselineUpdates = [];
  /** @type {any[]} */
  const baselineOnlyItems = [];
  /** @type {Array<{ item: any, action: string }>} */
  const appliedAfterSourceWrite = [];
  /** @type {string[]} */
  const rerenderErrors = [];
  /** @type {string[]} */
  const jsoncRefusals = [];

  for (const item of plan) {
    if (item.status === 'source') {
      item.plannedAction = 'skipped-source';
      item.appliedAction = 'skipped-source';
      continue;
    }
    if (keepLocalIds.has(item.targetId)) {
      item.plannedAction = 'kept-local';
      item.appliedAction = 'kept-local';
      item.diff = null;
      continue;
    }

    const isPullTarget = pullIds.has(item.targetId);
    // Exclude any refused local server names when rendering back to the pull target so they are NEVER overwritten!
    const targetServers =
      isPullTarget && refusedPullNames.size > 0
        ? safeServers.filter((s) => !refusedPullNames.has(s.name))
        : safeServers;

    const itemBaseline = getBaselineEntry(store, item.absPath);
    const protectedNames = isPullTarget ? new Set([...refusedSourceSet, ...refusedPullNames]) : refusedSourceSet;
    const legacyPullRemovals =
      !Array.isArray(itemBaseline?.managedServers) && Array.isArray(itemBaseline?.servers)
        ? removedPullNames.filter((n) => itemBaseline.servers.includes(n))
        : [];
    const removeNames = [
      ...new Set([...staleManagedNames(itemBaseline, safeNameSet, protectedNames), ...legacyPullRemovals]),
    ];

    let desired = item.desiredContent;
    if (canonicalWillChange || removedPullNames.length > 0 || (isPullTarget && refusedPullNames.size > 0)) {
      const rerender = renderMcpTargetContent(item.targetDef, item.currentContent, targetServers, {
        removeNames,
        managedNames: managedNamesOf(itemBaseline),
        deferJsoncRefusal: true,
      });
      for (const w of rerender.warnings) {
        if (!warnings.includes(w)) warnings.push(w);
      }
      if (rerender.ok && rerender.content !== null) {
        desired = rerender.content;
        item.writtenNames = rerender.written;
        item.jsoncRefusal = rerender.jsoncRefusal || null;
      } else {
        rerenderErrors.push(rerender.error || `Failed to render ${item.relPath}`);
        continue;
      }
    }
    const desiredHash = sha256Hex(desired);
    item.desiredContent = desired;
    item.desiredHash = desiredHash;

    if (canonicalWillChange || isPullTarget) {
      item.diff =
        item.currentHash === desiredHash
          ? null
          : buildSyncDiffPreview({
              targetLabel: item.relPath,
              currentContent: item.currentContent !== null ? sanitizeMcpContentForDiff(item.targetDef, item.currentContent) : null,
              desiredContent: sanitizeMcpContentForDiff(item.targetDef, desired) || '',
              redact: true,
              width: opts.diffWidth ?? null,
              sideBySide: Boolean(opts.sideBySide),
              ascii: Boolean(opts.ascii),
            });
    }

    const skipBaseline = isPullTarget && refusedPullNames.size > 0;
    if (item.currentHash === desiredHash) {
      const noWriteAction = isPullTarget ? 'pulled' : 'unchanged';
      item.plannedAction = noWriteAction;
      if (canonicalWillChange && !dryRun) {
        appliedAfterSourceWrite.push({ item, action: noWriteAction });
      } else {
        item.appliedAction = noWriteAction;
      }
      const { servers, managedServers, serverHashes } = buildBaselineMeta(item, desired, itemBaseline, metaSets);
      if (
        !skipBaseline &&
        (!itemBaseline ||
          itemBaseline.recoveredFrom ||
          itemBaseline.sha256 !== desiredHash ||
          JSON.stringify(itemBaseline.servers || null) !== JSON.stringify(servers) ||
          JSON.stringify(itemBaseline.managedServers || null) !== JSON.stringify(managedServers) ||
          JSON.stringify(itemBaseline.serverHashes || null) !== JSON.stringify(serverHashes))
      ) {
        baselineOnlyItems.push(item);
        baselineUpdates.push({
          path: item.absPath,
          kind: 'mcp',
          targetId: item.targetId,
          sourcePath: safeSource.absPath,
          sha256: desiredHash,
          servers,
          managedServers,
          serverHashes,
        });
      }
      continue;
    }

    if (
      item.status === 'create' ||
      item.status === 'update' ||
      overwriteIds.has(item.targetId) ||
      isPullTarget ||
      (canonicalWillChange && item.status === 'unchanged')
    ) {
      const action =
        item.status === 'create'
          ? 'created'
          : isPullTarget
            ? 'pulled'
            : overwriteIds.has(item.targetId)
              ? 'overwritten'
              : 'updated';
      if (item.jsoncRefusal) {
        jsoncRefusals.push(item.jsoncRefusal);
        continue;
      }
      item.plannedAction = action;
      item.appliedAction = dryRun ? `would-${action}` : null;
      writeQueue.push({
        item,
        desired,
        desiredHash,
        action,
        skipBaseline,
        baselineMeta: buildBaselineMeta(item, desired, itemBaseline, metaSets),
      });
    }
  }

  const earlyResult = validatePreparedQueue(ctx, plan, conflicts, pullState, writeQueue, rerenderErrors, jsoncRefusals);
  return { earlyResult, writeQueue, baselineUpdates, baselineOnlyItems, appliedAfterSourceWrite };
}
