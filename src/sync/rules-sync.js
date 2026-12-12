// Canonical AGENTS.md rules sync engine with heterogeneous harness formats,
// legacy .cursorrules migration detection, and bidirectional drift resolution (Issue #289).

import path from 'node:path';
import {
  assertSafeProjectPath,
  buildSyncDiffPreview,
  summarizeSyncDiff,
  withSyncCommitLock,
  classifyTargetDrift,
  createSyncPreMutationBackup,
  getBaselineEntry,
  loadSyncBaselines,
  isSameFilePath,
  checkSyncOutputSize,
  normalizeDriftPolicy,
  readFileUtf8Safe,
  sha256Hex,
  updateSyncBaselines,
  verifyExpectedFileState,
  writeManagedFileAtomic,
} from './drift-store.js';
import { parseMdcFrontmatter } from '../ecosystem/rules.js';
import { lstatSafe } from '../fs-safe.js';
import { deleteOrphanedRulesTarget, findOrphanedRulesTargets, hasLocalParentDir, summarizeOrphans } from './rules-managed.js';

export const DEFAULT_RULES_SOURCE = 'AGENTS.md';

/**
 * Supported heterogeneous workspace rules sync targets relative to project root.
 * Note: Codex CLI and OpenCode both load workspace root `AGENTS.md` (deduplicated when both are selected
 * and skipped cleanly when `AGENTS.md` is already the canonical source).
 */
export const RULES_SYNC_TARGETS = Object.freeze([
  Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    relPath: 'CLAUDE.md',
    format: 'claude-import',
    aliases: Object.freeze(['claude-code']),
  }),
  Object.freeze({
    id: 'gemini',
    label: 'Gemini CLI',
    relPath: 'GEMINI.md',
    format: 'managed-copy',
    aliases: Object.freeze(['gemini-cli']),
  }),
  Object.freeze({
    id: 'codex',
    label: 'Codex CLI',
    relPath: 'AGENTS.md',
    format: 'managed-copy',
    aliases: Object.freeze(['codex-cli']),
  }),
  Object.freeze({
    id: 'opencode',
    label: 'OpenCode',
    relPath: 'AGENTS.md',
    format: 'managed-copy',
    aliases: Object.freeze([]),
  }),
  Object.freeze({
    id: 'copilot',
    label: 'GitHub Copilot',
    relPath: '.github/copilot-instructions.md',
    format: 'managed-copy',
    aliases: Object.freeze(['github', 'github-copilot']),
  }),
  Object.freeze({
    id: 'cursor',
    label: 'Cursor Rules',
    relPath: '.cursor/rules/agents.mdc',
    format: 'cursor-mdc',
    aliases: Object.freeze(['cursor-mdc']),
  }),
]);

const TARGET_ALIAS_MAP = new Map();
for (const t of RULES_SYNC_TARGETS) {
  TARGET_ALIAS_MAP.set(t.id, t);
  for (const alias of t.aliases) {
    TARGET_ALIAS_MAP.set(alias, t);
  }
}

export const VALID_RULES_TARGET_IDS = Object.freeze(RULES_SYNC_TARGETS.map((t) => t.id));

const MANAGED_HEADER_LINE_RE = /^<!--\s*hm-managed:[^>]*-->[ \t]*$/i;

/**
 * Deduplicate targets sharing the exact same workspace destination file (e.g. Codex + OpenCode -> `AGENTS.md`).
 *
 * @param {Array<{ id: string, label: string, relPath: string, format: string, aliases?: readonly string[] }>} targets
 */
function deduplicateRulesTargetsByPath(targets) {
  /** @type {Array<{ id: string, label: string, relPath: string, format: string, targetIds: string[] }>} */
  const out = [];
  /** @type {Map<string, number>} */
  const byRel = new Map();
  for (const t of targets) {
    const key = t.relPath.toLowerCase();
    if (byRel.has(key)) {
      const existing = out[/** @type {number} */ (byRel.get(key))];
      if (!existing.targetIds.includes(t.id)) {
        existing.targetIds.push(t.id);
        existing.label = `${existing.label}, ${t.label}`;
      }
      continue;
    }
    byRel.set(key, out.length);
    out.push({
      id: t.id,
      label: t.label,
      relPath: t.relPath,
      format: t.format,
      targetIds: [t.id],
    });
  }
  return out;
}

/**
 * Parse and validate a `--targets` filter (string or array) into ordered deduplicated target definitions.
 * Explicit empty values (e.g. `--targets ,` or `--targets ""`) are rejected instead of expanding to all targets.
 *
 * Without an explicit filter, `opts.installedTargetIds` (when given) narrows the default to the targets
 * whose harness is installed (#634); the others are returned in `skipped`. `null` keeps every target.
 *
 * @param {string | string[] | null | undefined} rawTargets
 * @param {{ installedTargetIds?: Iterable<string> | null }} [opts]
 * @returns {{ ok: boolean, targets: Array<{ id: string, label: string, relPath: string, format: string, targetIds: string[] }>, invalid: string[], skipped: Array<{ targetId: string, label: string, relPath: string, reason: string }> }}
 */
export function resolveRulesSyncTargets(rawTargets, opts = {}) {
  if (rawTargets === null || rawTargets === undefined) {
    const installedRaw = opts?.installedTargetIds;
    if (installedRaw === null || installedRaw === undefined) {
      return { ok: true, targets: deduplicateRulesTargetsByPath([...RULES_SYNC_TARGETS]), invalid: [], skipped: [] };
    }
    const installed = new Set([...installedRaw].map((id) => String(id).toLowerCase()));
    const kept = RULES_SYNC_TARGETS.filter((t) => installed.has(t.id));
    const skipped = RULES_SYNC_TARGETS.filter((t) => !installed.has(t.id)).map((t) => ({
      targetId: t.id,
      label: t.label,
      relPath: t.relPath,
      reason: 'not-installed',
    }));
    return { ok: true, targets: deduplicateRulesTargetsByPath(kept), invalid: [], skipped };
  }
  const tokens = (Array.isArray(rawTargets) ? rawTargets : String(rawTargets).split(','))
    .map((s) => String(s ?? '').trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) {
    return { ok: false, targets: [], invalid: ['<empty>'], skipped: [] };
  }
  /** @type {Array<typeof RULES_SYNC_TARGETS[number]>} */
  const matched = [];
  const seen = new Set();
  const invalid = [];
  let wantsAll = false;
  for (const tok of tokens) {
    if (tok === 'all') {
      wantsAll = true;
      continue;
    }
    const found = TARGET_ALIAS_MAP.get(tok);
    if (!found) {
      invalid.push(tok);
      continue;
    }
    if (!seen.has(found.id)) {
      seen.add(found.id);
      matched.push(found);
    }
  }
  // Validate EVERY token before expanding `all` so `--targets typo,all` is still a usage error.
  if (invalid.length > 0) {
    return { ok: false, targets: [], invalid, skipped: [] };
  }
  if (wantsAll) {
    return { ok: true, targets: deduplicateRulesTargetsByPath([...RULES_SYNC_TARGETS]), invalid: [], skipped: [] };
  }
  if (matched.length === 0) {
    return { ok: false, targets: [], invalid: ['<empty>'], skipped: [] };
  }
  return { ok: true, targets: deduplicateRulesTargetsByPath(matched), invalid: [], skipped: [] };
}

