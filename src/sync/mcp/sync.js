// Top-level MCP sync orchestrator: source loading, secret filtering, planning, pull, backup, and commit.

import path from 'node:path';
import {
  assertSafeProjectPath,
  buildSyncDiffPreview,
  getBaselineEntry,
  isSameFilePath,
  loadSyncBaselines,
  normalizeDriftPolicy,
  readFileUtf8Safe,
  summarizeSyncDiff,
} from '../drift-store.js';
import { jsoncAstToPlain, parseUniqueJsoncWithSpans } from '../../parsers/jsonc.js';
import { mcpMap } from '../../opencode-mcp.js';
import { checkOpenCodeSyncLayer, guardOpenCodeSource, recoverOpenCodeBaseline } from '../opencode-layer.js';
import {
  MCP_SYNC_TARGETS,
  VALID_MCP_TARGET_IDS,
  projectMcpTarget,
  resolveCanonicalMcpSourcePath,
  resolveMcpSyncTargets,
} from './targets.js';
import { inspectMcpServerForSecrets } from './secrets.js';
import {
  detectJsonMcpSourceSchema,
  extractCanonicalServersFromJson,
  findMalformedMcpServerMaps,
  findMcpServerNameProblems,
  findMissingMcpServerMap,
  validateMcpServerDef,
} from './normalize.js';
import { parseCodexTomlMcpServersDetailed } from './toml-parser.js';
import { sanitizeMcpContentForDiff } from './render.js';
import { missingMcpSyncSpec, readProjectMcpSource } from './doctor.js';
import {
  buildSyncPlan,
  prepareWriteQueue,
  resolvePlanConflicts,
  staleManagedNames,
  summarizeMcpOperations,
} from './plan.js';
import { executePullPhase } from './pull.js';
import { commitSyncPlan, runPreMutationBackup } from './commit.js';

/**
 * Load, parse, and validate the canonical MCP source file and baseline store.
 *
 * @param {string} projectRoot
 * @param {boolean} dryRun
 * @param {any} opts
 */
