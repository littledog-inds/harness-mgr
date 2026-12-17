import os from 'node:os';
import path from 'node:path';
import { getCodexHome, normalizeFsPath } from '../../platform.js';
import { isPathInsideDir, lstatSafe, realpathSafe } from '../../fs-safe.js';
import { sha256Hex } from '../../hash.js';
import { redactSecretsText } from '../../redaction.js';
import { collectDuplicateParagraphs, scanProseParagraphs } from '../rules-paragraphs.js';
import { isWslWindowsHomeBoundary, resolveWorkspaceCwd } from '../../wsl-workspace.js';
import { HOME, isProtectedAuthFile, isRemoteOrWslUncPath, resolveLocalPathSafe } from '../shared.js';
import {
  DEFAULT_STARTUP_TOKEN_ERROR,
  DEFAULT_STARTUP_TOKEN_WARN,
  MAX_BUDGET_ANCESTOR_HOPS,
  MAX_BUDGET_FILE_BYTES,
  MAX_BUDGET_IMPORT_HOPS,
  MAX_BUDGET_IMPORT_VISITS,
  MAX_BUDGET_TOTAL_TEXT_BYTES,
  MIN_DUP_PARAGRAPH_CHARS,
  collectBoundedRuleDirFiles,
  countRuleLines,
  estimateRuleTokens,
  extractMarkdownAtImports,
  hasPathScopedClaudeFrontmatter,
  isInsideAnyAllowedRoot,
  parseMdcFrontmatter,
  readLocalRuleFileBounded,
} from './frontmatter.js';

function findGitRootBounded(startDir, wslOpts = {}) {
  const absStart = path.resolve(startDir);
  const normStart = normalizeFsPath(absStart);
  const normTmp = normalizeFsPath(path.resolve(os.tmpdir()));
  const realTmp = realpathSafe(os.tmpdir());
  const normRealTmp = realTmp ? normalizeFsPath(realTmp) : null;
  const normHome = normalizeFsPath(path.resolve(os.homedir()));

  let cur = absStart;
  for (let hop = 0; hop <= MAX_BUDGET_ANCESTOR_HOPS; hop++) {
    if (isRemoteOrWslUncPath(cur) || isWslWindowsHomeBoundary(cur, wslOpts)) return null;
    const normCur = normalizeFsPath(cur);
    if (hop > 0) {
      if (normCur === normTmp || (normRealTmp && normCur === normRealTmp) || (normCur === normHome && normStart !== normHome)) {
        return null;
      }
    }
    const gitEntry = lstatSafe(path.join(cur, '.git'));
    if (gitEntry && (gitEntry.isDirectory() || gitEntry.isFile())) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function collectSafeBudgetAncestors(cwd, homeDir, gitRoot, includeGlobal, wslOpts = {}) {
  const normCwd = normalizeFsPath(path.resolve(cwd));
  const normGit = gitRoot ? normalizeFsPath(path.resolve(gitRoot)) : null;

  // Stop at the repository root regardless of `includeGlobal` so outer directories never leak into the checkout.
  if (normGit && normCwd === normGit) return [];
  // In repo-only mode (`includeGlobal: false`), never walk above `cwd` when outside a Git repo.
  if (!includeGlobal && !normGit) return [];

  const normHome = homeDir ? normalizeFsPath(path.resolve(homeDir)) : null;
  const realHome = homeDir ? realpathSafe(homeDir) : null;
  const normRealHome = realHome ? normalizeFsPath(realHome) : null;
  const shouldProbeOsHome = Boolean(includeGlobal || homeDir);
  const normOsHome = shouldProbeOsHome ? normalizeFsPath(path.resolve(os.homedir())) : null;
  const realOsHome = shouldProbeOsHome ? realpathSafe(os.homedir()) : null;
  const normRealOsHome = realOsHome ? normalizeFsPath(realOsHome) : null;
  const normTmpDir = normalizeFsPath(path.resolve(os.tmpdir()));
  const realTmpDir = realpathSafe(os.tmpdir());
  const normRealTmpDir = realTmpDir ? normalizeFsPath(realTmpDir) : null;

  /** @type {string[]} */
  const ancestors = [];
  let cur = path.resolve(cwd);
  for (let hop = 0; hop < MAX_BUDGET_ANCESTOR_HOPS; hop++) {
    const parent = path.dirname(cur);
    if (parent === cur || path.dirname(parent) === parent) break;
    if (isRemoteOrWslUncPath(parent) || isWslWindowsHomeBoundary(parent, wslOpts)) break;
    const normParent = normalizeFsPath(parent);
    if (!includeGlobal && normGit && !isPathInsideDir(parent, gitRoot)) break;
    if (
      (normHome && normParent === normHome) ||
      (normRealHome && normParent === normRealHome) ||
      normParent === normOsHome ||
      (normRealOsHome && normParent === normRealOsHome) ||
      normParent === normTmpDir ||
      (normRealTmpDir && normParent === normRealTmpDir)
    ) {
      // Never walk into global home directory or OS temp root as a workspace ancestor
      break;
    }
    const lst = lstatSafe(parent);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) break;
    ancestors.push(parent);
    if (normGit && normParent === normGit) break;
    cur = parent;
  }
  ancestors.reverse();
  return ancestors;
}

/**
 * Resolve an `@import` target safely within `allowedRoots` (never reading auth files or remote UNC paths).
 *
 * @param {string} spec
 * @param {string} sourcePath
 * @param {string | null} homeDir
 * @param {string[]} allowedRoots
 * @returns {string | null}
 */
export function resolveBudgetImportTarget(spec, sourcePath, homeDir, allowedRoots) {
  if (!spec || isRemoteOrWslUncPath(spec)) return null;
  let candidate;
  if (spec.startsWith('~/')) {
    if (!homeDir) return null;
    candidate = path.resolve(homeDir, spec.slice(2));
  } else if (path.isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec)) {
    candidate = path.resolve(spec);
  } else {
    candidate = path.resolve(path.dirname(path.resolve(sourcePath)), spec);
  }
  if (isRemoteOrWslUncPath(candidate) || isProtectedAuthFile(candidate)) return null;
  if (!isInsideAnyAllowedRoot(candidate, allowedRoots)) return null;
  const resolved = resolveLocalPathSafe(candidate, { rejectProtectedAuth: true });
  if (!resolved.ok || !resolved.path || !resolved.isFile) return null;
  if (!isInsideAnyAllowedRoot(resolved.path, allowedRoots)) return null;
  return resolved.path;
}

