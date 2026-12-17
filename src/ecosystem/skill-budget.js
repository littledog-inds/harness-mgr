// Per-harness startup vs. on-demand context budget for skills and rules, and the
// progressive-disclosure linter behind `hm skills --budget`, `hm skills lint`, and Doctor (#742).

import crypto from 'node:crypto';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { redactSecretsText } from '../redaction.js';
import { isReadOnlyPluginCachePath, isReadOnlyPluginCacheSkill } from '../skill-roots.js';
import { DEFAULT_STARTUP_TOKEN_ERROR, DEFAULT_STARTUP_TOKEN_WARN } from './rules.js';
import { countChars } from './skill-tiers.js';

/** agentskills.io caps `description` at 1024 characters. */
export const SPEC_MAX_DESCRIPTION_CHARS = 1024;

/**
 * Default limits. A numeric limit set to `false` in `hm.json` turns its check off.
 * @type {Readonly<SkillLintLimits>}
 */
export const DEFAULT_SKILL_LIMITS = Object.freeze({
  maxDescriptionChars: SPEC_MAX_DESCRIPTION_CHARS,
  maxDiscoveryTokens: DEFAULT_STARTUP_TOKEN_WARN,
  maxBodyLines: 300,
  requireCursorGlobs: true,
  allowStartupSkillImports: false,
});

/**
 * @typedef {{
 *   maxDescriptionChars: number | false,
 *   maxDiscoveryTokens: number | false,
 *   maxBodyLines: number | false,
 *   requireCursorGlobs: boolean,
 *   allowStartupSkillImports: boolean,
 * }} SkillLintLimits
 * @typedef {import('./skill-tiers.js').SkillCopy} SkillCopy
 */

/** Harness display names, matching `auditRulesBudget` ids. */
const HARNESS_LABELS = Object.freeze({
  claude: 'Claude Code',
  codex: 'Codex / AGENTS.md',
  gemini: 'Gemini / Antigravity',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  hermes: 'Hermes',
});

/**
 * Harnesses that load skills from each `scanSkills` scope.
 * @type {Readonly<Record<string, string[]>>}
 */
export const SKILL_SCOPE_HARNESSES = Object.freeze({
  'Universal (~/.agents)': ['codex', 'gemini', 'opencode'],
  'Claude (~/.claude)': ['claude', 'opencode'],
  'Claude (plugin)': ['claude'],
  Antigravity: ['gemini'],
  Hermes: ['hermes'],
  'Codex (~/.codex)': ['codex'],
  'Gemini (~/.gemini)': ['gemini'],
  'Cursor (~/.cursor)': ['cursor'],
  'OpenCode (~/.config/opencode)': ['opencode'],
  'OpenCode (~/.config/opencode/skill)': ['opencode'],
  'Workspace (.agents)': ['codex', 'gemini', 'opencode'],
  'Workspace (.claude)': ['claude', 'opencode'],
});

/**
 * Merge `hm.json` `skills` limits over the defaults.
 *
 * @param {Partial<SkillLintLimits> | null | undefined} overrides
 * @returns {SkillLintLimits}
 */
export function resolveSkillLimits(overrides) {
  const out = { ...DEFAULT_SKILL_LIMITS };
  if (!overrides || typeof overrides !== 'object') return out;
  for (const key of /** @type {Array<keyof SkillLintLimits>} */ (Object.keys(DEFAULT_SKILL_LIMITS))) {
    const v = overrides[key];
    if (v === undefined || v === null) continue;
    /** @type {any} */ (out)[key] = v;
  }
  return out;
}

/** @param {string} raw */
function keyHash(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex').slice(0, 12);
}

/**
 * Turn `scanSkills({ measureDisclosure: true })` records into per-copy budget inputs.
 *
 * @param {Array<any>} skills
 * @returns {SkillCopy[]}
 */
export function skillCopiesFromScan(skills) {
  /** @type {SkillCopy[]} */
  const out = [];
  for (const sk of Array.isArray(skills) ? skills : []) {
    for (const copy of Array.isArray(sk?.copyHashes) ? sk.copyHashes : []) {
      if (!copy || copy.isDanglingSymlink || !copy.disclosure) continue;
      out.push({
        name: sk.name,
        scope: copy.scope,
        path: copy.path,
        harnessIds: [...(SKILL_SCOPE_HARNESSES[copy.scope] || [])],
        contentHash:
          typeof copy.hash === 'string' && copy.hash
            ? copy.hash
            : typeof copy.disclosure?.contentHash === 'string' && copy.disclosure.contentHash
              ? copy.disclosure.contentHash
              : null,
        disclosure: copy.disclosure,
      });
    }
  }
  return out;
}

