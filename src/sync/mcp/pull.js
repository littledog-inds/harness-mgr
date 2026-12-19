// Bidirectional `--on-drift pull` merge, conflict detection, and canonical source re-rendering.

import { editOpenCodeJsonc, isOpenCodeV2, mcpMap, setMcpMap } from '../../opencode-mcp.js';
import { parseJsoncSafe } from '../../ecosystem/shared.js';
import { jsonDeepEqual } from '../../json-equal.js';
import { getBaselineEntry } from '../drift-store.js';
import { inspectMcpServerForSecrets } from './secrets.js';
import {
  MCP_SERVER_FIELDS,
  mcpServerHash,
  normalizeMcpServerDef,
  validateMcpServerDef,
} from './normalize.js';
import { updateCodexConfigToml } from './toml-writer.js';
import {
  jsoncCommentsError,
  jsoncHasComments,
  mergeServerForJsonTarget,
  parseServersFromTarget,
  roundTripServerThroughTarget,
} from './render.js';
import { summarizeMcpOperations } from './plan.js';

/**
 * Parse, validate, and secret-check a locally edited pull target before merging anything.
 *
 * @param {any} ctx
 * @param {any} pullItem
 * @param {any[]} plan
 * @param {any[]} conflicts
 */
function parseAndValidatePullTarget(ctx, pullItem, plan, conflicts) {
  const { projectRoot, safeSource, dryRun, store, safeServers, refusedServers, warnings, failResult } = ctx;
  const parsedPulled = parseServersFromTarget(pullItem.targetDef, pullItem.currentContent || '');
  if (!parsedPulled.ok) {
    return {
      earlyResult: {
        ok: false,
        exitCode: 1,
        code: 'PULL_FAILED',
        error: parsedPulled.error || `Failed to parse ${pullItem.relPath} for pull.`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun,
        syncedServers: safeServers.map((s) => s.name),
        refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: null,
        baselinesPath: store.filePath,
      },
      parsedPulled: null,
      pulledSafe: [],
      refusedPullNames: new Set(),
    };
  }

  // Reject a pull target with an undecodable value or a server that cannot start, before any write.
  const pullDefErrors = [...(parsedPulled.errors || [])];
  const pullBaselineNames = getBaselineEntry(store, pullItem.absPath)?.servers;
  if (parsedPulled.missingRootKey && Array.isArray(pullBaselineNames) && pullBaselineNames.length > 0) {
    pullDefErrors.push(
      `no "${parsedPulled.missingRootKey}" server map found (to remove every server, keep an empty "${parsedPulled.missingRootKey}": {} map)`
    );
  }
  for (const srv of parsedPulled.servers) {
    const problem = validateMcpServerDef(srv);
    if (problem) pullDefErrors.push(`"${srv.name}": ${problem}`);
  }
  if (pullDefErrors.length > 0) {
    return {
      earlyResult: failResult(
        'INVALID_SERVER',
        `Refused pull from ${pullItem.relPath}: invalid MCP server definition(s): ${pullDefErrors.join('; ')}. No file was changed.`,
        { operations: summarizeMcpOperations(plan), conflicts: summarizeMcpOperations(conflicts) }
      ),
      parsedPulled: null,
      pulledSafe: [],
      refusedPullNames: new Set(),
    };
  }

  // Secret-check pulled servers: NEVER pull secrets AND NEVER erase refused local definitions on the pull target!
  /** @type {Set<string>} */
  const refusedPullNames = new Set();
  const pulledSafe = [];
  for (const srv of parsedPulled.servers) {
    const sec = inspectMcpServerForSecrets(srv.name, srv);
    if (!sec.safe) {
      refusedPullNames.add(srv.name);
      const safeFindings = sec.findings.map((f) => ({ field: f.field, reason: f.reason }));
      refusedServers.push({
        server: srv.name,
        findings: safeFindings,
        warning: `Refused to pull MCP server "${srv.name}" from ${pullItem.relPath}: plaintext secret detected in ${safeFindings.map((f) => f.field).join(', ')} (local definition left untouched).`,
      });
      continue;
    }
    pulledSafe.push(srv);
  }

  return { earlyResult: null, parsedPulled, pulledSafe, refusedPullNames };
}

/**
 * Three-way compare pulled servers against canonical servers and per-server baseline hashes.
 *
 * @param {any} ctx
 * @param {any} pullItem
 * @param {any} parsedPulled
 * @param {any[]} pulledSafe
 */
