// Bounded recursive Markdown `@import` validator with repo containment, cycle detection, and memoization.

import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { isPathInsideDir } from '../fs-safe.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { MAX_BUDGET_IMPORT_HOPS, extractMarkdownAtImports } from '../ecosystem/rules.js';
import {
  MAX_PROJECT_FILE_BYTES,
  hashKeyToken,
  readRepoFileSafe,
  toPosixRelPath,
} from './shared.js';
import { scanTextForHardcodedSecrets } from './secrets.js';

const MAX_TOTAL_IMPORT_VISITS = 256;
const MAX_TOTAL_IMPORT_DIRECTIVES = MAX_TOTAL_IMPORT_VISITS * 8;
const MAX_IMPORT_CACHE_BYTES = 2 * 1024 * 1024;

/**
 * Create mutable traversal/memoization state shared across all instruction roots in a single audit.
 */
export function createImportTraversalState() {
  return {
    /** @type {Map<string, ReturnType<typeof readRepoFileSafe>>} */
    importReadCache: new Map(),
    importCacheBytes: 0,
    scannedImportCanonSet: new Set(),
    /** @type {Map<string, number>} */
    sharedValidatedMinHop: new Map(),
    /** @type {Map<string, Set<string>>} */
    importGraphChildren: new Map(),
    totalImportVisits: 0,
    totalImportDirectives: 0,
    importValidationTruncated: false,
  };
}

/**
 * Propagate transitive reachability from an already-validated import node into a root's
 * reachable canonical set without re-reading disk or spending visit budget.
 *
 * @param {Map<string, Set<string>>} importGraphChildren
 * @param {string} startCanon
 * @param {number} startHop
 * @param {Set<string>} reachableSet
 */
function propagateImportReachability(importGraphChildren, startCanon, startHop, reachableSet) {
  /** @type {Array<[string, number]>} */
  const queue = [[startCanon, startHop]];
  const seen = new Set([startCanon]);
  while (queue.length > 0) {
    const [node, nodeHop] = /** @type {[string, number]} */ (queue.shift());
    reachableSet.add(node);
    if (nodeHop >= MAX_BUDGET_IMPORT_HOPS) continue;
    const children = importGraphChildren.get(node);
    if (!children) continue;
    for (const child of children) {
      if (!seen.has(child)) {
        seen.add(child);
        queue.push([child, nodeHop + 1]);
      }
    }
  }
}

/**
 * Emit a single truncation warning when `@import` directive or visit caps are hit.
 *
 * @param {{ importValidationTruncated: boolean }} state
 * @param {string} harness
 * @param {string} srcAbs
 * @param {string} srcRel
 * @param {number} impLine
 * @param {number} limitCount
 * @param {string} unitLabel
 * @param {(item: any) => void} pushItem
 */
function emitImportTruncated(state, harness, srcAbs, srcRel, impLine, limitCount, unitLabel, pushItem) {
  if (state.importValidationTruncated) return;
  state.importValidationTruncated = true;
  pushItem({
    key: 'instruction-hygiene:import-truncated',
    kind: 'instruction-hygiene',
    severity: 'warn',
    title: `@import validation truncated after ${limitCount} ${unitLabel}`,
    subtitle: 'coverage truncated',
    detail: `@import traversal stopped after reaching the ${limitCount}-${unitLabel.replace(/s$/, '')} limit at ${srcRel}:${impLine}; remaining imported files were not validated or secret-scanned.`,
    harness,
    path: srcAbs,
    relPath: srcRel,
    line: impLine,
    sizeBytes: 0,
  });
}

/**
 * Validate a single `@import` directive against containment, existence, file-type, cycle, and depth rules.
 *
 * @param {{ spec: string, raw: string, line: number }} imp
 * @param {{ srcAbs: string, srcRel: string, srcHash: string, harness: string, absCwd: string, containmentRoots: string[] }} srcCtx
 * @param {number} hop
 * @param {Set<string>} stack
 * @param {(item: any) => void} pushItem
 * @returns {{ localRes: ReturnType<typeof resolveLocalPathSafe>, canon: string, specHash: string } | null}
 */