/**
 * Extract normalized significant paragraphs from instruction markdown text for duplicate detection.
 * Only standalone prose counts (see `scanProseParagraphs`); tiny paragraphs (<40 chars) are ignored.
 * Every occurrence is returned, including repeats within the same file.
 *
 * @param {string} text
 */
export function extractSignificantParagraphs(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const out = [];
  for (const block of scanProseParagraphs(text)) {
    const normalized = block.raw.replace(/\s+/g, ' ').trim();
    if (normalized.length < MIN_DUP_PARAGRAPH_CHARS) continue;
    const key = normalized.toLowerCase();
    const hash = sha256Hex(key).slice(0, 16);
    const safePreview = redactSecretsText(normalized).replace(/[\r\n\t]+/g, ' ').trim();
    const preview = safePreview.length > 72 ? `${safePreview.slice(0, 69)}...` : safePreview;
    out.push({
      ...block,
      hash,
      normalized,
      charLength: normalized.length,
      estimatedTokens: estimateRuleTokens(Buffer.byteLength(normalized, 'utf8')),
      preview,
    });
  }
  return out;
}

function appendSafeRoot(roots, dir) {
  if (typeof dir !== 'string' || !dir.trim()) return;
  const resolved = path.resolve(dir.trim());
  if (isRemoteOrWslUncPath(resolved) || path.dirname(resolved) === resolved) return;
  const normResolved = normalizeFsPath(resolved);
  if (!roots.some((r) => normalizeFsPath(r) === normResolved)) roots.push(resolved);
  const rr = realpathSafe(resolved);
  if (rr && !isRemoteOrWslUncPath(rr) && path.dirname(rr) !== rr) {
    const normRr = normalizeFsPath(rr);
    if (!roots.some((r) => normalizeFsPath(r) === normRr)) roots.push(rr);
  }
}