function computePullChanges(ctx, pullItem, parsedPulled, pulledSafe) {
  const { safeSource, store, safeServers, refusedSourceSet, warnings } = ctx;
  const pullV2 = pullItem.targetId === 'opencode' && isOpenCodeV2(parseJsoncSafe(pullItem.currentContent)?.mcp);
  const canonByName = new Map(safeServers.map((s) => [s.name, s]));
  const pullBaseline = getBaselineEntry(store, pullItem.absPath);
  /** @param {string} name @returns {string | null} */
  const baselineHashOf = (name) =>
    pullBaseline?.serverHashes && Object.hasOwn(pullBaseline.serverHashes, name) ? pullBaseline.serverHashes[name] : null;
  const pullManagedSet = new Set(Array.isArray(pullBaseline?.managedServers) ? pullBaseline.managedServers : []);
  /** @type {string[]} */
  const pullConflictNames = [];
  const changedSafePulled = [];

  for (const srv of pulledSafe) {
    if (refusedSourceSet.has(srv.name)) {
      const w = `Skipped pull of MCP server "${srv.name}" from ${pullItem.relPath}: its definition in ${safeSource.relPath} was refused (plaintext secret) and was left untouched.`;
      if (!warnings.includes(w)) warnings.push(w);
      continue;
    }
    const prev = canonByName.get(srv.name);
    const baseHash = baselineHashOf(srv.name);
    if (!prev) {
      if (pullManagedSet.has(srv.name)) {
        if (!baseHash || mcpServerHash(srv) !== baseHash) pullConflictNames.push(srv.name);
        continue;
      }
      changedSafePulled.push(srv);
      continue;
    }
    if (baseHash && mcpServerHash(srv) === baseHash) continue;
    const asTarget = roundTripServerThroughTarget(pullItem.targetDef, prev, pullV2);
    if (!asTarget) {
      if (baseHash) pullConflictNames.push(srv.name);
      else if (JSON.stringify(prev) !== JSON.stringify(srv)) changedSafePulled.push(srv);
      continue;
    }
    if (JSON.stringify(asTarget) === JSON.stringify(srv)) continue;
    if (baseHash && mcpServerHash(asTarget) !== baseHash) {
      pullConflictNames.push(srv.name);
      continue;
    }
    /** @type {any} */
    const merged = { ...prev };
    for (const field of MCP_SERVER_FIELDS) {
      if (JSON.stringify(srv[field]) !== JSON.stringify(asTarget[field])) merged[field] = srv[field];
    }
    if (JSON.stringify(merged) !== JSON.stringify(prev)) changedSafePulled.push(merged);
  }

  const pulledNames = new Set(parsedPulled.servers.map((s) => s.name));
  const removedPullNames = Array.isArray(pullBaseline?.servers)
    ? pullBaseline.servers.filter((n) => !pulledNames.has(n) && canonByName.has(n))
    : [];
  for (const name of removedPullNames) {
    const baseHash = baselineHashOf(name);
    if (!baseHash) continue;
    const asTarget = roundTripServerThroughTarget(pullItem.targetDef, /** @type {any} */ (canonByName.get(name)), pullV2);
    if (!asTarget || mcpServerHash(asTarget) !== baseHash) pullConflictNames.push(name);
  }

  return { changedSafePulled, removedPullNames, pullConflictNames };
}

/**
 * Render pulled server changes back into a JSON/JSONC canonical source preserving its schema & dialect.
 *
 * @param {any} ctx
 * @param {any} pullItem
 * @param {any[]} changedSafePulled
 * @param {string[]} removedPullNames
 * @param {any[]} plan
 * @param {any[]} conflicts
 */