/** @param {string} p */
function isSkillPath(p) {
  const norm = String(p || '').replace(/\\/g, '/');
  return path.posix.basename(norm).toLowerCase() === 'skill.md' || /(?:^|\/)skills\/[^/]+\/(?:references|scripts)\//i.test(norm);
}

/**
 * @param {{ estimatedTokens: number }} a
 * @param {{ estimatedTokens: number }} b
 */
const byTokensDesc = (a, b) => b.estimatedTokens - a.estimatedTokens;

/**
 * Compute per-harness Always-Loaded vs. On-Demand budgets.
 *
 * Always-Loaded: the rules startup chain (already including Cursor `alwaysApply: true` rules and
 * `@import`s) plus Tier 1 of every auto-invocable skill. Skills with `disable-model-invocation: true`
 * are excluded; skills scoped by `paths:` count as on-demand.
 *
 * @param {{
 *   rulesBudget?: { harnesses?: Array<any> } | null,
 *   skills?: SkillCopy[],
 *   tokenWarnThreshold?: number,
 *   tokenErrorThreshold?: number,
 *   topN?: number,
 * }} opts
 */
export function computeSkillContextBudget({
  rulesBudget = null,
  skills = [],
  tokenWarnThreshold = DEFAULT_STARTUP_TOKEN_WARN,
  tokenErrorThreshold = DEFAULT_STARTUP_TOKEN_ERROR,
  topN = 5,
} = {}) {
  /** @type {Map<string, any>} */
  const rulesByHarness = new Map();
  for (const h of rulesBudget?.harnesses || []) rulesByHarness.set(h.harnessId, h);
  /** @type {Map<string, Map<string, SkillCopy>>} harness -> skill name -> first copy */
  const skillsByHarness = new Map();
  for (const copy of skills) {
    for (const id of copy.harnessIds) {
      let m = skillsByHarness.get(id);
      if (!m) skillsByHarness.set(id, (m = new Map()));
      const nameKey = String(copy.name || '').toLowerCase();
      if (!m.has(nameKey)) m.set(nameKey, copy);
    }
  }
  const ids = [...new Set([...rulesByHarness.keys(), ...skillsByHarness.keys()])];

  const harnesses = ids.map((harnessId) => {
    const rules = rulesByHarness.get(harnessId) || null;
    const files = Array.isArray(rules?.files) ? rules.files : [];
    const rulesTokens = rules ? rules.estimatedTokens : 0;
    const alwaysApplyFiles = files.filter((f) => f.alwaysApply === true);
    const skillImports = files
      .filter((f) => f.scope === 'import' && isSkillPath(f.path))
      .map((f) => ({ path: f.path, fileName: f.fileName, importedFrom: f.importedFrom || null, estimatedTokens: f.estimatedTokens }));
    const copies = [...(skillsByHarness.get(harnessId)?.values() || [])];
    const active = copies.filter((c) => !c.disclosure.disableModelInvocation && c.disclosure.paths.length === 0);
    const conditional = copies.filter((c) => !c.disclosure.disableModelInvocation && c.disclosure.paths.length > 0);
    const disabled = copies.filter((c) => c.disclosure.disableModelInvocation);
    const sum = (/** @type {SkillCopy[]} */ list, /** @type {(d: any) => number} */ pick) =>
      list.reduce((s, c) => s + pick(c.disclosure), 0);
    const skillDescriptionTokens = sum(active, (d) => d.tier1.estimatedTokens);
    const alwaysTotal = rulesTokens + skillDescriptionTokens;
    const onDemandBody = sum(copies, (d) => d.tier2.estimatedTokens);
    const onDemandResources = sum(copies, (d) => d.tier3.estimatedTokens);
    const conditionalDescriptionTokens = sum(conditional, (d) => d.tier1.estimatedTokens);

    /** @type {Array<{ kind: string, name: string, path: string | null, estimatedTokens: number }>} */
    const alwaysOffenders = [
      ...active.map((c) => ({ kind: 'skill-description', name: c.name, path: c.path, estimatedTokens: c.disclosure.tier1.estimatedTokens })),
      ...files.map((f) => ({
        kind: f.scope === 'import' && isSkillPath(f.path) ? 'skill-import' : f.alwaysApply ? 'always-apply-rule' : 'rule',
        name: f.fileName,
        path: f.path,
        estimatedTokens: f.estimatedTokens,
      })),
    ].sort(byTokensDesc);
    const onDemandOffenders = copies
      .map((c) => ({
        kind: 'skill-body',
        name: c.name,
        path: c.path,
        estimatedTokens: c.disclosure.tier2.estimatedTokens + c.disclosure.tier3.estimatedTokens,
      }))
      .sort(byTokensDesc);

    /** @type {'ok' | 'warn' | 'error'} */
    const status = alwaysTotal >= tokenErrorThreshold ? 'error' : alwaysTotal >= tokenWarnThreshold ? 'warn' : 'ok';
    return {
      harnessId,
      harness: rules?.harness || HARNESS_LABELS[harnessId] || harnessId,
      status,
      alwaysLoaded: {
        totalTokens: alwaysTotal,
        rulesTokens,
        rulesFiles: files.length,
        skillDescriptionTokens,
        skillCount: active.length,
        alwaysApplyTokens: alwaysApplyFiles.reduce((s, f) => s + f.estimatedTokens, 0),
        alwaysApplyRules: alwaysApplyFiles.length,
        skillImportTokens: skillImports.reduce((s, f) => s + f.estimatedTokens, 0),
        skillImports,
      },
      onDemand: {
        totalTokens: onDemandBody + onDemandResources + conditionalDescriptionTokens,
        skillBodyTokens: onDemandBody,
        skillResourceTokens: onDemandResources,
        conditionalDescriptionTokens,
        conditionalSkillCount: conditional.length,
        disabledSkillCount: disabled.length,
      },
      topOffenders: {
        alwaysLoaded: alwaysOffenders.slice(0, topN),
        onDemand: onDemandOffenders.slice(0, topN),
      },
    };
  });
  harnesses.sort((a, b) => b.alwaysLoaded.totalTokens - a.alwaysLoaded.totalTokens || a.harnessId.localeCompare(b.harnessId));

  const peak = harnesses[0] || null;
  return {
    thresholds: { warnTokens: tokenWarnThreshold, errorTokens: tokenErrorThreshold },
    harnesses,
    totals: {
      skills: new Set(skills.map((s) => normalizeFsPath(s.disclosure.realPath || s.path))).size,
      peakAlwaysLoadedTokens: peak ? peak.alwaysLoaded.totalTokens : 0,
      peakHarnessId: peak ? peak.harnessId : null,
    },
  };
}