function createBudgetReader(allowedRoots) {
  /** @type {WeakMap<string[], string>} */
  const rootSetIdMap = new WeakMap();
  let nextRootSetId = 1;
  const getRootsCacheKey = (roots) => {
    if (!Array.isArray(roots)) return 'none';
    let id = rootSetIdMap.get(roots);
    if (!id) {
      id = `r${nextRootSetId++}`;
      rootSetIdMap.set(roots, id);
    }
    return id;
  };
  /** @type {Map<string, ReturnType<typeof readLocalRuleFileBounded>>} */
  const fileReadCache = new Map();
  let fileReadCacheBytes = 0;
  return (filePath, roots = allowedRoots) => {
    const key = `${getRootsCacheKey(roots)}:${normalizeFsPath(filePath)}`;
    if (fileReadCache.has(key)) return fileReadCache.get(key);
    const res = readLocalRuleFileBounded(filePath, MAX_BUDGET_FILE_BYTES, { allowedRoots: roots });
    const cost = res.ok && !res.truncated ? Buffer.byteLength(res.text, 'utf8') : 0;
    if (fileReadCacheBytes + cost <= MAX_BUDGET_TOTAL_TEXT_BYTES) {
      fileReadCache.set(key, res);
      fileReadCacheBytes += cost;
    }
    return res;
  };
}

function createChainBuilder(ctx) {
  const {
    baseScopeRoots,
    cleanHome,
    effectiveIncludeGlobal,
    readCached,
    uniqueFilesMap,
    deprecatedRules,
    seenDeprecated,
    harnessesByFile,
    tokenWarnThreshold,
    tokenErrorThreshold,
    state,
  } = ctx;

  return ({ harnessId, harness, entries, followImports = false, conditionalMdcCount, conditionalRuleCount }) => {
    /** @type {Array<any>} */
    const chainFiles = [];
    const seenInChain = new Set();
    /** @type {Map<string, number>} */
    const expandedMinHop = new Map();

    const addFile = (item, hop) => {
      const originScope = item.originScope || (item.scope === 'import' ? 'workspace' : item.scope);
      const targetRoots = Array.isArray(item.allowedRoots) && item.allowedRoots.length > 0 ? item.allowedRoots : baseScopeRoots;
      const readRes = readCached(item.path, targetRoots);
      if (!readRes || !readRes.ok || !readRes.realPath) return;
      const canonKey = normalizeFsPath(readRes.realPath);
      let consumers = harnessesByFile.get(canonKey);
      if (!consumers) harnessesByFile.set(canonKey, (consumers = new Set()));
      consumers.add(harnessId);

      if (!seenInChain.has(canonKey)) {
        seenInChain.add(canonKey);
        const lines = readRes.truncated ? 0 : countRuleLines(readRes.text);
        const estTokens = estimateRuleTokens(readRes.sizeBytes);
        chainFiles.push({
          path: item.path,
          fileName: item.fileName,
          scope: item.scope,
          format: item.format,
          bytes: readRes.sizeBytes,
          lines,
          estimatedTokens: estTokens,
          truncated: readRes.truncated,
          deprecated: Boolean(item.deprecated),
          ...(typeof item.alwaysApply === 'boolean' ? { alwaysApply: item.alwaysApply } : {}),
          ...(Array.isArray(item.globs) ? { globs: item.globs } : {}),
          ...(item.importedFrom ? { importedFrom: item.importedFrom } : {}),
        });

        if (!uniqueFilesMap.has(canonKey)) {
          let retainedText = '';
          if (!readRes.truncated && readRes.text) {
            const textBytes = Buffer.byteLength(readRes.text, 'utf8');
            if (state.totalRetainedTextBytes + textBytes <= MAX_BUDGET_TOTAL_TEXT_BYTES) {
              retainedText = readRes.text;
              state.totalRetainedTextBytes += textBytes;
            } else {
              state.traversalCapped = true;
            }
          }
          uniqueFilesMap.set(canonKey, {
            path: item.path,
            bytes: readRes.sizeBytes,
            lines,
            estimatedTokens: estTokens,
            scope: item.scope,
            originScope,
            isMdc: item.format === 'cursor-mdc',
            text: retainedText,
          });
        }

        if (item.deprecated && !seenDeprecated.has(canonKey)) {
          seenDeprecated.add(canonKey);
          deprecatedRules.push({
            path: item.path,
            fileName: item.fileName,
            harnessId,
            message: 'Legacy .cursorrules is deprecated; migrate to .cursor/rules/*.mdc.',
          });
        }
      }

      if (followImports && !readRes.truncated && hop < MAX_BUDGET_IMPORT_HOPS) {
        const prevHop = expandedMinHop.get(canonKey);
        if (prevHop !== undefined && prevHop <= hop) return;
        expandedMinHop.set(canonKey, hop);

        for (const imp of extractMarkdownAtImports(readRes.text)) {
          if (state.totalImportVisits >= MAX_BUDGET_IMPORT_VISITS) {
            state.traversalCapped = true;
            return;
          }
          state.totalImportVisits++;
          const targetReal = resolveBudgetImportTarget(
            imp.spec,
            readRes.realPath,
            effectiveIncludeGlobal ? cleanHome : null,
            targetRoots
          );
          if (!targetReal) continue;
          addFile(
            {
              path: targetReal,
              fileName: path.basename(targetReal),
              scope: 'import',
              originScope,
              format: 'import',
              importedFrom: item.fileName,
              allowedRoots: targetRoots,
            },
            hop + 1
          );
        }
      }
    };

    for (const entry of entries) addFile(entry, 0);
    if (chainFiles.length === 0) return null;

    const totalFiles = chainFiles.length;
    const totalLines = chainFiles.reduce((s, f) => s + f.lines, 0);
    const totalBytes = chainFiles.reduce((s, f) => s + f.bytes, 0);
    const estimatedTokens = chainFiles.reduce((s, f) => s + f.estimatedTokens, 0);
    /** @type {'ok' | 'warn' | 'error'} */
    const status =
      estimatedTokens >= tokenErrorThreshold
        ? 'error'
        : estimatedTokens >= tokenWarnThreshold
          ? 'warn'
          : 'ok';

    return {
      harnessId,
      harness,
      files: chainFiles,
      totalFiles,
      totalLines,
      totalBytes,
      estimatedTokens,
      status,
      ...(typeof conditionalMdcCount === 'number' ? { conditionalMdcCount } : {}),
      ...(typeof conditionalRuleCount === 'number' ? { conditionalRuleCount } : {}),
    };
  };
}

