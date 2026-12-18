// Tier 2 Doctor fixers for progressive-disclosure findings (#743):
// - `skill-budget:monolithic-body:*`: preview & apply `hm skills split` into `references/<slug>.md`
// - `skill-eager-load:cursor-always-apply:*`: convert Cursor `.mdc` `alwaysApply: true` -> `false` + `globs:`
// - Claude Code skill lazy-load (`disable-model-invocation: true` or `paths:` scoping)

import os from 'node:os';
import path from 'node:path';
import { readFileBoundedSingleFd } from '../diff.js';
import { isPathInsideDir, realpathSafe } from '../fs-safe.js';
import { installedPluginSkillRoots, isReadOnlyPluginCachePath } from '../skill-roots.js';
import { redactDoctorHomePath, redactDoctorText } from '../doctor-tier3.js';
import { buildLargeSkillRemediationSteps } from './skill-size-guidance.js';
import { parseMdcFrontmatter } from '../ecosystem/rules.js';
import { MAX_ECO_READ_BYTES, hashTextNormalized, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { applySkillSplit, planSkillSplit } from '../ecosystem/skill-split.js';
import {
  parseGlobListInput,
  suggestClaudeSkillPaths,
  suggestCursorGlobs,
  transformClaudeSkillLazyLoad,
  transformCursorMdcLazyLoad,
} from '../ecosystem/lazy-load-toggles.js';

const TIER2 = 'confirm-with-diff';

const PLUGIN_CACHE_MIRROR_SPLIT_WARNING =
  'An identical copy of this skill also exists in the read-only Claude plugin cache. Splitting locally will diverge from the plugin cache and create a skill-override notice unless you disable the duplicate Claude plugin.';

/**
 * Detect whether a local monolithic skill copy mirrors an identical file in the read-only
 * Claude plugin cache, using precomputed lint metadata or a bounded disk fallback probe (#1196).
 *
 * @param {any} item
 * @param {any} plan
 * @param {any} opts
 * @returns {{ mirrored: boolean, pluginPath: string | null }}
 */
function detectMirroredPluginCacheCopy(item, plan, opts) {
  if (item?.mirroredInPluginCache === true) {
    return {
      mirrored: true,
      pluginPath: typeof item.mirroredPluginCachePath === 'string' && item.mirroredPluginCachePath
        ? item.mirroredPluginCachePath
        : null,
    };
  }
  if (item?.mirroredInPluginCache === false) {
    return { mirrored: false, pluginPath: null };
  }
  if (!plan?.skillPath || !plan?.beforeNormalizedHash) {
    return { mirrored: false, pluginPath: null };
  }

  const rawHome = path.resolve(opts?.homeDir || os.homedir());
  const realHome = realpathSafe(rawHome) || rawHome;
  if (!isPathInsideDir(plan.skillPath, rawHome) && !isPathInsideDir(plan.skillPath, realHome)) {
    return { mirrored: false, pluginPath: null };
  }

  const skillDirName = path.basename(plan.skillDir || path.dirname(plan.skillPath));
  if (!skillDirName) return { mirrored: false, pluginPath: null };

  for (const pluginSkillsRoot of installedPluginSkillRoots(realHome)) {
    const candidate = path.join(pluginSkillsRoot, skillDirName, 'SKILL.md');
    if (!isPathInsideDir(candidate, pluginSkillsRoot)) continue;
    const resolved = resolveLocalPathSafe(candidate, { rejectProtectedAuth: true });
    if (!resolved.ok || !resolved.isFile || !resolved.path || !isReadOnlyPluginCachePath(resolved.path)) continue;
    const read = readFileBoundedSingleFd(
      resolved.path,
      MAX_ECO_READ_BYTES,
      resolved.identity ? { expectedIdentity: resolved.identity } : null
    );
    if (!read.ok || read.truncated) continue;
    if (hashTextNormalized(read.text) === plan.beforeNormalizedHash) {
      return { mirrored: true, pluginPath: resolved.path };
    }
  }
  return { mirrored: false, pluginPath: null };
}

/** @param {any} item */
function isClaudeSkillItem(item) {
  if (Array.isArray(item?.harnessIds) && item.harnessIds.includes('claude')) return true;
  if (item?.harness === 'claude') return true;
  const p = String(item?.path || item?.candidateSkillPath || '').replace(/\\/g, '/').toLowerCase();
  return p.includes('/.claude/skills/');
}

/**
 * Determine if a progressive-disclosure Doctor finding qualifies for a Tier 2 (`confirm-with-diff`) fix.
 *
 * @param {any} item
 * @returns {'confirm-with-diff' | null}
 */
export function skillDisclosureFixTier(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.overlapReplacement) return null;
  if (item.readOnlyPluginCache === true || isReadOnlyPluginCachePath(item.path)) return null;
  const key = String(item.key || '');
  if (item.kind === 'skill-budget') {
    if (key.startsWith('skill-budget:monolithic-body:') && typeof item.path === 'string' && item.path.trim()) {
      return TIER2;
    }
    if (
      key.startsWith('skill-budget:description-chars:') &&
      item.severity === 'warn' &&
      typeof item.path === 'string' &&
      item.path.trim() &&
      isClaudeSkillItem(item)
    ) {
      return TIER2;
    }
    if (
      key === 'skill-budget:discovery-tokens:claude' &&
      typeof item.candidateSkillPath === 'string' &&
      item.candidateSkillPath.trim() &&
      !isReadOnlyPluginCachePath(item.candidateSkillPath)
    ) {
      return TIER2;
    }
    if (key.startsWith('skill-budget:claude-lazy-load:') && typeof item.path === 'string' && item.path.trim()) {
      return TIER2;
    }
  }
  if (
    item.kind === 'skill-eager-load' &&
    key.startsWith('skill-eager-load:cursor-always-apply:') &&
    typeof item.path === 'string' &&
    item.path.trim()
  ) {
    return TIER2;
  }
  return null;
}