function loadCanonicalMcpSource(projectRoot, dryRun, opts) {
  const safeSource = resolveCanonicalMcpSourcePath(projectRoot, opts.sourcePath);
  if (!safeSource.ok || !safeSource.absPath || !safeSource.relPath) {
    return {
      earlyResult: {
        ok: false,
        exitCode: 1,
        code: 'UNSAFE_PATH',
        error: safeSource.error || 'Unsafe canonical MCP source path.',
        projectRoot,
        sourcePath: null,
        dryRun,
        syncedServers: [],
        refusedServers: [],
        warnings: [],
        operations: [],
        conflicts: [],
        backup: null,
      },
    };
  }

  const sourceRead = readFileUtf8Safe(safeSource.absPath, { allowSymlink: false });
  if (!sourceRead.ok) {
    return {
      earlyResult: {
        ok: false,
        exitCode: 1,
        code: 'SOURCE_READ_ERROR',
        error: sourceRead.error || `Failed to read canonical MCP source ${safeSource.relPath}.`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun,
        syncedServers: [],
        refusedServers: [],
        warnings: [],
        operations: [],
        conflicts: [],
        backup: null,
      },
    };
  }
  if (!sourceRead.exists || sourceRead.content === null) {
    return {
      earlyResult: {
        ok: false,
        exitCode: 1,
        code: 'SOURCE_NOT_FOUND',
        error: `Canonical MCP config not found: ${safeSource.relPath} (create hm.mcp.json or .mcp.json, or pass --source <path>).`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun,
        syncedServers: [],
        refusedServers: [],
        warnings: [],
        operations: [],
        conflicts: [],
        backup: null,
      },
    };
  }

  const store = loadSyncBaselines({ configDir: opts.configDir, baselinesPath: opts.baselinesPath });
  if (!store.ok) {
    return {
      earlyResult: {
        ok: false,
        exitCode: 1,
        code: store.code || 'BASELINE_READ_ERROR',
        error: store.error || 'Failed to load sync baseline store.',
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun,
        syncedServers: [],
        refusedServers: [],
        warnings: [],
        operations: [],
        conflicts: [],
        backup: null,
        baselinesPath: store.filePath,
      },
    };
  }

  const isTomlSource = /\.toml$/i.test(safeSource.absPath);
  let rawServers;
  let parsedSourceJson = null;
  let sourceSchema = { rootKey: 'mcpServers', dialect: /** @type {'claude-json' | 'gemini-json' | 'opencode-json' | 'cursor-json'} */ ('claude-json') };

  const liveClaudeDef = MCP_SYNC_TARGETS.find((t) => t.format === 'claude-json');
  const sourceIsLiveClaudeConfig =
    !isTomlSource && Boolean(liveClaudeDef) && isSameFilePath(safeSource.absPath, path.resolve(projectRoot, /** @type {any} */ (liveClaudeDef).relPath));

  /** @type {string[]} */
  const sourceDefErrors = [];
  if (isTomlSource) {
    const detailed = parseCodexTomlMcpServersDetailed(sourceRead.content);
    rawServers = detailed.servers;
    sourceDefErrors.push(...detailed.errors);
  } else {
    try {
      parsedSourceJson = jsoncAstToPlain(parseUniqueJsoncWithSpans(sourceRead.content));
    } catch { /* Invalid or duplicate keys must never drive managed removals. */ }
    if (!parsedSourceJson || typeof parsedSourceJson !== 'object' || Array.isArray(parsedSourceJson)) {
      return {
        earlyResult: {
          ok: false,
          exitCode: 1,
          code: 'INVALID_SOURCE',
          error: `Canonical MCP source ${safeSource.relPath} is not a valid JSON object with unique keys.`,
          projectRoot,
          sourcePath: safeSource.absPath,
          sourceRelPath: safeSource.relPath,
          dryRun,
          syncedServers: [],
          refusedServers: [],
          warnings: [],
          operations: [],
          conflicts: [],
          backup: null,
        },
      };
    }
    sourceDefErrors.push(...findMalformedMcpServerMaps(parsedSourceJson));
    const missingMap = findMissingMcpServerMap(parsedSourceJson);
    if (missingMap) sourceDefErrors.push(missingMap);
    sourceSchema = detectJsonMcpSourceSchema(parsedSourceJson, safeSource.absPath);
    rawServers = extractCanonicalServersFromJson(parsedSourceJson, sourceSchema);
    const rootMap = mcpMap(parsedSourceJson, sourceSchema.rootKey);
    if (rootMap && typeof rootMap === 'object' && !Array.isArray(rootMap)) {
      sourceDefErrors.push(...findMcpServerNameProblems(Object.keys(rootMap)));
      for (const [name, cfg] of Object.entries(rootMap)) {
        if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
          sourceDefErrors.push(`"${name}": definition is not an object`);
        }
      }
    }
  }
  for (const srv of rawServers) {
    const problem = validateMcpServerDef(srv);
    if (problem) sourceDefErrors.push(`"${srv.name}": ${problem}`);
  }

  return {
    earlyResult: null,
    safeSource,
    store,
    initialSourceHash: sourceRead.sha256,
    initialSourceContent: sourceRead.content,
    isTomlSource,
    parsedSourceJson,
    sourceSchema,
    sourceIsLiveClaudeConfig,
    rawServers,
    sourceDefErrors,
  };
}

/**
 * Filter out every canonical server containing plaintext secrets/tokens.
 *
 * @param {any[]} rawServers
 */
function filterSafeMcpServers(rawServers) {
  /** @type {Array<NonNullable<ReturnType<typeof import('./normalize.js').normalizeMcpServerDef>>>} */
  const safeServers = [];
  /** @type {Array<{ server: string, findings: Array<{ field: string, reason: string }>, warning: string }>} */
  const refusedServers = [];
  for (const srv of rawServers) {
    const check = inspectMcpServerForSecrets(srv.name, srv);
    if (!check.safe) {
      const safeFindings = check.findings.map((f) => ({ field: f.field, reason: f.reason }));
      const fieldList = safeFindings.map((f) => f.field).join(', ');
      refusedServers.push({
        server: srv.name,
        findings: safeFindings,
        warning: `Refused to sync MCP server "${srv.name}": plaintext secret detected in ${fieldList} (replace with \${ENV_VAR} reference).`,
      });
      continue;
    }
    safeServers.push(srv);
  }
  return { safeServers, refusedServers };
}

/**
 * @overload
 * @param {{projectRoot: string, missingRequirement: import('../../project-manifest.js').ManifestMcpReq, repoServers?: any[]}} opts
 * @returns {Promise<ReturnType<typeof missingMcpSyncSpec>>}
 */
/**
 * @overload
 * @param {Parameters<typeof syncAllMcpConfigs>[0]} [opts]
 * @returns {ReturnType<typeof syncAllMcpConfigs>}
 */
/**
 * A requested manifest entry uses the Doctor transaction for its preview, backup, and write.
 * @param {any} [opts]
 */