function collectClaudeBudgetChain(buildHarnessChain, ctx) {
  const { cleanHome, cleanCwd, cwdIsHome, ancestors, ancestorRootsByDir, baseScopeRoots, effectiveIncludeGlobal, projectOnlyRoots, allowedRoots, readCached } = ctx;
  /** @type {Array<any>} */
  const entries = [];
  if (cleanHome) {
    entries.push({ path: path.join(cleanHome, '.claude', 'CLAUDE.md'), fileName: '~/.claude/CLAUDE.md', scope: 'global', format: 'claude-md' });
  }
  for (const anc of ancestors) {
    const ancRoots = ancestorRootsByDir.get(anc) || baseScopeRoots;
    entries.push(
      { path: path.join(anc, 'CLAUDE.md'), fileName: path.basename(anc) + '/CLAUDE.md', scope: 'ancestor', format: 'claude-md', allowedRoots: ancRoots },
      { path: path.join(anc, '.claude', 'CLAUDE.md'), fileName: path.basename(anc) + '/.claude/CLAUDE.md', scope: 'ancestor', format: 'claude-md', allowedRoots: ancRoots }
    );
  }
  let conditionalClaudeRuleCount = 0;
  if (cleanCwd) {
    entries.push(
      { path: path.join(cleanCwd, 'CLAUDE.md'), fileName: 'CLAUDE.md', scope: 'workspace', format: 'claude-md' },
      { path: path.join(cleanCwd, '.claude', 'CLAUDE.md'), fileName: '.claude/CLAUDE.md', scope: 'workspace', format: 'claude-md' },
      { path: path.join(cleanCwd, 'CLAUDE.local.md'), fileName: 'CLAUDE.local.md', scope: 'workspace', format: 'local-md' }
    );
    const claudeRulesDir = path.join(cleanCwd, '.claude', 'rules');
    const targetRoots = !effectiveIncludeGlobal ? projectOnlyRoots : allowedRoots;
    for (const item of collectBoundedRuleDirFiles(claudeRulesDir, /\.md$/i, { allowedRoots: targetRoots })) {
      const readRes = readCached(item.absPath, targetRoots);
      if (!readRes || !readRes.ok) continue;
      if (hasPathScopedClaudeFrontmatter(readRes.prefix)) {
        conditionalClaudeRuleCount++;
        continue;
      }
      entries.push({ path: item.absPath, fileName: `.claude/rules/${item.relPosix}`, scope: cwdIsHome ? 'global' : 'workspace', format: 'claude-rule' });
    }
  }
  return buildHarnessChain({
    harnessId: 'claude',
    harness: 'Claude Code',
    entries,
    followImports: true,
    ...(conditionalClaudeRuleCount > 0 ? { conditionalRuleCount: conditionalClaudeRuleCount } : {}),
  });
}

