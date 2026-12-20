import { knowledgeLimit } from './knowledge.js';
// Doctor: workspace, Codex, and Claude instruction-file checks.

import { fixableInstructionLink } from './dangling-links.js';
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { lstatSafe, realpathSafe } from '../fs-safe.js';
import { resolveLocalPathSafe } from '../ecosystem/shared.js';
import { formatBytes } from '../updater.js';
import {
  CLAUDE_MD_MAX_BYTES,
  CLAUDE_MD_WARN_LINES,
  CLAUDE_MEMORY_MAX_LINES,
  CLAUDE_MEMORY_MAX_BYTES,
} from './constants.js';
import {
  isRemoteOrWslUncPathLocal,
  verifyNoSymlinkSegments,
  resolveEnvOverrideDir,
  formatLimitBytes,
} from './helpers.js';
import {
  isWithinAnyRoot,
  claudeInstructionChainReachesTarget,
  formatRelativeImportHint,
  filesShareCanonicalTarget,
} from './instruction-imports.js';
import {
  readCodexProjectDocConfig,
  collectSubdirClaudeFiles,
  collectBoundedMarkdownAndDanglingSymlinks,
  countTextLines,
} from './instruction-files.js';

const MAX_CLAUDE_PROJECTS_ENTRIES = 200;

const AGENTS_HARNESS_IDS = new Set([
  'codex',
  'opencode',
  'cursor',
  'goose',
  'copilot',
  'aider',
  'kilocode',
  'windsurf',
  'pi',
  'amp',
]);
const GEMINI_HARNESS_IDS = new Set(['gemini', 'agy']);

/** The first-line marker `hm rules sync` writes into managed copies (after an optional BOM). */
const HM_MANAGED_HEADER_RE = /^\uFEFF?[ \t]*<!--\s*hm-managed:[^>\r\n]*-->[ \t]*(?:\r?\n|$)/i;

/**
 * Normalize a sibling instruction file's text (or truncated read prefix): strip optional BOM,
 * trim truncation-boundary artifacts, normalize CRLF/CR to LF, and strip a leading managed header.
 *
 * @param {string} rawText
 * @param {boolean} truncatedRead
 * @returns {{ hasManagedHeader: boolean, body: string }}
 */
function normalizeSiblingBody(rawText, truncatedRead) {
  let text = String(rawText || '').replace(/^\uFEFF/, '');
  if (truncatedRead) {
    // A byte cap can split a CRLF pair or multi-byte UTF-8 sequence at the end of the chunk.
    text = text.replace(/\r$/, '').replace(/\uFFFD+$/, '');
  }
  text = text.replace(/\r\n?/g, '\n');
  const hasManagedHeader = HM_MANAGED_HEADER_RE.test(text);
  if (hasManagedHeader) {
    text = text.replace(HM_MANAGED_HEADER_RE, '');
  }
  return { hasManagedHeader, body: text.trim() };
}

/**
 * Compare visible normalized body prefixes when at least one sibling is a truncated managed copy (#747).
 * Returns `'match'` when visible prefixes agree, `'differ'` when they already disagree, or `'unknown'`.
 *
 * @param {{ truncatedRead: boolean, bodyPrefix: string | null }} a
 * @param {{ truncatedRead: boolean, bodyPrefix: string | null }} b
 * @returns {'match' | 'differ' | 'unknown'}
 */
function compareTruncatedManagedPair(a, b) {
  if (a.bodyPrefix === null || b.bodyPrefix === null) return 'unknown';
  if ((a.truncatedRead && !a.bodyPrefix) || (b.truncatedRead && !b.bodyPrefix)) return 'unknown';
  if (!a.truncatedRead && b.bodyPrefix.length > a.bodyPrefix.length) return 'differ';
  if (!b.truncatedRead && a.bodyPrefix.length > b.bodyPrefix.length) return 'differ';
  const minLen = Math.min(a.bodyPrefix.length, b.bodyPrefix.length);
  if (minLen === 0) return a.bodyPrefix === b.bodyPrefix ? 'match' : 'differ';
  return a.bodyPrefix.slice(0, minLen) === b.bodyPrefix.slice(0, minLen) ? 'match' : 'differ';
}