/** @param {string} target @param {any} opts */
function resolveEditRoot(target, opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  if (isPathInsideDir(target, cwd)) return cwd;
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  if (isPathInsideDir(target, homeDir)) return homeDir;
  return path.dirname(target);
}

/** @param {any} item @param {string} reason */
function skipped(item, reason) {
  return {
    ok: true,
    status: 'skipped',
    kind: item.kind,
    key: item.key,
    title: item.title,
    fixTier: skillDisclosureFixTier(item) || TIER2,
    targetPath: item.path || item.candidateSkillPath || null,
    reason,
  };
}

/**
 * Plan a Tier 2 progressive-disclosure Doctor fix (zero disk writes).
 *
 * @param {any} item
 * @param {any} opts
 * @param {any} io
 */
export function planSkillDisclosureFinding(item, opts, io) {
  if (item?.overlapReplacement) {
    const safePath = item.path ? redactDoctorHomePath(item.path, opts) : '';
    const rep = item.overlapReplacement;
    const repLabel = rep.replacementId || rep.replacementName || 'an installed leaner skill';
    return {
      ok: true,
      status: 'skipped',
      kind: item.kind,
      key: item.key,
      title: item.title,
      fixTier: 'manual-guided',
      targetPath: item.path || null,
      reason: `Deferred splitting in favor of replacing with installed leaner skill (${repLabel})`,
      remediationSteps: buildLargeSkillRemediationSteps(item, safePath || 'SKILL.md'),
    };
  }
  if (item?.readOnlyPluginCache === true || isReadOnlyPluginCachePath(item?.path || item?.candidateSkillPath)) {
    return skipped(
      item,
      'Read-only Claude plugin cache files cannot be edited locally; report upstream to the plugin author or disable the plugin if unused'
    );
  }
  const key = String(item?.key || '');
  const cwd = path.resolve(opts.cwd || process.cwd());

  if (item.kind === 'skill-budget' && key.startsWith('skill-budget:monolithic-body:')) {
    const plan = planSkillSplit(item.path, { item, maxBodyLines: opts.maxBodyLines });
    if (plan.status === 'noop') return skipped(item, plan.reason || 'No splittable H2 sections found');
    if (plan.status !== 'planned') {
      return {
        ...plan,
        kind: item.kind,
        key: item.key,
        title: item.title,
        error: redactDoctorText(plan.error || 'Unable to plan skill split', opts),
      };
    }
    const mirror = detectMirroredPluginCacheCopy(item, plan, opts);
    const previewLines = (plan.previewLines || []).map((l) => redactDoctorText(l, opts));
    const existingWarnings = Array.isArray(plan.warnings)
      ? plan.warnings.map((w) => redactDoctorText(w, opts))
      : [];
    const warnings = mirror.mirrored
      ? [...existingWarnings, PLUGIN_CACHE_MIRROR_SPLIT_WARNING]
      : existingWarnings;
    if (mirror.mirrored) {
      previewLines.push(`Warning: ${PLUGIN_CACHE_MIRROR_SPLIT_WARNING}`);
    }
    return {
      ...plan,
      diffText: redactDoctorText(plan.diffText || '', opts),
      previewLines,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(mirror.mirrored
        ? {
            mirroredInPluginCache: true,
            ...(mirror.pluginPath ? { mirroredPluginCachePath: redactDoctorText(mirror.pluginPath, opts) } : {}),
          }
        : {}),
    };
  }

  if (item.kind === 'skill-eager-load' && key.startsWith('skill-eager-load:cursor-always-apply:')) {
    const target = item.path;
    const root = resolveEditRoot(target, opts);
    let explicitGlobs;
    try {
      explicitGlobs = parseGlobListInput(opts.globs ?? item.globs);
    } catch (err) {
      return {
        ok: false,
        status: 'failed',
        kind: item.kind,
        key: item.key,
        title: item.title,
        fixTier: TIER2,
        targetPath: target,
        error: redactDoctorText(err?.message || String(err), opts),
      };
    }
    const baseName = path.basename(target);
    const previewGlobs = explicitGlobs.length > 0 ? explicitGlobs : suggestCursorGlobs({ filePath: target, cwd });
    const summary = `Convert ${baseName} to alwaysApply: false with globs "${previewGlobs.join(', ')}"${explicitGlobs.length === 0 ? ' (suggested)' : ''}`;
    return io.planText(item, opts, {
      path: target,
      root,
      summary,
      transform: (text) => {
        const parsed = parseMdcFrontmatter(text);
        if (!parsed.alwaysApply && explicitGlobs.length === 0) return text;
        const res = transformCursorMdcLazyLoad(text, { globs: explicitGlobs, filePath: target, cwd });
        if (!res.ok) throw new Error(res.error || 'Unable to update Cursor .mdc frontmatter.');
        return res.afterText;
      },
    });
  }

  // Claude Code skill lazy-load (`disable-model-invocation: true` or `paths:`).
  const target = item.path || item.candidateSkillPath;
  if (!target) return skipped(item, 'No target SKILL.md path available for lazy-load toggle');
  const root = resolveEditRoot(target, opts);
  let explicitPaths;
  try {
    explicitPaths = parseGlobListInput(opts.paths ?? item.paths);
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      kind: item.kind,
      key: item.key,
      title: item.title,
      fixTier: TIER2,
      targetPath: target,
      error: redactDoctorText(err?.message || String(err), opts),
    };
  }
  const mode =
    explicitPaths.length > 0 || item.lazyLoadMode === 'paths'
      ? 'paths'
      : 'disable-model-invocation';
  const fallbackName = item.candidateSkillName || path.basename(path.dirname(target));
  const previewPaths = mode === 'paths'
    ? (explicitPaths.length > 0 ? explicitPaths : suggestClaudeSkillPaths({ skillName: fallbackName, cwd }))
    : [];
  const summary =
    mode === 'paths'
      ? `Scope Claude skill ${fallbackName} with paths: [${previewPaths.join(', ')}]`
      : `Add disable-model-invocation: true to Claude skill ${fallbackName}`;

  return io.planText(item, opts, {
    path: target,
    root,
    summary,
    transform: (text) => {
      const res = transformClaudeSkillLazyLoad(text, { mode, paths: explicitPaths, fallbackName, cwd });
      if (!res.ok) throw new Error(res.error || 'Unable to update SKILL.md frontmatter.');
      return res.afterText;
    },
  });
}

/**
 * Apply a planned `skill-split` Doctor fix behind #259 backup and atomic 0600 writes.
 *
 * @param {any} plan
 * @param {any} opts
 * @param {any} io
 */
export async function applySkillSplitDoctorFix(plan, opts, io) {
  const res = await applySkillSplit(plan, {
    ...opts,
    action: 'doctor-fix-skill-budget',
    invokeBackup: (action, targets, bOpts) =>
      io.invokeBackupStrict(action, targets, {
        ...opts,
        ...bOpts,
        extraAllowedRoots: io.mergeExtraAllowedRoots(opts.extraAllowedRoots, plan.skillDir),
      }),
  });
  if (!res.ok && res.error) {
    return { ...res, error: redactDoctorText(res.error, opts) };
  }
  return res;
}
