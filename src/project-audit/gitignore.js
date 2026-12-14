// Git `.gitignore` leak detection for personal/local agent files, auth files, and API-key `.env` files.

import fs from 'node:fs';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { isPathInsideDir, lstatSafe, realpathSafe } from '../fs-safe.js';
import { readFileBoundedSingleFd } from '../diff.js';
import { captureSubprocess, captureSubprocessSync } from '../subprocess.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { PLACEHOLDER_VALUE_RE, findGitRepoRoot, hashKeyToken, toPosixRelPath } from './shared.js';
import {
  GIT_MAX_STDOUT_BYTES,
  GIT_TIMEOUT_MS,
  buildGitCheckArgs,
  buildGitEnv,
  describeGitFallbackReason,
  parseGitLineOutput,
  parseGitNullOutput,
  resolveGitExecutableOutsideRepo,
} from './git.js';
import { createFallbackGitignoreRuleLoader, isIgnoredByGitignoreRules } from './gitignore-rules.js';

const MAX_ENV_INSPECT_BYTES = 64 * 1024;
const KNOWN_AUTH_BASENAMES = ['auth.json', 'oauth_creds.json', '.credentials.json', 'credentials.json'];
const AGENT_DOTDIRS = ['.claude', '.codex', '.gemini', '.cursor', '.opencode', '.hermes', '.agents'];
const ENV_AGENT_KEY_LINE_RE =
  /^[ \t]*(?:export[ \t]+)?(?:(?:ANTHROPIC|OPENAI|GEMINI|GOOGLE|OPENROUTER|XAI|DEEPSEEK|GROQ|MISTRAL|COHERE|PERPLEXITY|CURSOR|TOGETHER|HF|HUGGINGFACE|GH|GITHUB)_[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET)|[A-Za-z0-9_]*(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|PRIVATE_KEY|CLIENT_SECRET))[ \t]*=[ \t]*(.+)$/;

/**
 * Read a `.env` file via single-FD bounded I/O solely to check whether it contains non-placeholder
 * agent/LLM API key names. NEVER returns or logs any file contents or values.
 *
 * @param {string} absPath
 * @param {string[]} repoRoots
 * @returns {boolean}
 */