/** @param {SkillCopy} copy */
function isPluginCacheCopy(copy) {
  return isReadOnlyPluginCacheSkill(copy.scope, copy.path) || isReadOnlyPluginCachePath(copy.disclosure?.realPath);
}

/** @param {SkillCopy} copy */
function budgetContentKey(copy) {
  const nameKey = String(copy.name || '').trim().toLowerCase();
  const hash =
    typeof copy.contentHash === 'string' && copy.contentHash
      ? copy.contentHash
      : typeof copy.disclosure?.contentHash === 'string' && copy.disclosure.contentHash
        ? copy.disclosure.contentHash
        : null;
  if (hash) return `hash:${nameKey}:${hash}`;
  const d = copy.disclosure;
  if (!d) return null;
  return `meta:${nameKey}:${d.description}:${d.tier2?.lines ?? 0}:${d.tier2?.bytes ?? 0}:${Boolean(d.disableModelInvocation)}`;
}

/**
 * Map content keys of read-only Claude plugin cache skills to their path so editable copies
 * can warn before splitting diverges from the plugin cache (#1196).
 *
 * @param {SkillCopy[]} skills
 * @returns {Map<string, string>}
 */
function buildPluginCacheContentMap(skills) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const copy of skills) {
    if (!copy || !isPluginCacheCopy(copy) || typeof copy.path !== 'string' || !copy.path) continue;
    const key = budgetContentKey(copy);
    if (key && !map.has(key)) map.set(key, copy.path);
  }
  return map;
}