/**
 * True when any sibling in `compA` and any sibling in `compB` match via truncated managed prefix
 * comparison, so an import-linked sibling (e.g. `CLAUDE.md` -> `@AGENTS.md`) is not flagged against
 * a matching truncated managed copy without falsely merging unrelated non-managed components (#747).
 */
function componentsMatchTruncatedManaged(activeSiblings, findComp, compA, compB) {
  for (let i = 0; i < activeSiblings.length; i++) {
    if (findComp(i) !== compA) continue;
    for (let j = 0; j < activeSiblings.length; j++) {
      if (findComp(j) !== compB) continue;
      const a = activeSiblings[i];
      const b = activeSiblings[j];
      if ((a.truncatedManaged || b.truncatedManaged) && compareTruncatedManagedPair(a, b) === 'match') {
        return true;
      }
    }
  }
  return false;
}

function inspectWorkspaceSibling(s, readFileCached, allowedRoots) {
  const lst = lstatSafe(s.filePath);
  if (!lst) return null;
  let readTargetPath = s.filePath;
  if (lst.isSymbolicLink()) {
    const lr = resolveLocalPathSafe(s.filePath, { rejectProtectedAuth: true });
    if (!lr.ok || !lr.isFile) return null;
    readTargetPath = isWithinAnyRoot(lr.path, allowedRoots) ? lr.path : null;
  } else if (!lst.isFile()) {
    return null;
  }
  const readRes = readTargetPath ? readFileCached(readTargetPath, CLAUDE_MD_MAX_BYTES, { computeHash: true }) : null;
  const isOk = Boolean(readRes && readRes.status === 'ok' && !readRes.hasNul);
  const truncatedRead = Boolean(readRes?.truncatedRead);
  // A leading `hm rules sync` managed header is not content: a synced GEMINI.md matches AGENTS.md (#634).
  const norm = isOk ? normalizeSiblingBody(readRes.text, truncatedRead) : null;
  const normText = isOk && !truncatedRead && norm ? norm.body : null;
  const bodyPrefix = isOk && norm ? norm.body : null;
  const truncatedManaged = Boolean(isOk && truncatedRead && norm?.hasManagedHeader);
  const comparable = isOk && !truncatedManaged && (!truncatedRead || readRes.contentHash !== null);
  return {
    ...s,
    isSymlink: lst.isSymbolicLink(),
    comparable,
    truncatedManaged,
    normText,
    bodyPrefix,
    truncatedRead,
    sizeBytes: readRes?.sizeBytes ?? 0,
    contentHash: readRes?.contentHash || null,
  };
}

