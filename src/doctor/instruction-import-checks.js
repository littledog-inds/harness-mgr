// Doctor: @import validation for CLAUDE.md and AGENTS.md roots.

import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { resolveLocalPathSafe } from '../ecosystem/shared.js';
import {
  CLAUDE_MD_MAX_BYTES,
  MAX_IMPORT_VISITS_PER_ROOT,
  MAX_IMPORT_PROBES,
  CLAUDE_IMPORT_MAX_HOPS,
} from './constants.js';
import {
  isWithinAnyRoot,
  extractAtImportsFromMarkdown,
  resolveImportCandidatePath,
  resolveContainedImportTarget,
} from './instruction-imports.js';

export function checkInstructionImports(c) {
  const {
    pushItem,
    homeDir,
    cwd,
    readFileCached,
    checkCorruptNul,
    allowedRoots,
    homeOnlyRoots,
    withResolvedRoot,
    existingShadowClaudeCandidates,
    checkFortyKCharLimit,
    subdirClaudeFiles,
  } = c;
  // ── 4a. Validate @imports in CLAUDE.md (root, ancestor, nested) & AGENTS.md ──
  const importRootSpecs = [
    ...(homeDir ? [{ filePath: path.join(homeDir, '.claude', 'CLAUDE.md'), isClaude: true, extraRoot: null }] : []),
    ...(cwd
      ? [
          { filePath: path.join(cwd, 'CLAUDE.md'), isClaude: true, extraRoot: null },
          { filePath: path.join(cwd, '.claude', 'CLAUDE.md'), isClaude: true, extraRoot: null },
          { filePath: path.join(cwd, 'CLAUDE.local.md'), isClaude: true, extraRoot: null },
          { filePath: path.join(cwd, 'AGENTS.md'), isClaude: false, extraRoot: null },
          { filePath: path.join(cwd, 'AGENTS.override.md'), isClaude: false, extraRoot: null },
        ]
      : []),
    ...existingShadowClaudeCandidates
      .filter((c) => c.isAncestor && !c.isSymlink)
      .map((c) => ({ filePath: c.filePath, isClaude: true, extraRoot: c.ancDir || path.dirname(c.filePath) })),
    ...subdirClaudeFiles.map((p) => ({ filePath: p, isClaude: true, extraRoot: null })),
  ];

  const seenImportRoots = new Set();
  for (const rootSpec of importRootSpecs) {
    const rootAllowed = rootSpec.extraRoot
      ? withResolvedRoot(allowedRoots, rootSpec.extraRoot)
      : allowedRoots;
    const rootLocalRes = resolveLocalPathSafe(rootSpec.filePath, { rejectProtectedAuth: true });
    if (!rootLocalRes.ok || !rootLocalRes.isFile || !rootLocalRes.path) continue;
    if (!isWithinAnyRoot(rootLocalRes.path, rootAllowed)) continue;
    const normRoot = normalizeFsPath(rootLocalRes.path);
    if (!normRoot || seenImportRoots.has(normRoot)) continue;

    // Read resolved regular target path so contained symlinked workspace docs are validated too
    const rootRead = readFileCached(rootLocalRes.path, CLAUDE_MD_MAX_BYTES, { allowedRoots: rootAllowed });
    if (rootRead.status !== 'ok' || rootRead.hasNul) continue;
    seenImportRoots.add(normRoot);

    let visitCount = 0;
    let probeCount = 0;
    const rootProbeCache = new Map();

    const walkImports = (sourcePath, sourceText, depth, stackSet) => {
      const found = extractAtImportsFromMarkdown(sourceText);
      const sourceDirNorm = normalizeFsPath(path.dirname(sourcePath));
      for (const imp of found) {
        if (visitCount >= MAX_IMPORT_VISITS_PER_ROOT) break;
        visitCount++;

        const resolved = resolveImportCandidatePath(imp.spec, sourcePath, homeDir);
        if (resolved.reason === 'remote-unc') {
          pushItem({
            key: `instruction-hygiene:import-remote:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `@import escapes allowed roots (remote/UNC path): ${imp.raw}`,
            subtitle: `remote path · line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, which targets a remote/UNC network path outside allowed local roots.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }
        if (!resolved.ok || !resolved.rawTargetPath) {
          pushItem({
            key: `instruction-hygiene:import-unresolved:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `Broken @import: ${imp.raw}`,
            subtitle: `line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) references ${imp.raw}, which cannot be resolved without a home directory.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }

        const effectiveRoots = resolved.homeScoped ? homeOnlyRoots : rootAllowed;
        const probeKey = `${sourceDirNorm}\0${imp.spec}`;
        let contained;
        if (rootProbeCache.has(probeKey)) {
          contained = rootProbeCache.get(probeKey);
        } else {
          if (probeCount >= MAX_IMPORT_PROBES) break;
          probeCount++;
          contained = resolveContainedImportTarget(
            resolved.rawTargetPath,
            effectiveRoots,
            resolved.targetPath,
            resolved.isAbsolute,
            resolved.baseDir,
            resolved.relSpec
          );
          rootProbeCache.set(probeKey, contained);
        }
        if (contained.status === 'inaccessible') {
          // EACCES/EPERM: do not falsely claim target does not exist on disk
          continue;
        }
        if (contained.status === 'remote-unc' || contained.status === 'escape') {
          pushItem({
            key: `instruction-hygiene:import-escape:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `@import escapes allowed roots: ${imp.raw}`,
            subtitle: `outside root · line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, which resolves outside allowed workspace/home roots. Keep @imports within the repository or home directory.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }
        if (contained.status === 'missing') {
          pushItem({
            key: `instruction-hygiene:import-missing:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `Broken @import (target not found): ${imp.raw}`,
            subtitle: `missing · line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, but the target file does not exist on disk.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }
        if (contained.status === 'dangling') {
          pushItem({
            key: `instruction-hygiene:import-dangling:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `Broken @import (dangling symlink): ${imp.raw}`,
            subtitle: `dangling symlink · line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, which is a dangling symlink whose target does not exist.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }
        if (contained.status === 'symlink-escape') {
          pushItem({
            key: `instruction-hygiene:import-sym-escape:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `@import symlink escapes allowed roots: ${imp.raw}`,
            subtitle: `symlink escape · line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, whose symlink target (or ancestor directory symlink) resolves outside allowed workspace/home roots.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }
        if (contained.status !== 'ok' || !contained.realPath) {
          pushItem({
            key: `instruction-hygiene:import-nonfile:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `Broken @import (not a file): ${imp.raw}`,
            subtitle: `line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, which does not resolve to a regular file.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }

        const targetRealPath = contained.realPath;
        const canonicalTarget = normalizeFsPath(targetRealPath);
        if (stackSet.has(canonicalTarget)) {
          pushItem({
            key: `instruction-hygiene:import-cycle:${normalizeFsPath(sourcePath)}:${canonicalTarget}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `Circular @import cycle detected: ${imp.raw}`,
            subtitle: `cycle · line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, creating a circular @import cycle. Break the cycle so harnesses load instructions deterministically.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }

        const nextDepth = depth + 1;
        if (nextDepth > CLAUDE_IMPORT_MAX_HOPS) {
          // Enforce traversal safety bound on all roots, but emit Claude's 5-hop warning only on Claude roots
          if (rootSpec.isClaude) {
            pushItem({
              key: `instruction-hygiene:import-depth:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
              kind: 'instruction-hygiene',
              severity: 'warn',
              title: `@import exceeds Claude Code 5-hop depth limit: ${imp.raw}`,
              subtitle: `hop ${nextDepth} > ${CLAUDE_IMPORT_MAX_HOPS}`,
              detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw} at hop ${nextDepth}, exceeding Claude Code's maximum 5-hop @import recursion depth. Flatten the import chain so files are reachable within 5 hops.`,
              harness: 'claude',
              path: sourcePath,
              sizeBytes: 0,
              actions: ['preview', 'open-config'],
            });
          }
          continue;
        }

        const targetRead = readFileCached(targetRealPath, CLAUDE_MD_MAX_BYTES);
        if (rootSpec.isClaude) {
          checkFortyKCharLimit(targetRealPath, targetRead, '@import file');
        } else if (targetRead.status === 'ok') {
          checkCorruptNul(targetRealPath, targetRead, null);
        }

        if (targetRead.status === 'ok' && !targetRead.hasNul) {
          const nextStack = new Set(stackSet);
          nextStack.add(canonicalTarget);
          walkImports(targetRealPath, targetRead.text, nextDepth, nextStack);
        }
      }
    };

    walkImports(rootLocalRes.path, rootRead.text, 0, new Set([normRoot]));
  }
}
