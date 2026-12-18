import {
  DEFAULT_CONFIG,
  loadConfig,
  loadConfigReadOnly,
  normalizeConfig,
  normalizeAdvisorDecisions,
  normalizeAdvisorSeenHarnesses,
  normalizeAdvisorVersion,
  saveConfig,
} from './config.js';
import { getAppVersion } from './app-version.js';
import { compareSemver } from './versions.js';
import { ADVISOR_CATALOG } from './advisor-catalog.js';
import {
  extractDetectedHarnessIds,
  getHarnessAdvisorCatalog,
  getPendingHarnessRecommendations,
} from './advisor-harnesses.js';

export { ADVISOR_CATALOG };

export {
  HARNESS_ADVISOR_CATALOG,
  applyHarnessRecommendations,
  evaluateHarnessRecommendation,
  extractDetectedHarnessIds,
  getAdvisorHarnessIds,
  getHarnessAdvisorCatalog,
  getPendingHarnessRecommendations,
} from './advisor-harnesses.js';
export {
  buildRedactedConfigDiffPreview,
  patchJsonConfig,
  patchTomlScalarConfig,
  readHarnessConfigSafe,
  scrubAdvisorSecretText,
} from './advisor-patchers.js';

export const ADVISOR_CATEGORIES = Object.freeze(['safety', 'workflow', 'ui', 'privacy']);
export const ADVISOR_DECISIONS = Object.freeze(['accepted', 'kept', 'dismissed']);
export const ADVISOR_SCOPES = Object.freeze(['hm', 'harnesses', 'all']);
const ADVISOR_DECISION_SET = new Set(ADVISOR_DECISIONS);
const ADVISOR_SCOPE_SET = new Set(ADVISOR_SCOPES);

/**
 * Normalize advisor scope filter (`hm` | `harnesses` | `all`).
 * @param {unknown} raw
 * @param {'hm' | 'harnesses' | 'all'} [fallback='all']
 * @returns {'hm' | 'harnesses' | 'all'}
 */
export function normalizeAdvisorScope(raw, fallback = 'all') {
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
    if (ADVISOR_SCOPE_SET.has(norm)) return /** @type {'hm' | 'harnesses' | 'all'} */ (norm);
  }
  return fallback;
}

/**
 * @typedef {'safety' | 'workflow' | 'ui' | 'privacy'} AdvisorCategory
 * @typedef {'accepted' | 'kept' | 'dismissed'} AdvisorDecisionKind
 * @typedef {{
 *   id: string,
 *   introducedIn: string,
 *   category: AdvisorCategory,
 *   configKey: string,
 *   recommendedValue: unknown,
 *   title: string,
 *   why: string,
 *   guidance?: Readonly<import('./guidance-schema.js').GuidanceProvenance>,
 *   applies: (config: import('./types.js').HmConfig, env?: Record<string, any>) => boolean,
 * }} AdvisorRecommendation
 * @typedef {AdvisorRecommendation & {
 *   currentValue: unknown,
 *   previousDecision: import('./types.js').AdvisorDecisionRecord | null,
 * }} PendingAdvisorRecommendation
 */

/**
 * Return the active catalog (default `ADVISOR_CATALOG`, or a validated override for tests).
 * @param {readonly AdvisorRecommendation[] | null | undefined} [customCatalog]
 * @returns {readonly AdvisorRecommendation[]}
 */
export function getAdvisorCatalog(customCatalog = null) {
  if (Array.isArray(customCatalog)) return customCatalog;
  return ADVISOR_CATALOG;
}

/**
 * Format a config value cleanly for CLI and TUI display.
 * @param {string} configKey
 * @param {unknown} value
 * @returns {string}
 */
export function formatAdvisorValue(configKey, value) {
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (configKey === 'autoBackupIntervalHours' && typeof value === 'number') return `${value}h`;
  if (value === null || value === undefined) return 'default';
  return String(value);
}

/**
 * Read the current value for a recommendation from a normalized config.
 * @param {import('./types.js').HmConfig} config
 * @param {AdvisorRecommendation} rec
 * @returns {unknown}
 */