function renderPulledJsonCanonical(ctx, pullItem, changedSafePulled, removedPullNames, plan, conflicts) {
  const { safeSource, initialSourceContent, parsedSourceJson, sourceSchema, sourceIsLiveClaudeConfig, failResult } = ctx;
  const pulledFrom = pullItem.relPath;
  const updatedDoc = parsedSourceJson ? { ...parsedSourceJson } : {};
  const rootKey = sourceSchema.rootKey;
  const existingCanonMap = { ...mcpMap(updatedDoc, rootKey) };
  const v2 = rootKey === 'mcp' && isOpenCodeV2(updatedDoc.mcp);
  for (const name of removedPullNames) {
    delete existingCanonMap[name];
  }
  /** @type {string[]} */
  const unrepresentable = [];
  for (const srv of changedSafePulled) {
    const existingEntry = Object.hasOwn(existingCanonMap, srv.name) ? existingCanonMap[srv.name] : null;
    // Claude's live `.mcp.json` has no disabled state: `disabled: true` there is ignored and the
    // server would start. Only an hm-owned source records a disabled server.
    const merged = mergeServerForJsonTarget(sourceSchema.dialect, srv, existingEntry, { canonical: !sourceIsLiveClaudeConfig, v2 });
    if (merged.skip || !merged.entry) {
      unrepresentable.push(
        srv.disabled && sourceIsLiveClaudeConfig
          ? `"${srv.name}" (it is disabled in ${pullItem.relPath}, and Claude ignores \`disabled\` in ${safeSource.relPath}; remove the server or use hm.mcp.json as the source)`
          : `"${srv.name}"${merged.reason ? ` (${merged.reason})` : ''}`
      );
      continue;
    }
    // The pulled server must read back from the source format unchanged.
    const readBack = normalizeMcpServerDef(srv.name, merged.entry, { dialect: sourceSchema.dialect });
    const lostFields = MCP_SERVER_FIELDS.filter(
      (field) => JSON.stringify(readBack ? readBack[field] : null) !== JSON.stringify(srv[field])
    );
    if (lostFields.length > 0) {
      unrepresentable.push(`"${srv.name}" (the ${sourceSchema.dialect} source format cannot store: ${lostFields.join(', ')})`);
      continue;
    }
    Object.defineProperty(existingCanonMap, srv.name, {
      value: merged.entry,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  if (unrepresentable.length > 0) {
    return {
      earlyResult: failResult(
        'PULL_UNREPRESENTABLE',
        `Refused pull from ${pullItem.relPath}: ${safeSource.relPath} cannot represent MCP server(s) ${unrepresentable.join(', ')}. No file was changed.`,
        { pulledFrom, operations: summarizeMcpOperations(plan), conflicts: summarizeMcpOperations(conflicts) }
      ),
      canonicalNewContent: null,
    };
  }
  setMcpMap(updatedDoc, rootKey, existingCanonMap);
  if (rootKey === 'mcp') {
    const canonicalNewContent = editOpenCodeJsonc(initialSourceContent, parsedSourceJson, updatedDoc);
    const earlyResult = canonicalNewContent === null
      ? failResult('INVALID_SOURCE', 'Cannot safely edit OpenCode source. Check for duplicate keys.')
      : null;
    return { earlyResult, canonicalNewContent };
  }
  if (jsoncHasComments(initialSourceContent)) {
    if (!jsonDeepEqual(parsedSourceJson, updatedDoc)) {
      return {
        earlyResult: failResult('JSONC_COMMENTS_PRESENT', jsoncCommentsError(safeSource.relPath), {
          pulledFrom,
          operations: summarizeMcpOperations(plan),
          conflicts: summarizeMcpOperations(conflicts),
        }),
        canonicalNewContent: null,
      };
    }
    return { earlyResult: null, canonicalNewContent: null };
  }
  return { earlyResult: null, canonicalNewContent: `${JSON.stringify(updatedDoc, null, 2)}\n` };
}

/**
 * Execute bidirectional `--on-drift pull` from a drifted target back into the canonical source.
 *
 * @param {any} ctx
 * @param {any[]} plan
 * @param {any[]} conflicts
 * @param {any[]} pullItems
 */
export function executePullPhase(ctx, plan, conflicts, pullItems) {
  const { projectRoot, safeSource, dryRun, store, initialSourceContent, isTomlSource, warnings, failResult } = ctx;
  /** @type {Set<string>} */
  const emptyRefused = new Set();
  if (pullItems.length === 0) {
    return { earlyResult: null, canonicalNewContent: null, pulledFrom: null, refusedPullNames: emptyRefused, removedPullNames: [] };
  }

  if (pullItems.length > 1) {
    const names = pullItems.map((p) => p.relPath).join(', ');
    return {
      earlyResult: {
        ok: false,
        exitCode: 1,
        code: 'AMBIGUOUS_PULL',
        error: `Multiple MCP targets drifted (${names}). Re-run with \`--targets <id> --on-drift pull\` to select one target to pull back into ${safeSource.relPath}.`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun,
        syncedServers: ctx.safeServers.map((s) => s.name),
        refusedServers: ctx.refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: null,
        baselinesPath: store.filePath,
      },
      canonicalNewContent: null,
      pulledFrom: null,
      refusedPullNames: emptyRefused,
      removedPullNames: [],
    };
  }

  const pullItem = pullItems[0];
  const validated = parseAndValidatePullTarget(ctx, pullItem, plan, conflicts);
  if (validated.earlyResult) {
    return { earlyResult: validated.earlyResult, canonicalNewContent: null, pulledFrom: null, refusedPullNames: validated.refusedPullNames, removedPullNames: [] };
  }

  const { changedSafePulled, removedPullNames, pullConflictNames } = computePullChanges(
    ctx,
    pullItem,
    validated.parsedPulled,
    validated.pulledSafe
  );
  if (pullConflictNames.length > 0) {
    return {
      earlyResult: failResult(
        'PULL_CONFLICT',
        `Refused pull from ${pullItem.relPath}: MCP server(s) ${pullConflictNames.map((n) => `"${n}"`).join(', ')} changed in both ${pullItem.relPath} and ${safeSource.relPath} since the last sync. Make the two definitions agree (or use --on-drift overwrite or keep-local), then run sync again. No file was changed.`,
        { pulledFrom: pullItem.relPath, operations: summarizeMcpOperations(plan), conflicts: summarizeMcpOperations(conflicts) }
      ),
      canonicalNewContent: null,
      pulledFrom: pullItem.relPath,
      refusedPullNames: validated.refusedPullNames,
      removedPullNames,
    };
  }
  if ((removedPullNames.length || changedSafePulled.length) && ctx.sourceLayer?.conflicts(removedPullNames, changedSafePulled)) {
    return {
      earlyResult: failResult('AMBIGUOUS_OPENCODE', 'Pull would change an overlapping OpenCode registration. Check opencode.json and opencode.jsonc.'),
      canonicalNewContent: null,
      pulledFrom: pullItem.relPath,
      refusedPullNames: validated.refusedPullNames,
      removedPullNames,
    };
  }
  for (const name of removedPullNames) {
    const w = `Pulled removal of MCP server "${name}" from ${pullItem.relPath}: removed from ${safeSource.relPath} and from targets that sync previously wrote it to.`;
    if (!warnings.includes(w)) warnings.push(w);
  }

  // If a refused credential-bearing server exists on the pull target and NO safe servers changed,
  // abort cleanly so we never overwrite the user's local credential-bearing definition with an older canonical copy!
  if (validated.refusedPullNames.size > 0 && changedSafePulled.length === 0 && removedPullNames.length === 0) {
    return {
      earlyResult: {
        ok: false,
        exitCode: 1,
        code: 'PULL_REFUSED_SECRET',
        error: `Refused pull from ${pullItem.relPath}: local changes contain plaintext secrets (${[...validated.refusedPullNames].join(', ')}). Local configuration was left untouched.`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun,
        pulledFrom: pullItem.relPath,
        syncedServers: ctx.safeServers.map((s) => s.name),
        refusedServers: ctx.refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: null,
        baselinesPath: store.filePath,
      },
      canonicalNewContent: null,
      pulledFrom: pullItem.relPath,
      refusedPullNames: validated.refusedPullNames,
      removedPullNames,
    };
  }

  // Merge ONLY safe pulled servers onto ctx.safeServers
  const mergedMap = new Map(ctx.safeServers.map((s) => [s.name, s]));
  for (const srv of changedSafePulled) mergedMap.set(srv.name, srv);
  for (const name of removedPullNames) mergedMap.delete(name);
  ctx.safeServers = [...mergedMap.values()];
  const pulledFrom = pullItem.relPath;

  /** @type {string | null} */
  let canonicalNewContent = null;
  if (changedSafePulled.length > 0 || removedPullNames.length > 0) {
    if (isTomlSource) {
      const upd = updateCodexConfigToml(initialSourceContent, changedSafePulled, { removeNames: removedPullNames });
      if (upd.error) {
        return {
          earlyResult: failResult(upd.code || 'PULL_FAILED', `${safeSource.relPath}: ${upd.error}`, {
            pulledFrom,
            operations: summarizeMcpOperations(plan),
            conflicts: summarizeMcpOperations(conflicts),
          }),
          canonicalNewContent: null,
          pulledFrom,
          refusedPullNames: validated.refusedPullNames,
          removedPullNames,
        };
      }
      for (const w of upd.warnings) {
        if (!warnings.includes(w)) warnings.push(w);
      }
      if (upd.skipped.length > 0) {
        return {
          earlyResult: failResult(
            'PULL_UNREPRESENTABLE',
            `Refused pull from ${pullItem.relPath}: ${safeSource.relPath} cannot represent MCP server(s) ${upd.skipped.map((n) => `"${n}"`).join(', ')} (${upd.warnings.join(' ')}) No file was changed.`,
            { pulledFrom, operations: summarizeMcpOperations(plan), conflicts: summarizeMcpOperations(conflicts) }
          ),
          canonicalNewContent: null,
          pulledFrom,
          refusedPullNames: validated.refusedPullNames,
          removedPullNames,
        };
      }
      canonicalNewContent = upd.content;
    } else {
      const jsonRes = renderPulledJsonCanonical(ctx, pullItem, changedSafePulled, removedPullNames, plan, conflicts);
      if (jsonRes.earlyResult) {
        return {
          earlyResult: jsonRes.earlyResult,
          canonicalNewContent: null,
          pulledFrom,
          refusedPullNames: validated.refusedPullNames,
          removedPullNames,
        };
      }
      canonicalNewContent = jsonRes.canonicalNewContent;
    }
  }

  return {
    earlyResult: null,
    canonicalNewContent,
    pulledFrom,
    refusedPullNames: validated.refusedPullNames,
    removedPullNames,
  };
}