function collectCodexBudgetChain(buildHarnessChain, ctx) {
  const { homeDir, cleanHome, cleanCwd, ancestors, ancestorRootsByDir, baseScopeRoots, effectiveIncludeGlobal, projectOnlyRoots, allowedRoots, readCached } = ctx;
  /** @type {Array<any>} */
  const entries = [];
  if (cleanHome) {
    const hasCustomCodexHome = homeDir === undefined && typeof process.env.CODEX_HOME === 'string' && process.env.CODEX_HOME.trim().length > 0;
    const codexHomeDir = getCodexHome(cleanHome, hasCustomCodexHome ? process.env : {});
    const codexGlobalRoots = [...allowedRoots];
    if (hasCustomCodexHome) appendSafeRoot(codexGlobalRoots, codexHomeDir);
    const codexGlobalOv = path.join(codexHomeDir, 'AGENTS.override.md');
    const codexGlobal = path.join(codexHomeDir, 'AGENTS.md');
    const agentsGlobal = path.join(cleanHome, '.agents', 'AGENTS.md');
    if (readCached(codexGlobalOv, codexGlobalRoots)?.ok) {
      entries.push({ path: codexGlobalOv, fileName: hasCustomCodexHome ? '$CODEX_HOME/AGENTS.override.md' : '~/.codex/AGENTS.override.md', scope: 'global', format: 'agents-md', allowedRoots: codexGlobalRoots });
    } else if (readCached(codexGlobal, codexGlobalRoots)?.ok) {
      entries.push({ path: codexGlobal, fileName: hasCustomCodexHome ? '$CODEX_HOME/AGENTS.md' : '~/.codex/AGENTS.md', scope: 'global', format: 'agents-md', allowedRoots: codexGlobalRoots });
    } else {
      entries.push({ path: agentsGlobal, fileName: '~/.agents/AGENTS.md', scope: 'global', format: 'agents-md' });
    }
  }
  for (const anc of ancestors) {
    const ancRoots = ancestorRootsByDir.get(anc) || baseScopeRoots;
    const ov = path.join(anc, 'AGENTS.override.md');
    const ag = path.join(anc, 'AGENTS.md');
    if (readCached(ov, ancRoots)?.ok) {
      entries.push({ path: ov, fileName: path.basename(anc) + '/AGENTS.override.md', scope: 'ancestor', format: 'agents-md', allowedRoots: ancRoots });
    } else {
      entries.push({ path: ag, fileName: path.basename(anc) + '/AGENTS.md', scope: 'ancestor', format: 'agents-md', allowedRoots: ancRoots });
    }
  }
  if (cleanCwd) {
    const targetRoots = !effectiveIncludeGlobal ? projectOnlyRoots : allowedRoots;
    const wsOv = path.join(cleanCwd, 'AGENTS.override.md');
    const wsAg = path.join(cleanCwd, 'AGENTS.md');
    if (readCached(wsOv, targetRoots)?.ok) {
      entries.push({ path: wsOv, fileName: 'AGENTS.override.md', scope: 'workspace', format: 'agents-md' });
    } else {
      entries.push({ path: wsAg, fileName: 'AGENTS.md', scope: 'workspace', format: 'agents-md' });
    }
  }
  return buildHarnessChain({ harnessId: 'codex', harness: 'Codex / AGENTS.md', entries, followImports: false });
}