export function checkWorkspaceInstructionFiles(c) {
  const {
    pushItem,
    homeDir,
    cwd,
    installedIds,
    readFileCached,
    checkCorruptNul,
    checkCollapsedMarkdown,
    allowedRoots,
    homeOnlyRoots,
    claudeSettingsReadAgents,
    wsAgentsPath,
    hasWsAgents,
    existingShadowClaudeCandidates,
    loadedClaudeFiles,
    claudeChainReadFile,
  } = c;
  let flaggedWsClaudeAgentsShadow = false;
  if (cwd && hasWsAgents && !claudeSettingsReadAgents && existingShadowClaudeCandidates.length > 0) {
    const reachRes = claudeInstructionChainReachesTarget(loadedClaudeFiles, wsAgentsPath, {
      homeDir,
      allowedRoots,
      homeOnlyRoots,
      readFile: claudeChainReadFile,
    });

    if (!reachRes.reached && !reachRes.uncertain) {
      for (const cand of existingShadowClaudeCandidates) {
        const readRes = cand.isSymlink ? null : readFileCached(cand.filePath);
        const normCand = normalizeFsPath(cand.filePath);
        if (!cand.isAncestor && cand.label === 'CLAUDE.md') flaggedWsClaudeAgentsShadow = true;
        const importHint = cand.isAncestor
          ? '`@AGENTS.md` (or `@./AGENTS.md`)'
          : formatRelativeImportHint(cand.filePath, wsAgentsPath);
        pushItem({
          key: `instruction-shadowing:${cand.isAncestor ? 'ancestor' : 'workspace'}:${normCand}`,
          kind: 'instruction-shadowing',
          severity: 'warn',
          title: cand.isAncestor
            ? `Ancestor ${cand.label} shadows workspace AGENTS.md`
            : `${cand.label} shadows workspace AGENTS.md`,
          subtitle: cand.isAncestor ? 'ancestor shadows repo' : 'Claude skips AGENTS.md',
          detail: cand.isAncestor
            ? `Ancestor ${cand.filePath} shadows child repo ${wsAgentsPath}. Claude Code loads ancestor CLAUDE.md and silently skips AGENTS.md, while Codex, OpenCode, and Cursor read AGENTS.md. Fix: add ${importHint} in a repo CLAUDE.md, or enable \`claude-md-and-agents-md\` / project instructions in ~/.claude/settings.json or .claude/settings.json.`
            : `${cand.filePath} exists alongside ${wsAgentsPath} without importing it. Claude Code silently skips AGENTS.md when CLAUDE.md is present, while Codex, OpenCode, and Cursor read AGENTS.md. Fix: add ${importHint} inside ${cand.label} (or symlink them), or enable \`claude-md-and-agents-md\` / project instructions in ~/.claude/settings.json or .claude/settings.json.`,
          harness: 'claude',
          path: cand.filePath,
          ...(!cand.isAncestor && !cand.isSymlink ? { missingAgentsImport: true } : {}),
          sizeBytes: readRes?.sizeBytes || 0,
          actions: ['preview', 'open-config'],
        });
      }
    }
  }

  // Diverged sibling instruction files (CLAUDE.md, AGENTS.md, GEMINI.md) in cwd
  if (cwd) {
    const siblingSpecs = [
      {
        name: 'CLAUDE.md',
        filePath: path.join(cwd, 'CLAUDE.md'),
        installed: installedIds.has('claude'),
      },
      {
        name: 'AGENTS.md',
        filePath: path.join(cwd, 'AGENTS.md'),
        installed: [...installedIds].some((id) => AGENTS_HARNESS_IDS.has(id)),
      },
      {
        name: 'GEMINI.md',
        filePath: path.join(cwd, 'GEMINI.md'),
        installed: [...installedIds].some((id) => GEMINI_HARNESS_IDS.has(id)),
      },
    ];

    // Check GEMINI.md integrity even when solo
    const wsGeminiPath = path.join(cwd, 'GEMINI.md');
    const wsGeminiRead = readFileCached(wsGeminiPath, CLAUDE_MD_MAX_BYTES, { computeHash: true });
    if (wsGeminiRead.status === 'ok') {
      if (!checkCorruptNul(wsGeminiPath, wsGeminiRead, 'gemini')) {
        checkCollapsedMarkdown(wsGeminiPath, wsGeminiRead, 'gemini');
      }
    }

    const activeSiblings = [];
    for (const s of siblingSpecs) {
      if (!s.installed) continue;
      const inspected = inspectWorkspaceSibling(s, readFileCached, allowedRoots);
      if (inspected) activeSiblings.push(inspected);
    }

    if (activeSiblings.length >= 2) {
      // Track connected components of linked siblings (e.g. CLAUDE.md -> AGENTS.md <- GEMINI.md are unified)
      const parentIdx = activeSiblings.map((_, idx) => idx);
      const findComp = (x) => {
        let cur = x;
        while (parentIdx[cur] !== cur) cur = parentIdx[cur];
        return cur;
      };
      const unionComp = (x, y) => {
        const rx = findComp(x);
        const ry = findComp(y);
        if (rx !== ry) parentIdx[rx] = ry;
      };

      for (let i = 0; i < activeSiblings.length; i++) {
        for (let j = i + 1; j < activeSiblings.length; j++) {
          const a = activeSiblings[i];
          const b = activeSiblings[j];
          // Identical text joins the same group, so a file that imports one of them (CLAUDE.md ->
          // @AGENTS.md) is unified with the other too (a synced GEMINI.md copy, #634).
          if (a.normText !== null && b.normText !== null && a.normText === b.normText) {
            unionComp(i, j);
            continue;
          }
          if (filesShareCanonicalTarget(a.filePath, b.filePath)) {
            unionComp(i, j);
            continue;
          }
          const aReachesB = claudeInstructionChainReachesTarget([a.filePath], b.filePath, {
            homeDir,
            allowedRoots,
            homeOnlyRoots,
            readFile: claudeChainReadFile,
          });
          if (aReachesB.reached) {
            unionComp(i, j);
            continue;
          }
          const bReachesA = claudeInstructionChainReachesTarget([b.filePath], a.filePath, {
            homeDir,
            allowedRoots,
            homeOnlyRoots,
            readFile: claudeChainReadFile,
          });
          if (bReachesA.reached) {
            unionComp(i, j);
          }
        }
      }

      const divergedNames = new Set();
      for (let i = 0; i < activeSiblings.length; i++) {
        for (let j = i + 1; j < activeSiblings.length; j++) {
          const compI = findComp(i);
          const compJ = findComp(j);
          if (compI === compJ) continue;
          const a = activeSiblings[i];
          const b = activeSiblings[j];
          if (a.truncatedManaged || b.truncatedManaged) {
            if (
              compareTruncatedManagedPair(a, b) === 'differ' &&
              !componentsMatchTruncatedManaged(activeSiblings, findComp, compI, compJ)
            ) {
              divergedNames.add(a.name);
              divergedNames.add(b.name);
            }
            continue;
          }
          // Require comparable evidence before declaring sibling files diverged
          if (!a.comparable || !b.comparable) continue;
          if (!a.truncatedRead && !b.truncatedRead && a.normText !== null && b.normText !== null && a.normText === b.normText) {
            continue;
          }
          if (
            (a.truncatedRead || b.truncatedRead) &&
            a.sizeBytes === b.sizeBytes &&
            a.contentHash !== null &&
            b.contentHash !== null &&
            a.contentHash === b.contentHash
          ) {
            continue;
          }
          divergedNames.add(a.name);
          divergedNames.add(b.name);
        }
      }
      const divergedList = [...divergedNames];
      const onlyClaudeAndAgentsAlreadyFlagged =
        flaggedWsClaudeAgentsShadow &&
        divergedList.length === 2 &&
        divergedNames.has('CLAUDE.md') &&
        divergedNames.has('AGENTS.md');
      if (divergedList.length >= 2 && !onlyClaudeAndAgentsAlreadyFlagged) {
        const normCwd = normalizeFsPath(path.resolve(cwd));
        pushItem({
          key: `instruction-shadowing:diverged:${normCwd}`,
          kind: 'instruction-shadowing',
          severity: 'warn',
          title: `Diverged sibling instruction files (${divergedList.join(', ')})`,
          subtitle: `${divergedList.length} files diverged`,
          detail: `Workspace contains unlinked, diverged instruction files (${divergedList.join(', ')}) for multiple installed harnesses. Because they are neither symlinked nor @-importing each other, harnesses will follow conflicting rules. Unify on one canonical file (e.g. AGENTS.md): run \`hm rules sync\` to generate the other files from AGENTS.md (preview with \`hm rules sync --dry-run\`), or use symlinks or @AGENTS.md imports.`,
          harness: null,
          path: path.join(cwd, divergedList[0]),
          sizeBytes: 0,
          actions: ['preview', 'open-config'],
        });
      }
    }
  }
}