/**
 * Normalize canonical Markdown text to deterministic LF line endings with a single trailing newline.
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeCanonicalRulesBody(text) {
  const lf = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const trimmedEnd = lf.replace(/\n+$/, '');
  return trimmedEnd ? `${trimmedEnd}\n` : '';
}

/**
 * Render the target file content for a given harness target from canonical source content.
 *
 * @param {{ format: string }} targetDef
 * @param {string} canonicalBody
 * @param {string} sourceRelPosix
 * @returns {string}
 */
export function renderRulesTargetContent(targetDef, canonicalBody, sourceRelPosix = DEFAULT_RULES_SOURCE) {
  const safeSource = String(sourceRelPosix || DEFAULT_RULES_SOURCE).replace(/[\r\n]/g, '').trim() || DEFAULT_RULES_SOURCE;
  const body = normalizeCanonicalRulesBody(canonicalBody);
  const managedComment = `<!-- hm-managed: source=${safeSource} -->`;

  if (targetDef.format === 'claude-import') {
    return `${managedComment}\n@${safeSource}\n`;
  }

  if (targetDef.format === 'cursor-mdc') {
    const frontmatter = [
      '---',
      `description: Project agent instructions synced from ${safeSource}`,
      'alwaysApply: true',
      '---',
      managedComment,
    ].join('\n');
    return body ? `${frontmatter}\n\n${body}` : `${frontmatter}\n`;
  }

  // managed-copy: GEMINI.md, workspace AGENTS.md (when --source != AGENTS.md), .github/copilot-instructions.md
  return body ? `${managedComment}\n\n${body}` : `${managedComment}\n`;
}

/**
 * Extract canonical instruction body from a locally edited target file during `--on-drift pull`.
 * For `claude-import` (`CLAUDE.md`), preserves existing canonical rules by merging additions when
 * `@<source>` is intact, and refuses blind replacement if the import directive was removed.
 *
 * @param {{ format: string, relPath: string }} targetDef
 * @param {string} localContent
 * @param {string} sourceRelPosix
 * @param {string} [existingCanonicalBody]
 * @returns {{ ok: boolean, body: string, reason: string | null }}
 */