export function getRecommendationCurrentValue(config, rec) {
  const cfg = normalizeConfig(config);
  if (rec && typeof rec.configKey === 'string' && Object.hasOwn(cfg, rec.configKey)) {
    return /** @type {Record<string, unknown>} */ (cfg)[rec.configKey];
  }
  return /** @type {Record<string, unknown>} */ (DEFAULT_CONFIG)[rec?.configKey];
}

/**
 * Compute pending recommendations for a config and runtime environment.
 *
 * @param {Record<string, unknown> | null | undefined} config
 * @param {Record<string, any>} [env]
 * @param {{
 *   onlyNewSinceLastReview?: boolean,
 *   includeDecided?: boolean,
 *   sinceVersion?: string | null,
 *   requireBaselineVersion?: boolean,
 *   catalog?: readonly AdvisorRecommendation[] | null,
 * }} [options]
 * @returns {PendingAdvisorRecommendation[]}
 */
export function getPendingRecommendations(config, env = process.env, options = {}) {
  const cfg = normalizeConfig(config);
  const catalog = getAdvisorCatalog(options.catalog);
  const decisions = normalizeAdvisorDecisions(cfg.advisorDecisions);
  const includeDecided = Boolean(options.includeDecided);
  const onlyNew = Boolean(options.onlyNewSinceLastReview);
  const sinceVersion = normalizeAdvisorVersion(
    options.sinceVersion !== undefined ? options.sinceVersion : cfg.advisorLastReviewedVersion
  );

  if (onlyNew && options.requireBaselineVersion && !sinceVersion) {
    return [];
  }

  /** @type {PendingAdvisorRecommendation[]} */
  const pending = [];
  for (const rec of catalog) {
    if (!rec || typeof rec.id !== 'string' || typeof rec.applies !== 'function') continue;
    const prevDecision = Object.hasOwn(decisions, rec.id) ? decisions[rec.id] : null;
    if (!includeDecided && prevDecision) continue;
    if (onlyNew && sinceVersion) {
      const cmp = compareSemver(rec.introducedIn, sinceVersion);
      if (cmp === null || cmp <= 0) continue;
    }
    let applicable = false;
    try {
      applicable = Boolean(rec.applies(cfg, env || {}));
    } catch {
      applicable = false;
    }
    if (!applicable) continue;
    pending.push({
      ...rec,
      currentValue: getRecommendationCurrentValue(cfg, rec),
      previousDecision: prevDecision,
    });
  }
  return pending;
}

/**
 * Compute structured advisor status for CLI `--json`, Preferences summary, and tests.
 *
 * @param {Record<string, unknown> | null | undefined} config
 * @param {Record<string, any>} [env]
 * @param {{
 *   onlyNewSinceLastReview?: boolean,
 *   includeDecided?: boolean,
 *   currentVersion?: string,
 *   catalog?: readonly AdvisorRecommendation[] | null,
 *   scope?: 'hm' | 'harnesses' | 'all',
 *   detectedHarnesses?: unknown,
 *   homeDir?: string,
 *   harnessCatalog?: readonly import('./advisor-harnesses.js').HarnessAdvisorRecommendation[] | null,
 * }} [options]
 */