function envFileContainsAgentKeys(absPath, repoRoots) {
  if (isRemoteOrWslUncPath(absPath)) return false;
  const resolved = resolveLocalPathSafe(absPath, { rejectProtectedAuth: false });
  if (!resolved.ok || !resolved.path || !resolved.isFile) return false;
  if (!repoRoots.some((r) => isPathInsideDir(resolved.path, r))) return false;
  const fdRead = readFileBoundedSingleFd(
    resolved.path,
    MAX_ENV_INSPECT_BYTES,
    resolved.identity ? { expectedIdentity: resolved.identity } : null
  );
  if (!fdRead.ok) return false;
  // Fail closed when `.env` exceeds the bounded inspection cap so tracking/ignore status is still checked
  if (fdRead.truncated) return true;
  if (!fdRead.text) return false;
  for (const line of fdRead.text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = ENV_AGENT_KEY_LINE_RE.exec(trimmed);
    if (!m) continue;
    const val = m[1].trim().replace(/^["']|["']$/g, '').trim();
    if (!val || PLACEHOLDER_VALUE_RE.test(val)) continue;
    return true;
  }
  return false;
}

/**
 * Collect candidate personal/local agent files and plaintext auth files inside `targetDir`.
 *
 * @param {string} targetDir
 * @param {string} gitRoot
 * @returns {Array<{
 *   absPath: string,
 *   relToGit: string,
 *   relToCwd: string,
 *   isDir: boolean,
 *   category: 'local-rule' | 'local-settings' | 'private-dir' | 'plaintext-auth' | 'env-keys',
 *   suggestedPattern: string,
 *   label: string,
 * }>}
 */
function collectGitignoreLeakCandidates(targetDir, gitRoot) {
  const absCwd = path.resolve(targetDir);
  const absGit = path.resolve(gitRoot);
  const realGit = realpathSafe(absGit) || absGit;
  const repoRoots = [absGit, ...(normalizeFsPath(realGit) !== normalizeFsPath(absGit) ? [realGit] : [])];
  /** @type {Array<any>} */
  const candidates = [];
  const seen = new Set();

  /**
   * @param {string} absPath
   * @param {boolean} isDir
   * @param {'local-rule' | 'local-settings' | 'private-dir' | 'plaintext-auth' | 'env-keys'} category
   * @param {string} label
   * @param {string} [pattern] A wildcard for a family of local rule files.
   */
  const pushCand = (absPath, isDir, category, label, pattern = null) => {
    const norm = normalizeFsPath(absPath);
    if (!norm || seen.has(norm)) return;
    if (!repoRoots.some((r) => isPathInsideDir(absPath, r))) return;
    seen.add(norm);
    const relToGit = toPosixRelPath(absPath, absGit);
    const relToCwd = toPosixRelPath(absPath, absCwd);
    candidates.push({
      absPath,
      relToGit,
      relToCwd,
      isDir,
      category,
      suggestedPattern: pattern ?? (relToCwd + (isDir ? '/' : '')),
      label,
    });
  };

  // A case-insensitive filesystem can resolve the harness's lowercase spelling
  // while Git matches only the on-disk spelling (core.ignoreCase=false).
  const namesByDir = new Map();
  const actualChild = (parent, requested) => {
    if (!namesByDir.has(parent)) {
      try {
        namesByDir.set(parent, fs.readdirSync(parent));
      } catch {
        namesByDir.set(parent, []);
      }
    }
    const names = namesByDir.get(parent);
    return names.includes(requested) ? requested : names.find((n) => n.toLowerCase() === requested.toLowerCase()) ?? requested;
  };

  /**
   * Resolve a candidate parent directory component-by-component and verify canonical repo containment
   * BEFORE calling `lstatSafe` on any leaf inside it (prevents symlink/junction traversal to external/UNC shares).
   *
   * @param {string} parentDir
   * @param {string} leafName
   * @returns {{ absPath: string, st: ReturnType<typeof lstatSafe> } | null}
   */
  const probeContainedLeaf = (parentDir, leafName) => {
    const parentRes = resolveLocalPathSafe(parentDir, { rejectProtectedAuth: false });
    if (!parentRes.ok || !parentRes.path || !parentRes.isDirectory) return null;
    if (!repoRoots.some((r) => isPathInsideDir(parentRes.path, r))) return null;
    const leafPath = path.join(parentRes.path, leafName);
    const st = lstatSafe(leafPath);
    if (!st) return null;
    // The parent and leaf already passed existence and containment checks.
    // Keep the lexical name of a symlink, since Git tracks that name.
    let actual = absCwd;
    for (const part of path.relative(absCwd, path.join(parentDir, leafName)).split(path.sep)) {
      actual = path.join(actual, actualChild(actual, part));
    }
    return { absPath: actual, st };
  };

  // 1. *.local.md in targetDir root
  const cwdLst = lstatSafe(absCwd);
  if (cwdLst && !cwdLst.isSymbolicLink() && cwdLst.isDirectory()) {
    try {
      const entries = fs.readdirSync(absCwd, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const suffix = entry.name.match(/\.local\.md$/i)?.[0];
        if (!suffix) continue;
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const full = path.join(absCwd, entry.name);
        pushCand(full, false, 'local-rule', `Local rule file (${entry.name})`, `*${suffix}`);
      }
    } catch {
      // ignore unreadable dir
    }
  }

  // 2. .claude/settings.local.json
  const claudeLocalHit = probeContainedLeaf(path.join(absCwd, '.claude'), 'settings.local.json');
  if (claudeLocalHit && (claudeLocalHit.st.isFile() || claudeLocalHit.st.isSymbolicLink())) {
    pushCand(
      claudeLocalHit.absPath,
      false,
      'local-settings',
      'Local Claude settings (.claude/settings.local.json)'
    );
  }

  // 3. Private agentic directories: memory-bank/, .superpowers/, docs/superpowers/
  for (const dirName of ['memory-bank', '.superpowers', 'docs/superpowers']) {
    const parts = dirName.split('/');
    const leafName = parts[parts.length - 1];
    const parentDir = parts.length > 1 ? path.join(absCwd, ...parts.slice(0, -1)) : absCwd;
    const hit = probeContainedLeaf(parentDir, leafName);
    if (hit && !hit.st.isSymbolicLink() && hit.st.isDirectory()) {
      pushCand(hit.absPath, true, 'private-dir', `Private agent directory (${dirName}/)`);
    }
  }

  // 4. Plaintext harness auth files at root or inside agent dotdirs
  for (const authFile of KNOWN_AUTH_BASENAMES) {
    const hit = probeContainedLeaf(absCwd, authFile);
    if (hit && (hit.st.isFile() || hit.st.isSymbolicLink())) {
      pushCand(hit.absPath, false, 'plaintext-auth', `Plaintext auth file (${authFile})`);
    }
  }
  for (const dotDir of AGENT_DOTDIRS) {
    const dirAbs = path.join(absCwd, dotDir);
    const dirRes = resolveLocalPathSafe(dirAbs, { rejectProtectedAuth: false });
    if (!dirRes.ok || !dirRes.path || !dirRes.isDirectory) continue;
    if (!repoRoots.some((r) => isPathInsideDir(dirRes.path, r))) continue;
    for (const authFile of KNOWN_AUTH_BASENAMES) {
      const hit = probeContainedLeaf(dirAbs, authFile);
      if (hit && (hit.st.isFile() || hit.st.isSymbolicLink())) {
        const rel = `${dotDir}/${authFile}`;
        pushCand(hit.absPath, false, 'plaintext-auth', `Plaintext auth file (${rel})`);
      }
    }
  }

  // 5. .env / .env.local containing agent API key assignments (zero-leak key-name check only)
  for (const envName of ['.env', '.env.local']) {
    const hit = probeContainedLeaf(absCwd, envName);
    if (hit && hit.st.isFile() && envFileContainsAgentKeys(hit.absPath, repoRoots)) {
      pushCand(hit.absPath, false, 'env-keys', `Environment file with API keys (${envName})`);
    }
  }

  return candidates;
}

/**
 * Classify collected leak candidates into structured findings and Doctor diagnostic items.
 * Preserves successful `ls-files` tracking status even if `check-ignore` fell back, surfaces
 * git fallback explicitly in `items`, and refuses to mark sensitive auth/env files clean when
 * Git index tracking status could not be verified.
 *
 * @param {ReturnType<typeof collectGitignoreLeakCandidates>} candidates
 * @param {string} gitRoot
 * @param {string} targetDir
 * @param {{
 *   trackedSet: Set<string>,
 *   ignoredSet: Set<string>,
 *   lsOk: boolean,
 *   ignoreOk: boolean,
 *   repoOnly?: boolean,
 *   fallbackReason?: string | null,
 * }} gitState
 */
function buildGitignoreLeakReport(
  candidates,
  gitRoot,
  targetDir,
  { trackedSet, ignoredSet, lsOk, ignoreOk, repoOnly = true, fallbackReason = null }
) {
  const usedFallback = !lsOk || !ignoreOk;
  const loadFallbackRulesForCandidate = !ignoreOk ? createFallbackGitignoreRuleLoader(gitRoot) : null;
  /** @type {Array<any>} */
  const findings = [];
  /** @type {Array<any>} */
  const items = [];
  const suggestedSet = new Set();

  for (const cand of candidates) {
    const relNoTrail = cand.relToGit.replace(/\/+$/, '');
    const isTracked =
      lsOk &&
      (trackedSet.has(relNoTrail) ||
        (cand.isDir && [...trackedSet].some((t) => t === relNoTrail || t.startsWith(`${relNoTrail}/`))));

    let isIgnored = false;
    if (!isTracked) {
      if (ignoreOk) {
        isIgnored = ignoredSet.has(relNoTrail) || ignoredSet.has(`${relNoTrail}/`);
      } else if (loadFallbackRulesForCandidate) {
        const candRules = loadFallbackRulesForCandidate(relNoTrail);
        isIgnored = isIgnoredByGitignoreRules(relNoTrail, cand.isDir, candRules);
      }
    }

    const isSecretClass = cand.category === 'plaintext-auth' || cand.category === 'env-keys';

    if (!isTracked && isIgnored) {
      // Never silently declare sensitive auth/env files clean when Git index tracking could not be verified
      if (!lsOk && isSecretClass) {
        findings.push({
          path: cand.absPath,
          relPath: cand.relToCwd,
          gitRelPath: cand.relToGit,
          isDir: cand.isDir,
          category: cand.category,
          tracked: false,
          ignored: true,
          trackingUnverified: true,
          severity: 'warn',
          suggestedPattern: cand.suggestedPattern,
          remediation: 'Verify with `git ls-files` that this sensitive file is not tracked in the Git index.',
        });
        items.push({
          key: `gitignore-leak:unverified:${hashKeyToken(normalizeFsPath(cand.absPath))}`,
          kind: 'gitignore-leak',
          severity: 'warn',
          title: `${cand.label} tracking status could not be verified`,
          subtitle: 'git unavailable',
          detail: `${cand.relToCwd} matches .gitignore, but Git index tracking could not be checked because git was unavailable. Confirm this file is untracked.`,
          harness: null,
          path: cand.absPath,
          relPath: cand.relToCwd,
          line: null,
          sizeBytes: 0,
          suggestedPattern: cand.suggestedPattern,
          tracked: false,
          actions: [],
        });
      }
      continue;
    }

    suggestedSet.add(cand.suggestedPattern);
    /** @type {'error' | 'warn'} */
    const severity = isTracked || isSecretClass ? 'error' : 'warn';
    const stateLabel = isTracked
      ? 'tracked in Git'
      : repoOnly
        ? 'not ignored by the repository .gitignore'
        : 'not ignored by .gitignore';
    const fixHint = isTracked
      ? `Untrack it from the Git index (using \`git rm --cached\` with \`--\`) and add \`${cand.suggestedPattern}\` to .gitignore.`
      : `Add \`${cand.suggestedPattern}\` to .gitignore.`;

    findings.push({
      path: cand.absPath,
      relPath: cand.relToCwd,
      gitRelPath: cand.relToGit,
      isDir: cand.isDir,
      category: cand.category,
      tracked: isTracked,
      ignored: false,
      severity,
      suggestedPattern: cand.suggestedPattern,
      remediation: fixHint,
    });

    items.push({
      key: `gitignore-leak:${isTracked ? 'tracked' : 'unignored'}:${hashKeyToken(normalizeFsPath(cand.absPath))}`,
      kind: 'gitignore-leak',
      severity,
      title: `${cand.label} is ${stateLabel}`,
      subtitle: isTracked ? 'tracked' : 'unignored',
      ...(!isTracked && lsOk && ignoreOk ? { canAppendIgnore: true, gitRoot, repoOnly } : {}),
      detail: `${cand.relToCwd} is ${stateLabel} and could expose local/sensitive agent data. ${fixHint}`,
      harness: null,
      path: cand.absPath,
      relPath: cand.relToCwd,
      line: null,
      sizeBytes: 0,
      suggestedPattern: cand.suggestedPattern,
      tracked: isTracked,
      actions: [],
    });
  }

  if (usedFallback) {
    const failedChecks = [];
    if (!lsOk) failedChecks.push('tracked-file index check (`git ls-files`)');
    if (!ignoreOk) failedChecks.push('ignore evaluation (`git check-ignore`)');
    const reasonText = fallbackReason ? ` (${fallbackReason})` : '';
    items.push({
      key: `gitignore-leak:fallback:${hashKeyToken(normalizeFsPath(gitRoot))}`,
      kind: 'gitignore-leak',
      severity: 'warn',
      title: 'Git check unavailable; fell back to JS .gitignore matcher',
      subtitle: 'git fallback',
      detail: `Git ${failedChecks.join(' and ')} did not succeed${reasonText}; fell back to the pure-JS .gitignore matcher. Tracked-file detection may be incomplete.`,
      harness: null,
      path: null,
      relPath: null,
      line: null,
      sizeBytes: 0,
      actions: [],
    });
  }

  return {
    isGitRepo: true,
    gitRoot,
    usedFallback,
    fallbackReason: usedFallback ? fallbackReason : null,
    findings,
    items,
    suggestedPatterns: [...suggestedSet],
  };
}

/**
 * Build pathspec arguments for `git ls-files` and `git check-ignore`.
 *
 * @param {ReturnType<typeof collectGitignoreLeakCandidates>} candidates
 */
function buildGitPathspecs(candidates) {
  const lsSpecs = candidates.map((c) => c.relToGit.replace(/\/+$/, ''));
  const ignoreSpecs = candidates.map((c) => (c.isDir ? `${c.relToGit.replace(/\/+$/, '')}/` : c.relToGit));
  return { lsSpecs, ignoreSpecs };
}

/**
 * Check for tracked or unignored personal/local agent files in a Git repository (async via `captureSubprocess`).
 * Resolves `git` strictly outside the audited repository, never mutates `.gitignore`, and falls back gracefully if `git` is unavailable.
 * Defaults to `repoOnly: true` for deterministic `--project`/CI audits.
 *
 * @param {string} cwd
 * @param {{ gitBin?: string, timeoutMs?: number, repoOnly?: boolean, env?: Record<string, string | undefined>, signal?: AbortSignal | null }} [opts]
 * @feature subprocess
 * @boundary Runs git, resolved outside the audited repository, with shell: false to list tracked and ignored local agent files.
 */
export async function checkGitignoreLeaksAsync(cwd, opts = {}) {
  const repoOnly = opts.repoOnly !== false;
  const repo = findGitRepoRoot(cwd);
  if (!repo.isGitRepo || !repo.gitRoot) {
    return { isGitRepo: false, gitRoot: null, usedFallback: false, fallbackReason: null, findings: [], items: [], suggestedPatterns: [] };
  }
  const candidates = collectGitignoreLeakCandidates(cwd, repo.gitRoot);
  if (candidates.length === 0) {
    return { isGitRepo: true, gitRoot: repo.gitRoot, usedFallback: false, fallbackReason: null, findings: [], items: [], suggestedPatterns: [] };
  }

  const resolvedGit = resolveGitExecutableOutsideRepo(repo.gitRoot, cwd, opts.gitBin || 'git');
  if (!resolvedGit) {
    return buildGitignoreLeakReport(candidates, repo.gitRoot, cwd, {
      trackedSet: new Set(),
      ignoredSet: new Set(),
      lsOk: false,
      ignoreOk: false,
      repoOnly,
      fallbackReason: 'git binary unavailable',
    });
  }

  const timeoutMs = opts.timeoutMs || GIT_TIMEOUT_MS;
  const gitEnv = buildGitEnv({ repoOnly, baseEnv: opts.env });
  const { lsSpecs, ignoreSpecs } = buildGitPathspecs(candidates);
  const { lsArgs, ignoreArgs } = buildGitCheckArgs(repo.gitRoot, { repoOnly, lsSpecs, ignoreSpecs });

  const [lsRes, ignoreRes] = await Promise.all([
    captureSubprocess(resolvedGit, lsArgs, {
      cwd: repo.gitRoot,
      env: gitEnv,
      timeoutMs,
      maxStdoutBytes: GIT_MAX_STDOUT_BYTES,
      ...(opts.signal ? { signal: opts.signal } : {}),
    }),
    captureSubprocess(resolvedGit, ignoreArgs, {
      cwd: repo.gitRoot,
      env: gitEnv,
      timeoutMs,
      maxStdoutBytes: GIT_MAX_STDOUT_BYTES,
      ...(opts.signal ? { signal: opts.signal } : {}),
    }),
  ]);

  const lsTruncated = Buffer.byteLength(lsRes.stdout || '', 'utf8') >= GIT_MAX_STDOUT_BYTES;
  const ignoreTruncated = Buffer.byteLength(ignoreRes.stdout || '', 'utf8') >= GIT_MAX_STDOUT_BYTES;
  const lsOk = !lsRes.error && !lsRes.timedOut && lsRes.code === 0 && !lsTruncated;
  const ignoreOk = !ignoreRes.error && !ignoreRes.timedOut && (ignoreRes.code === 0 || ignoreRes.code === 1) && !ignoreTruncated;
  const fallbackReason =
    !lsOk || !ignoreOk
      ? describeGitFallbackReason({ ok: lsOk, res: lsRes, truncated: lsTruncated }, { ok: ignoreOk, res: ignoreRes, truncated: ignoreTruncated })
      : null;

  return buildGitignoreLeakReport(candidates, repo.gitRoot, cwd, {
    trackedSet: lsOk ? parseGitNullOutput(lsRes.stdout) : new Set(),
    ignoredSet: ignoreOk && ignoreRes.code === 0 ? parseGitLineOutput(ignoreRes.stdout) : new Set(),
    lsOk,
    ignoreOk,
    repoOnly,
    fallbackReason,
  });
}

/**
 * Synchronous Git `.gitignore` leak check (used by synchronous `runDoctorDiagnostics` in `src/doctor.js`).
 * Resolves `git` strictly outside the audited repository and uses `captureSubprocessSync` (`shell: false`).
 * Defaults to `repoOnly: false` so local `hm doctor` / TUI Doctor honours the user's global Git excludes.
 *
 * @param {string} cwd
 * @param {{ gitBin?: string, timeoutMs?: number, repoOnly?: boolean, env?: Record<string, string | undefined> }} [opts]
 * @feature subprocess
 * @boundary Runs git, resolved outside the audited repository, with shell: false to list tracked and ignored local agent files.
 */
export function checkGitignoreLeaksSync(cwd, opts = {}) {
  const repoOnly = opts.repoOnly === true;
  const repo = findGitRepoRoot(cwd);
  if (!repo.isGitRepo || !repo.gitRoot) {
    return { isGitRepo: false, gitRoot: null, usedFallback: false, fallbackReason: null, findings: [], items: [], suggestedPatterns: [] };
  }
  const candidates = collectGitignoreLeakCandidates(cwd, repo.gitRoot);
  if (candidates.length === 0) {
    return { isGitRepo: true, gitRoot: repo.gitRoot, usedFallback: false, fallbackReason: null, findings: [], items: [], suggestedPatterns: [] };
  }

  const resolvedGit = resolveGitExecutableOutsideRepo(repo.gitRoot, cwd, opts.gitBin || 'git');
  if (!resolvedGit) {
    return buildGitignoreLeakReport(candidates, repo.gitRoot, cwd, {
      trackedSet: new Set(),
      ignoredSet: new Set(),
      lsOk: false,
      ignoreOk: false,
      repoOnly,
      fallbackReason: 'git binary unavailable',
    });
  }

  const timeoutMs = opts.timeoutMs || GIT_TIMEOUT_MS;
  const gitEnv = buildGitEnv({ repoOnly, baseEnv: opts.env });
  const { lsSpecs, ignoreSpecs } = buildGitPathspecs(candidates);
  const { lsArgs, ignoreArgs } = buildGitCheckArgs(repo.gitRoot, { repoOnly, lsSpecs, ignoreSpecs });

  const lsRes = captureSubprocessSync(resolvedGit, lsArgs, {
    cwd: repo.gitRoot,
    env: gitEnv,
    timeoutMs,
    maxBuffer: GIT_MAX_STDOUT_BYTES,
  });
  const ignoreRes = captureSubprocessSync(resolvedGit, ignoreArgs, {
    cwd: repo.gitRoot,
    env: gitEnv,
    timeoutMs,
    maxBuffer: GIT_MAX_STDOUT_BYTES,
  });

  const lsTruncated = Buffer.byteLength(lsRes.stdout || '', 'utf8') >= GIT_MAX_STDOUT_BYTES;
  const ignoreTruncated = Buffer.byteLength(ignoreRes.stdout || '', 'utf8') >= GIT_MAX_STDOUT_BYTES;
  const lsOk = !lsRes.error && !lsRes.timedOut && lsRes.code === 0 && !lsTruncated;
  const ignoreOk = !ignoreRes.error && !ignoreRes.timedOut && (ignoreRes.code === 0 || ignoreRes.code === 1) && !ignoreTruncated;
  const fallbackReason =
    !lsOk || !ignoreOk
      ? describeGitFallbackReason({ ok: lsOk, res: lsRes, truncated: lsTruncated }, { ok: ignoreOk, res: ignoreRes, truncated: ignoreTruncated })
      : null;

  return buildGitignoreLeakReport(candidates, repo.gitRoot, cwd, {
    trackedSet: lsOk ? parseGitNullOutput(lsRes.stdout) : new Set(),
    ignoredSet: ignoreOk && ignoreRes.code === 0 ? parseGitLineOutput(ignoreRes.stdout) : new Set(),
    lsOk,
    ignoreOk,
    repoOnly,
    fallbackReason,
  });
}