export function checkIgnoredOverrideFiles(c) {
  const {
    pushItem,
    homeDir,
    cwd,
    installedIds,
    readFileCached,
    checkCorruptNul,
    allowedRoots,
    homeOnlyRoots,
    loadedClaudeFiles,
    claudeChainReadFile,
  } = c;
  // ── 2. Harness-ignored override filenames ──────────────────────────────────
  if (cwd && installedIds.has('claude')) {
    for (const overrideName of ['AGENTS.local.md', 'AGENTS.override.md']) {
      const filePath = path.join(cwd, overrideName);
      const lst = lstatSafe(filePath);
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        const lr = resolveLocalPathSafe(filePath, { rejectProtectedAuth: false });
        if (!lr.ok || !lr.isFile) continue;
      } else if (!lst.isFile()) {
        continue;
      }

      if (!lst.isSymbolicLink()) {
        const rr = readFileCached(filePath);
        if (rr.status === 'ok') checkCorruptNul(filePath, rr, 'codex');
      }

      const overrideReach = claudeInstructionChainReachesTarget(loadedClaudeFiles, filePath, {
        homeDir,
        allowedRoots,
        homeOnlyRoots,
        readFile: claudeChainReadFile,
      });
      if (overrideReach.reached || overrideReach.uncertain) {
        continue;
      }

      const norm = normalizeFsPath(filePath);
      const codexNote =
        overrideName === 'AGENTS.override.md'
          ? 'Codex CLI reads AGENTS.override.md, while Claude Code silently ignores it.'
          : 'Codex CLI uses AGENTS.override.md and Claude Code uses CLAUDE.local.md — Claude Code silently ignores AGENTS.local.md.';
      pushItem({
        key: `instruction-shadowing:ignored-override:${norm}`,
        kind: 'instruction-shadowing',
        severity: 'warn',
        title: `Claude Code ignores ${overrideName}`,
        subtitle: 'ignored override file',
        detail: `${filePath} is present while Claude Code is installed. ${codexNote} Move Claude-relevant overrides to CLAUDE.local.md or @-import them from CLAUDE.md.`,
        harness: 'claude',
        path: filePath,
        sizeBytes: lst.isFile() ? lst.size : 0,
        actions: ['preview', 'open-config'],
      });
    }
  }
}

