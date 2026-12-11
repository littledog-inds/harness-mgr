// TUI side of post-update skill drift (#584). Every ecosystem refresh compares the canonical
// skill versions before and after; a new or changed skill (a Discover install, or a
// `.skill-lock.json` refresh that brought a newer canonical copy) that left stale harness copies
// raises a warn notice, or is auto-synced when `config.autoSyncSkills` is on.
import { findUpdatedSkillNames, runPostSkillUpdateCheck, snapshotSkillVersions } from '../skill-update-drift.js';

/**
 * @param {{
 *   state: any,
 *   setNotice: (level: string, text: string) => void,
 *   refreshAfterMutation?: (target?: any) => Promise<any>,
 *   deps?: any,
 * }} core
 */
export function createSkillUpdateWatcher(core) {
  /** Canonical versions at the last checked refresh; null until the first scan lands. */
  let baseline = null;
  let running = null;
  let pending = false;

  async function check(skills, names) {
    try {
      const report = await runPostSkillUpdateCheck({ skills, names, config: core.state?.config, deps: core.deps, source: 'tui' });
      const synced = report.autoSync?.synced || [];
      const failed = report.autoSync?.failed || [];
      for (const hint of report.hints) core.setNotice('warn', hint);
      if (failed.length > 0) {
        core.setNotice('error', `Skill auto-sync failed for ${failed.map((f) => f.name).join(', ')}: ${failed[0].error}`);
      }
      if (synced.length > 0) {
        const backup = report.autoSync?.backupId ? ` (backup: ${report.autoSync.backupId})` : '';
        core.setNotice('ok', `Auto-synced ${synced.map((s) => s.name).join(', ')} to the updated skill${backup}`);
        if (core.refreshAfterMutation) await core.refreshAfterMutation({ kind: 'bucket', bucket: 'ecosystem', name: 'Ecosystem' });
      }
      return report;
    } catch (err) {
      core.setNotice('warn', `Skill drift check skipped: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * Call after every ecosystem scan lands. The first scan only records the baseline, so starting
   * the TUI never reports drift that no update caused. A scan that lands while a check runs is
   * re-checked against the same baseline when that check ends.
   *
   * @param {any} nextEco ecosystem snapshot after the refresh
   * @returns {Promise<any>|null} the check (for tests), or null when nothing changed
   */
  function onEcosystemRefreshed(nextEco) {
    if (!Array.isArray(nextEco?.skills)) return null;
    if (baseline === null) {
      baseline = snapshotSkillVersions(nextEco.skills);
      return null;
    }
    if (running) {
      pending = true;
      return null;
    }
    const names = findUpdatedSkillNames(baseline, nextEco.skills);
    baseline = snapshotSkillVersions(nextEco.skills);
    if (names.length === 0) return null;
    const run = check(nextEco.skills, names).finally(() => {
      running = null;
      if (pending) {
        pending = false;
        onEcosystemRefreshed(core.state?.ecosystem);
      }
    });
    running = run;
    return run;
  }

  return { onEcosystemRefreshed };
}
