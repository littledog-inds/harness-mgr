// Post-update skill drift (#584): after hm installs or refreshes a skill, find the harness copies
// that still hold an older, unlinked version and either hint `hm skills sync <name>` or, with the
// opt-in `autoSyncSkills` config flag, relink them through the #583 Tier 2 resolver.
//
// Auto-sync only applies plans the resolver marks safe without confirmation: every replaced copy
// is identical to, or a strictly older semver than, the canonical copy. Equal-version, unversioned
// and newer copies may hold local edits, so they stay untouched and get a hint instead.
import { evaluateSkillOverridePin, rankSkillCopyRecords } from './skill-drift.js';
import { isShellSafeSkillName } from './doctor-tier3.js';
import { sanitizeText, stripAnsi, truncateVisible } from './text.js';

const MAX_NAME_CHARS = 64;

function skillKey(name) {
  return typeof name === 'string' ? name.trim().toLowerCase() : '';
}

/**
 * Printable, single-line text for hints and notices: terminal escapes are removed whole (payload
 * included), remaining control characters are dropped, and the result is capped at `max` display
 * cells on a grapheme boundary, so a cut never splits a surrogate pair or emoji cluster (#690).
 *
 * @param {unknown} text
 * @param {number} [max]
 */
export function cleanSkillNoticeText(text, max = MAX_NAME_CHARS) {
  // eslint-disable-next-line no-control-regex
  const clean = sanitizeText(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim();
  return stripAnsi(truncateVisible(clean, max));
}

const displayName = (/** @type {unknown} */ name) => cleanSkillNoticeText(name);

function displayVersion(v) {
  return typeof v === 'string' && v.trim() ? `v${v.trim().replace(/^v/i, '')}` : null;
}

/**
 * Canonical (highest-ranked physical) copy of every scanned skill, keyed by lowercase name.
 *
 * @param {any[]|null|undefined} skills
 * @returns {Map<string, { version: string|null, hash: string|null }>}
 */
export function snapshotSkillVersions(skills) {
  const out = new Map();
  for (const sk of Array.isArray(skills) ? skills : []) {
    const key = skillKey(sk?.name);
    if (!key || out.has(key)) continue;
    const top = rankSkillCopyRecords(sk)[0];
    out.set(key, { version: top?.version || null, hash: top?.hash || null });
  }
  return out;
}

/**
 * Names of skills whose canonical copy is new or changed (version or content) since `before`.
 *
 * @param {Map<string, { version: string|null, hash: string|null }>|null|undefined} before
 * @param {any[]|null|undefined} skills
 * @returns {string[]}
 */
export function findUpdatedSkillNames(before, skills) {
  if (!(before instanceof Map)) return [];
  const names = [];
  for (const [key, now] of snapshotSkillVersions(skills)) {
    const prev = before.get(key);
    if (!prev || prev.version !== now.version || prev.hash !== now.hash) names.push(key);
  }
  return names;
}

/**
 * Drifted, unpinned skills among `names` (all drifted skills when `names` is null).
 * A stale copy is an unlinked physical copy whose content differs from the canonical copy.
 *
 * @param {any[]|null|undefined} skills
 * @param {string[]|null} names
 * @param {Record<string, any>|null|undefined} pins `config.pinnedSkillOverrides`
 */
export function findSkillUpdateDrift(skills, names, pins) {
  const wanted = Array.isArray(names) ? new Set(names.map(skillKey).filter(Boolean)) : null;
  const out = [];
  for (const sk of Array.isArray(skills) ? skills : []) {
    if (sk?.duplicateStatus !== 'override') continue;
    if (wanted && !wanted.has(skillKey(sk.name))) continue;
    if (evaluateSkillOverridePin(sk, pins).suppressed) continue;
    const [canonical, ...rest] = rankSkillCopyRecords(sk);
    if (!canonical) continue;
    const stale = rest
      .filter((r) => !canonical.hash || r.hash !== canonical.hash)
      .map((r) => ({ scopeId: r.scopeId, version: r.version || null }));
    if (stale.length === 0) continue;
    out.push({
      name: sk.name,
      canonical: { scopeId: canonical.scopeId, version: canonical.version || null },
      stale,
      skill: sk,
    });
  }
  return out;
}

/**
 * `<skill> updated to vX.Y.Z — <scope> still on vA.B.C; run hm skills sync <skill>`
 *
 * @param {{ name: string, canonical: { version: string|null }, stale: Array<{ scopeId: string, version: string|null }> }} entry
 */
export function formatSkillUpdateHint(entry) {
  const name = displayName(entry?.name);
  const byVersion = new Map();
  for (const s of entry?.stale || []) {
    const v = displayVersion(s.version) || 'an unversioned copy';
    if (!byVersion.has(v)) byVersion.set(v, []);
    byVersion.get(v).push(displayName(s.scopeId) || 'custom');
  }
  const stale = [...byVersion].map(([v, scopes]) => `${scopes.join(', ')} still on ${v}`).join('; ');
  const target = displayVersion(entry?.canonical?.version);
  const cmd = `hm skills sync ${isShellSafeSkillName(entry?.name) ? name : '<name>'}`;
  return `${name} updated${target ? ` to ${target}` : ''} — ${stale}; run ${cmd}`;
}

/** Plan accepted for unattended apply: every replaced copy is identical or strictly older. */
function isSafeAutoPlan(plan) {
  if (plan?.status !== 'planned' || plan.needsConfirmation) return false;
  const targets = Array.isArray(plan.targets) ? plan.targets : [];
  return targets.length > 0 && targets.every((t) => t.identical || (t.olderVersion && !t.newerVersion));
}

/**
 * Relink strictly-older stale copies behind one #259 pre-mutation backup (`autoSyncSkills`).
 *
 * @param {Array<{ name: string, skill: any }>} entries from `findSkillUpdateDrift`
 * @param {{ plan?: Function, apply?: Function }} [deps] injectable for tests
 * @returns {Promise<{ backupId: string|null, synced: any[], refused: any[], failed: any[] }>}
 */
export async function autoSyncSkillDrift(entries, deps = {}) {
  let { plan, apply } = deps;
  if (!plan || !apply) {
    const fixers = await import('./doctor-fixers.js');
    plan = plan || fixers.planSkillDriftResolution;
    apply = apply || fixers.applySkillDriftResolutions;
  }
  const result = { backupId: null, synced: [], refused: [], failed: [] };
  const plans = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const p = plan({ kind: 'skill-override', key: `skill-override:${entry.name}`, skill: entry.skill }, { strategy: 'link' });
    if (isSafeAutoPlan(p)) {
      plans.push(p);
    } else if (p?.status === 'failed') {
      result.failed.push({ name: entry.name, error: p.error || p.reason || 'Planning failed' });
    } else {
      result.refused.push({
        name: entry.name,
        reason:
          p?.status === 'noop'
            ? 'Already in sync'
            : 'A copy is equal, unversioned or newer than the canonical copy; review it with hm skills sync',
      });
    }
  }
  if (plans.length === 0) return result;
  const applied = await apply(plans, { action: 'auto-sync-skills' });
  result.backupId = applied?.backupId || null;
  const results = Array.isArray(applied?.results) ? applied.results : [];
  results.forEach((r, i) => {
    // Results follow the order of `plans`; fall back to the plan when a result lacks the name.
    const name = r?.skillName || plans[i]?.skillName || 'unknown skill';
    if (r?.status === 'applied') result.synced.push({ name, backupId: r.backupId || null });
    else result.failed.push({ name, error: r?.error || 'Sync failed' });
  });
  return result;
}