export function checkCodexAgentsBudget(c) {
  const {
    opts,
    pushItem,
    homeDir,
    cwd,
    readFileCached,
    checkCorruptNul,
    checkCollapsedMarkdown,
    gitRoot,
    allowedRoots,
  } = c;
  // ── 3a. Codex AGENTS.md cumulative cap (default 32 KiB / project_doc_max_bytes + CODEX_HOME + fallbacks) ──
  {
    // In workspace-only mode (no homeDir and not default home), never fall back to ambient process.env.CODEX_HOME
    const codexEnvOpts = !homeDir && !opts._isDefaultHomeDir ? { ...opts, homeDir: null } : opts;
    const rawCodexHome = resolveEnvOverrideDir(
      opts.codexHome,
      'CODEX_HOME',
      codexEnvOpts,
      homeDir ? path.join(homeDir, '.codex') : null
    );
    const codexHomeDir = rawCodexHome && !isRemoteOrWslUncPathLocal(rawCodexHome) ? rawCodexHome : null;
    const { maxBytes, fallbackFilenames } = readCodexProjectDocConfig(codexHomeDir);
    // project_doc_max_bytes = 0 disables Codex project-doc loading; skip truncation check
    if (maxBytes > 0) {
      const codexCandidateNames = ['AGENTS.override.md', 'AGENTS.md'];
      const seenCandName = new Set(codexCandidateNames.map((n) => (IS_WIN ? n.toLowerCase() : n)));
      for (const fb of fallbackFilenames) {
        const k = IS_WIN ? fb.toLowerCase() : fb;
        if (!seenCandName.has(k)) {
          seenCandName.add(k);
          codexCandidateNames.push(fb);
        }
      }

      const codexAllowedRoots = [...allowedRoots];
      if (codexHomeDir) {
        codexAllowedRoots.push(path.resolve(codexHomeDir));
        const realCodex = realpathSafe(codexHomeDir);
        if (realCodex && normalizeFsPath(realCodex) !== normalizeFsPath(codexHomeDir)) {
          codexAllowedRoots.push(realCodex);
        }
      }

      const chainDirs = [];
      const seenChainDir = new Set();
      const pushChainDir = (d) => {
        if (!d) return;
        const norm = normalizeFsPath(path.resolve(d));
        if (!norm || seenChainDir.has(norm)) return;
        seenChainDir.add(norm);
        chainDirs.push(path.resolve(d));
      };

      if (codexHomeDir) {
        pushChainDir(codexHomeDir);
      }
      if (cwd) {
        if (gitRoot) {
          // Walk from gitRoot down to cwd in root-to-CWD order
          const relParts = path.relative(gitRoot, path.resolve(cwd)).split(path.sep).filter(Boolean);
          let cur = path.resolve(gitRoot);
          pushChainDir(cur);
          for (const seg of relParts) {
            cur = path.join(cur, seg);
            pushChainDir(cur);
          }
        } else {
          pushChainDir(cwd);
        }
      }

      let totalBytes = 0;
      const chainFiles = [];
      for (const dir of chainDirs) {
        let chosen = null;
        for (const name of codexCandidateNames) {
          const candidate = path.join(dir, name);
          const lst = lstatSafe(candidate);
          if (!lst) continue;
          if (lst.isSymbolicLink()) {
            const linkRes = resolveLocalPathSafe(candidate, { rejectProtectedAuth: true });
            if (linkRes.ok && linkRes.isFile && isWithinAnyRoot(linkRes.path, codexAllowedRoots)) {
              const readRes = readFileCached(linkRes.path, null, { cache: false });
              if (readRes.status === 'ok') {
                if (!checkCorruptNul(candidate, readRes, 'codex')) {
                  checkCollapsedMarkdown(candidate, readRes, 'codex');
                }
                chosen = { filePath: candidate, sizeBytes: readRes.sizeBytes };
              }
            }
            // Do not silently fall through to a lower-precedence filename when a higher-precedence symlink exists
            break;
          }
          if (!lst.isFile()) continue;
          const readRes = readFileCached(candidate, null, { cache: false });
          if (readRes.status === 'ok') {
            if (!checkCorruptNul(candidate, readRes, 'codex')) {
              checkCollapsedMarkdown(candidate, readRes, 'codex');
            }
            chosen = { filePath: candidate, sizeBytes: readRes.sizeBytes };
          }
          break;
        }
        if (chosen) {
          totalBytes += chosen.sizeBytes;
          chainFiles.push(chosen);
        }
      }

      const normCodexHome = codexHomeDir ? normalizeFsPath(path.resolve(codexHomeDir)) : null;
      if (chainFiles.length > 0 && totalBytes > maxBytes) {
        const primaryPath = chainFiles[chainFiles.length - 1].filePath;
        const usesWorkspaceChain = chainFiles.some(
          (f) => !normCodexHome || normalizeFsPath(path.dirname(path.resolve(f.filePath))) !== normCodexHome
        );
        const limitStr = `${formatLimitBytes(maxBytes)} (${maxBytes} B)`;
        pushItem({
          key: `instruction-size:codex-chain:${normalizeFsPath(primaryPath)}`,
          kind: 'instruction-size',
          severity: 'warn',
          title: `Codex AGENTS.md chain exceeds ${formatLimitBytes(maxBytes)} cap`,
          subtitle: `${formatBytes(totalBytes)} / ${formatLimitBytes(maxBytes)}`,
          detail: `Cumulative Codex instruction chain (${chainFiles.length} file${chainFiles.length === 1 ? '' : 's'}) totals ${formatBytes(totalBytes)} (${totalBytes} bytes), exceeding project_doc_max_bytes (${limitStr}). Codex silently truncates trailing rules and files once the cap is reached. Trim instructions or increase project_doc_max_bytes in ~/.codex/config.toml.`,
          harness: 'codex',
          ...(usesWorkspaceChain ? { scope: 'workspace' } : {}),
          path: primaryPath,
          sizeBytes: totalBytes,
          actions: ['preview', 'open-config'],
        });
      }
    }
  }
}