export async function syncMcpConfigs(opts = {}) {
  if ('missingRequirement' in opts) {
    return missingMcpSyncSpec(opts.projectRoot, opts.missingRequirement, readProjectMcpSource(opts.projectRoot), opts.repoServers);
  }
  return syncAllMcpConfigs(opts);
}

/**
 * Validate top-level sync options (`signal`, `--on-drift`, `--targets`) before touching the filesystem.
 *
 * @param {string} projectRoot
 * @param {boolean} dryRun
 * @param {any} opts
 * @param {(extra?: Record<string, any>) => any} abortedResult
 */
function validateSyncOptions(projectRoot, dryRun, opts, abortedResult) {
  const signal = opts.signal || null;
  const rawOnDrift = opts.onDrift ?? null;
  const explicitPolicy = rawOnDrift ? normalizeDriftPolicy(rawOnDrift) : null;

  if (signal?.aborted) {
    return { earlyResult: abortedResult(), explicitPolicy: null, targetSel: null };
  }

  const targetSel = resolveMcpSyncTargets(opts.targets);
  if ((rawOnDrift && !explicitPolicy) || !targetSel.ok) {
    const error = rawOnDrift && !explicitPolicy
      ? `Invalid \`--on-drift\` policy "${rawOnDrift}". Expected one of: keep-local, pull, overwrite.`
      : `Unknown or empty MCP sync target(s): ${targetSel.invalid.join(', ')}. Valid targets: ${VALID_MCP_TARGET_IDS.join(', ')}.`;
    return {
      earlyResult: {
        ok: false, exitCode: 2, code: 'INVALID_OPTION', error, projectRoot, sourcePath: null, dryRun,
        syncedServers: [], refusedServers: [], warnings: [], operations: [], conflicts: [], backup: null,
      },
      explicitPolicy: null,
      targetSel: null,
    };
  }

  return { earlyResult: null, explicitPolicy, targetSel };
}

/**
 * Create the shared sync context object passed across planning, pull, backup, and commit phases.
 *
 * @param {any} init
 */
function createSyncContext(init) {
  const { projectRoot, dryRun, safeSource, store, refusedServers, warnings } = init;
  const ctx = {
    ...init,
    failResult: (code, error, extra = {}) => ({
      ok: false,
      exitCode: 1,
      code,
      error,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      syncedServers: ctx.safeServers.map((s) => s.name),
      refusedServers,
      warnings,
      operations: [],
      conflicts: [],
      backup: null,
      baselinesPath: store.filePath,
      ...extra,
    }),
  };
  return ctx;
}

/**
 * Build a redacted diff preview for canonical source changes produced by `--on-drift pull`.
 *
 * @param {any} ctx
 * @param {string | null} canonicalNewContent
 * @param {boolean} canonicalWillChange
 */
function buildCanonicalDiff(ctx, canonicalNewContent, canonicalWillChange) {
  if (!canonicalWillChange || canonicalNewContent === null) return null;
  const { isTomlSource, sourceSchema, safeSource, initialSourceContent, opts } = ctx;
  const canonicalSourceTargetDef = isTomlSource
    ? MCP_SYNC_TARGETS.find((t) => t.format === 'codex-toml')
    : MCP_SYNC_TARGETS.find((t) => t.format === sourceSchema.dialect) || MCP_SYNC_TARGETS[0];
  return buildSyncDiffPreview({
    targetLabel: safeSource.relPath,
    currentContent: sanitizeMcpContentForDiff(canonicalSourceTargetDef, initialSourceContent),
    desiredContent: sanitizeMcpContentForDiff(canonicalSourceTargetDef, canonicalNewContent) || '',
    redact: true,
    width: opts.diffWidth ?? null,
    sideBySide: Boolean(opts.sideBySide),
    ascii: Boolean(opts.ascii),
  });
}

/**
 * Build the final successful sync result payload (for both dry-run and applied syncs).
 *
 * @param {any} ctx
 * @param {any} fields
 */
function buildSyncSuccessResult(ctx, fields) {
  return {
    ok: true,
    exitCode: 0,
    code: null,
    error: null,
    projectRoot: ctx.projectRoot,
    sourcePath: ctx.safeSource.absPath,
    sourceRelPath: ctx.safeSource.relPath,
    dryRun: fields.dryRun,
    pulledFrom: fields.pulledFrom,
    canonicalUpdated: fields.canonicalWillChange,
    canonicalDiff: summarizeSyncDiff(fields.canonicalDiff),
    syncedServers: ctx.safeServers.map((s) => s.name),
    refusedServers: ctx.refusedServers,
    warnings: ctx.warnings,
    operations: summarizeMcpOperations(fields.plan),
    conflicts: summarizeMcpOperations(fields.conflicts),
    backup: fields.backup,
    baselinesPath: ctx.store.filePath,
  };
}

