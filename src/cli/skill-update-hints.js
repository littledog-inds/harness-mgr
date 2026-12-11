// CLI side of post-update skill drift (#584): snapshot skill versions before a skill install,
// then report newly drifted harness copies (or auto-sync them when `autoSyncSkills` is on).
import { c, cErr } from '../ansi.js';
import { cleanSingleLine } from './shared.js';

/**
 * @param {any} target Discover item about to be installed
 * @param {{ scanSkills?: Function }} [deps]
 * @returns {Promise<Map<string, any>|null>} null when the target is not a skill
 */
export async function captureSkillSnapshot(target, deps = {}) {
  if (target?.discoverKind !== 'skill') return null;
  try {
    const [{ snapshotSkillVersions }, scan] = await Promise.all([
      import('../skill-update-drift.js'),
      deps.scanSkills ? deps.scanSkills : import('../ecosystem/skills.js').then((m) => m.scanSkills),
    ]);
    return snapshotSkillVersions(await scan());
  } catch {
    return null;
  }
}

/**
 * Run the post-update check after a successful skill install and print hints (text mode).
 * Never throws: a failed check must not turn a good install into a failure.
 *
 * @param {Map<string, any>|null} before
 * @param {{ isJson?: boolean, quiet?: boolean, scanSkills?: Function, loadConfig?: Function, deps?: any }} opts
 * @returns {Promise<{ hints: string[], drift: any[], autoSync: any }|null>}
 */
export async function reportPostSkillUpdate(before, opts = {}) {
  if (!before) return null;
  let report;
  try {
    const [mod, scan, load] = await Promise.all([
      import('../skill-update-drift.js'),
      opts.scanSkills ? opts.scanSkills : import('../ecosystem/skills.js').then((m) => m.scanSkills),
      opts.loadConfig ? opts.loadConfig : import('../config.js').then((m) => m.loadConfigReadOnly),
    ]);
    const skills = await scan();
    const names = mod.findUpdatedSkillNames(before, skills);
    if (names.length === 0) return { hints: [], drift: [], autoSync: null };
    report = await mod.runPostSkillUpdateCheck({ skills, names, config: await load(), deps: opts.deps });
  } catch (err) {
    if (!opts.isJson) console.error(cErr.yellow(`Skill drift check skipped: ${cleanSingleLine(err?.message || err)}`));
    return null;
  }
  if (!opts.isJson) {
    if (!opts.quiet) {
      for (const s of report.autoSync?.synced || []) {
        console.log(`${c.green('Auto-synced')} ${cleanSingleLine(s.name)} (autoSyncSkills${s.backupId ? `, backup: ${cleanSingleLine(s.backupId)}` : ''})`);
      }
    }
    for (const f of report.autoSync?.failed || []) {
      console.error(`${cErr.red('Auto-sync failed')} for ${cleanSingleLine(f.name)}: ${cleanSingleLine(f.error)}`);
    }
    for (const hint of report.hints) {
      if (opts.quiet) console.error(`${cErr.yellow('Hint:')} ${cleanSingleLine(hint)}`);
      else console.log(`${c.yellow('Hint:')} ${cleanSingleLine(hint)}`);
    }
  }
  return report;
}
