// Project Doctor audit orchestrator (strictly repo-only by default; zero HOME reads, zero network).

import path from 'node:path';
import { redactSecretsText } from '../redaction.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { resolveEffectiveRules } from '../rules-effective.js';
import { attachDoctorGuidance } from '../doctor-guidance.js';
import {
  PROJECT_KIND_RANK,
  SEVERITY_RANK,
  findGitRepoRoot,
  projectAuditRoots,
  toPosixRelPath,
} from './shared.js';
import { auditProjectInstructions } from './instructions.js';
import { auditRepoConfigs } from './mcp.js';
import { checkGitignoreLeaksAsync } from './gitignore.js';
import { auditProjectManifest } from './manifest.js';

/**
 * Create a cancellation guard so an aborted audit never returns a partial or clean result.
 *
 * @param {AbortSignal | null} signal
 * @returns {() => void}
 */
function createAbortGuard(signal) {
  return () => {
    if (!signal?.aborted) return;
    if (signal.reason instanceof Error) throw signal.reason;
    const abortErr = new Error('Project audit aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  };
}

/**
 * Create a deduplicating, secret-redacting finding collector preserving hidden `annotationPath`.
 *
 * @param {string} absCwd
 * @returns {{ items: Array<any>, pushItem: (item: any) => void }}
 */
function createFindingCollector(absCwd) {
  /** @type {Array<any>} */
  const items = [];
  const seenKeys = new Set();

  /** @param {any} item */
  const pushItem = (item) => {
    if (!item?.key) return;
    const safeKey = String(item.key);
    if (seenKeys.has(safeKey)) return;
    seenKeys.add(safeKey);
    const rawRel = item.relPath || (item.path ? toPosixRelPath(item.path, absCwd) : null);
    const safeItem = {
      ...item,
      key: safeKey,
      title: redactSecretsText(String(item.title || '')),
      detail: redactSecretsText(String(item.detail || '')),
      subtitle: item.subtitle ? redactSecretsText(String(item.subtitle)) : null,
      relPath: rawRel ? redactSecretsText(String(rawRel)) : null,
      line: Number.isInteger(item.line) && item.line > 0 ? item.line : null,
    };
    // Keep the hidden annotation path (see `redactManifestItems`): the spread above drops non-enumerable fields.
    if (typeof item.annotationPath === 'string') {
      Object.defineProperty(safeItem, 'annotationPath', { value: item.annotationPath, enumerable: false });
    }
    items.push(safeItem);
  };

  return { items, pushItem };
}

/**
 * Sort project audit items deterministically and compute severity/kind summary counts.
 *
 * @param {Array<any>} items
 * @param {'error' | 'warn'} effectiveFailOn
 */
function sortAndSummarizeItems(items, effectiveFailOn) {
  // Deterministic sort: severity -> kind -> relPath -> line -> title
  items.sort((a, b) => {
    const sDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (sDiff !== 0) return sDiff;
    const kDiff = (PROJECT_KIND_RANK[a.kind] ?? 99) - (PROJECT_KIND_RANK[b.kind] ?? 99);
    if (kDiff !== 0) return kDiff;
    const pDiff = String(a.relPath || '').localeCompare(String(b.relPath || ''));
    if (pDiff !== 0) return pDiff;
    const lDiff = (a.line || 0) - (b.line || 0);
    if (lDiff !== 0) return lDiff;
    return String(a.title || '').localeCompare(String(b.title || ''));
  });

  let errors = 0;
  let warnings = 0;
  let info = 0;
  /** @type {Record<string, number>} */
  const byKind = {};
  for (const it of items) {
    attachDoctorGuidance(it);
    if (it.severity === 'error') errors++;
    else if (it.severity === 'warn') warnings++;
    else info++;
    byKind[it.kind] = (byKind[it.kind] || 0) + 1;
  }

  const failed = effectiveFailOn === 'warn' ? errors > 0 || warnings > 0 : errors > 0;
  return { errors, warnings, info, byKind, failed, exitCode: failed ? 1 : 0 };
}

/**
 * Run a fast, strictly repo-only project doctor audit with ZERO global home reads,
 * ZERO WSL probes, and ZERO network requests.
 *
 * @param {{
 *   cwd?: string,
 *   format?: 'text' | 'json' | 'github',
 *   ci?: boolean,
 *   failOn?: 'error' | 'warn',
 *   platform?: string,
 *   gitBin?: string,
 *   harnesses?: Array<any> | null,
 *   mcpServers?: Array<any> | null,
 *   homeDir?: string | null,
 *   includeHost?: boolean,
 *   includeGlobalEffective?: boolean,
 *   signal?: AbortSignal | null,
 * }} [opts]
 */
export async function runProjectDoctorAudit({
  cwd = process.cwd(),
  format = 'text',
  ci = false,
  failOn = 'error',
  platform = process.platform,
  gitBin,
  harnesses = null,
  mcpServers = null,
  homeDir = null,
  includeHost = false,
  includeGlobalEffective = false,
  signal = null,
} = {}) {
  const throwIfAborted = createAbortGuard(signal);
  throwIfAborted();
  if (typeof cwd !== 'string' || !cwd.trim() || isRemoteOrWslUncPath(cwd)) {
    throw new Error('Target project directory must be a local path (remote/UNC/WSL paths are disallowed).');
  }
  const cwdResolved = resolveLocalPathSafe(cwd, { rejectProtectedAuth: false });
  if (!cwdResolved.ok || !cwdResolved.path || !cwdResolved.isDirectory) {
    throw new Error(`Target project directory could not be resolved as a local directory (${cwdResolved.reason || 'invalid'}).`);
  }
  const absCwd = path.resolve(cwd);
  const realCwd = cwdResolved.path;
  const repoInfo = findGitRepoRoot(absCwd);
  const containmentRoots = projectAuditRoots(absCwd, repoInfo.gitRoot, realCwd);
  const [absContainmentRoot] = containmentRoots;
  const effectiveFailOn = failOn === 'warn' ? 'warn' : 'error';

  const { items, pushItem } = createFindingCollector(absCwd);

  // ── 1. Project Instruction Files (repo-only) ──────────────────────────────
  const instructionRes = auditProjectInstructions({ absCwd, absContainmentRoot, containmentRoots, pushItem });

  // ── 2. Repo MCP & Agent Configs ───────────────────────────────────────────
  const configRes = auditRepoConfigs({ absCwd, containmentRoots, platform, pushItem });

  // ── 3. Git .gitignore Hygiene ─────────────────────────────────────────────
  throwIfAborted();
  const gitignore = await checkGitignoreLeaksAsync(absCwd, { gitBin, ...(signal ? { signal } : {}) });
  // An aborted Git subprocess resolves instead of throwing: never report its partial result.
  throwIfAborted();
  for (const item of gitignore.items) {
    pushItem(item);
  }

  // ── 4. Optional Project Manifest (`hm.json`) Validation (#298) ────────────
  const manifestRes = await auditProjectManifest({
    absCwd,
    gitRoot: repoInfo.gitRoot,
    containmentRoots,
    platform,
    harnesses,
    mcpServers,
    homeDir,
    includeHost,
    signal,
    repoMcpServers: configRes.repoMcpServers,
    workspaceSkills: instructionRes.workspaceSkills,
    budget: instructionRes.budget,
    skillBudget: instructionRes.skillBudget,
    pushItem,
    throwIfAborted,
  });

  // ── 5. Effective Instruction Precedence Summary (#298) ────────────────────
  // Defaults to repo-only (`includeGlobal: false`) so `hm doctor --project` performs ZERO HOME reads.
  const effectiveRules = resolveEffectiveRules({
    cwd: absCwd,
    gitRoot: repoInfo.gitRoot,
    // No caller-supplied home: pass `undefined` so `resolveEffectiveRules` honors `CODEX_HOME` and `XDG_CONFIG_HOME`.
    homeDir: includeGlobalEffective ? (homeDir ?? undefined) : null,
    includeGlobal: Boolean(includeGlobalEffective),
  });

  const filesChecked = instructionRes.filesChecked + configRes.filesChecked + manifestRes.filesChecked;
  const { errors, warnings, info, byKind, failed, exitCode } = sortAndSummarizeItems(items, effectiveFailOn);

  throwIfAborted();
  return {
    mode: 'project',
    cwd: absCwd,
    gitRoot: repoInfo.gitRoot,
    format,
    ci: Boolean(ci),
    failOn: effectiveFailOn,
    ok: !failed,
    exitCode,
    summary: {
      total: items.length,
      errors,
      warnings,
      info,
      filesChecked,
      byKind,
    },
    items,
    budget: instructionRes.budget,
    skillBudget: instructionRes.skillBudget,
    skillLimits: manifestRes.skillLimits,
    gitignore,
    projectManifest: {
      found: manifestRes.projectManifestEval.found,
      valid: manifestRes.projectManifestEval.valid,
      status: manifestRes.projectManifestEval.status,
      path: manifestRes.projectManifestEval.path,
      relPath: manifestRes.projectManifestEval.relPath,
      hostChecksSkipped: Boolean(manifestRes.projectManifestEval.hostChecksSkipped),
      checks: manifestRes.projectManifestEval.checks,
      errors: manifestRes.manifestDiscovery.errors,
    },
    effectiveRules,
  };
}
