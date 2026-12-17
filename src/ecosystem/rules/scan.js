import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../../platform.js';
import { lstatSafe, realpathSafe, statSafe } from '../../fs-safe.js';
import { resolveWorkspaceCwd } from '../../wsl-workspace.js';
import {
  HOME,
  LOCAL_APPDATA,
  MAX_ECO_READ_BYTES,
  classifyDuplicateStatus,
  isProtectedAuthFile,
  readFileHashInfoSingleFd,
  resolveLocalPathSafe,
  resolveSymlinkTargetSafe,
} from '../shared.js';
import {
  collectBoundedRuleDirFiles,
  countRuleLines,
  estimateRuleTokens,
  inferLocalMdHarness,
  parseMdcFrontmatter,
  readLocalRuleFileBounded,
} from './frontmatter.js';

function appendGlobalRuleCandidates(candidates, home, hermesLocalAppData) {
  if (typeof home !== 'string' || !home.trim()) return;
  candidates.push(
    { id: 'rule-global-claude', fileName: 'CLAUDE.md', path: path.join(home, '.claude', 'CLAUDE.md'), harness: 'Claude Code', harnessId: 'claude', scope: 'global', format: 'claude-md' },
    { id: 'rule-global-codex', fileName: 'AGENTS.md', path: path.join(home, '.codex', 'AGENTS.md'), harness: 'Codex', harnessId: 'codex', scope: 'global', format: 'agents-md' },
    { id: 'rule-global-agents', fileName: 'AGENTS.md', path: path.join(home, '.agents', 'AGENTS.md'), harness: 'Shared Agents', harnessId: 'agents', scope: 'global', format: 'agents-md' },
    { id: 'rule-global-gemini', fileName: 'GEMINI.md', path: path.join(home, '.gemini', 'GEMINI.md'), harness: 'Gemini / Antigravity', harnessId: 'gemini', scope: 'global', format: 'gemini-md' },
    { id: 'rule-global-opencode', fileName: 'AGENTS.md', path: path.join(home, '.config', 'opencode', 'AGENTS.md'), harness: 'OpenCode', harnessId: 'opencode', scope: 'global', format: 'agents-md' },
  );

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
        format: 'hermes-md',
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
        format: 'hermes-md',
      });
    }
  }
}