export function extractCanonicalBodyFromTarget(
  targetDef,
  localContent,
  sourceRelPosix = DEFAULT_RULES_SOURCE,
  existingCanonicalBody = ''
) {
  let text = String(localContent ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

  if (targetDef.format === 'cursor-mdc') {
    const parsed = parseMdcFrontmatter(text);
    if (parsed.hasFrontmatter && !parsed.unclosed) {
      text = parsed.body;
    }
  }

  const lines = text.split('\n');
  let start = 0;
  while (start < lines.length) {
    const trimmed = lines[start].trim();
    if (!trimmed || MANAGED_HEADER_LINE_RE.test(trimmed)) {
      start++;
      continue;
    }
    break;
  }

  const bodyLines = lines.slice(start);
  if (targetDef.format === 'claude-import') {
    const importRef = `@${sourceRelPosix}`.toLowerCase();
    const hasImportDirective = bodyLines.some((line) => line.trim().toLowerCase() === importRef);
    if (!hasImportDirective) {
      return {
        ok: false,
        body: '',
        reason:
          `Refusing blind pull from import bridge "${targetDef.relPath}" because "@${sourceRelPosix}" was removed. ` +
          `Edit ${sourceRelPosix} directly or restore "@${sourceRelPosix}" to merge additions.`,
      };
    }
    const additionLines = bodyLines.filter((line) => line.trim().toLowerCase() !== importRef);
    while (additionLines.length > 0 && !additionLines[0].trim()) {
      additionLines.shift();
    }
    const additions = normalizeCanonicalRulesBody(additionLines.join('\n'));
    if (!additions.trim()) {
      return {
        ok: false,
        body: '',
        reason: `Target "${targetDef.relPath}" contains no additional instructions beyond "@${sourceRelPosix}" to pull.`,
      };
    }
    const base = normalizeCanonicalRulesBody(existingCanonicalBody);
    const merged = base ? `${base.replace(/\n+$/, '')}\n\n${additions}` : additions;
    return { ok: true, body: normalizeCanonicalRulesBody(merged), reason: null };
  }

  const normalized = normalizeCanonicalRulesBody(bodyLines.join('\n'));
  if (!normalized.trim()) {
    return {
      ok: false,
      body: '',
      reason: `Target "${targetDef.relPath}" contains no pullable body content (only managed header).`,
    };
  }
  return { ok: true, body: normalized, reason: null };
}

/**
 * Detect deprecated `.cursorrules` in the project root and return migration guidance.
 *
 * @param {string} projectRoot
 * @param {string} sourceRelPosix
 * @returns {Array<{ fileName: string, path: string, relPath: string, suggestedTarget: string, message: string }>}
 */
export function detectLegacyRulesFiles(projectRoot, sourceRelPosix = DEFAULT_RULES_SOURCE) {
  const legacy = [];
  const safe = assertSafeProjectPath(projectRoot, '.cursorrules', { allowLeafSymlinkInsideRoot: false });
  if (safe.ok && safe.absPath) {
    const lst = lstatSafe(safe.absPath);
    if (lst && !lst.isSymbolicLink() && lst.isFile()) {
      legacy.push({
        fileName: '.cursorrules',
        path: safe.absPath,
        relPath: '.cursorrules',
        suggestedTarget: '.cursor/rules/agents.mdc',
        message:
          `Legacy .cursorrules detected. Migrate its rules into canonical ${sourceRelPosix} and sync to .cursor/rules/agents.mdc, then remove .cursorrules.`,
      });
    }
  }
  return legacy;
}

/**
 * Synchronize canonical `AGENTS.md` to target harness instruction files with SHA-256 drift protection,
 * diff previews (including resolved `--on-drift` plans on dry-run), pre-write hash revalidation,
 * verified pre-mutation backups, AbortSignal cancellation, and bidirectional pull support.
 *
 * @param {{
 *   projectRoot?: string,
 *   sourcePath?: string | null,
 *   targets?: string | string[] | null,
 *   installedTargetIds?: Iterable<string> | null,
 *   installedScanFailed?: boolean,
 *   prune?: boolean,
 *   dryRun?: boolean,
 *   onDrift?: string | null,
 *   noInput?: boolean,
 *   configDir?: string,
 *   backupDir?: string,
 *   baselinesPath?: string,
 *   diffWidth?: number | null,
 *   sideBySide?: boolean,
 *   ascii?: boolean,
 *   signal?: AbortSignal | null,
 *   resolveDrift?: ((item: {
 *     targetId: string,
 *     label: string,
 *     relPath: string,
 *     absPath: string,
 *     reason: string,
 *     diff: ReturnType<typeof buildSyncDiffPreview>,
 *   }) => Promise<'keep-local' | 'pull' | 'overwrite' | null> | 'keep-local' | 'pull' | 'overwrite' | null) | null,
 * }} [opts]
 */
export async function syncRules(opts = {}) {
  /** @type {{ skippedTargets: any[], orphans: any[], warnings: string[] }} */
  const state = { skippedTargets: [], orphans: [], warnings: [] };
  /** @type {any} */
  const res = await syncRulesImpl(opts || {}, state);
  return {
    ...res,
    prune: Boolean(opts?.prune),
    skippedTargets: state.skippedTargets,
    orphans: summarizeOrphans(state.orphans),
    warnings: [...(Array.isArray(res.warnings) ? res.warnings : []), ...state.warnings],
  };
}

/**
 * @param {any[]} orphans
 * @param {boolean} [installedDefault] the run used the installed-harness default, which `--prune` refuses
 */
function orphanWarning(orphans, installedDefault = false) {
  const how = installedDefault
    ? 'Re-run with `--targets <list>` naming the harnesses to keep and `--prune --dry-run` to preview removing them'
    : 'Re-run this same command with `--prune --dry-run` added to preview removing them';
  return (
    `${orphans.length} previously synced target(s) are no longer selected: ${orphans.map((o) => o.relPath).join(', ')}. ` +
    `${how} (unmodified copies are backed up, then deleted), then with \`--prune\`.`
  );
}

/**
 * Read-only orphan report for a run that selects no target and does not prune (no harness
 * installed): the managed copies that remain are still listed, with the `--prune` hint.
 *
 * @param {any} opts
 * @param {string} projectRoot
 * @param {{ orphans: any[], warnings: string[] }} state
 */
function reportOrphansWithoutTargets(opts, projectRoot, state) {
  const store = loadSyncBaselines({ configDir: opts.configDir, baselinesPath: opts.baselinesPath });
  if (!store.ok) return;
  const requested = typeof opts.sourcePath === 'string' && opts.sourcePath.trim() ? opts.sourcePath.trim() : DEFAULT_RULES_SOURCE;
  const src = assertSafeProjectPath(projectRoot, requested, { allowLeafSymlinkInsideRoot: false });
  const orphans = findOrphanedRulesTargets({
    store,
    projectRoot,
    knownTargets: RULES_SYNC_TARGETS,
    activeAbsPaths: [],
    sourceAbsPath: src.ok && src.absPath ? src.absPath : '',
    policy: null,
  });
  state.orphans = orphans;
  if (orphans.length > 0) state.warnings.push(orphanWarning(orphans, true));
}

/**
 * @param {NonNullable<Parameters<typeof syncRules>[0]>} opts
 * @param {{ skippedTargets: any[], orphans: any[], warnings: string[] }} state
 */
async function syncRulesImpl(opts, state) {
  const projectRoot = path.resolve(opts.projectRoot || process.cwd());
  const dryRun = Boolean(opts.dryRun);
  const signal = opts.signal || null;
  const rawOnDrift = opts.onDrift ?? null;
  const explicitPolicy = rawOnDrift ? normalizeDriftPolicy(rawOnDrift) : null;

  const abortedResult = (extra = {}) => ({
    ok: false,
    exitCode: 130,
    code: 'ABORT_ERR',
    error: 'Rules sync cancelled.',
    projectRoot,
    sourcePath: null,
    dryRun,
    operations: [],
    conflicts: [],
    legacyFiles: [],
    backup: null,
    ...extra,
  });

  if (signal?.aborted) {
    return abortedResult();
  }

  if (rawOnDrift && !explicitPolicy) {
    return {
      ok: false,
      exitCode: 2,
      code: 'INVALID_OPTION',
      error: `Invalid \`--on-drift\` policy "${rawOnDrift}". Expected one of: keep-local, pull, overwrite.`,
      projectRoot,
      sourcePath: null,
      dryRun,
      operations: [],
      conflicts: [],
      legacyFiles: [],
      backup: null,
    };
  }

  const prune = Boolean(opts.prune);
  const targetSel = resolveRulesSyncTargets(opts.targets, { installedTargetIds: opts.installedTargetIds ?? null });
  state.skippedTargets = targetSel.skipped || [];
  // Harness discovery can miss an installed CLI (a failed scan, or an unreadable binary directory
  // that reads as "not installed"), so `--prune` never deletes on that guess: it needs `--targets`
  // or `--all`.
  const usesInstalledDefault = (opts.targets === null || opts.targets === undefined) && opts.installedTargetIds != null;
  if (prune && usesInstalledDefault) {
    return {
      ok: false,
      exitCode: 2,
      code: 'PRUNE_REFUSED',
      error:
        '`--prune` needs an explicit selection: harness discovery can miss an installed harness, so it cannot tell a dropped target from an installed one. ' +
        'Re-run with `--targets <list>` naming the harnesses to keep, or with `--all`.',
      projectRoot,
      sourcePath: null,
      dryRun,
      operations: [],
      conflicts: [],
      legacyFiles: [],
      backup: null,
    };
  }
  if (usesInstalledDefault && opts.installedScanFailed && state.skippedTargets.length > 0) {
    state.warnings.push(
      `Harness discovery was incomplete, so these targets may be installed after all: ${state.skippedTargets.map((s) => s.targetId).join(', ')}. ` +
        'Re-run later, or pass `--targets <list>` or `--all` to sync them.'
    );
  }
  // Nothing installed is "nothing to do" (exit 0) with a warning, not a failure.
  if (targetSel.ok && targetSel.targets.length === 0) {
    state.warnings.push(
      `No installed harness found for rules sync (checked: ${VALID_RULES_TARGET_IDS.join(', ')}); no target was written. ` +
        'Pass `--targets <list>` or `--all` to sync anyway.'
    );
  }
  if (targetSel.ok && targetSel.targets.length === 0) {
    reportOrphansWithoutTargets(opts, projectRoot, state);
    return {
      ok: true,
      exitCode: 0,
      code: null,
      error: null,
      projectRoot,
      sourcePath: null,
      dryRun,
      operations: [],
      conflicts: [],
      legacyFiles: [],
      backup: null,
    };
  }
  if (!targetSel.ok) {
    return {
      ok: false,
      exitCode: 2,
      code: 'INVALID_OPTION',
      error: `Unknown or empty rules sync target(s): ${targetSel.invalid.join(', ')}. Valid targets: ${VALID_RULES_TARGET_IDS.join(', ')}.`,
      projectRoot,
      sourcePath: null,
      dryRun,
      operations: [],
      conflicts: [],
      legacyFiles: [],
      backup: null,
    };
  }

  const requestedSource = typeof opts.sourcePath === 'string' && opts.sourcePath.trim()
    ? opts.sourcePath.trim()
    : DEFAULT_RULES_SOURCE;
  const safeSource = assertSafeProjectPath(projectRoot, requestedSource, { allowLeafSymlinkInsideRoot: false });
  if (!safeSource.ok || !safeSource.absPath || !safeSource.relPath) {
    return {
      ok: false,
      exitCode: 1,
      code: 'UNSAFE_PATH',
      error: safeSource.error || `Unsafe canonical source path: ${requestedSource}`,
      projectRoot,
      sourcePath: null,
      dryRun,
      operations: [],
      conflicts: [],
      legacyFiles: [],
      backup: null,
    };
  }

  const sourceRead = readFileUtf8Safe(safeSource.absPath, { allowSymlink: false });
  if (!sourceRead.ok) {
    return {
      ok: false,
      exitCode: 1,
      code: 'SOURCE_READ_ERROR',
      error: sourceRead.error || `Failed to read canonical source ${safeSource.relPath}.`,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      operations: [],
      conflicts: [],
      legacyFiles: [],
      backup: null,
    };
  }
  if (!sourceRead.exists || sourceRead.content === null) {
    const legacyFiles = detectLegacyRulesFiles(projectRoot, safeSource.relPath);
    return {
      ok: false,
      exitCode: 1,
      code: 'SOURCE_NOT_FOUND',
      error: `Canonical rules file not found: ${safeSource.relPath} (create ${DEFAULT_RULES_SOURCE} or pass --source <path>).`,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      operations: [],
      conflicts: [],
      legacyFiles,
      backup: null,
    };
  }

  const legacyFiles = detectLegacyRulesFiles(projectRoot, safeSource.relPath);
  const store = loadSyncBaselines({ configDir: opts.configDir, baselinesPath: opts.baselinesPath });
  if (!store.ok) {
    return {
      ok: false,
      exitCode: 1,
      code: store.code || 'BASELINE_READ_ERROR',
      error: store.error || 'Failed to read sync baseline store.',
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      operations: [],
      conflicts: [],
      legacyFiles,
      backup: null,
      baselinesPath: store.filePath,
    };
  }

  const initialSourceHash = sourceRead.sha256;
  const initialSourceContent = sourceRead.content;
  let canonicalBody = normalizeCanonicalRulesBody(sourceRead.content);

  const buildPlan = (bodyText) => {
    const items = [];
    for (const targetDef of targetSel.targets) {
      const safeTarget = assertSafeProjectPath(projectRoot, targetDef.relPath, { allowLeafSymlinkInsideRoot: false });
      if (!safeTarget.ok || !safeTarget.absPath || !safeTarget.relPath) {
        items.push({
          targetDef,
          targetId: targetDef.id,
          label: targetDef.label,
          relPath: targetDef.relPath,
          absPath: null,
          status: 'error',
          reason: safeTarget.reason || 'unsafe-path',
          hasDrift: false,
          desiredContent: null,
          currentContent: null,
          currentHash: null,
          expectedHash: null,
          desiredHash: null,
          baselineHash: null,
          diff: null,
          error: safeTarget.error || 'Unsafe target path',
          resolution: null,
          plannedAction: null,
          appliedAction: null,
        });
        continue;
      }

      if (isSameFilePath(safeTarget.absPath, safeSource.absPath)) {
        items.push({
          targetDef,
          targetId: targetDef.id,
          label: targetDef.label,
          relPath: safeTarget.relPath,
          absPath: safeTarget.absPath,
          status: 'source',
          reason: 'is-canonical-source',
          hasDrift: false,
          desiredContent: bodyText,
          currentContent: bodyText,
          currentHash: sha256Hex(bodyText),
          expectedHash: initialSourceHash,
          desiredHash: sha256Hex(bodyText),
          baselineHash: null,
          diff: null,
          error: null,
          resolution: null,
          plannedAction: 'skipped-source',
          appliedAction: 'skipped-source',
        });
        continue;
      }

      const desiredContent = renderRulesTargetContent(targetDef, bodyText, safeSource.relPath);
      const currentRead = readFileUtf8Safe(safeTarget.absPath, { allowSymlink: false });
      const baselineEntry = getBaselineEntry(store, safeTarget.absPath);
      const drift = classifyTargetDrift({ desiredContent, baselineEntry, currentRead });
      const diff =
        drift.status === 'create' || drift.status === 'update' || drift.status === 'conflict'
          ? buildSyncDiffPreview({
              targetLabel: safeTarget.relPath,
              currentContent: currentRead.exists ? currentRead.content : null,
              desiredContent,
              redact: true,
              width: opts.diffWidth ?? null,
              sideBySide: Boolean(opts.sideBySide),
              ascii: Boolean(opts.ascii),
            })
          : null;

      items.push({
        targetDef,
        targetId: targetDef.id,
        label: targetDef.label,
        relPath: safeTarget.relPath,
        absPath: safeTarget.absPath,
        status: drift.status,
        reason: drift.reason,
        hasDrift: drift.hasDrift,
        desiredContent,
        currentContent: currentRead.exists ? currentRead.content : null,
        currentHash: drift.currentHash,
        expectedHash: currentRead.exists ? drift.currentHash : null,
        desiredHash: drift.desiredHash,
        baselineHash: drift.baselineHash,
        diff,
        error: drift.error,
        resolution: null,
        plannedAction: null,
        appliedAction: null,
      });
    }
    return items;
  };

  const plan = buildPlan(canonicalBody);
  // Refuse oversized rendered output BEFORE any write or successful dry-run (the next run could not read it back).
  for (const item of plan) {
    if (item.status === 'error' || item.status === 'source') continue;
    const sizeError = checkSyncOutputSize(item.desiredContent, item.relPath);
    if (sizeError) {
      item.status = 'error';
      item.reason = 'output-too-large';
      item.error = sizeError;
      item.diff = null;
    }
  }
  const pathErrors = plan.filter((p) => p.status === 'error');
  if (pathErrors.length > 0) {
    return {
      ok: false,
      exitCode: 1,
      code: pathErrors.every((e) => e.reason === 'output-too-large') ? 'OUTPUT_TOO_LARGE' : 'UNSAFE_TARGET',
      error: pathErrors.map((e) => `${e.relPath}: ${e.error}`).join('; '),
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      operations: summarizeOperations(plan),
      conflicts: [],
      legacyFiles,
      backup: null,
      baselinesPath: store.filePath,
    };
  }

  // #634: previously managed targets this run no longer selects (dropped or uninstalled harnesses).
  const orphans = findOrphanedRulesTargets({
    store,
    projectRoot,
    knownTargets: RULES_SYNC_TARGETS,
    activeAbsPaths: plan.map((p) => p.absPath),
    sourceAbsPath: safeSource.absPath,
    policy: explicitPolicy,
  });
  state.orphans = orphans;
  const pruneQueue = prune ? orphans.filter((o) => o.pruneAction === 'delete' || o.pruneAction === 'drop-baseline') : [];
  if (!prune && orphans.length > 0) state.warnings.push(orphanWarning(orphans, usesInstalledDefault));
  const pruneConflicts = prune ? orphans.filter((o) => o.pruneAction === 'conflict') : [];
  if (dryRun) {
    // A conflict stops the real run before it deletes anything, so the preview must not promise deletes.
    for (const o of pruneQueue) {
      o.appliedAction = pruneConflicts.length > 0 ? 'blocked' : o.pruneAction === 'delete' ? 'would-delete' : 'would-drop-baseline';
    }
    if (pruneConflicts.length > 0) {
      state.warnings.push(
        `Without \`--dry-run\`, this run stops before pruning anything: ${pruneConflicts.map((o) => o.relPath).join(', ')} ${pruneConflicts.length === 1 ? 'was' : 'were'} edited after the last sync. ` +
          'Add `--on-drift keep-local` (keep the file, stop managing it) or `--on-drift overwrite` (back it up and delete it).'
      );
    }
  }
  if (pruneConflicts.length > 0 && !dryRun) {
    return {
      ok: false,
      exitCode: 1,
      code: 'DRIFT_CONFLICT',
      error:
        `Refusing to prune locally edited target(s): ${pruneConflicts.map((o) => o.relPath).join(', ')}. ` +
        'Re-run with `--on-drift keep-local` (keep the file, stop managing it) or `--on-drift overwrite` (back it up and delete it).',
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun: false,
      operations: summarizeOperations(plan),
      conflicts: [],
      legacyFiles,
      backup: null,
      baselinesPath: store.filePath,
    };
  }

  const conflicts = plan.filter((p) => p.status === 'conflict');

  // Dry-run WITHOUT explicit --on-drift: return raw plan + conflicts preview with zero writes.
  if (dryRun && conflicts.length > 0 && !explicitPolicy) {
    return {
      ok: true,
      exitCode: 0,
      code: null,
      error: null,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun: true,
      pulledFrom: null,
      canonicalUpdated: false,
      canonicalDiff: null,
      operations: summarizeOperations(plan),
      conflicts: summarizeOperations(conflicts),
      legacyFiles,
      backup: null,
      baselinesPath: store.filePath,
    };
  }

  // Resolve any drift conflicts (also runs on dry-run when explicit --on-drift is provided so dry-run previews the exact resolved write plan!).
  /** @type {Array<{ item: any, policy: 'keep-local' | 'pull' | 'overwrite' }>} */
  const resolvedConflicts = [];
  if (conflicts.length > 0) {
    if (explicitPolicy) {
      for (const item of conflicts) {
        item.resolution = explicitPolicy;
        resolvedConflicts.push({ item, policy: explicitPolicy });
      }
    } else if (typeof opts.resolveDrift === 'function' && !opts.noInput) {
      for (const item of conflicts) {
        if (signal?.aborted) {
          return abortedResult({
            sourcePath: safeSource.absPath,
            sourceRelPath: safeSource.relPath,
            operations: summarizeOperations(plan),
            conflicts: summarizeOperations(conflicts),
            legacyFiles,
            baselinesPath: store.filePath,
          });
        }
        const choice = await opts.resolveDrift({
          targetId: item.targetId,
          label: item.label,
          relPath: item.relPath,
          absPath: item.absPath,
          reason: item.reason,
          diff: item.diff,
        });
        if (signal?.aborted) {
          return abortedResult({
            sourcePath: safeSource.absPath,
            sourceRelPath: safeSource.relPath,
            operations: summarizeOperations(plan),
            conflicts: summarizeOperations(conflicts),
            legacyFiles,
            baselinesPath: store.filePath,
          });
        }
        const normChoice = normalizeDriftPolicy(choice);
        if (!normChoice) {
          return {
            ok: false,
            exitCode: 1,
            code: 'DRIFT_CONFLICT',
            error: `Sync aborted: unresolved drift conflict in ${item.relPath}.`,
            projectRoot,
            sourcePath: safeSource.absPath,
            sourceRelPath: safeSource.relPath,
            dryRun: false,
            operations: summarizeOperations(plan),
            conflicts: summarizeOperations(conflicts),
            legacyFiles,
            backup: null,
            baselinesPath: store.filePath,
          };
        }
        item.resolution = normChoice;
        resolvedConflicts.push({ item, policy: normChoice });
      }
    } else {
      const conflictList = conflicts.map((c) => c.relPath).join(', ');
      return {
        ok: false,
        exitCode: 1,
        code: 'DRIFT_CONFLICT',
        error: `Drift conflict detected in ${conflicts.length} target(s): ${conflictList}. Refusing to overwrite local edits without --on-drift <keep-local|pull|overwrite>.`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun: false,
        operations: summarizeOperations(plan),
        conflicts: summarizeOperations(conflicts),
        legacyFiles,
        backup: null,
        baselinesPath: store.filePath,
      };
    }
  }

  // Validate pull selections before mutating any files.
  const pullItems = resolvedConflicts.filter((rc) => rc.policy === 'pull').map((rc) => rc.item);
  /** @type {string | null} */
  let pulledBody = null;
  /** @type {string | null} */
  let pulledFrom = null;
  if (pullItems.length > 0) {
    const extracted = [];
    for (const item of pullItems) {
      const ext = extractCanonicalBodyFromTarget(
        item.targetDef,
        item.currentContent || '',
        safeSource.relPath,
        canonicalBody
      );
      if (!ext.ok) {
        return {
          ok: false,
          exitCode: 1,
          code: 'PULL_FAILED',
          error: ext.reason || `Cannot pull canonical body from ${item.relPath}.`,
          projectRoot,
          sourcePath: safeSource.absPath,
          sourceRelPath: safeSource.relPath,
          dryRun,
          operations: summarizeOperations(plan),
          conflicts: summarizeOperations(conflicts),
          legacyFiles,
          backup: null,
          baselinesPath: store.filePath,
        };
      }
      extracted.push({ item, body: ext.body });
    }
    const distinctBodies = new Set(extracted.map((e) => e.body));
    if (distinctBodies.size > 1) {
      const names = extracted.map((e) => e.item.relPath).join(', ');
      return {
        ok: false,
        exitCode: 1,
        code: 'AMBIGUOUS_PULL',
        error: `Multiple targets have divergent local edits (${names}). Re-run with \`--targets <id> --on-drift pull\` to choose which target to pull into ${safeSource.relPath}.`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun,
        operations: summarizeOperations(plan),
        conflicts: summarizeOperations(conflicts),
        legacyFiles,
        backup: null,
        baselinesPath: store.filePath,
      };
    }
    pulledBody = extracted[0].body;
    pulledFrom = extracted[0].item.relPath;
  }

  const keepLocalIds = new Set(
    resolvedConflicts.filter((rc) => rc.policy === 'keep-local').map((rc) => rc.item.targetId)
  );
  const overwriteIds = new Set(
    resolvedConflicts.filter((rc) => rc.policy === 'overwrite').map((rc) => rc.item.targetId)
  );
  const pullIds = new Set(pullItems.map((p) => p.targetId));

  const canonicalWillChange = pulledBody !== null && pulledBody !== canonicalBody;
  if (canonicalWillChange && pulledBody !== null) {
    canonicalBody = pulledBody;
  }

  const canonicalDiff = canonicalWillChange
    ? buildSyncDiffPreview({
        targetLabel: safeSource.relPath,
        currentContent: initialSourceContent,
        desiredContent: canonicalBody,
        redact: true,
        width: opts.diffWidth ?? null,
        sideBySide: Boolean(opts.sideBySide),
        ascii: Boolean(opts.ascii),
      })
    : null;

  /** @type {Array<{ item: any, desired: string, desiredHash: string, action: string }>} */
  const writeQueue = [];
  /** @type {Array<{ path: string, kind: string, targetId: string, sourcePath: string, sha256: string }>} */
  const baselineUpdates = [];
  // Targets that need no write but get a baseline update: they are rechecked under the commit lock too.
  /** @type {any[]} */
  const baselineOnlyItems = [];

  // Items whose action needs no target write but only becomes true once the canonical source is written.
  /** @type {Array<{ item: any, action: string }>} */
  const appliedAfterSourceWrite = [];

  for (const item of plan) {
    if (item.status === 'source') {
      item.plannedAction = 'skipped-source';
      item.appliedAction = 'skipped-source';
      continue;
    }
    if (keepLocalIds.has(item.targetId)) {
      item.plannedAction = 'kept-local';
      item.appliedAction = 'kept-local';
      item.diff = null;
      continue;
    }

    const desired = canonicalWillChange
      ? renderRulesTargetContent(item.targetDef, canonicalBody, safeSource.relPath)
      : item.desiredContent;
    const desiredHash = sha256Hex(desired);
    item.desiredContent = desired;
    item.desiredHash = desiredHash;

    if (canonicalWillChange) {
      item.diff =
        item.currentHash === desiredHash
          ? null
          : buildSyncDiffPreview({
              targetLabel: item.relPath,
              currentContent: item.currentContent,
              desiredContent: desired,
              redact: true,
              width: opts.diffWidth ?? null,
              sideBySide: Boolean(opts.sideBySide),
              ascii: Boolean(opts.ascii),
            });
    }

    if (item.currentHash === desiredHash) {
      const noWriteAction = pullIds.has(item.targetId) ? 'pulled' : 'unchanged';
      item.plannedAction = noWriteAction;
      if (canonicalWillChange && !dryRun) {
        appliedAfterSourceWrite.push({ item, action: noWriteAction });
      } else {
        item.appliedAction = noWriteAction;
      }
      if (!getBaselineEntry(store, item.absPath) || getBaselineEntry(store, item.absPath)?.sha256 !== desiredHash) {
        baselineOnlyItems.push(item);
        baselineUpdates.push({
          path: item.absPath,
          kind: 'rules',
          targetId: item.targetId,
          sourcePath: safeSource.absPath,
          sha256: desiredHash,
        });
      }
      continue;
    }

    if (
      item.status === 'create' ||
      item.status === 'update' ||
      overwriteIds.has(item.targetId) ||
      pullIds.has(item.targetId) ||
      (canonicalWillChange && item.status === 'unchanged')
    ) {
      const action =
        item.status === 'create'
          ? 'created'
          : pullIds.has(item.targetId)
            ? 'pulled'
            : overwriteIds.has(item.targetId)
              ? 'overwritten'
              : 'updated';
      // Planned, not applied: `appliedAction` is set only after this item's write succeeds.
      item.plannedAction = action;
      item.appliedAction = dryRun ? `would-${action}` : null;
      writeQueue.push({ item, desired, desiredHash, action });
    }
  }

  const oversized = [
    canonicalWillChange ? checkSyncOutputSize(canonicalBody, safeSource.relPath) : null,
    ...writeQueue.map((w) => checkSyncOutputSize(w.desired, w.item.relPath)),
  ].filter(Boolean);
  if (oversized.length > 0) {
    for (const w of writeQueue) w.item.appliedAction = null;
    return {
      ok: false,
      exitCode: 1,
      code: 'OUTPUT_TOO_LARGE',
      error: oversized.join('; '),
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      pulledFrom,
      operations: summarizeOperations(plan),
      conflicts: summarizeOperations(conflicts),
      legacyFiles,
      backup: null,
      baselinesPath: store.filePath,
    };
  }

  // Dry-run with resolved plan: return full preview (including canonicalDiff & resolved operations) with ZERO writes.
  if (dryRun) {
    return {
      ok: true,
      exitCode: 0,
      code: null,
      error: null,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun: true,
      pulledFrom,
      canonicalUpdated: canonicalWillChange,
      canonicalDiff: summarizeSyncDiff(canonicalDiff),
      operations: summarizeOperations(plan),
      conflicts: summarizeOperations(conflicts),
      legacyFiles,
      backup: null,
      baselinesPath: store.filePath,
    };
  }

  if (signal?.aborted) {
    return abortedResult({
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      pulledFrom,
      operations: summarizeOperations(plan),
      conflicts: summarizeOperations(conflicts),
      legacyFiles,
      baselinesPath: store.filePath,
    });
  }

  // Mandatory verified pre-mutation backup whenever ANY file will be written.
  let backupResult = null;
  const pruneDeletes = pruneQueue.filter((o) => o.pruneAction === 'delete');
  // A parent redirected to an SMB/WSL share after planning is refused before backup or any read.
  const remoteParent = pruneDeletes.find((o) => !hasLocalParentDir(o.absPath));
  if (remoteParent && !dryRun) {
    return {
      ok: false,
      exitCode: 1,
      code: 'UNSAFE_PATH',
      error: `Refusing to prune ${remoteParent.relPath}: its parent directory is no longer a local directory.`,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun: false,
      pulledFrom,
      operations: summarizeOperations(plan),
      conflicts: summarizeOperations(conflicts),
      legacyFiles,
      backup: null,
      baselinesPath: store.filePath,
    };
  }
  if (canonicalWillChange || writeQueue.length > 0 || pruneDeletes.length > 0) {
    const pathsToBackup = [safeSource.absPath];
    const requiredBackupPaths = [];
    if (canonicalWillChange) {
      requiredBackupPaths.push(safeSource.absPath);
    }
    for (const w of writeQueue) {
      if (w.item.absPath) {
        pathsToBackup.push(w.item.absPath);
        if (w.item.expectedHash !== null) {
          requiredBackupPaths.push(w.item.absPath);
        }
      }
    }
    for (const o of pruneDeletes) {
      pathsToBackup.push(o.absPath);
      requiredBackupPaths.push(o.absPath);
    }
    backupResult = await createSyncPreMutationBackup('rules-sync', pathsToBackup, {
      projectRoot,
      requiredPaths: requiredBackupPaths,
      requiredHashes: pruneDeletes.map((o) => ({ path: o.absPath, sha256: /** @type {string} */ (o.expectedHash) })),
      configDir: opts.configDir,
      backupDir: opts.backupDir,
      signal,
      note: pulledFrom
        ? `Pre-mutation backup before rules sync (pull from ${pulledFrom})`
        : `Pre-mutation backup before rules sync (${safeSource.relPath})`,
    });
    if (signal?.aborted || backupResult.code === 'ABORT_ERR') {
      return abortedResult({
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        pulledFrom,
        operations: summarizeOperations(plan),
        conflicts: summarizeOperations(conflicts),
        legacyFiles,
        backup: backupResult,
        baselinesPath: store.filePath,
      });
    }
    if (!backupResult.ok) {
      return {
        ok: false,
        exitCode: 1,
        code: backupResult.code || 'BACKUP_FAILED',
        error: `Aborted rules sync because pre-mutation backup failed: ${backupResult.error}`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun: false,
        pulledFrom,
        operations: summarizeOperations(plan),
        conflicts: summarizeOperations(conflicts),
        legacyFiles,
        backup: backupResult,
        baselinesPath: store.filePath,
      };
    }
  }

  // The commit section runs under the sync commit lock: final hash recheck -> writes -> baseline update.
  // A competing sync process waits, then fails its own recheck instead of discarding these writes.
  const commitFailure = () => {
    // A concurrent sync (for example `--prune --on-drift keep-local`) may have dropped or rewritten a
    // pruned target's baseline since planning. Reload the store under the lock and act only on the
    // baseline this plan saw, so a file another run stopped managing is never deleted here.
    if (pruneQueue.length > 0) {
      const fresh = loadSyncBaselines({ configDir: opts.configDir, baselinesPath: opts.baselinesPath });
      const moved = pruneQueue.find((o) => {
        const e = fresh.ok ? getBaselineEntry(fresh, o.absPath) : null;
        return !e || e.kind !== 'rules' || e.sha256 !== o.baselineHash;
      });
      if (moved) {
        return {
          ok: false,
          exitCode: 1,
          code: 'CONCURRENT_MODIFICATION',
          error: `The sync baseline of ${moved.relPath} changed after the sync plan was computed (another sync ran). Nothing was pruned; re-run the command.`,
          projectRoot,
          sourcePath: safeSource.absPath,
          sourceRelPath: safeSource.relPath,
          dryRun: false,
          pulledFrom,
          operations: summarizeOperations(plan),
          conflicts: summarizeOperations(conflicts),
          legacyFiles,
          backup: backupResult,
          baselinesPath: store.filePath,
        };
      }
    }
    // Pre-commit TOCTOU verification: recheck expected hashes/absence for ALL files before mutating anything!
    // The canonical source is rechecked even when only targets are written or only a baseline is
    // recorded: the targets and the baselines were derived from it.
    {
      const srcCheck = verifyExpectedFileState(safeSource.absPath, initialSourceHash);
      if (!srcCheck.ok) {
        return {
          ok: false,
          exitCode: 1,
          code: srcCheck.code || 'CONCURRENT_MODIFICATION',
          error: srcCheck.error || `Canonical source changed before write: ${safeSource.relPath}`,
          projectRoot,
          sourcePath: safeSource.absPath,
          sourceRelPath: safeSource.relPath,
          dryRun: false,
          pulledFrom,
          operations: summarizeOperations(plan),
          conflicts: summarizeOperations(conflicts),
          legacyFiles,
          backup: backupResult,
          baselinesPath: store.filePath,
        };
      }
    }
    // Every pull input is rechecked too, including one that needs no write itself, and so is every
    // target whose baseline is about to be recorded without a write.
    const preWriteChecks = writeQueue.map((w) => w.item);
    for (const p of [...(canonicalWillChange ? pullItems : []), ...baselineOnlyItems]) {
      if (!preWriteChecks.includes(p)) preWriteChecks.push(p);
    }
    // Pruned targets are rechecked too: a deleted file must still match its hash, a missing one must stay absent.
    for (const o of pruneQueue) {
      if (o.reason === 'unmodified' || o.reason === 'missing' || o.pruneAction === 'delete') preWriteChecks.push(o);
    }
    for (const checkItem of preWriteChecks) {
      const entry = { item: checkItem };
      const targetCheck = verifyExpectedFileState(entry.item.absPath, entry.item.expectedHash);
      if (!targetCheck.ok) {
        return {
          ok: false,
          exitCode: 1,
          code: targetCheck.code || 'CONCURRENT_MODIFICATION',
          error: targetCheck.error || `Target changed before write: ${entry.item.relPath}`,
          projectRoot,
          sourcePath: safeSource.absPath,
          sourceRelPath: safeSource.relPath,
          dryRun: false,
          pulledFrom,
          operations: summarizeOperations(plan),
          conflicts: summarizeOperations(conflicts),
          legacyFiles,
          backup: backupResult,
          baselinesPath: store.filePath,
        };
      }
    }

    // Write canonical source first if pulled (with expectedHash recheck & mode preservation).
    if (canonicalWillChange) {
      const srcWrite = writeManagedFileAtomic(projectRoot, safeSource.absPath, canonicalBody, {
        defaultMode: 0o644,
        preserveMode: true,
        expectedHash: initialSourceHash,
        tmpPrefix: '.hm-rules-src',
        signal,
      });
      if (!srcWrite.ok) {
        return {
          ok: false,
          exitCode: srcWrite.code === 'ABORT_ERR' ? 130 : 1,
          code: srcWrite.code || 'WRITE_FAILED',
          error: `Failed to update canonical source ${safeSource.relPath}: ${srcWrite.error}`,
          projectRoot,
          sourcePath: safeSource.absPath,
          sourceRelPath: safeSource.relPath,
          dryRun: false,
          pulledFrom,
          operations: summarizeOperations(plan),
          conflicts: summarizeOperations(conflicts),
          legacyFiles,
          backup: backupResult,
          baselinesPath: store.filePath,
        };
      }
    }
    for (const deferred of appliedAfterSourceWrite) {
      deferred.item.appliedAction = deferred.action;
    }

    // Write all queued target files atomically (each re-verifying expectedHash & preserving POSIX mode).
    for (const entry of writeQueue) {
      const res = writeManagedFileAtomic(projectRoot, entry.item.absPath, entry.desired, {
        defaultMode: 0o644,
        preserveMode: true,
        expectedHash: entry.item.expectedHash,
        tmpPrefix: `.hm-rules-${entry.item.targetId}`,
        signal,
      });
      if (!res.ok) {
        return {
          ok: false,
          exitCode: res.code === 'ABORT_ERR' ? 130 : 1,
          code: res.code || 'WRITE_FAILED',
          error: `Failed to write ${entry.item.relPath}: ${res.error}`,
          projectRoot,
          sourcePath: safeSource.absPath,
          sourceRelPath: safeSource.relPath,
          dryRun: false,
          pulledFrom,
          operations: summarizeOperations(plan),
          conflicts: summarizeOperations(conflicts),
          legacyFiles,
          backup: backupResult,
          baselinesPath: store.filePath,
        };
      }
      entry.item.appliedAction = entry.action;
      entry.item.currentHash = entry.desiredHash;
      baselineUpdates.push({
        path: entry.item.absPath,
        kind: 'rules',
        targetId: entry.item.targetId,
        sourcePath: safeSource.absPath,
        sha256: entry.desiredHash,
      });
    }

    // Delete pruned targets (each re-verified against its hash), then drop their baselines below.
    for (const o of pruneQueue) {
      if (o.pruneAction === 'delete') {
        const del = deleteOrphanedRulesTarget(o);
        if (!del.ok) {
          return {
            ok: false,
            exitCode: 1,
            code: 'PRUNE_FAILED',
            error: `Failed to prune ${o.relPath} (${del.code || 'EIO'}): ${del.error}`,
            projectRoot,
            sourcePath: safeSource.absPath,
            sourceRelPath: safeSource.relPath,
            dryRun: false,
            pulledFrom,
            operations: summarizeOperations(plan),
            conflicts: summarizeOperations(conflicts),
            legacyFiles,
            backup: backupResult,
            baselinesPath: store.filePath,
          };
        }
        o.appliedAction = 'deleted';
      }
    }

    // Merge ONLY changed/added baseline entries atomically under lockfile.
    const saveRes = updateSyncBaselines(baselineUpdates, {
      removePaths: pruneQueue.map((o) => o.absPath),
      lockHeld: true,
      configDir: opts.configDir,
      baselinesPath: opts.baselinesPath,
    });
    if (saveRes.ok) {
      // A baseline counts as dropped only once the store write succeeded.
      for (const o of pruneQueue) {
        if (o.pruneAction === 'drop-baseline') o.appliedAction = 'dropped-baseline';
      }
    }
    if (!saveRes.ok) {
      return {
        ok: false,
        exitCode: 1,
        code: 'BASELINE_SAVE_FAILED',
        error: `Files synced, but failed to persist baselines: ${saveRes.error}`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun: false,
        pulledFrom,
        operations: summarizeOperations(plan),
        conflicts: summarizeOperations(conflicts),
        legacyFiles,
        backup: backupResult,
        baselinesPath: store.filePath,
      };
    }
    return null;
  };
  if (canonicalWillChange || writeQueue.length > 0 || baselineUpdates.length > 0 || pruneQueue.length > 0) {
    const commit = withSyncCommitLock({ configDir: opts.configDir, baselinesPath: opts.baselinesPath }, commitFailure);
    if (!commit.ok) {
      return {
        ok: false,
        exitCode: 1,
        code: 'SYNC_LOCK_FAILED',
        error: `Sync aborted before writing: ${commit.error}`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun: false,
        pulledFrom,
        legacyFiles,
        operations: summarizeOperations(plan),
        conflicts: summarizeOperations(conflicts),
        backup: backupResult,
        baselinesPath: store.filePath,
      };
    }
    if (commit.value) return commit.value;
  }

  return {
    ok: true,
    exitCode: 0,
    code: null,
    error: null,
    projectRoot,
    sourcePath: safeSource.absPath,
    sourceRelPath: safeSource.relPath,
    dryRun: false,
    pulledFrom,
    canonicalUpdated: canonicalWillChange,
    canonicalDiff: summarizeSyncDiff(canonicalDiff),
    operations: summarizeOperations(plan),
    conflicts: summarizeOperations(conflicts),
    legacyFiles,
    backup: backupResult,
    baselinesPath: store.filePath,
  };
}

/**
 * Strip raw file contents from operation objects so JSON/CLI summaries stay compact and redacted.
 *
 * @param {any[]} items
 */
function summarizeOperations(items) {
  return items.map((item) => ({
    targetId: item.targetId,
    label: item.label,
    relPath: item.relPath,
    absPath: item.absPath,
    status: item.status,
    reason: item.reason,
    hasDrift: Boolean(item.hasDrift),
    resolution: item.resolution || null,
    plannedAction: item.plannedAction || null,
    appliedAction: item.appliedAction || null,
    currentHash: item.currentHash || null,
    desiredHash: item.desiredHash || null,
    baselineHash: item.baselineHash || null,
    diff: summarizeSyncDiff(item.diff),
    error: item.error || null,
  }));
}