function resolveImportDirective(imp, srcCtx, hop, stack, pushItem) {
  const { srcAbs, srcRel, srcHash, harness, absCwd, containmentRoots } = srcCtx;
  const specHash = hashKeyToken(imp.spec);

  if (isRemoteOrWslUncPath(imp.spec)) {
    pushItem({
      key: `instruction-hygiene:import-remote:${srcHash}:${imp.line}:${specHash}`,
      kind: 'instruction-hygiene',
      severity: 'error',
      title: `Remote/UNC @import rejected in ${srcRel}`,
      subtitle: `line ${imp.line}`,
      detail: `${srcRel}:${imp.line} references remote/UNC @import "${imp.raw}", which is disallowed.`,
      harness,
      path: srcAbs,
      relPath: srcRel,
      line: imp.line,
      sizeBytes: 0,
    });
    return null;
  }
  if (imp.spec.startsWith('~/')) {
    pushItem({
      key: `instruction-hygiene:import-home:${srcHash}:${imp.line}:${specHash}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `Non-portable home-relative @import in ${srcRel}`,
      subtitle: `line ${imp.line}`,
      detail: `${srcRel}:${imp.line} references "${imp.raw}" outside the repository; repo-only CI audits cannot rely on machine-local home files.`,
      harness,
      path: srcAbs,
      relPath: srcRel,
      line: imp.line,
      sizeBytes: 0,
    });
    return null;
  }
  const resolvedCand =
    path.isAbsolute(imp.spec) || /^[A-Za-z]:[\\/]/.test(imp.spec)
      ? path.resolve(imp.spec)
      : path.resolve(path.dirname(srcAbs), imp.spec);

  if (!containmentRoots.some((r) => isPathInsideDir(resolvedCand, r))) {
    pushItem({
      key: `instruction-hygiene:import-escape:${srcHash}:${imp.line}:${specHash}`,
      kind: 'instruction-hygiene',
      severity: 'error',
      title: `@import escapes repository root in ${srcRel}`,
      subtitle: `line ${imp.line}`,
      detail: `${srcRel}:${imp.line} references "${imp.raw}" which resolves outside the repository root.`,
      harness,
      path: srcAbs,
      relPath: srcRel,
      line: imp.line,
      sizeBytes: 0,
    });
    return null;
  }

  const localRes = resolveLocalPathSafe(resolvedCand, { rejectProtectedAuth: true });
  if (!localRes.ok || !localRes.path) {
    const isEscape = localRes.reason === 'protected-auth' || localRes.reason === 'remote-unc';
    pushItem({
      key: `instruction-hygiene:import-missing:${srcHash}:${imp.line}:${specHash}`,
      kind: 'instruction-hygiene',
      severity: isEscape ? 'error' : 'warn',
      title: `Broken @import in ${srcRel}`,
      subtitle: `line ${imp.line}`,
      detail: `${srcRel}:${imp.line} references "${imp.raw}" which could not be resolved (${localRes.reason || 'not found'}).`,
      harness,
      path: srcAbs,
      relPath: srcRel,
      line: imp.line,
      sizeBytes: 0,
    });
    return null;
  }

  if (!containmentRoots.some((r) => isPathInsideDir(localRes.path, r))) {
    pushItem({
      key: `instruction-hygiene:import-sym-escape:${srcHash}:${imp.line}:${specHash}`,
      kind: 'instruction-hygiene',
      severity: 'error',
      title: `@import symlink escapes repository root in ${srcRel}`,
      subtitle: `line ${imp.line}`,
      detail: `${srcRel}:${imp.line} references "${imp.raw}" whose target resolves outside the repository.`,
      harness,
      path: srcAbs,
      relPath: srcRel,
      line: imp.line,
      sizeBytes: 0,
    });
    return null;
  }

  if (!localRes.isFile) {
    const childRel = toPosixRelPath(localRes.path, absCwd);
    const kindDesc = localRes.isDirectory ? 'a directory' : 'not a regular file';
    pushItem({
      key: `instruction-hygiene:import-not-file:${srcHash}:${imp.line}:${specHash}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `Imported path is ${kindDesc}, not scanned: ${childRel}`,
      subtitle: localRes.isDirectory ? 'directory' : 'not a file',
      detail: `${srcRel}:${imp.line} references "${imp.raw}" (${childRel}), which is ${kindDesc} and was not validated or secret-scanned.`,
      harness,
      path: srcAbs,
      relPath: srcRel,
      line: imp.line,
      sizeBytes: 0,
    });
    return null;
  }

  const canon = normalizeFsPath(localRes.path);
  if (stack.has(canon)) {
    pushItem({
      key: `instruction-hygiene:import-cycle:${srcHash}:${hashKeyToken(canon)}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `Circular @import detected in ${srcRel}`,
      subtitle: `line ${imp.line}`,
      detail: `${srcRel}:${imp.line} creates a circular @import cycle via "${imp.raw}".`,
      harness,
      path: srcAbs,
      relPath: srcRel,
      line: imp.line,
      sizeBytes: 0,
    });
    return null;
  }

  if (hop + 1 > MAX_BUDGET_IMPORT_HOPS) {
    pushItem({
      key: `instruction-hygiene:import-depth:${srcHash}:${imp.line}:${specHash}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `@import chain exceeds ${MAX_BUDGET_IMPORT_HOPS}-hop limit in ${srcRel}`,
      subtitle: `line ${imp.line}`,
      detail: `${srcRel}:${imp.line} exceeds the ${MAX_BUDGET_IMPORT_HOPS}-hop recursive @import depth limit at "${imp.raw}".`,
      harness,
      path: srcAbs,
      relPath: srcRel,
      line: imp.line,
      sizeBytes: 0,
    });
    return null;
  }

  return { localRes, canon, specHash };
}

