// Canonical source path lookup and shared MCP sync targets.

import { assertSafeProjectPath } from '../drift-store.js';
import { lstatSafe } from '../../fs-safe.js';

export {
  MCP_SYNC_TARGETS,
  VALID_MCP_TARGET_IDS,
  projectMcpTarget,
  resolveMcpSyncTargets,
} from '../mcp-targets.js';

export const DEFAULT_MCP_SOURCES = Object.freeze(['hm.mcp.json', '.mcp.json']);

/**
 * Resolve the canonical MCP source path inside `projectRoot`.
 *
 * @param {string} projectRoot
 * @param {string | null | undefined} explicitSource
 */
export function resolveCanonicalMcpSourcePath(projectRoot, explicitSource) {
  if (typeof explicitSource === 'string' && explicitSource.trim()) {
    return assertSafeProjectPath(projectRoot, explicitSource.trim(), { allowLeafSymlinkInsideRoot: false });
  }
  for (const candidate of DEFAULT_MCP_SOURCES) {
    const safe = assertSafeProjectPath(projectRoot, candidate, { allowLeafSymlinkInsideRoot: false });
    if (safe.ok && safe.absPath) {
      const lst = lstatSafe(safe.absPath);
      if (lst && !lst.isSymbolicLink() && lst.isFile()) {
        return safe;
      }
    }
  }
  return assertSafeProjectPath(projectRoot, DEFAULT_MCP_SOURCES[1], { allowLeafSymlinkInsideRoot: false });
}