function appendWorkspaceRuleCandidates(candidates, workDir) {
  if (typeof workDir !== 'string' || !workDir.trim()) return;
  candidates.push(
    { id: 'rule-workspace-agents', fileName: 'AGENTS.md', path: path.join(workDir, 'AGENTS.md'), harness: 'Shared Agents', harnessId: 'agents', scope: 'workspace', format: 'agents-md' },
    { id: 'rule-workspace-claude', fileName: 'CLAUDE.md', path: path.join(workDir, 'CLAUDE.md'), harness: 'Claude Code', harnessId: 'claude', scope: 'workspace', format: 'claude-md' },
    { id: 'rule-workspace-claude-dot', fileName: '.claude/CLAUDE.md', path: path.join(workDir, '.claude', 'CLAUDE.md'), harness: 'Claude Code', harnessId: 'claude', scope: 'workspace', format: 'claude-md' },
    { id: 'rule-workspace-gemini', fileName: 'GEMINI.md', path: path.join(workDir, 'GEMINI.md'), harness: 'Gemini / Antigravity', harnessId: 'gemini', scope: 'workspace', format: 'gemini-md' },
    {
      id: 'rule-workspace-cursorrules',
      fileName: '.cursorrules',
      path: path.join(workDir, '.cursorrules'),
      harness: 'Cursor',
      harnessId: 'cursor',
      scope: 'workspace',
      format: 'cursorrules',
      deprecated: true,
      hasIssue: true,
      issueReason: 'deprecated (.cursorrules)',
      deprecationNote: 'Legacy .cursorrules is deprecated; migrate to .cursor/rules/*.mdc.',
    },
    { id: 'rule-workspace-copilot', fileName: '.github/copilot-instructions.md', path: path.join(workDir, '.github', 'copilot-instructions.md'), harness: 'GitHub Copilot', harnessId: 'copilot', scope: 'workspace', format: 'copilot-instructions' },
    { id: 'rule-workspace-windsurf', fileName: '.windsurfrules', path: path.join(workDir, '.windsurfrules'), harness: 'Windsurf', harnessId: 'windsurf', scope: 'workspace', format: 'windsurfrules' },
  );

  const workRoots = [path.resolve(workDir)];
  const realWorkDir = realpathSafe(workDir);
  if (realWorkDir && normalizeFsPath(realWorkDir) !== normalizeFsPath(workDir)) {
    workRoots.push(realWorkDir);
  }
  const cursorRulesDir = path.join(workDir, '.cursor', 'rules');
  for (const item of collectBoundedRuleDirFiles(cursorRulesDir, /\.mdc$/i, { allowedRoots: workRoots })) {
    candidates.push({
      id: `rule-workspace-cursor-mdc-${item.relPosix.toLowerCase()}`,
      fileName: `.cursor/rules/${item.relPosix}`,
      path: item.absPath,
      harness: 'Cursor',
      harnessId: 'cursor',
      scope: 'workspace',
      format: 'cursor-mdc',
    });
  }

  const clinePath = path.join(workDir, '.clinerules');
  const clineResolved = resolveLocalPathSafe(clinePath, { rejectProtectedAuth: true });
  if (clineResolved.ok && clineResolved.isFile) {
    candidates.push({ id: 'rule-workspace-clinerules', fileName: '.clinerules', path: clinePath, harness: 'Cline', harnessId: 'cline', scope: 'workspace', format: 'clinerules' });
  } else if (clineResolved.ok && clineResolved.isDirectory) {
    for (const item of collectBoundedRuleDirFiles(clinePath, /\.md$/i, { allowedRoots: workRoots })) {
      candidates.push({
        id: `rule-workspace-clinerules-${item.relPosix.toLowerCase()}`,
        fileName: `.clinerules/${item.relPosix}`,
        path: item.absPath,
        harness: 'Cline',
        harnessId: 'cline',
        scope: 'workspace',
        format: 'clinerules-dir',
      });
    }
  }

  const workDirLst = lstatSafe(workDir);
  if (workDirLst && workDirLst.isDirectory()) {
    try {
      const rootEntries = fs.readdirSync(workDir, { withFileTypes: true });
      rootEntries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of rootEntries) {
        if (!/\.local\.md$/i.test(entry.name)) continue;
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const inferred = inferLocalMdHarness(entry.name);
        candidates.push({
          id: `rule-workspace-local-${entry.name.toLowerCase()}`,
          fileName: entry.name,
          path: path.join(workDir, entry.name),
          harness: inferred.harness,
          harnessId: inferred.harnessId,
          scope: 'workspace',
          format: 'local-md',
          isLocal: true,
        });
      }
    } catch {
      // Ignore unreadable workspace root
    }
  }

  candidates.push({
    id: 'rule-workspace-claude-settings-local',
    fileName: '.claude/settings.local.json',
    path: path.join(workDir, '.claude', 'settings.local.json'),
    harness: 'Claude Code',
    harnessId: 'claude',
    scope: 'workspace',
    format: 'claude-settings-local',
    isLocal: true,
  });
}

function attachRuleDuplicateStatuses(rules, truncatedRulePaths) {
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
}