function collectOtherHarnessBudgetChains(harnessReports, buildHarnessChain, ctx) {
  const { cleanHome, cleanCwd, cwdIsHome, ancestors, ancestorRootsByDir, baseScopeRoots, effectiveIncludeGlobal, projectOnlyRoots, allowedRoots, readCached } = ctx;

  // 3. Gemini / Antigravity
  {
    /** @type {Array<any>} */
    const entries = [];
    if (cleanHome) entries.push({ path: path.join(cleanHome, '.gemini', 'GEMINI.md'), fileName: '~/.gemini/GEMINI.md', scope: 'global', format: 'gemini-md' });
    for (const anc of ancestors) {
      const ancRoots = ancestorRootsByDir.get(anc) || baseScopeRoots;
      entries.push({ path: path.join(anc, 'GEMINI.md'), fileName: path.basename(anc) + '/GEMINI.md', scope: 'ancestor', format: 'gemini-md', allowedRoots: ancRoots });
    }
    if (cleanCwd) {
      entries.push(
        { path: path.join(cleanCwd, 'GEMINI.md'), fileName: 'GEMINI.md', scope: 'workspace', format: 'gemini-md' },
        { path: path.join(cleanCwd, 'GEMINI.local.md'), fileName: 'GEMINI.local.md', scope: 'workspace', format: 'local-md' }
      );
    }
    const rep = buildHarnessChain({ harnessId: 'gemini', harness: 'Gemini / Antigravity', entries, followImports: true });
    if (rep) harnessReports.push(rep);
  }

  // 4. Cursor
  if (cleanCwd) {
    /** @type {Array<any>} */
    const entries = [];
    let conditionalMdcCount = 0;
    const cursorRulesDir = path.join(cleanCwd, '.cursor', 'rules');
    const targetRoots = !effectiveIncludeGlobal ? projectOnlyRoots : allowedRoots;
    for (const item of collectBoundedRuleDirFiles(cursorRulesDir, /\.mdc$/i, { allowedRoots: targetRoots })) {
      const readRes = readCached(item.absPath, targetRoots);
      if (!readRes || !readRes.ok) continue;
      const fm = parseMdcFrontmatter(readRes.prefix);
      if (fm.alwaysApply) {
        entries.push({ path: item.absPath, fileName: `.cursor/rules/${item.relPosix}`, scope: cwdIsHome ? 'global' : 'workspace', format: 'cursor-mdc', alwaysApply: true, globs: fm.globs });
      } else {
        conditionalMdcCount++;
      }
    }
    entries.push({ path: path.join(cleanCwd, '.cursorrules'), fileName: '.cursorrules', scope: 'workspace', format: 'cursorrules', deprecated: true });
    const rep = buildHarnessChain({ harnessId: 'cursor', harness: 'Cursor', entries, followImports: false, conditionalMdcCount });
    if (rep) harnessReports.push(rep);
  }

  // 5-6. GitHub Copilot and Windsurf
  if (cleanCwd) {
    for (const [harnessId, harness, fileName, format] of [
      ['copilot', 'GitHub Copilot', '.github/copilot-instructions.md', 'copilot-instructions'],
      ['windsurf', 'Windsurf', '.windsurfrules', 'windsurfrules'],
    ]) {
      const rep = buildHarnessChain({ harnessId, harness, entries: [{ path: path.join(cleanCwd, fileName), fileName, scope: 'workspace', format }] });
      if (rep) harnessReports.push(rep);
    }
  }

  // 7. Cline
  if (cleanCwd) {
    /** @type {Array<any>} */
    const entries = [];
    const clinePath = path.join(cleanCwd, '.clinerules');
    const clineResolved = resolveLocalPathSafe(clinePath, { rejectProtectedAuth: true });
    if (clineResolved.ok && clineResolved.isFile) {
      entries.push({ path: clinePath, fileName: '.clinerules', scope: 'workspace', format: 'clinerules' });
    } else if (clineResolved.ok && clineResolved.isDirectory) {
      const targetRoots = !effectiveIncludeGlobal ? projectOnlyRoots : allowedRoots;
      for (const item of collectBoundedRuleDirFiles(clinePath, /\.md$/i, { allowedRoots: targetRoots })) {
        entries.push({ path: item.absPath, fileName: `.clinerules/${item.relPosix}`, scope: 'workspace', format: 'clinerules-dir' });
      }
    }
    const rep = buildHarnessChain({ harnessId: 'cline', harness: 'Cline', entries });
    if (rep) harnessReports.push(rep);
  }

  // 8. OpenCode
  if (cleanHome) {
    const ocGlobal = path.join(cleanHome, '.config', 'opencode', 'AGENTS.md');
    if (readCached(ocGlobal)?.ok) {
      /** @type {Array<any>} */
      const entries = [{ path: ocGlobal, fileName: '~/.config/opencode/AGENTS.md', scope: 'global', format: 'agents-md' }];
      if (cleanCwd) entries.push({ path: path.join(cleanCwd, 'AGENTS.md'), fileName: 'AGENTS.md', scope: 'workspace', format: 'agents-md' });
      const rep = buildHarnessChain({ harnessId: 'opencode', harness: 'OpenCode', entries });
      if (rep) harnessReports.push(rep);
    }
  }
}