export function getAdvisorStatus(config, env = process.env, options = {}) {
  const cfg = normalizeConfig(config);
  const catalog = getAdvisorCatalog(options.catalog);
  const harnessCatalog = getHarnessAdvisorCatalog(options.harnessCatalog);
  const scope = normalizeAdvisorScope(options.scope, 'all');
  const ignoredSet = new Set(
    (Array.isArray(cfg.ignoredHarnesses) ? cfg.ignoredHarnesses : [])
      .map((id) => String(id || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const detectedHarnesses = extractDetectedHarnessIds(options.detectedHarnesses).filter((id) => !ignoredSet.has(id));
  const currentVersion = normalizeAdvisorVersion(options.currentVersion) || getAppVersion();
  const decisions = normalizeAdvisorDecisions(cfg.advisorDecisions);
  const applicableAll = scope === 'harnesses' ? [] : getPendingRecommendations(cfg, env, { includeDecided: true, catalog });
  const pendingAll = scope === 'harnesses' ? [] : getPendingRecommendations(cfg, env, { includeDecided: false, catalog });
  const pendingNew =
    scope === 'harnesses'
      ? []
      : getPendingRecommendations(cfg, env, {
          onlyNewSinceLastReview: true,
          includeDecided: false,
          catalog,
        });
  const hmPending =
    scope === 'harnesses'
      ? []
      : getPendingRecommendations(cfg, env, {
          onlyNewSinceLastReview: Boolean(options.onlyNewSinceLastReview),
          includeDecided: Boolean(options.includeDecided),
          catalog,
        });
  const harnessEvalOpts = {
    homeDir: options.homeDir,
    harnessCatalog: options.harnessCatalog,
  };
  const evaluatedHarnesses =
    scope !== 'hm' && detectedHarnesses.length > 0
      ? getPendingHarnessRecommendations(cfg, detectedHarnesses, env, {
          ...harnessEvalOpts,
          includeDecided: true,
        })
      : [];
  const harnessSinceVersion = normalizeAdvisorVersion(cfg.advisorLastReviewedVersion || cfg.lastSeenVersion);
  const seenHarnessSet = new Set(Array.isArray(cfg.advisorSeenHarnesses) ? cfg.advisorSeenHarnesses : []);
  const isNewHarnessItem = (item) => {
    if (!harnessSinceVersion && seenHarnessSet.size === 0) return true;
    const cmp = harnessSinceVersion ? compareSemver(item.introducedIn, harnessSinceVersion) : null;
    return (cmp !== null && cmp > 0) || Boolean(item.newlyDetectedHarness);
  };
  const harnessPendingAll = evaluatedHarnesses.filter((item) => !item.previousDecision);
  const harnessPendingNew = harnessPendingAll.filter(isNewHarnessItem);
  const harnessPending =
    scope === 'hm' || detectedHarnesses.length === 0
      ? []
      : evaluatedHarnesses.filter((item) => {
          if (!options.includeDecided && item.previousDecision) return false;
          if (options.onlyNewSinceLastReview && !isNewHarnessItem(item)) return false;
          return true;
        });
  const combinedPending = [
    ...hmPending.map((rec) => ({ ...rec, kind: /** @type {'hm'} */ ('hm') })),
    ...harnessPending,
  ];
  return {
    scope,
    currentVersion,
    lastReviewedVersion: cfg.advisorLastReviewedVersion,
    noticeDismissedVersion: cfg.advisorNoticeDismissedVersion,
    seenHarnesses: cfg.advisorSeenHarnesses,
    detectedHarnesses,
    totalCatalog:
      scope === 'hm' ? catalog.length : scope === 'harnesses' ? harnessCatalog.length : catalog.length + harnessCatalog.length,
    hmCatalogCount: catalog.length,
    harnessCatalogCount: harnessCatalog.length,
    applicableCount: applicableAll.length + evaluatedHarnesses.length,
    pendingCount: pendingAll.length + harnessPendingAll.length,
    newSinceLastReviewCount: pendingNew.length + harnessPendingNew.length,
    hmPendingCount: pendingAll.length,
    harnessPendingCount: harnessPendingAll.length,
    harnessNewSinceLastReviewCount: harnessPendingNew.length,
    decidedCount: Object.keys(decisions).length,
    decisions,
    pending: hmPending,
    hmPending,
    harnessPending,
    combinedPending,
  };
}

/**
 * Determine whether the TUI should display a dismissible new-release or newly-installed-harness
 * advisor notice. Triggers when a newer release introduces unseen applicable recommendations
 * beyond `advisorLastReviewedVersion` (or `lastSeenVersion`), OR when a newly detected harness
 * unlocks unseen recommendations.
 *
 * @param {Record<string, unknown> | null | undefined} config
 * @param {Record<string, any>} [env]
 * @param {{
 *   currentVersion?: string,
 *   configExisted?: boolean,
 *   sinceVersion?: string | null,
 *   catalog?: readonly AdvisorRecommendation[] | null,
 *   detectedHarnesses?: unknown,
 *   homeDir?: string,
 *   harnessCatalog?: readonly import('./advisor-harnesses.js').HarnessAdvisorRecommendation[] | null,
 * }} [options]
 */
export function getAdvisorUpgradeNotice(config, env = process.env, options = {}) {
  if (options.configExisted === false) return null;
  const cfg = normalizeConfig(config);
  const currentVersion = normalizeAdvisorVersion(options.currentVersion) || getAppVersion();
  const dismissedCmp = cfg.advisorNoticeDismissedVersion
    ? compareSemver(cfg.advisorNoticeDismissedVersion, currentVersion)
    : null;
  const versionDismissed = dismissedCmp !== null && dismissedCmp >= 0;
  const baselineVersion =
    normalizeAdvisorVersion(options.sinceVersion) || cfg.advisorLastReviewedVersion || cfg.lastSeenVersion;
  const hasSeenBaseline = Boolean(baselineVersion) || (Array.isArray(cfg.advisorSeenHarnesses) && cfg.advisorSeenHarnesses.length > 0);
  if (!hasSeenBaseline) return null;

  const hmItems =
    !versionDismissed && baselineVersion
      ? getPendingRecommendations(cfg, env, {
          onlyNewSinceLastReview: true,
          sinceVersion: baselineVersion,
          requireBaselineVersion: true,
          catalog: options.catalog,
        })
      : [];

  const ignoredSet = new Set(
    (Array.isArray(cfg.ignoredHarnesses) ? cfg.ignoredHarnesses : [])
      .map((id) => String(id || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const detectedIds = extractDetectedHarnessIds(options.detectedHarnesses).filter((id) => !ignoredSet.has(id));
  const rawHarnessItems =
    detectedIds.length > 0
      ? getPendingHarnessRecommendations(cfg, detectedIds, env, {
          onlyNewSinceLastReview: true,
          sinceVersion: baselineVersion,
          requireBaselineVersion: true,
          homeDir: options.homeDir,
          harnessCatalog: options.harnessCatalog,
        })
      : [];
  const dismissedHarnesses = new Set(
    Array.isArray(cfg.advisorNoticeDismissedHarnesses) ? cfg.advisorNoticeDismissedHarnesses : []
  );
  // After dismissing a release/harness notice, only newly installed harnesses not yet seen or dismissed re-trigger.
  const harnessItems = versionDismissed
    ? rawHarnessItems.filter((item) => item.newlyDetectedHarness && !dismissedHarnesses.has(item.harnessId))
    : rawHarnessItems;

  const totalCount = hmItems.length + harnessItems.length;
  if (totalCount === 0) return null;

  const newlyDetectedHarnesses = [...new Set(harnessItems.filter((i) => i.newlyDetectedHarness).map((i) => i.harnessId))];
  const noun = totalCount === 1 ? 'setting' : 'settings';
  let context = `in v${currentVersion}`;
  if (!hmItems.length && newlyDetectedHarnesses.length) {
    const harnessCount = new Set(harnessItems.map((item) => item.harnessId)).size;
    context = harnessCount === 1 ? `for ${harnessItems[0].harnessName}` : `(${harnessCount} harnesses)`;
  }
  const summary = `${totalCount} new recommended ${noun} ${context}`;

  return {
    count: totalCount,
    version: currentVersion,
    baselineVersion,
    items: hmItems,
    harnessItems,
    newlyDetectedHarnesses,
    detectedHarnesses: detectedIds,
    summary,
    text: `${summary} — press W or run hm setup --new`,
  };
}

/**
 * Build a normalized next `advisorDecisions` map by merging updates into existing decisions.
 *
 * @param {Record<string, import('./types.js').AdvisorDecisionRecord>} existingDecisions
 * @param {Array<{ id: string, decision: AdvisorDecisionKind }>} updates
 * @param {string} version
 * @param {string} decidedAt
 */
export function buildAdvisorDecisionMap(existingDecisions, updates, version, decidedAt) {
  const base = normalizeAdvisorDecisions(existingDecisions);
  const next = { ...base };
  const safeVersion = normalizeAdvisorVersion(version) || getAppVersion();
  const safeAt = typeof decidedAt === 'string' && Number.isFinite(Date.parse(decidedAt))
    ? decidedAt
    : new Date().toISOString();
  for (const item of updates || []) {
    if (!item || typeof item.id !== 'string') continue;
    if (!ADVISOR_DECISION_SET.has(item.decision)) continue;
    Object.defineProperty(next, item.id, {
      value: { decision: item.decision, decidedAt: safeAt, version: safeVersion },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return normalizeAdvisorDecisions(next);
}

/**
 * Normalize flexible input (`PendingAdvisorRecommendation[]`, `Array<{ id, decision }>`,
 * or `Record<string, AdvisorDecisionKind>`) into canonical decision entries.
 *
 * @param {unknown} decisionsOrItems
 * @returns {Array<{ id: string, decision: AdvisorDecisionKind | 'skipped' }>}
 */
function normalizeDecisionInput(decisionsOrItems) {
  /** @type {Array<{ id: string, decision: AdvisorDecisionKind | 'skipped' }>} */
  const out = [];
  if (Array.isArray(decisionsOrItems)) {
    for (const entry of decisionsOrItems) {
      if (typeof entry === 'string') {
        out.push({ id: entry.trim().toLowerCase(), decision: 'accepted' });
      } else if (entry && typeof entry === 'object') {
        const rec = /** @type {Record<string, any>} */ (entry);
        const id = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : '';
        if (!id) continue;
        const decision = typeof rec.decision === 'string' ? rec.decision.trim().toLowerCase() : 'accepted';
        if (decision === 'skipped' || ADVISOR_DECISION_SET.has(decision)) {
          out.push({ id, decision: /** @type {AdvisorDecisionKind | 'skipped'} */ (decision) });
        }
      }
    }
    return out;
  }
  if (decisionsOrItems && typeof decisionsOrItems === 'object') {
    for (const [rawId, rawDecision] of Object.entries(decisionsOrItems)) {
      const id = rawId.trim().toLowerCase();
      const decision = typeof rawDecision === 'string' ? rawDecision.trim().toLowerCase() : '';
      if (!id) continue;
      if (decision === 'skipped' || ADVISOR_DECISION_SET.has(decision)) {
        out.push({ id, decision: /** @type {AdvisorDecisionKind | 'skipped'} */ (decision) });
      }
    }
  }
  return out;
}

/**
 * Pure planner computing config patch, diff records, and next advisor decision state
 * without performing any filesystem I/O.
 *
 * @param {Record<string, unknown>} config
 * @param {unknown} decisionsOrItems
 * @param {{
 *   version?: string,
 *   now?: Date | string,
 *   markReviewed?: boolean,
 *   catalog?: readonly AdvisorRecommendation[] | null,
 *   extraDecisions?: Array<{ id: string, decision: AdvisorDecisionKind }>,
 *   seenHarnesses?: readonly string[],
 * }} [options]
 */
export function planHmRecommendations(config, decisionsOrItems, options = {}) {
  const cfg = normalizeConfig(config);
  const catalog = getAdvisorCatalog(options.catalog);
  const byId = new Map(catalog.map((rec) => [rec.id, rec]));
  const version = normalizeAdvisorVersion(options.version) || getAppVersion();
  const decidedAt =
    options.now instanceof Date
      ? options.now.toISOString()
      : typeof options.now === 'string' && Number.isFinite(Date.parse(options.now))
        ? options.now
        : new Date().toISOString();

  const entries = normalizeDecisionInput(decisionsOrItems);
  /** @type {Record<string, unknown>} */
  const settingChanges = {};
  /** @type {Array<{ id: string, title: string, configKey: string, before: unknown, after: unknown }>} */
  const changes = [];
  /** @type {string[]} */
  const applied = [];
  /** @type {string[]} */
  const kept = [];
  /** @type {string[]} */
  const dismissed = [];
  /** @type {string[]} */
  const skipped = [];
  /** @type {Array<{ id: string, decision: AdvisorDecisionKind }>} */
  const persistedDecisions = [];

  for (const entry of entries) {
    const rec = byId.get(entry.id);
    if (!rec) continue;
    if (entry.decision === 'skipped') {
      skipped.push(rec.id);
      continue;
    }
    persistedDecisions.push({ id: rec.id, decision: entry.decision });
    if (entry.decision === 'accepted') {
      applied.push(rec.id);
      const before = getRecommendationCurrentValue(cfg, rec);
      if (before !== rec.recommendedValue) {
        settingChanges[rec.configKey] = rec.recommendedValue;
        changes.push({
          id: rec.id,
          title: rec.title,
          configKey: rec.configKey,
          before,
          after: rec.recommendedValue,
        });
      }
    } else if (entry.decision === 'kept') {
      kept.push(rec.id);
    } else if (entry.decision === 'dismissed') {
      dismissed.push(rec.id);
    }
  }

  for (const extra of Array.isArray(options.extraDecisions) ? options.extraDecisions : []) {
    if (extra && typeof extra.id === 'string' && ADVISOR_DECISION_SET.has(extra.decision)) {
      persistedDecisions.push({ id: extra.id.trim().toLowerCase(), decision: extra.decision });
    }
  }

  const nextDecisions = buildAdvisorDecisionMap(cfg.advisorDecisions, persistedDecisions, version, decidedAt);
  const shouldMarkReviewed = options.markReviewed === true || (options.markReviewed !== false && skipped.length === 0 && persistedDecisions.length > 0);
  const nextLastReviewedVersion = shouldMarkReviewed ? version : cfg.advisorLastReviewedVersion;
  const incomingSeen = Array.isArray(options.seenHarnesses) ? options.seenHarnesses : [];
  const nextSeenHarnesses =
    incomingSeen.length > 0
      ? normalizeAdvisorSeenHarnesses([...(cfg.advisorSeenHarnesses || []), ...incomingSeen])
      : cfg.advisorSeenHarnesses;
  const seenHarnessesChanged = JSON.stringify(nextSeenHarnesses) !== JSON.stringify(cfg.advisorSeenHarnesses || []);

  /** @type {Record<string, unknown>} */
  const configPatch = { ...settingChanges };
  if (persistedDecisions.length > 0) {
    configPatch.advisorDecisions = nextDecisions;
  }
  if (shouldMarkReviewed) {
    configPatch.advisorLastReviewedVersion = nextLastReviewedVersion;
    configPatch.advisorNoticeDismissedVersion = version;
  }
  if (seenHarnessesChanged) {
    configPatch.advisorSeenHarnesses = nextSeenHarnesses;
  }
  const nextConfig = normalizeConfig({ ...cfg, ...configPatch });
  return {
    configPatch,
    changes,
    applied,
    kept,
    dismissed,
    skipped,
    nextDecisions,
    nextLastReviewedVersion,
    nextSeenHarnesses,
    nextConfig,
    hasWrite: Object.keys(configPatch).length > 0,
  };
}

/**
 * Apply recommendation decisions and persist them atomically to `config.json`.
 *
 * @param {unknown} decisionsOrItems
 * @param {{
 *   configDir?: string,
 *   config?: Record<string, unknown>,
 *   dryRun?: boolean,
 *   version?: string,
 *   now?: Date | string,
 *   markReviewed?: boolean,
 *   catalog?: readonly AdvisorRecommendation[] | null,
 *   extraDecisions?: Array<{ id: string, decision: AdvisorDecisionKind }>,
 *   seenHarnesses?: readonly string[],
 *   loadLatestConfigFn?: () => Record<string, unknown>,
 *   saveConfigFn?: typeof saveConfig,
 * }} [opts]
 * @feature config-writes
 * @boundary Applies guided settings advisor recommendations and persists versioned decision metadata atomically via saveConfig().
 */
export function applyHmRecommendations(decisionsOrItems, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const baseCfg = opts.config
    ? normalizeConfig(opts.config)
    : dryRun
      ? loadConfigReadOnly({ configDir: opts.configDir })
      : loadConfig({ configDir: opts.configDir });

  const plan = planHmRecommendations(baseCfg, decisionsOrItems, {
    version: opts.version,
    now: opts.now,
    markReviewed: opts.markReviewed,
    catalog: opts.catalog,
    extraDecisions: opts.extraDecisions,
    seenHarnesses: opts.seenHarnesses,
  });

  if (dryRun || !plan.hasWrite) {
    return {
      ok: true,
      dryRun,
      wrote: false,
      applied: plan.applied,
      kept: plan.kept,
      dismissed: plan.dismissed,
      skipped: plan.skipped,
      changes: plan.changes,
      configPatch: plan.configPatch,
      config: plan.nextConfig,
    };
  }

  const writer = typeof opts.saveConfigFn === 'function' ? opts.saveConfigFn : saveConfig;
  const readLatest =
    typeof opts.loadLatestConfigFn === 'function'
      ? opts.loadLatestConfigFn
      : !opts.saveConfigFn
        ? () => loadConfigReadOnly({ configDir: opts.configDir })
        : null;
  const hasMergeableMetadata = Boolean(
    Array.isArray(plan.configPatch.advisorSeenHarnesses) ||
      plan.configPatch.advisorDecisions ||
      plan.configPatch.advisorLastReviewedVersion ||
      plan.configPatch.advisorNoticeDismissedVersion
  );
  let saveRes = null;
  if (readLatest && hasMergeableMetadata) {
    const decisionDelta = {};
    if (plan.configPatch.advisorDecisions && typeof plan.configPatch.advisorDecisions === 'object') {
      for (const [k, v] of Object.entries(plan.configPatch.advisorDecisions)) {
        if (!Object.hasOwn(baseCfg.advisorDecisions || {}, k) || JSON.stringify(baseCfg.advisorDecisions[k]) !== JSON.stringify(v)) {
          Object.defineProperty(decisionDelta, k, { value: v, enumerable: true, writable: true, configurable: true });
        }
      }
    }
    const incomingSeen = Array.isArray(opts.seenHarnesses)
      ? normalizeAdvisorSeenHarnesses(opts.seenHarnesses)
      : Array.isArray(plan.configPatch.advisorSeenHarnesses)
        ? plan.configPatch.advisorSeenHarnesses
        : [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const latest = normalizeConfig(readLatest());
      /** @type {Record<string, unknown>} */
      const patchToWrite = { ...plan.configPatch };
      /** @type {Record<string, unknown>} */
      const expectedFields = {};
      if (Array.isArray(plan.configPatch.advisorSeenHarnesses)) {
        expectedFields.advisorSeenHarnesses = latest.advisorSeenHarnesses;
        patchToWrite.advisorSeenHarnesses = normalizeAdvisorSeenHarnesses([
          ...(latest.advisorSeenHarnesses || []),
          ...incomingSeen,
        ]);
      }
      if (plan.configPatch.advisorDecisions && typeof plan.configPatch.advisorDecisions === 'object') {
        expectedFields.advisorDecisions = latest.advisorDecisions;
        const mergedDecisions = { ...normalizeAdvisorDecisions(latest.advisorDecisions) };
        for (const [k, v] of Object.entries(decisionDelta)) {
          Object.defineProperty(mergedDecisions, k, { value: v, enumerable: true, writable: true, configurable: true });
        }
        patchToWrite.advisorDecisions = normalizeAdvisorDecisions(mergedDecisions);
      }
      for (const verKey of ['advisorLastReviewedVersion', 'advisorNoticeDismissedVersion']) {
        if (verKey in patchToWrite) {
          expectedFields[verKey] = latest[verKey] ?? null;
          if (typeof patchToWrite[verKey] === 'string' && typeof latest[verKey] === 'string') {
            const cmp = compareSemver(latest[verKey], /** @type {string} */ (patchToWrite[verKey]));
            if (cmp !== null && cmp > 0) patchToWrite[verKey] = latest[verKey];
          }
        }
      }
      saveRes = writer(patchToWrite, { configDir: opts.configDir, expectedFields });
      if (saveRes?.ok || saveRes?.code !== 'ECONFLICT') break;
    }
  } else {
    saveRes = writer(plan.configPatch, { configDir: opts.configDir });
  }
  if (!saveRes || !saveRes.ok) {
    const failed = /** @type {{ error?: string, code?: string | null }} */ (saveRes || {});
    return {
      ok: false,
      dryRun: false,
      wrote: false,
      applied: plan.applied,
      kept: plan.kept,
      dismissed: plan.dismissed,
      skipped: plan.skipped,
      changes: plan.changes,
      configPatch: plan.configPatch,
      config: baseCfg,
      error: failed.error || 'Failed to save config',
      code: failed.code || null,
    };
  }

  return {
    ok: true,
    dryRun: false,
    wrote: true,
    applied: plan.applied,
    kept: plan.kept,
    dismissed: plan.dismissed,
    skipped: plan.skipped,
    changes: plan.changes,
    configPatch: plan.configPatch,
    config: saveRes.config || plan.nextConfig,
    configPath: saveRes.path || null,
  };
}

/**
 * Reset all persisted advisor decisions and review version markers via atomic `saveConfig()`.
 *
 * @param {{ configDir?: string, saveConfigFn?: typeof saveConfig }} [opts]
 * @feature config-writes
 * @boundary Clears persisted advisor decision state atomically via saveConfig().
 */
export function resetAdvisorDecisions(opts = {}) {
  const writer = typeof opts.saveConfigFn === 'function' ? opts.saveConfigFn : saveConfig;
  return writer(
    {
      advisorDecisions: {},
      advisorLastReviewedVersion: null,
      advisorNoticeDismissedVersion: null,
      advisorNoticeDismissedHarnesses: [],
      advisorSeenHarnesses: [],
    },
    { configDir: opts.configDir }
  );
}

/**
 * Persist dismissal of the new-release / newly-installed-harness advisor notice for `version`
 * without marking undecided harnesses as reviewed or discarding pending items.
 *
 * @param {string} version
 * @param {{
 *   configDir?: string,
 *   dismissedHarnesses?: readonly string[],
 *   existingDismissedHarnesses?: readonly string[],
 *   seenHarnesses?: readonly string[],
 *   existingSeenHarnesses?: readonly string[],
 *   loadLatestConfigFn?: () => Record<string, unknown>,
 *   saveConfigFn?: typeof saveConfig,
 * }} [opts]
 * @feature config-writes
 * @boundary Persists versioned dismissal of the settings advisor upgrade notice atomically via saveConfig().
 */
export function dismissAdvisorUpgradeNotice(version, opts = {}) {
  const safeVersion = normalizeAdvisorVersion(version) || getAppVersion();
  const writer = typeof opts.saveConfigFn === 'function' ? opts.saveConfigFn : saveConfig;
  const rawDismissed = Array.isArray(opts.dismissedHarnesses)
    ? opts.dismissedHarnesses
    : Array.isArray(opts.seenHarnesses)
      ? opts.seenHarnesses
      : [];
  const incomingDismissed = normalizeAdvisorSeenHarnesses(rawDismissed);
  const readLatest =
    typeof opts.loadLatestConfigFn === 'function'
      ? opts.loadLatestConfigFn
      : !opts.saveConfigFn
        ? () => loadConfigReadOnly({ configDir: opts.configDir })
        : null;

  if (readLatest) {
    let saveRes = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const latest = normalizeConfig(readLatest());
      /** @type {Record<string, unknown>} */
      const patch = { advisorNoticeDismissedVersion: safeVersion };
      /** @type {Record<string, unknown>} */
      const expectedFields = { advisorNoticeDismissedVersion: latest.advisorNoticeDismissedVersion ?? null };
      if (typeof latest.advisorNoticeDismissedVersion === 'string') {
        const cmp = compareSemver(latest.advisorNoticeDismissedVersion, safeVersion);
        if (cmp !== null && cmp > 0) patch.advisorNoticeDismissedVersion = latest.advisorNoticeDismissedVersion;
      }
      if (incomingDismissed.length > 0) {
        expectedFields.advisorNoticeDismissedHarnesses = latest.advisorNoticeDismissedHarnesses;
        patch.advisorNoticeDismissedHarnesses = normalizeAdvisorSeenHarnesses([
          ...(latest.advisorNoticeDismissedHarnesses || []),
          ...incomingDismissed,
        ]);
      }
      saveRes = writer(patch, { configDir: opts.configDir, expectedFields });
      if (saveRes?.ok || saveRes?.code !== 'ECONFLICT') break;
    }
    return saveRes;
  }

  /** @type {Record<string, unknown>} */
  const patch = { advisorNoticeDismissedVersion: safeVersion };
  if (incomingDismissed.length > 0) {
    const existing = Array.isArray(opts.existingDismissedHarnesses)
      ? opts.existingDismissedHarnesses
      : Array.isArray(opts.existingSeenHarnesses)
        ? opts.existingSeenHarnesses
        : [];
    patch.advisorNoticeDismissedHarnesses = normalizeAdvisorSeenHarnesses([...existing, ...incomingDismissed]);
  }
  return writer(patch, { configDir: opts.configDir });
}