/**
 * Scan global and workspace-level agent rules/instructions files (read-only metadata; never reads secret/auth files).
 *
 * @param {{ homeDir?: string | null, cwd?: string | null, isWsl?: boolean, platform?: string, env?: Record<string, string | undefined> | null }} [opts]
 * @returns {Array<import('../../types.js').RuleRecord & {
 *   realPath?: string,
 *   mtimeMs?: number,
 *   modifiedAt?: string,
 *   contentHash?: string | null,
 *   copyHashes?: Array<{ path: string, realPath?: string, scope: string, hash: string | null, truncated?: boolean }>,
 *   duplicateStatus?: 'unique' | 'identical' | 'override' | 'unverified',
 *   isIdenticalDuplicate?: boolean,
 *   isOverride?: boolean,
 *   truncated?: boolean,
 *   format?: string,
 *   deprecated?: boolean,
 *   hasIssue?: boolean,
 *   issueReason?: string,
 *   deprecationNote?: string,
 *   isLocal?: boolean,
 *   description?: string | null,
 *   globs?: string[],
 *   alwaysApply?: boolean,
 *   frontmatter?: { description: string | null, globs: string[], alwaysApply: boolean, unclosed?: boolean },
 *   estimatedTokens?: number,
 * }>}
 */
export function scanRulesFiles({ homeDir, cwd, isWsl, platform, env } = {}) {
  const home = homeDir === undefined ? HOME : homeDir;
  const workDir = resolveWorkspaceCwd(cwd !== undefined ? cwd : process.cwd(), { isWsl, platform, env });
  const hermesLocalAppData = homeDir === undefined && IS_WIN ? path.join(LOCAL_APPDATA, 'hermes') : null;

  /** @type {Array<Record<string, any>>} */
  const candidates = [];
  appendGlobalRuleCandidates(candidates, home, hermesLocalAppData);
  appendWorkspaceRuleCandidates(candidates, workDir);

  const seenPaths = new Set();
  /** @type {Array<Record<string, any>>} */
  const rules = [];
  const truncatedRulePaths = new Set();

  for (const cand of candidates) {
    const norm = normalizeFsPath(cand.path);
    if (seenPaths.has(norm)) continue;
    const resolvedTarget = resolveSymlinkTargetSafe(cand.path);
    if (!resolvedTarget || isProtectedAuthFile(cand.path) || isProtectedAuthFile(resolvedTarget)) continue;
    const st = statSafe(resolvedTarget);
    if (!st || !st.isFile()) continue;
    seenPaths.add(norm);
    const readTarget = resolvedTarget;
    const hashInfo = readFileHashInfoSingleFd(readTarget);
    if (hashInfo.truncated) truncatedRulePaths.add(norm);

    /** @type {Record<string, any>} */
    const rec = {
      id: cand.id,
      fileName: cand.fileName,
      path: cand.path,
      realPath: readTarget,
      harness: cand.harness,
      harnessId: cand.harnessId,
      scope: cand.scope,
      format: cand.format,
      sizeBytes: st.size,
      estimatedTokens: estimateRuleTokens(st.size),
      mtimeMs: st.mtimeMs,
      modifiedAt: new Date(st.mtimeMs).toISOString(),
      contentHash: hashInfo.hash,
    };
    if (cand.deprecated) {
      rec.deprecated = true;
      rec.hasIssue = true;
      rec.issueReason = cand.issueReason;
      rec.deprecationNote = cand.deprecationNote;
    }
    if (cand.isLocal) rec.isLocal = true;

    if (cand.format === 'cursor-mdc') {
      const readRes = readLocalRuleFileBounded(readTarget, MAX_ECO_READ_BYTES);
      if (readRes.ok && !readRes.truncated) {
        const fm = parseMdcFrontmatter(readRes.text);
        rec.lineCount = countRuleLines(readRes.text);
        rec.description = fm.description;
        rec.globs = fm.globs;
        rec.alwaysApply = fm.alwaysApply;
        rec.frontmatter = {
          description: fm.description,
          globs: fm.globs,
          alwaysApply: fm.alwaysApply,
          ...(fm.unclosed ? { unclosed: true } : {}),
        };
      } else {
        rec.description = null;
        rec.globs = [];
        rec.alwaysApply = false;
        rec.frontmatter = { description: null, globs: [], alwaysApply: false };
      }
    }
    rules.push(rec);
  }

  attachRuleDuplicateStatuses(rules, truncatedRulePaths);
  return /** @type {any} */ (rules);
}