/**
 * Audit startup instruction context budget per harness.
 * Walks global + ancestor + workspace + resolved `@import`s + `alwaysApply: true` `.mdc` rules,
 * computes lines/bytes/estimatedTokens, detects duplicate paragraphs and deprecated `.cursorrules`.
 *
 * @param {{
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   includeGlobal?: boolean,
 *   tokenWarnThreshold?: number,
 *   tokenErrorThreshold?: number,
 *   isWsl?: boolean,
 *   platform?: string,
 *   env?: Record<string, string | undefined> | null,
 * }} [opts]
 * @returns {{
 *   cwd: string | null,
 *   includeGlobal: boolean,
 *   truncated: boolean,
 *   thresholds: { warnTokens: number, errorTokens: number },
 *   harnesses: Array<{
 *     harnessId: string,
 *     harness: string,
 *     files: Array<{
 *       path: string,
 *       fileName: string,
 *       scope: 'global' | 'ancestor' | 'workspace' | 'import',
 *       format: string,
 *       bytes: number,
 *       lines: number,
 *       estimatedTokens: number,
 *       truncated: boolean,
 *       deprecated: boolean,
 *       alwaysApply?: boolean,
 *       globs?: string[],
 *       importedFrom?: string | null,
 *     }>,
 *     totalFiles: number,
 *     totalLines: number,
 *     totalBytes: number,
 *     estimatedTokens: number,
 *     status: 'ok' | 'warn' | 'error',
 *     conditionalMdcCount?: number,
 *   }>,
 *   duplicateParagraphs: Array<{
 *     hash: string,
 *     charLength: number,
 *     estimatedTokens: number,
 *     preview: string,
 *     scopes: string[],
 *     files: string[],
 *     crossScope: boolean,
 *     globalOnly: boolean,
 *     hasAdjacentRepeat: boolean,
 *     classification: 'double-load' | 'maintenance-duplicate',
 *     consumers: string[],
 *     sameFile: boolean,
 *     occurrences: Array<{ path: string, scope: string, originScope: string, lineStart: number, lineEnd: number, harnessIds: string[] }>,
 *   }>,
 *   deprecatedRules: Array<{
 *     path: string,
 *     fileName: string,
 *     harnessId: string,
 *     message: string,
 *   }>,
 *   totals: {
 *     uniqueFiles: number,
 *     totalLines: number,
 *     totalBytes: number,
 *     estimatedTokens: number,
 *     maxHarnessTokens: number,
 *     maxHarnessId: string | null,
 *     duplicateParagraphCount: number,
 *     deprecatedCount: number,
 *   },
 * }}
 */
