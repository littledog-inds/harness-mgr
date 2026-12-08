import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import {
  HOME,
  LOCAL_APPDATA,
  classifyDuplicateStatus,
  isProtectedAuthFile,
  readFileHashInfoSingleFd,
  resolveSymlinkTargetSafe,
  statSafe,
} from './shared.js';

/**
 * Scan global and workspace-level agent rules/instructions files (read-only metadata; never reads secret/auth files).
 *
 * @param {{ homeDir?: string, cwd?: string }} [opts]
 * @returns {import('../types.js').RuleRecord[]}
 */
export function scanRulesFiles({ homeDir, cwd } = {}) {
  const home = homeDir || HOME;
  const workDir = cwd !== undefined ? cwd : process.cwd();
  const hermesLocalAppData = !homeDir && IS_WIN ? path.join(LOCAL_APPDATA, 'hermes') : null;

  const candidates = [
    {
      id: 'rule-global-claude',
      fileName: 'CLAUDE.md',
      path: path.join(home, '.claude', 'CLAUDE.md'),
      harness: 'Claude Code',
      harnessId: 'claude',
      scope: 'global',
    },
    {
      id: 'rule-global-codex',
      fileName: 'AGENTS.md',
      path: path.join(home, '.codex', 'AGENTS.md'),
      harness: 'Codex',
      harnessId: 'codex',
      scope: 'global',
    },
    {
      id: 'rule-global-agents',
      fileName: 'AGENTS.md',
      path: path.join(home, '.agents', 'AGENTS.md'),
      harness: 'Shared Agents',
      harnessId: 'agents',
      scope: 'global',
    },
    {
      id: 'rule-global-gemini',
      fileName: 'GEMINI.md',
      path: path.join(home, '.gemini', 'GEMINI.md'),
      harness: 'Gemini / Antigravity',
      harnessId: 'gemini',
      scope: 'global',
    },
    {
      id: 'rule-global-opencode',
      fileName: 'AGENTS.md',
      path: path.join(home, '.config', 'opencode', 'AGENTS.md'),
      harness: 'OpenCode',
      harnessId: 'opencode',
      scope: 'global',
    },
  ];

  const hermesRoots = [path.join(home, '.hermes')];
  if (hermesLocalAppData && normalizeFsPath(hermesLocalAppData) !== normalizeFsPath(hermesRoots[0])) {
    hermesRoots.push(hermesLocalAppData);
  }
  for (let idx = 0; idx < hermesRoots.length; idx++) {
    const hRoot = hermesRoots[idx];
    const suffix = idx === 0 ? '' : '-local';
    for (const file of ['SOUL.md', 'MEMORY.md', 'USER.md']) {
      candidates.push({
        id: `rule-global-hermes-${file.replace(/\.md$/i, '').toLowerCase()}${suffix}`,
        fileName: file,
        path: path.join(hRoot, file),
        harness: 'Hermes Agent',
        harnessId: 'hermes',
        scope: 'global',
      });
    }
    const memDir = path.join(hRoot, 'memories');
    for (const file of ['SOUL.md', 'MEMORY.md', 'USER.md']) {
      candidates.push({
        id: `rule-global-hermes-memories-${file.replace(/\.md$/i, '').toLowerCase()}${suffix}`,
        fileName: file,
        path: path.join(memDir, file),
        harness: 'Hermes Agent',
        harnessId: 'hermes',
        scope: 'global',
      });
    }
  }

  if (typeof workDir === 'string' && workDir.trim()) {
    candidates.push(
      {
        id: 'rule-workspace-agents',
        fileName: 'AGENTS.md',
        path: path.join(workDir, 'AGENTS.md'),
        harness: 'Shared Agents',
        harnessId: 'agents',
        scope: 'workspace',
      },
      {
        id: 'rule-workspace-claude',
        fileName: 'CLAUDE.md',
        path: path.join(workDir, 'CLAUDE.md'),
        harness: 'Claude Code',
        harnessId: 'claude',
        scope: 'workspace',
      },
      {
        id: 'rule-workspace-gemini',
        fileName: 'GEMINI.md',
        path: path.join(workDir, 'GEMINI.md'),
        harness: 'Gemini / Antigravity',
        harnessId: 'gemini',
        scope: 'workspace',
      }
    );
  }

  const seenPaths = new Set();
  const rules = [];
  const truncatedRulePaths = new Set();
  for (const cand of candidates) {
    const norm = normalizeFsPath(cand.path);
    if (seenPaths.has(norm)) continue;
    const resolvedTarget = resolveSymlinkTargetSafe(cand.path);
    if (!resolvedTarget || isProtectedAuthFile(cand.path) || isProtectedAuthFile(resolvedTarget)) {
      continue;
    }
    const st = statSafe(resolvedTarget);
    if (!st || !st.isFile()) continue;
    seenPaths.add(norm);
    const readTarget = resolvedTarget;
    const hashInfo = readFileHashInfoSingleFd(readTarget);
    if (hashInfo.truncated) truncatedRulePaths.add(norm);
    rules.push({
      id: cand.id,
      fileName: cand.fileName,
      path: cand.path,
      realPath: readTarget,
      harness: cand.harness,
      harnessId: cand.harnessId,
      scope: cand.scope,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      modifiedAt: new Date(st.mtimeMs).toISOString(),
      contentHash: hashInfo.hash,
    });
  }

  // Group rules by filename to attach content-hash diff-aware duplicate/override status (#81)
  const rulesByFileName = new Map();
  for (const r of rules) {
    const key = String(r.fileName || '').toLowerCase();
    if (!rulesByFileName.has(key)) rulesByFileName.set(key, []);
    rulesByFileName.get(key).push(r);
  }
  for (const r of rules) {
    const peers = rulesByFileName.get(String(r.fileName || '').toLowerCase()) || [r];
    const orderedPeers = [r, ...peers.filter((p) => p !== r)];
    const copyHashes = orderedPeers.map((p) => ({
      path: p.path,
      realPath: p.realPath,
      scope: p.scope,
      hash: p.contentHash,
      ...(truncatedRulePaths.has(normalizeFsPath(p.path)) ? { truncated: true } : {}),
    }));
    const duplicateStatus = classifyDuplicateStatus(copyHashes);
    const anyTruncated = copyHashes.some((c) => Boolean(c.truncated));
    r.copyHashes = copyHashes;
    r.duplicateStatus = duplicateStatus;
    r.isIdenticalDuplicate = duplicateStatus === 'identical';
    r.isOverride = duplicateStatus === 'override';
    if (anyTruncated) r.truncated = true;
  }

  return rules;
}