/**
 * Synchronize canonical non-secret MCP server definitions across JSON and Codex TOML targets
 * with strict secret refusal, native env-var translation, field-level redacted diff previews,
 * pre-write hash revalidation, POSIX 0600 / mode preservation, verified pre-mutation backups,
 * and AbortSignal cancellation.
 *
 * @param {{
 *   projectRoot?: string,
 *   sourcePath?: string | null,
 *   targets?: string | string[] | null,
 *   dryRun?: boolean,
 *   onDrift?: string | null,
 *   noInput?: boolean,
 *   configDir?: string,
 *   backupDir?: string,
 *   baselinesPath?: string,
 *   diffWidth?: number | null,
 *   sideBySide?: boolean,
 *   ascii?: boolean,
 *   signal?: AbortSignal | null,
 *   resolveDrift?: ((item: {
 *     targetId: string,
 *     label: string,
 *     relPath: string,
 *     absPath: string,
 *     reason: string,
 *     diff: ReturnType<typeof buildSyncDiffPreview>,
 *   }) => Promise<'keep-local' | 'pull' | 'overwrite' | null> | 'keep-local' | 'pull' | 'overwrite' | null) | null,
 * }} [opts]
 */
async function syncAllMcpConfigs(opts = {}) {
  const projectRoot = path.resolve(opts.projectRoot || process.cwd());
  const dryRun = Boolean(opts.dryRun);
  const signal = opts.signal || null;

  const abortedResult = (extra = {}) => ({
    ok: false,
    exitCode: 130,
    code: 'ABORT_ERR',
    error: 'MCP sync cancelled.',
    projectRoot,
    sourcePath: null,
    dryRun,
    syncedServers: [],
    refusedServers: [],
    warnings: [],
    operations: [],
    conflicts: [],
    backup: null,
    ...extra,
  });

  const optCheck = validateSyncOptions(projectRoot, dryRun, opts, abortedResult);
  if (optCheck.earlyResult) return optCheck.earlyResult;
  const { explicitPolicy, targetSel } = optCheck;

  const loaded = loadCanonicalMcpSource(projectRoot, dryRun, opts);
  if (loaded.earlyResult) return loaded.earlyResult;

  const { safeSource, store, initialSourceContent, rawServers, sourceDefErrors } = loaded;
  /** @type {string[]} */
  const warnings = [];
  if (sourceDefErrors.length > 0) {
    return createSyncContext({
      ...loaded, projectRoot, dryRun, signal, explicitPolicy, opts,
      safeServers: [], refusedServers: [], refusedSourceNames: [], refusedSourceSet: new Set(), warnings, abortedResult,
    }).failResult(
      'INVALID_SERVER',
      `Invalid MCP server definition(s) in ${safeSource.relPath}: ${sourceDefErrors.join('; ')}. No file was changed.`
    );
  }

  const { safeServers, refusedServers } = filterSafeMcpServers(rawServers);
  const refusedSourceNames = refusedServers.map((r) => r.server);
  const refusedSourceSet = new Set(refusedSourceNames);
  const ctx = createSyncContext({
    ...loaded, projectRoot, dryRun, signal, explicitPolicy, opts,
    safeServers, refusedServers, refusedSourceNames, refusedSourceSet, warnings, abortedResult,
  });

  const targets = targetSel.targets.map((target) => projectMcpTarget(target, projectRoot, warnings));
  const sourceLayer = guardOpenCodeSource(projectRoot, safeSource.absPath);
  const openCodeTargets = targets.filter((t) => {
    if (t.id !== 'opencode') return false;
    const safe = assertSafeProjectPath(projectRoot, t.relPath);
    return safe.ok && safe.absPath && !isSameFilePath(safe.absPath, safeSource.absPath);
  });
  const renameError = recoverOpenCodeBaseline(projectRoot, openCodeTargets, store, safeSource.absPath);
  if (renameError) return ctx.failResult('AMBIGUOUS_OPENCODE', renameError);
  const layer = checkOpenCodeSyncLayer(projectRoot, openCodeTargets, store, safeServers);
  if (layer?.error) return ctx.failResult('AMBIGUOUS_OPENCODE', layer.error);
  ctx.sourceLayer = sourceLayer;
  ctx.layer = layer;

  // With no server left to sync, continue only when a selected target still holds a stale managed server.
  const hasStaleManagedTarget =
    ctx.safeServers.length === 0 &&
    targets.some((t) => {
      const sp = assertSafeProjectPath(projectRoot, t.relPath, { allowLeafSymlinkInsideRoot: false });
      return (
        sp.ok && Boolean(sp.absPath) &&
        staleManagedNames(getBaselineEntry(store, /** @type {string} */ (sp.absPath)), new Set(), refusedSourceSet).length > 0
      );
    });

  if (ctx.safeServers.length === 0 && !hasStaleManagedTarget) {
    return {
      ok: true,
      exitCode: 0,
      code: refusedServers.length > 0 ? 'ALL_SERVERS_REFUSED' : 'NO_SERVERS',
      error: null,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      syncedServers: [],
      refusedServers,
      warnings,
      operations: [],
      conflicts: [],
      backup: null,
      baselinesPath: store.filePath,
    };
  }

  const plan = buildSyncPlan(ctx, targets, ctx.safeServers);
  const pathErrors = plan.filter((p) => p.status === 'error');
  if (pathErrors.length > 0) {
    return ctx.failResult(
      pathErrors.every((e) => e.reason === 'output-too-large')
        ? 'OUTPUT_TOO_LARGE'
        : pathErrors.find((e) => e.errorCode)?.errorCode || 'UNSAFE_TARGET',
      pathErrors.map((e) => `${e.relPath}: ${e.error}`).join('; '),
      { operations: summarizeMcpOperations(plan) }
    );
  }

  const conflicts = plan.filter((p) => p.status === 'conflict');
  const conflictRes = await resolvePlanConflicts(ctx, plan, conflicts);
  if (conflictRes.earlyResult) return conflictRes.earlyResult;

  const pullItems = conflictRes.resolvedConflicts.filter((rc) => rc.policy === 'pull').map((rc) => rc.item);
  const pullRes = executePullPhase(ctx, plan, conflicts, pullItems);
  if (pullRes.earlyResult) return pullRes.earlyResult;

  if (layer?.conflicts(ctx.safeServers)) return ctx.failResult('AMBIGUOUS_OPENCODE', 'Pulled server also exists in opencode.json.');

  const canonicalWillChange = pullRes.canonicalNewContent !== null && pullRes.canonicalNewContent !== initialSourceContent;
  const canonicalDiff = buildCanonicalDiff(ctx, pullRes.canonicalNewContent, canonicalWillChange);

  const queueRes = prepareWriteQueue(ctx, plan, conflicts, conflictRes.resolvedConflicts, {
    pullItems,
    pulledFrom: pullRes.pulledFrom,
    canonicalNewContent: pullRes.canonicalNewContent,
    canonicalWillChange,
    refusedPullNames: pullRes.refusedPullNames,
    removedPullNames: pullRes.removedPullNames,
  });
  if (queueRes.earlyResult) return queueRes.earlyResult;

  if (dryRun) {
    return buildSyncSuccessResult(ctx, {
      dryRun: true,
      pulledFrom: pullRes.pulledFrom,
      canonicalWillChange,
      canonicalDiff,
      plan,
      conflicts,
      backup: null,
    });
  }

  if (signal?.aborted) {
    return abortedResult({
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      pulledFrom: pullRes.pulledFrom,
      syncedServers: ctx.safeServers.map((s) => s.name),
      refusedServers,
      warnings,
      operations: summarizeMcpOperations(plan),
      conflicts: summarizeMcpOperations(conflicts),
      baselinesPath: store.filePath,
    });
  }

  const backupStep = await runPreMutationBackup(ctx, plan, conflicts, {
    canonicalWillChange,
    pulledFrom: pullRes.pulledFrom,
    writeQueue: queueRes.writeQueue,
  });
  if (backupStep.earlyResult) return backupStep.earlyResult;

  const commitErr = commitSyncPlan(ctx, plan, conflicts, {
    pulledFrom: pullRes.pulledFrom,
    canonicalWillChange,
    canonicalNewContent: pullRes.canonicalNewContent,
    pullItems,
    writeQueue: queueRes.writeQueue,
    baselineUpdates: queueRes.baselineUpdates,
    baselineOnlyItems: queueRes.baselineOnlyItems,
    appliedAfterSourceWrite: queueRes.appliedAfterSourceWrite,
    backupResult: backupStep.backupResult,
  });
  if (commitErr) return commitErr;

  return buildSyncSuccessResult(ctx, {
    dryRun: false,
    pulledFrom: pullRes.pulledFrom,
    canonicalWillChange,
    canonicalDiff,
    plan,
    conflicts,
    backup: backupStep.backupResult,
  });
}