export function checkClaudeRootFiles(c) {
  const { pushItem, homeDir, cwd, readFileCached, checkCorruptNul, checkCollapsedMarkdown, allowedRoots } = c;
  // ── 3b. Claude Code CLAUDE.md (>200 lines warn, >4 MiB error), subdirs, rules & @imports ──
  const warnLines = knowledgeLimit('instructionLines', 'claude', CLAUDE_MD_WARN_LINES);
  const rootClaudeTargets = [
    ...(homeDir ? [{ filePath: path.join(homeDir, '.claude', 'CLAUDE.md'), label: '~/.claude/CLAUDE.md' }] : []),
    ...(cwd
      ? [
          { filePath: path.join(cwd, 'CLAUDE.md'), label: 'CLAUDE.md' },
          { filePath: path.join(cwd, '.claude', 'CLAUDE.md'), label: '.claude/CLAUDE.md' },
          { filePath: path.join(cwd, 'CLAUDE.local.md'), label: 'CLAUDE.local.md' },
        ]
      : []),
  ];

  const seenRootClaude = new Set();
  for (const target of rootClaudeTargets) {
    const norm = normalizeFsPath(target.filePath);
    if (!norm || seenRootClaude.has(norm)) continue;
    seenRootClaude.add(norm);

    const readRes = readFileCached(target.filePath, CLAUDE_MD_MAX_BYTES, {
      countExactLines: true,
      allowedRoots,
    });
    if (readRes.status === 'exceeds-hard-limit') {
      pushItem({
        key: `instruction-size:claude-4mb:${norm}`,
        kind: 'instruction-size',
        severity: 'error',
        title: `${target.label} exceeds 4 MiB limit (skipped by Claude Code)`,
        subtitle: `${formatBytes(readRes.sizeBytes)} > 4 MiB`,
        detail: `${target.filePath} is ${formatBytes(readRes.sizeBytes)} (${readRes.sizeBytes} bytes), exceeding Claude Code's 4 MiB hard limit. Claude Code skips files over 4 MiB entirely. Split large documentation out into separate reference files.`,
        harness: 'claude',
        path: target.filePath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
      continue;
    }
    if (readRes.status !== 'ok') continue;
    if (checkCorruptNul(target.filePath, readRes, 'claude')) continue;
    checkCollapsedMarkdown(target.filePath, readRes, 'claude');

    const lineCount = readRes.lineCount;
    if (lineCount > warnLines) {
      const countLabel = `${lineCount} lines`;
      pushItem({
        key: `instruction-size:claude-lines:${norm}`,
        kind: 'instruction-size',
        severity: 'warn',
        title: `${target.label} exceeds ${warnLines} lines`,
        subtitle: countLabel,
        detail: `${target.filePath} has ${countLabel} (recommended <= ${warnLines} lines). Longer CLAUDE.md files suffer documented instruction adherence drops in Claude Code. Move detailed reference material into @imported docs or .claude/rules/*.md files.`,
        harness: 'claude',
        path: target.filePath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
    }
  }
}

export function checkClaudeSubdirAndRuleFiles(c) {
  const { pushItem, homeDir, cwd, readFileCached, checkCollapsedMarkdown, checkFortyKCharLimit } = c;
  // Subdirectory CLAUDE.md files under cwd (one-shot: cache: false)
  const subdirClaudeFiles = cwd ? collectSubdirClaudeFiles(cwd) : [];
  for (const subClaudePath of subdirClaudeFiles) {
    const rr = readFileCached(subClaudePath, CLAUDE_MD_MAX_BYTES, { cache: false });
    if (rr.status === 'ok' && !rr.hasNul) {
      checkCollapsedMarkdown(subClaudePath, rr, 'claude');
    }
    checkFortyKCharLimit(subClaudePath, rr, 'Subdirectory CLAUDE.md');
  }

  // .claude/rules/*.md (workspace + global) & dangling symlinks in rule dirs
  const ruleDirs = [
    ...(cwd ? [path.join(cwd, '.claude', 'rules')] : []),
    ...(homeDir ? [path.join(homeDir, '.claude', 'rules')] : []),
  ];
  const seenRuleDir = new Set();
  for (const rDir of ruleDirs) {
    const normDir = normalizeFsPath(path.resolve(rDir));
    if (!normDir || seenRuleDir.has(normDir)) continue;
    seenRuleDir.add(normDir);

    const { files: ruleFiles, danglingSymlinks } = collectBoundedMarkdownAndDanglingSymlinks(rDir, {
      fileMatcher: (name) => name.toLowerCase().endsWith('.md'),
    });
    for (const rf of ruleFiles) {
      const rr = readFileCached(rf, CLAUDE_MD_MAX_BYTES, { cache: false });
      checkFortyKCharLimit(rf, rr, 'Claude rule');
    }
    for (const ds of danglingSymlinks) {
      const realParent = realpathSafe(path.dirname(ds.filePath));
      const canonicalLinkPath = realParent ? path.join(realParent, path.basename(ds.filePath)) : ds.filePath;
      const normLink = normalizeFsPath(canonicalLinkPath);
      pushItem({
        key: `instruction-hygiene:dangling-symlink:${normLink}`,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `Dangling rule symlink: ${ds.name}`,
        subtitle: 'broken symlink',
        detail: `${ds.filePath} is a dangling symlink whose target no longer exists. Remove or relink it.`,
        harness: 'claude',
        path: ds.filePath,
        danglingInstructionLink: ds.reason !== 'loop' && fixableInstructionLink(ds.filePath, { cwd, homeDir }),
        sizeBytes: 0,
        actions: ['open-config'],
      });
    }
  }
  return { subdirClaudeFiles };
}

export function checkClaudeAutoMemory(c) {
  const { pushItem, homeDir, readFileCached, checkCorruptNul, homeOnlyRoots } = c;
  // ── 3c. Claude auto-memory ~/.claude/projects/<project>/memory/MEMORY.md (>200 lines or >25 KB) ──
  if (homeDir) {
    const projectsRoot = path.join(homeDir, '.claude', 'projects');
    const projectsLocalRes = resolveLocalPathSafe(projectsRoot, { rejectProtectedAuth: false });
    const projectsLst =
      projectsLocalRes.ok && projectsLocalRes.isDirectory && isWithinAnyRoot(projectsLocalRes.path, homeOnlyRoots)
        ? lstatSafe(projectsRoot)
        : null;
    if (
      projectsLst &&
      !projectsLst.isSymbolicLink() &&
      projectsLst.isDirectory() &&
      verifyNoSymlinkSegments(path.resolve(projectsRoot))
    ) {
      let dh;
      try {
        dh = fs.opendirSync(projectsRoot);
        let count = 0;
        while (count < MAX_CLAUDE_PROJECTS_ENTRIES) {
          const entry = dh.readSync();
          if (entry === null) break;
          count++;
          if (entry.isSymbolicLink()) continue;
          const projDir = path.join(projectsRoot, entry.name);
          const projLst = lstatSafe(projDir);
          if (!projLst || projLst.isSymbolicLink() || !projLst.isDirectory()) continue;
          const memDir = path.join(projDir, 'memory');
          const memDirLst = lstatSafe(memDir);
          if (!memDirLst || memDirLst.isSymbolicLink() || !memDirLst.isDirectory()) continue;
          const memFile = path.join(memDir, 'MEMORY.md');
          const readRes = readFileCached(memFile, CLAUDE_MD_MAX_BYTES, { cache: false });
          if (readRes.status === 'exceeds-hard-limit') {
            pushItem({
              key: `instruction-size:claude-memory:${normalizeFsPath(memFile)}`,
              kind: 'instruction-size',
              severity: 'warn',
              title: `Claude auto-memory MEMORY.md exceeds 25 KB cap (${entry.name})`,
              subtitle: `${formatBytes(readRes.sizeBytes)} > 25 KB`,
              detail: `${memFile} is ${formatBytes(readRes.sizeBytes)}, exceeding Claude Code's 200-line / 25 KB auto-memory cap. Content past the cap is silently dropped on next load. Prune old entries or split into topic files.`,
              harness: 'claude',
              path: memFile,
              sizeBytes: readRes.sizeBytes,
              actions: ['open-config'],
            });
            continue;
          }
          if (readRes.status !== 'ok') continue;
          if (checkCorruptNul(memFile, readRes, 'claude')) continue;
          const lineCount = countTextLines(readRes.text);
          if (lineCount > CLAUDE_MEMORY_MAX_LINES || readRes.sizeBytes > CLAUDE_MEMORY_MAX_BYTES) {
            const reasons = [];
            if (lineCount > CLAUDE_MEMORY_MAX_LINES) reasons.push(`${lineCount} lines (cap ${CLAUDE_MEMORY_MAX_LINES})`);
            if (readRes.sizeBytes > CLAUDE_MEMORY_MAX_BYTES) {
              reasons.push(`${formatBytes(readRes.sizeBytes)} (cap 25 KB)`);
            }
            pushItem({
              key: `instruction-size:claude-memory:${normalizeFsPath(memFile)}`,
              kind: 'instruction-size',
              severity: 'warn',
              title: `Claude auto-memory MEMORY.md exceeds cap (${entry.name})`,
              subtitle: reasons.join(' · '),
              detail: `${memFile} exceeds Claude Code's auto-memory limit (${CLAUDE_MEMORY_MAX_LINES} lines / 25 KB): ${reasons.join(', ')}. Content past the cap is silently dropped on next load. Prune stale notes or move details into linked topic files.`,
              harness: 'claude',
              path: memFile,
              sizeBytes: readRes.sizeBytes,
              actions: ['preview', 'open-config'],
            });
          }
        }
      } catch {
        // Ignore unreadable projects dir
      } finally {
        if (dh) {
          try {
            dh.closeSync();
          } catch {
            // Best-effort dir handle close
          }
        }
      }
    }
  }
}