/**
 * Build a `skill-budget:monolithic-body:*` finding, annotating editable copies that mirror
 * an identical file in the read-only Claude plugin cache (#1196).
 *
 * @param {{
 *   copy: SkillCopy,
 *   d: any,
 *   shown: string,
 *   h: string,
 *   isPluginCache: boolean,
 *   maxBodyLines: number | false,
 *   mirroredPluginCachePath: string | null,
 * }} opts
 */
function buildMonolithicBodyFinding({ copy, d, shown, h, isPluginCache, maxBodyLines, mirroredPluginCachePath }) {
  const bodyLines = d.tier2.lines;
  const mirrored = !isPluginCache && Boolean(mirroredPluginCachePath);
  const mirrorNote = mirrored
    ? ' Note: an identical copy also exists in the read-only Claude plugin cache; splitting locally will diverge from the plugin cache and create a skill-override notice unless you disable the duplicate Claude plugin.'
    : '';
  return {
    key: `skill-budget:monolithic-body:${h}`,
    kind: 'skill-budget',
    severity: isPluginCache ? 'info' : 'warn',
    ...(isPluginCache ? { fixTier: 'manual-guided', readOnlyPluginCache: true } : {}),
    ...(mirrored ? { mirroredInPluginCache: true, mirroredPluginCachePath } : {}),
    title: isPluginCache
      ? `Monolithic plugin SKILL.md body: ${bodyLines} lines and no references/ (${copy.name})`
      : `Monolithic SKILL.md body: ${bodyLines} lines and no references/ (${copy.name})`,
    subtitle: isPluginCache
      ? `${bodyLines} body lines · ~${d.tier2.estimatedTokens} tok · plugin cache (read-only)`
      : mirrored
        ? `${bodyLines} body lines · ~${d.tier2.estimatedTokens} tok · mirrored in plugin cache`
        : `${bodyLines} body lines · ~${d.tier2.estimatedTokens} tok`,
    detail: isPluginCache
      ? `${shown} has a ${bodyLines}-line body (limit ${maxBodyLines}) and no files under references/. This file is inside the read-only Claude plugin cache (overwritten by plugin updates) — do not edit it locally; report upstream to the plugin author or disable the plugin if unused.`
      : `${shown} has a ${bodyLines}-line body (limit ${maxBodyLines}) and no files under references/. The whole body loads every time the skill runs. Move deep material into references/*.md and link to it from the body.${mirrorNote}`,
    harness: null,
    harnessIds: Array.isArray(copy.harnessIds) ? [...copy.harnessIds] : [],
    path: copy.path,
    line: 1,
  };
}

/**
 * Progressive-disclosure lint. Returns Doctor-shaped items (`key`, `kind`, `severity`, `title`,
 * `subtitle`, `detail`, `harness`, `path`, `line`).
 *
 * @param {{
 *   skills?: SkillCopy[],
 *   rulesBudget?: { harnesses?: Array<any> } | null,
 *   budget?: ReturnType<typeof computeSkillContextBudget> | null,
 *   limits?: Partial<SkillLintLimits> | null,
 *   displayPath?: (p: string) => string,
 *   scanTruncatedAt?: number | null,
 * }} opts `scanTruncatedAt`: the skill cap that stopped a workspace scan early, if any
 * @returns {Array<any>}
 */
