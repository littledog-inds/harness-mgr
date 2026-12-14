// Doctor: shared scan context (caches, roots, and item sink) for the instruction-hygiene checks.

import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { resolveWorkspaceCwd } from '../wsl-workspace.js';
import { lstatSafe, realpathSafe } from '../fs-safe.js';
import { resolveLocalPathSafe } from '../ecosystem/shared.js';
import { formatBytes } from '../updater.js';
import { CLAUDE_MD_MAX_BYTES, CLAUDE_SUB_RULE_MAX_CHARS } from './constants.js';
import { resolveEnvOverrideDir, readJsonNoFollowSafe } from './helpers.js';
import { isWithinAnyRoot, probeSafeLocalLeaf } from './instruction-imports.js';
import {
  readInstructionFileNoFollowSafe,
  isCollapsedSingleLineMarkdown,
  collectSafeAncestors,
  findGitRootSafe,
  claudeSettingsEnableAgentsMd,
} from './instruction-files.js';

const MAX_READ_CACHE_BYTES = 4 * 1024 * 1024; // 4 MiB total cached decoded text cap

export function createInstructionScanContext(opts) {
  const items = [];
  const seenKeys = new Set();
  const pushItem = (item) => {
    if (!item?.key || seenKeys.has(item.key)) return;
    seenKeys.add(item.key);
    items.push(item);
  };

  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const cwd = resolveWorkspaceCwd(opts.cwd, opts);
  if (!homeDir && !cwd) return null;

  const xdgConfigHome = resolveEnvOverrideDir(
    opts.xdgConfigHome,
    'XDG_CONFIG_HOME',
    opts,
    homeDir ? path.join(homeDir, '.config') : null
  );
  const installedIds = new Set(
    (Array.isArray(opts.harnesses) ? opts.harnesses : [])
      .filter((h) => h && h.installed && typeof h.id === 'string')
      .map((h) => h.id.toLowerCase())
  );

  // Bounded read cache (capped at 4 MiB total decoded text); one-shot scans pass cache: false
  const readCache = new Map();
  let readCacheBytes = 0;
  const readFileCached = (
    filePath,
    hardMaxBytes = CLAUDE_MD_MAX_BYTES,
    { cache = true, countExactLines = false, computeHash = false, allowedRoots: fileAllowedRoots = null } = {}
  ) => {
    const norm = normalizeFsPath(filePath);
    if (!norm) {
      return {
        status: 'skip',
        text: '',
        sizeBytes: 0,
        readBytes: 0,
        lineCount: 0,
        lineCountCapped: false,
        hasNul: false,
        truncatedRead: false,
        contentHash: null,
      };
    }
    const rootsTag =
      Array.isArray(fileAllowedRoots) && fileAllowedRoots.length > 0
        ? fileAllowedRoots.map((r) => normalizeFsPath(r)).join('|')
        : 'any';
    const cacheKey = `${norm}:${hardMaxBytes ?? 'none'}:${countExactLines ? 1 : 0}:${computeHash ? 1 : 0}:${rootsTag}`;
    if (cache && readCache.has(cacheKey)) {
      return readCache.get(cacheKey);
    }
    const res = readInstructionFileNoFollowSafe(filePath, {
      hardMaxBytes,
      countExactLines,
      computeHash,
      allowedRoots: fileAllowedRoots,
    });
    if (cache) {
      const entryCost = res.text ? res.text.length * 2 : 64;
      if (readCacheBytes + entryCost <= MAX_READ_CACHE_BYTES) {
        readCache.set(cacheKey, res);
        readCacheBytes += entryCost;
      }
    }
    return res;
  };

  const nulFlagged = new Set();
  const collapsedFlagged = new Set();

  const checkCorruptNul = (filePath, readRes, harness = null) => {
    if (!readRes || readRes.status !== 'ok' || !readRes.hasNul) return false;
    const norm = normalizeFsPath(filePath);
    if (nulFlagged.has(norm)) return true;
    nulFlagged.add(norm);
    const baseName = path.basename(filePath);
    pushItem({
      key: `instruction-hygiene:nul:${norm}`,
      kind: 'instruction-hygiene',
      severity: 'error',
      title: `Corrupt instruction file (NUL bytes): ${baseName}`,
      subtitle: 'NUL bytes (0x00)',
      detail: `${filePath} contains NUL (0x00) bytes and may be binary or corrupted. Harnesses may fail to read or silently truncate this file.`,
      harness,
      path: filePath,
      sizeBytes: readRes.sizeBytes || 0,
      actions: ['open-config'],
    });
    return true;
  };

  const checkCollapsedMarkdown = (filePath, readRes, harness = null) => {
    if (!readRes || readRes.status !== 'ok' || readRes.hasNul || readRes.truncatedRead) return;
    const norm = normalizeFsPath(filePath);
    if (collapsedFlagged.has(norm)) return;
    if (!isCollapsedSingleLineMarkdown(readRes.text, readRes.sizeBytes)) return;
    collapsedFlagged.add(norm);
    const baseName = path.basename(filePath);
    pushItem({
      key: `instruction-hygiene:collapsed:${norm}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `Collapsed single-line Markdown: ${baseName}`,
      subtitle: `1 line · ${formatBytes(readRes.sizeBytes)}`,
      detail: `${filePath} is ${readRes.sizeBytes} bytes on a single line containing Markdown heading or bullet markers. Stripped line breaks break headings, lists, and YAML frontmatter parsing.`,
      harness,
      path: filePath,
      sizeBytes: readRes.sizeBytes || 0,
      actions: ['preview', 'open-config'],
    });
  };

  const ancestors = cwd ? collectSafeAncestors(cwd, homeDir, opts) : [];
  const gitRoot = cwd ? findGitRootSafe(cwd, ancestors) : null;
  const allowedRoots = [];
  for (const r of [gitRoot || cwd, homeDir]) {
    if (!r) continue;
    allowedRoots.push(path.resolve(r));
    const rr = realpathSafe(r);
    if (rr && normalizeFsPath(rr) !== normalizeFsPath(r)) allowedRoots.push(rr);
  }
  const homeOnlyRoots = [];
  if (homeDir) {
    homeOnlyRoots.push(path.resolve(homeDir));
    const rh = realpathSafe(homeDir);
    if (rh && normalizeFsPath(rh) !== normalizeFsPath(homeDir)) homeOnlyRoots.push(rh);
  }

  // Detect whether Claude Code settings enable reading both CLAUDE.md and AGENTS.md
  const claudeSettingsPaths = [
    ...(homeDir ? [path.join(homeDir, '.claude', 'settings.json')] : []),
    ...(cwd ? [path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json')] : []),
  ];
  let claudeSettingsReadAgents = false;
  for (const sp of claudeSettingsPaths) {
    const parsed = readJsonNoFollowSafe(sp, false);
    if (parsed && claudeSettingsEnableAgentsMd(parsed)) {
      claudeSettingsReadAgents = true;
      break;
    }
  }

  // ── 1. Cross-harness instruction shadowing & diverged siblings ─────────────
  const normHome = homeDir ? normalizeFsPath(path.resolve(homeDir)) : null;
  const wsAgentsPath = cwd ? path.join(cwd, 'AGENTS.md') : null;
  const wsAgentsLst = wsAgentsPath ? lstatSafe(wsAgentsPath) : null;
  const wsAgentsLocalRes =
    wsAgentsLst && wsAgentsLst.isSymbolicLink()
      ? resolveLocalPathSafe(wsAgentsPath, { rejectProtectedAuth: true })
      : null;
  const hasWsAgents = Boolean(
    wsAgentsLst && (wsAgentsLst.isFile() || (wsAgentsLst.isSymbolicLink() && wsAgentsLocalRes?.ok && wsAgentsLocalRes.isFile))
  );
  const wsAgentsRead = hasWsAgents && wsAgentsLst && !wsAgentsLst.isSymbolicLink()
    ? readFileCached(wsAgentsPath, CLAUDE_MD_MAX_BYTES, { computeHash: true })
    : null;
  if (wsAgentsRead && wsAgentsRead.status === 'ok') {
    if (!checkCorruptNul(wsAgentsPath, wsAgentsRead, 'codex')) {
      checkCollapsedMarkdown(wsAgentsPath, wsAgentsRead, 'codex');
    }
  }

  // Collect all Claude instruction candidates (workspace + ancestors + global) for reachability checks
  const wsClaudeCandidates = cwd
    ? [
        { filePath: path.join(cwd, 'CLAUDE.md'), label: 'CLAUDE.md', isAncestor: false },
        { filePath: path.join(cwd, '.claude', 'CLAUDE.md'), label: '.claude/CLAUDE.md', isAncestor: false },
        { filePath: path.join(cwd, 'CLAUDE.local.md'), label: 'CLAUDE.local.md', isAncestor: false },
      ]
    : [];
  const ancClaudeCandidates = [];
  for (const ancDir of ancestors) {
    const isHomeAnc = Boolean(normHome && normalizeFsPath(ancDir) === normHome);
    ancClaudeCandidates.push({ filePath: path.join(ancDir, 'CLAUDE.md'), label: 'CLAUDE.md', isAncestor: true, ancDir });
    // ~/.claude/CLAUDE.md is Claude Code's user-level global memory (stacks with workspace AGENTS.md, does NOT shadow)
    if (!isHomeAnc) {
      ancClaudeCandidates.push({
        filePath: path.join(ancDir, '.claude', 'CLAUDE.md'),
        label: '.claude/CLAUDE.md',
        isAncestor: true,
        ancDir,
      });
    }
    ancClaudeCandidates.push({
      filePath: path.join(ancDir, 'CLAUDE.local.md'),
      label: 'CLAUDE.local.md',
      isAncestor: true,
      ancDir,
    });
  }
  const withResolvedRoot = (baseRoots, extraRoot) => {
    if (!extraRoot) return baseRoots;
    const out = [...baseRoots, path.resolve(extraRoot)];
    const realExtra = realpathSafe(extraRoot);
    if (realExtra && normalizeFsPath(realExtra) !== normalizeFsPath(extraRoot)) {
      out.push(realExtra);
    }
    return out;
  };
  const existingShadowClaudeCandidates = [];
  for (const cand of [...wsClaudeCandidates, ...ancClaudeCandidates]) {
    const candRoots = cand.isAncestor && cand.ancDir ? withResolvedRoot(allowedRoots, cand.ancDir) : allowedRoots;
    const probed = probeSafeLocalLeaf(cand.filePath);
    if (!probed) continue;
    // Ensure non-symlink nested dirs (e.g. .claude/CLAUDE.md) stay within allowed roots
    if (!isWithinAnyRoot(probed.parentPath, candRoots)) continue;
    const { lst } = probed;
    if (lst.isSymbolicLink()) {
      const linkRes = resolveLocalPathSafe(probed.leafPath, { rejectProtectedAuth: false });
      if (!linkRes.ok || !linkRes.isFile) continue;
    } else if (!lst.isFile()) {
      continue;
    }
    existingShadowClaudeCandidates.push({ ...cand, isSymlink: lst.isSymbolicLink() });
  }
  const loadedClaudeFiles = [
    ...existingShadowClaudeCandidates.map((c) => ({
      filePath: c.filePath,
      allowedRoots: c.isAncestor && c.ancDir ? withResolvedRoot(allowedRoots, c.ancDir) : allowedRoots,
    })),
    ...(homeDir ? [{ filePath: path.join(homeDir, '.claude', 'CLAUDE.md'), allowedRoots }] : []),
  ].filter((entry) => {
    const probed = probeSafeLocalLeaf(entry.filePath);
    if (!probed || !isWithinAnyRoot(probed.parentPath, entry.allowedRoots)) return false;
    if (probed.lst.isFile()) return true;
    if (probed.lst.isSymbolicLink()) {
      const lr = resolveLocalPathSafe(probed.leafPath, { rejectProtectedAuth: false });
      return Boolean(lr.ok && lr.isFile);
    }
    return false;
  });
  const claudeChainReadFile = (p, roots = allowedRoots) =>
    readFileCached(p, CLAUDE_MD_MAX_BYTES, { allowedRoots: roots });

  // Helper to flag > 40,000 chars on subdir CLAUDE.md, .claude/rules/*.md, and @imported files
  const checkFortyKCharLimit = (filePath, readRes, kindLabel) => {
    if (!readRes) return;
    const norm = normalizeFsPath(filePath);
    if (readRes.status === 'exceeds-hard-limit') {
      pushItem({
        key: `instruction-size:claude-4mb:${norm}`,
        kind: 'instruction-size',
        severity: 'error',
        title: `${path.basename(filePath)} exceeds 4 MiB limit (skipped by Claude Code)`,
        subtitle: `${formatBytes(readRes.sizeBytes)} > 4 MiB`,
        detail: `${filePath} is ${formatBytes(readRes.sizeBytes)}, exceeding Claude Code's 4 MiB hard limit. Claude Code skips files over 4 MiB entirely.`,
        harness: 'claude',
        path: filePath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
      return;
    }
    if (readRes.status !== 'ok') return;
    if (checkCorruptNul(filePath, readRes, 'claude')) return;
    const charLen = readRes.text.length;
    const exceeds40k = charLen > CLAUDE_SUB_RULE_MAX_CHARS || (readRes.truncatedRead && readRes.sizeBytes > CLAUDE_SUB_RULE_MAX_CHARS * 4);
    if (!exceeds40k) return;
    const charDisplay = readRes.truncatedRead ? `${charLen.toLocaleString('en-US')}+` : charLen.toLocaleString('en-US');
    pushItem({
      key: `instruction-size:claude-40k:${norm}`,
      kind: 'instruction-size',
      severity: 'warn',
      title: `${kindLabel} exceeds 40,000 chars (${path.basename(filePath)})`,
      subtitle: `${charDisplay} chars`,
      detail: `${filePath} is ${charDisplay} characters (over Claude Code's 40,000-char limit for subdirectory CLAUDE.md, .claude/rules/*.md, and @imported files). Content past 40,000 chars is truncated on 200K-context models (1M-context models allow ~150K–200K chars). Split into smaller focused files.`,
      harness: 'claude',
      path: filePath,
      sizeBytes: readRes.sizeBytes,
      actions: ['preview', 'open-config'],
    });
  };

  return {
    items,
    opts,
    pushItem,
    homeDir,
    cwd,
    xdgConfigHome,
    installedIds,
    readFileCached,
    checkCorruptNul,
    checkCollapsedMarkdown,
    gitRoot,
    allowedRoots,
    homeOnlyRoots,
    claudeSettingsReadAgents,
    wsAgentsPath,
    hasWsAgents,
    withResolvedRoot,
    existingShadowClaudeCandidates,
    loadedClaudeFiles,
    claudeChainReadFile,
    checkFortyKCharLimit,
  };
}