/**
 * Inspect an imported child file read result (oversized, unreadable, escape, NUL bytes, secrets).
 *
 * @param {string} childPath
 * @param {string} childRel
 * @param {string} canon
 * @param {ReturnType<typeof readRepoFileSafe>} childRead
 * @param {{ srcAbs: string, srcRel: string, srcHash: string, harness: string }} srcCtx
 * @param {{ raw: string, line: number }} imp
 * @param {string} specHash
 * @param {Set<string>} scannedImportCanonSet
 * @param {(item: any) => void} pushItem
 * @returns {boolean} True when child file was read cleanly and should be traversed recursively.
 */
function inspectImportedChildRead(childPath, childRel, canon, childRead, srcCtx, imp, specHash, scannedImportCanonSet, pushItem) {
  const { srcAbs, srcRel, srcHash, harness } = srcCtx;
  if (childRead.status === 'oversized') {
    pushItem({
      key: `instruction-size:import-oversized:${hashKeyToken(canon)}`,
      kind: 'instruction-size',
      severity: 'warn',
      title: `Imported file oversized (>512 KiB), not scanned: ${childRel}`,
      subtitle: `${childRead.sizeBytes} bytes`,
      detail: `${childRel} (imported from ${srcRel}:${imp.line}) exceeds the 512 KiB project audit limit (${childRead.sizeBytes} bytes) and was not validated or secret-scanned.`,
      harness,
      path: childPath,
      relPath: childRel,
      line: 1,
      sizeBytes: childRead.sizeBytes,
    });
    return false;
  }
  if (childRead.status === 'unreadable') {
    pushItem({
      key: `instruction-hygiene:import-unreadable:${hashKeyToken(canon)}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `Imported file unreadable, not scanned: ${childRel}`,
      subtitle: 'unreadable',
      detail: `${childRel} (imported from ${srcRel}:${imp.line}) could not be opened for reading and was not validated or secret-scanned; check file permissions.`,
      harness,
      path: childPath,
      relPath: childRel,
      line: 1,
      sizeBytes: 0,
    });
    return false;
  }
  if (childRead.status === 'escape') {
    pushItem({
      key: `instruction-hygiene:import-sym-escape:${srcHash}:${imp.line}:${specHash}`,
      kind: 'instruction-hygiene',
      severity: 'error',
      title: `@import symlink escapes repository root in ${srcRel}`,
      subtitle: `line ${imp.line}`,
      detail: `${srcRel}:${imp.line} references "${imp.raw}" whose target resolves outside the repository.`,
      harness,
      path: srcAbs,
      relPath: srcRel,
      line: imp.line,
      sizeBytes: 0,
    });
    return false;
  }
  if (childRead.status !== 'ok') return false;

  if (!scannedImportCanonSet.has(canon)) {
    scannedImportCanonSet.add(canon);
    if (childRead.hasNul) {
      pushItem({
        key: `instruction-hygiene:nul:${hashKeyToken(canon)}`,
        kind: 'instruction-hygiene',
        severity: 'error',
        title: `Corrupt imported instruction file (NUL bytes): ${childRel}`,
        subtitle: 'NUL bytes (0x00)',
        detail: `${childRel} contains NUL (0x00) bytes and may be binary or corrupted.`,
        harness,
        path: childPath,
        relPath: childRel,
        line: 1,
        sizeBytes: childRead.sizeBytes,
      });
    } else {
      for (const secretItem of scanTextForHardcodedSecrets(childRead.text, childPath, childRel, harness)) {
        pushItem(secretItem);
      }
    }
  }
  return true;
}

/**
 * Recursively validate `@import` directives strictly inside repo containment bounds with memoization.
 *
 * @param {string} srcAbs
 * @param {string} srcRel
 * @param {string} srcCanon
 * @param {string} text
 * @param {number} hop
 * @param {Set<string>} stack
 * @param {{ harness: string, absCwd: string, containmentRoots: string[], targetReachableSet: Set<string> | null, pushItem: (item: any) => void }} ctx
 * @param {ReturnType<typeof createImportTraversalState>} state
 */
export function checkImportsRecursive(srcAbs, srcRel, srcCanon, text, hop, stack, ctx, state) {
  const { harness, absCwd, containmentRoots, targetReachableSet, pushItem } = ctx;
  const srcHash = hashKeyToken(normalizeFsPath(srcAbs));
  const srcCtx = { srcAbs, srcRel, srcHash, harness, absCwd, containmentRoots };
  const imports = extractMarkdownAtImports(text);

  for (const imp of imports) {
    if (state.totalImportDirectives >= MAX_TOTAL_IMPORT_DIRECTIVES) {
      emitImportTruncated(state, harness, srcAbs, srcRel, imp.line, MAX_TOTAL_IMPORT_DIRECTIVES, 'directives', pushItem);
      return;
    }
    state.totalImportDirectives++;

    const resolved = resolveImportDirective(imp, srcCtx, hop, stack, pushItem);
    if (!resolved || !resolved.localRes.path) continue;
    const { localRes, canon, specHash } = resolved;

    let childSet = state.importGraphChildren.get(srcCanon);
    if (!childSet) {
      childSet = new Set();
      state.importGraphChildren.set(srcCanon, childSet);
    }
    childSet.add(canon);

    const prevMinHop = state.sharedValidatedMinHop.get(canon);
    if (prevMinHop !== undefined && prevMinHop <= hop + 1) {
      if (targetReachableSet) {
        propagateImportReachability(state.importGraphChildren, canon, hop + 1, targetReachableSet);
      }
      continue;
    }

    if (state.totalImportVisits >= MAX_TOTAL_IMPORT_VISITS) {
      emitImportTruncated(state, harness, srcAbs, srcRel, imp.line, MAX_TOTAL_IMPORT_VISITS, 'visits', pushItem);
      return;
    }
    state.totalImportVisits++;
    state.sharedValidatedMinHop.set(canon, hop + 1);
    if (targetReachableSet) {
      targetReachableSet.add(canon);
    }

    let childRead = state.importReadCache.get(canon);
    if (!childRead) {
      childRead = readRepoFileSafe(localRes.path, containmentRoots, MAX_PROJECT_FILE_BYTES);
      const cost = childRead.status === 'ok' ? Buffer.byteLength(childRead.text, 'utf8') : 0;
      if (state.importCacheBytes + cost <= MAX_IMPORT_CACHE_BYTES) {
        state.importReadCache.set(canon, childRead);
        state.importCacheBytes += cost;
      }
    }
    const childRel = toPosixRelPath(localRes.path, absCwd);
    const shouldRecurse = inspectImportedChildRead(
      localRes.path,
      childRel,
      canon,
      childRead,
      srcCtx,
      imp,
      specHash,
      state.scannedImportCanonSet,
      pushItem
    );
    if (shouldRecurse) {
      const nextStack = new Set(stack);
      nextStack.add(canon);
      checkImportsRecursive(localRes.path, childRel, canon, childRead.text, hop + 1, nextStack, ctx, state);
    }
  }
}