export function lintSkillDisclosure({
  skills = [],
  rulesBudget = null,
  budget = null,
  limits = null,
  displayPath = (p) => p,
  scanTruncatedAt = null,
} = {}) {
  const lim = resolveSkillLimits(limits);
  /** @type {Array<any>} */
  const items = [];
  if (typeof scanTruncatedAt === 'number') {
    items.push({
      key: 'skill-budget:scan-incomplete',
      kind: 'skill-budget',
      severity: 'error',
      title: `Skill scan stopped at ${scanTruncatedAt} skills; the lint is incomplete`,
      subtitle: 'scan capped',
      detail: `The repository has more than ${scanTruncatedAt} skills, so hm checked only the first ${scanTruncatedAt}. Skills after the cap were not checked, so this result cannot count as clean.`,
      harness: null,
      path: null,
      line: null,
    });
  }

  const pluginCachePathByContentKey = buildPluginCacheContentMap(skills);

  // Process user-editable copies before read-only plugin cache copies so identical SKILL.md
  // content across user roots and plugin caches reports once against the editable user copy.
  const orderedSkills = [
    ...skills.filter((c) => !isPluginCacheCopy(c)),
    ...skills.filter((c) => isPluginCacheCopy(c)),
  ];

  const seenSkill = new Set();
  const seenDescContent = new Set();
  const seenMonoContent = new Set();
  for (const copy of orderedSkills) {
    const d = copy.disclosure;
    const realKey = normalizeFsPath(d.realPath || copy.path);
    if (seenSkill.has(realKey)) continue;
    seenSkill.add(realKey);
    const shown = displayPath(copy.path);
    const h = keyHash(realKey);
    const isPluginCache = isPluginCacheCopy(copy);
    const contentKey = budgetContentKey(copy);

    const descChars = countChars(d.description);
    const overSpec = descChars > SPEC_MAX_DESCRIPTION_CHARS;
    const overLimit = lim.maxDescriptionChars !== false && descChars > lim.maxDescriptionChars && !d.disableModelInvocation;
    if ((overSpec || overLimit) && !(contentKey && seenDescContent.has(contentKey))) {
      if (contentKey) seenDescContent.add(contentKey);
      const limit = overSpec ? SPEC_MAX_DESCRIPTION_CHARS : lim.maxDescriptionChars;
      items.push({
        key: `skill-budget:description-chars:${h}`,
        kind: 'skill-budget',
        severity: isPluginCache ? 'info' : overSpec ? 'error' : 'warn',
        ...(isPluginCache ? { fixTier: 'manual-guided', readOnlyPluginCache: true } : {}),
        title: isPluginCache
          ? `Plugin skill description is ${descChars} chars (limit ${limit}): ${copy.name}`
          : `Skill description is ${descChars} chars (limit ${limit}): ${copy.name}`,
        subtitle: isPluginCache
          ? `~${d.tier1.estimatedTokens} tok · plugin cache (read-only)`
          : `~${d.tier1.estimatedTokens} tok always loaded`,
        detail: isPluginCache
          ? `${shown} has a ${descChars}-character description${overSpec ? `, over the agentskills.io maximum of ${SPEC_MAX_DESCRIPTION_CHARS}` : ''}. This file is inside the read-only Claude plugin cache (overwritten by plugin updates) — do not edit it locally; report upstream to the plugin author or disable the plugin if unused.`
          : `${shown} has a ${descChars}-character description${overSpec ? `, over the agentskills.io maximum of ${SPEC_MAX_DESCRIPTION_CHARS}` : ''}. Harnesses load every auto-invocable skill description at startup. Keep it to what the skill does and when to use it, and move detail into the SKILL.md body.`,
        harness: null,
        harnessIds: Array.isArray(copy.harnessIds) ? [...copy.harnessIds] : [],
        path: copy.path,
        line: 1,
      });
    }

    const bodyLines = d.tier2.lines;
    if (
      lim.maxBodyLines !== false &&
      bodyLines > lim.maxBodyLines &&
      d.tier3.referencesFiles === 0 &&
      !(contentKey && seenMonoContent.has(contentKey))
    ) {
      if (contentKey) seenMonoContent.add(contentKey);
      const mirroredPluginCachePath =
        !isPluginCache && contentKey ? (pluginCachePathByContentKey.get(contentKey) || null) : null;
      items.push(
        buildMonolithicBodyFinding({
          copy,
          d,
          shown,
          h,
          isPluginCache,
          maxBodyLines: lim.maxBodyLines,
          mirroredPluginCachePath,
        })
      );
    }

    for (const ref of d.danglingReferences) {
      items.push({
        key: `skill-broken-reference:${h}:${keyHash(ref.link)}`,
        kind: 'skill-broken-reference',
        severity: 'error',
        title: `Broken link ${ref.link} in skill ${copy.name}`,
        subtitle: ref.reason === 'outside-skill' ? 'leaves the skill directory' : 'missing file',
        detail:
          ref.reason === 'outside-skill'
            ? `${shown}:${ref.line} links ${ref.link}, which resolves outside the skill directory. Keep references/ and scripts/ links inside the skill.`
            : `${shown}:${ref.line} links ${ref.link}, but that file does not exist. The agent cannot load it on demand. Add the file, fix the link, or mark an external/example path with <!-- hm-external -->.`,
        harness: null,
        path: copy.path,
        line: ref.line,
        brokenLink: redactSecretsText(ref.link),
        brokenReason: ref.reason,
      });
    }
  }

  if (lim.maxDiscoveryTokens !== false) {
    for (const h of budget?.harnesses || []) {
      const t = h.alwaysLoaded.skillDescriptionTokens;
      if (t <= lim.maxDiscoveryTokens) continue;
      const topSkill =
        (h.topOffenders?.alwaysLoaded || []).find(
          (o) => o.kind === 'skill-description' && o.path && !isReadOnlyPluginCachePath(o.path)
        ) ||
        (h.topOffenders?.alwaysLoaded || []).find((o) => o.kind === 'skill-description' && o.path);
      items.push({
        key: `skill-budget:discovery-tokens:${h.harnessId}`,
        kind: 'skill-budget',
        severity: 'warn',
        title: `Skill descriptions load ~${t} tokens at startup for ${h.harness} (limit ${lim.maxDiscoveryTokens})`,
        subtitle: `${h.alwaysLoaded.skillCount} auto-invocable skill(s)`,
        detail: `${h.harness} loads the descriptions of ${h.alwaysLoaded.skillCount} auto-invocable skill(s) at startup (~${t} tokens). Shorten the longest descriptions, set disable-model-invocation: true on skills you only run by name, or scope skills with paths:.`,
        harness: h.harnessId,
        path: null,
        line: null,
        ...(topSkill ? { candidateSkillPath: topSkill.path, candidateSkillName: topSkill.name } : {}),
      });
    }
  }

  /** @type {Set<string>} */
  const seenRuleFiles = new Set();
  for (const h of rulesBudget?.harnesses || []) {
    for (const f of h.files || []) {
      const fk = `${h.harnessId}:${normalizeFsPath(f.path)}`;
      if (seenRuleFiles.has(fk)) continue;
      seenRuleFiles.add(fk);
      if (lim.requireCursorGlobs && f.alwaysApply === true && (!Array.isArray(f.globs) || f.globs.length === 0)) {
        items.push({
          key: `skill-eager-load:cursor-always-apply:${keyHash(normalizeFsPath(f.path))}`,
          kind: 'skill-eager-load',
          severity: 'warn',
          title: `Cursor rule loads in every session: ${f.fileName}`,
          subtitle: `alwaysApply: true, no globs · ~${f.estimatedTokens} tok`,
          detail: `${displayPath(f.path)} sets alwaysApply: true with no globs, so Cursor adds it (~${f.estimatedTokens} tokens) to every request. Set alwaysApply: false and add globs, or give it a description so Cursor loads it on demand.`,
          harness: 'cursor',
          path: f.path,
          line: 1,
        });
      }
      if (!lim.allowStartupSkillImports && f.scope === 'import' && isSkillPath(f.path)) {
        items.push({
          key: `skill-eager-load:startup-import:${h.harnessId}:${keyHash(normalizeFsPath(f.path))}`,
          kind: 'skill-eager-load',
          severity: 'warn',
          title: `Startup @import loads a skill body for ${h.harness}: ${f.fileName}`,
          subtitle: `@import from ${f.importedFrom || 'startup file'} · ~${f.estimatedTokens} tok`,
          detail: `${f.importedFrom || 'A startup instruction file'} imports ${displayPath(f.path)}, so ${h.harness} loads the skill body (~${f.estimatedTokens} tokens) at startup instead of on demand. Remove the @import and let the harness load the skill when it is needed.`,
          harness: h.harnessId,
          path: f.path,
          line: 1,
        });
      }
    }
  }
  return items;
}

/**
 * Summarize lint items into counts and a CI exit code (`1` on errors, or on warnings with `strict`).
 *
 * @param {Array<{ severity: string }>} items
 * @param {{ strict?: boolean }} [opts]
 */
export function summarizeSkillLint(items, { strict = false } = {}) {
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const it of items) {
    if (it.severity === 'error') errors++;
    else if (it.severity === 'warn') warnings++;
    else info++;
  }
  const failed = errors > 0 || (strict && warnings > 0);
  return { total: items.length, errors, warnings, info, ok: !failed, exitCode: failed ? 1 : 0 };
}