export function auditRulesBudget({ homeDir, cwd, includeGlobal = true, tokenWarnThreshold = DEFAULT_STARTUP_TOKEN_WARN, tokenErrorThreshold = DEFAULT_STARTUP_TOKEN_ERROR, isWsl, platform, env } = {}) {
  const wslOpts = { isWsl, platform, env };
  const effectiveIncludeGlobal = Boolean(includeGlobal) && homeDir !== null;
  const effectiveHome = effectiveIncludeGlobal ? (homeDir === undefined ? HOME : homeDir) : null;
  const effectiveCwd = resolveWorkspaceCwd(cwd === undefined ? process.cwd() : cwd, wslOpts);
  const cleanCwd = effectiveCwd ? path.resolve(effectiveCwd) : null;
  const cleanHome = typeof effectiveHome === 'string' && effectiveHome.trim() ? path.resolve(effectiveHome.trim()) : null;
  const realCleanCwd = cleanCwd ? realpathSafe(cleanCwd) : null;
  const realCleanHome = cleanHome ? realpathSafe(cleanHome) : null;
  const cwdIsHome = Boolean(
    cleanCwd &&
      cleanHome &&
      (normalizeFsPath(cleanCwd) === normalizeFsPath(cleanHome) ||
        (realCleanCwd && realCleanHome && normalizeFsPath(realCleanCwd) === normalizeFsPath(realCleanHome)))
  );

  const gitRoot = cleanCwd ? findGitRootBounded(cleanCwd, wslOpts) : null;
  const ancestors = cleanCwd ? collectSafeBudgetAncestors(cleanCwd, cleanHome, gitRoot, effectiveIncludeGlobal, wslOpts) : [];

  /** @type {string[]} */
  const allowedRoots = [];
  for (const rootCand of [gitRoot || cleanCwd, effectiveIncludeGlobal ? cleanHome : null]) {
    appendSafeRoot(allowedRoots, rootCand);
  }
  /** @type {string[]} */
  const projectOnlyRoots = [];
  appendSafeRoot(projectOnlyRoots, gitRoot || cleanCwd);

  const baseScopeRoots = !effectiveIncludeGlobal ? projectOnlyRoots : allowedRoots;
  /** @type {Map<string, string[]>} */
  const ancestorRootsByDir = new Map();
  for (const anc of ancestors) {
    const ancRoots = [...baseScopeRoots];
    appendSafeRoot(ancRoots, anc);
    ancestorRootsByDir.set(anc, ancRoots);
  }

  const readCached = createBudgetReader(allowedRoots);
  /** @type {Map<string, { path: string, bytes: number, lines: number, estimatedTokens: number, scope: string, originScope: string, isMdc: boolean, text: string }>} */
  const uniqueFilesMap = new Map();
  /** @type {Array<{ path: string, fileName: string, harnessId: string, message: string }>} */
  const deprecatedRules = [];
  const seenDeprecated = new Set();
  /** @type {Map<string, Set<string>>} */
  const harnessesByFile = new Map();
  const state = { totalImportVisits: 0, totalRetainedTextBytes: 0, traversalCapped: false };

  const buildHarnessChain = createChainBuilder({
    baseScopeRoots,
    cleanHome,
    effectiveIncludeGlobal,
    readCached,
    uniqueFilesMap,
    deprecatedRules,
    seenDeprecated,
    harnessesByFile,
    tokenWarnThreshold,
    tokenErrorThreshold,
    state,
  });

  const ctx = {
    homeDir,
    cleanHome,
    cleanCwd,
    cwdIsHome,
    ancestors,
    ancestorRootsByDir,
    baseScopeRoots,
    effectiveIncludeGlobal,
    projectOnlyRoots,
    allowedRoots,
    readCached,
  };

  /** @type {Array<any>} */
  const harnessReports = [];
  const claudeRep = collectClaudeBudgetChain(buildHarnessChain, ctx);
  if (claudeRep) harnessReports.push(claudeRep);
  const codexRep = collectCodexBudgetChain(buildHarnessChain, ctx);
  if (codexRep) harnessReports.push(codexRep);
  collectOtherHarnessBudgetChains(harnessReports, buildHarnessChain, ctx);

  const duplicateParagraphs = collectDuplicateParagraphs(uniqueFilesMap, harnessesByFile, extractSignificantParagraphs);

  let totalLines = 0;
  let totalBytes = 0;
  let totalTokens = 0;
  for (const [, f] of uniqueFilesMap) {
    totalLines += f.lines;
    totalBytes += f.bytes;
    totalTokens += f.estimatedTokens;
  }

  let maxHarnessTokens = 0;
  /** @type {string | null} */
  let maxHarnessId = null;
  for (const h of harnessReports) {
    if (h.estimatedTokens > maxHarnessTokens) {
      maxHarnessTokens = h.estimatedTokens;
      maxHarnessId = h.harnessId;
    }
  }

  return {
    cwd: cleanCwd,
    includeGlobal: effectiveIncludeGlobal,
    truncated: state.traversalCapped,
    thresholds: { warnTokens: tokenWarnThreshold, errorTokens: tokenErrorThreshold },
    harnesses: harnessReports,
    duplicateParagraphs,
    deprecatedRules,
    totals: {
      uniqueFiles: uniqueFilesMap.size,
      totalLines,
      totalBytes,
      estimatedTokens: totalTokens,
      maxHarnessTokens,
      maxHarnessId,
      duplicateParagraphCount: duplicateParagraphs.length,
      deprecatedCount: deprecatedRules.length,
    },
  };
}