/**
 * One activity-log `repair` record per auto-sync run that changed (or failed to change) a skill.
 * Never throws: `appendActivity` swallows its own errors and a failed import is ignored.
 *
 * @param {{ synced: any[], failed: any[], backupId: string|null }|null} autoSync
 * @param {{ source: 'cli'|'tui', durationMs: number, record?: Function }} opts
 */
async function recordAutoSyncActivity(autoSync, { source, durationMs, record }) {
  if (!autoSync || (autoSync.synced.length === 0 && autoSync.failed.length === 0)) return;
  try {
    const append = record || (await import('./activity-log.js')).appendActivity;
    const names = [...autoSync.synced, ...autoSync.failed].map((s) => displayName(s.name));
    append({
      action: 'repair',
      source,
      targets: names,
      outcome: autoSync.failed.length > 0 ? 'failed' : 'ok',
      durationMs,
      command: 'autoSyncSkills',
      summary: `Auto-synced ${autoSync.synced.length} skill(s) after an update${autoSync.backupId ? ` (backup: ${autoSync.backupId})` : ''}`,
      ...(autoSync.failed.length > 0 ? { error: autoSync.failed.map((f) => `${displayName(f.name)}: ${f.error}`).join('; ') } : {}),
    });
  } catch {
    // The activity log is best-effort.
  }
}

/**
 * Post-update check shared by the CLI and TUI: drift entries, hint lines, and the optional
 * auto-sync outcome. Skills that auto-sync resolved get no hint.
 *
 * @param {{ skills: any[], names: string[]|null, config?: any, deps?: any, source?: 'cli'|'tui' }} opts
 */
export async function runPostSkillUpdateCheck({ skills, names, config, deps, source = 'cli' }) {
  const drift = findSkillUpdateDrift(skills, names, config?.pinnedSkillOverrides);
  let autoSync = null;
  if (drift.length > 0 && config?.autoSyncSkills === true) {
    const started = Date.now();
    autoSync = await autoSyncSkillDrift(drift, deps);
    await recordAutoSyncActivity(autoSync, { source, durationMs: Date.now() - started, record: deps?.recordActivity });
  }
  const synced = new Set((autoSync?.synced || []).map((s) => skillKey(s.name)));
  const hints = drift.filter((d) => !synced.has(skillKey(d.name))).map(formatSkillUpdateHint);
  return {
    drift: drift.map(({ skill: _skill, ...rest }) => rest),
    hints,
    autoSync,
  };
}
