// Invariants for the Fuzz Monkey downlevel QA runner (#680). Pure functions over what the runner observed:
// `hm status --json` harness entries before and after an update, PATH probes of each command,
// user-file digests, and `hm backup list --json` snapshots. Each returns violations
// `{ id, kind, command, detail }`; an empty list means the step held.

import { compareSemver } from '../../src/versions.js';
import {
  DOCUMENTED_NO_LATEST_REASONS,
  checkPrerequisiteChainActionability,
  checkSeededDownlevelActionability,
} from './fuzz-monkey-oracle.mjs';

export { DOCUMENTED_NO_LATEST_REASONS, checkPrerequisiteChainActionability, checkSeededDownlevelActionability };

/** Harness entries from `hm status --json` (an array, or `{ harnesses }`), by id. */
export function statusById(json) {
  const list = Array.isArray(json) ? json : Array.isArray(json?.harnesses) ? json.harnesses : [];
  return new Map(list.filter((h) => h && typeof h.id === 'string').map((h) => [h.id, h]));
}

/** True when `hm status` would let `hm update` change this harness. */
export function isUpdatable(entry) {
  return Boolean(entry?.installed && !entry.ignored && !entry.pinnedVersion && entry.updateStatus === 'outdated' && entry.updateAction?.cmd);
}

const ver = (v) => (typeof v === 'string' && /^\d+\.\d+\.\d+/.test(v) ? v : null);
const dupCount = (e) => (Array.isArray(e?.duplicates) ? e.duplicates.length : 0);

/**
 * Check one harness after `hm update` claimed (`claimedOk`) or denied success for it.
 *
 * @param {{ id: string, before: any, after: any, claimedOk: boolean | null, target: string, command: string }} o
 */
export function checkHarnessUpdate({ id, before, after, claimedOk, target, command }) {
  const out = [];
  const v = (vid, detail) => out.push({ id: vid, kind: 'harness', item: id, command, detail });
  const was = ver(before?.installedVersion);
  const now = ver(after?.installedVersion);
  if (claimedOk === true) {
    if (!after?.installed) v('update-lost-install', `${id} is no longer installed after hm reported a successful update`);
    else if (!now) v('update-lost-version', `${id} reports no version after hm reported a successful update`);
    else if (was && compareSemver(was, target) < 0) {
      // It was outdated: success means it reached the target.
      if (compareSemver(now, was) <= 0) v('update-silent-noop', `${id} stayed at ${was} after hm reported a successful update`);
      else if (now !== target) v('update-wrong-version', `${id} moved from ${was} to ${now}, expected ${target}`);
    } else if (was && compareSemver(now, was) < 0) {
      v('update-regressed', `${id} went back from ${was} to ${now} after hm reported a successful update`);
    }
    // `activePath` names a scanned binary even off PATH; only `inPath` means the user can run it.
    if (after?.installed && after.inPath !== true) v('update-off-path', `${id} is not on PATH after the update`);
    if (dupCount(after) > dupCount(before)) v('update-dual-install', `${id} has ${dupCount(after)} shadowed copies after the update (was ${dupCount(before)})`);
  } else if (claimedOk === false && was && now && compareSemver(now, was) > 0 && now === target && dupCount(after) <= dupCount(before)) {
    v('update-false-failure', `hm reported a failed update for ${id}, but it moved from ${was} to ${now}`);
  }
  return out;
}

const matchesDroppedPm = (cmd, ownPm, isWin) =>
  Boolean(ownPm) && (isWin ? String(cmd).toLowerCase() === ownPm.toLowerCase() : String(cmd) === ownPm);

const normalizeDroppedPmMap = (droppedPms) => {
  const map = new Map();
  if (droppedPms instanceof Map) {
    for (const [k, v] of droppedPms.entries()) {
      if (typeof k === 'string' && k && typeof v === 'string' && v) map.set(k, v);
    }
    return map;
  }
  if (droppedPms && typeof droppedPms === 'object') {
    for (const [k, v] of Object.entries(droppedPms)) {
      if (k && typeof v === 'string' && v) map.set(k, v);
    }
  }
  return map;
};

/**
 * `hm update --all`: every harness that was seeded downlevel (derived non-circularly from
 * `seededVersions` when provided, never trusting hm's own `outdated` flag) must report outdated,
 * expose either an executable `updateAction` or actionable `updateGuidance`, appear in `results`
 * (or `manualTargets`), and hold up under `checkHarnessUpdate`.
 *
 * @param {{ json: any, code: number | null, before: Map<string, any>, after: Map<string, any>, target: string, seeded: Set<string>, seededVersions?: Map<string, string> | Array<{ id: string, from: string }>, isCommandAvailable?: ((cmd: string) => boolean) | null, droppedPms?: Map<string, string> | Record<string, string> | null, platform?: string }} o
 */
export function checkUpdateAll({ json, code, before, after, target, seeded, seededVersions = null, isCommandAvailable = null, droppedPms = null, platform = process.platform }) {
  const command = 'hm update --all';
  const isWin = platform === 'win32';
  const out = [];
  const results = Array.isArray(json?.results) ? json.results : null;
  if (!results) return [{ id: 'update-bad-json', kind: 'harness', item: '', command, detail: `hm update --all --json exited ${code} without a results array` }];
  if (results.some((r) => typeof r?.id !== 'string' || !r.id || typeof r.ok !== 'boolean')) {
    return [{ id: 'update-bad-json', kind: 'harness', item: '', command, detail: 'hm update --all returned a result without an id or a boolean ok' }];
  }
  const seededMap = seededVersions instanceof Map
    ? seededVersions
    : Array.isArray(seededVersions)
      ? new Map(seededVersions.filter((s) => s?.id && s?.from).map((s) => [s.id, s.from]))
      : null;

  // Non-circular check: derive expected outdated harnesses from seeded versions vs target.
  if (seededMap && seededMap.size > 0) {
    const statusList = [...before.values()];
    const droppedPmMap = normalizeDroppedPmMap(droppedPms);
    const activeList = [];
    for (const [id, from] of seededMap.entries()) {
      const ownPm = droppedPmMap.get(id);
      if (ownPm && typeof isCommandAvailable === 'function') {
        const allowOwnPm = (cmd) => isCommandAvailable(cmd) || matchesDroppedPm(cmd, ownPm, isWin);
        out.push(
          ...checkSeededDownlevelActionability({
            seeded: [{ id, kind: 'harness', from, target }],
            statusJson: { harnesses: statusList },
            target,
            isCommandAvailable: allowOwnPm,
            platform,
            command,
          })
        );
      } else {
        activeList.push({ id, kind: 'harness', from, target });
      }
    }
    if (activeList.length > 0) {
      out.push(...checkSeededDownlevelActionability({ seeded: activeList, statusJson: { harnesses: statusList }, target, isCommandAvailable, platform, command }));
    }
  }

  // `manualTargets` is for harnesses with no update command; an updatable one must be in `results`.
  const reported = new Set(results.map((r) => r?.id));
  const manual = new Set(Array.isArray(json.manualTargets) ? json.manualTargets.map((row) => row?.id) : []);
  const checkIds = new Set([...(seeded || []), ...(seededMap ? seededMap.keys() : [])]);
  for (const id of checkIds) {
    const entry = before.get(id);
    if (!entry) continue;
    const seededFrom = seededMap?.get(id) || null;
    const expectedOutdatedBySeed = Boolean(
      seededFrom &&
      !Object.hasOwn(DOCUMENTED_NO_LATEST_REASONS, id) &&
      compareSemver(seededFrom, target) === -1
    );
    const shouldUpdate = expectedOutdatedBySeed
      ? Boolean(entry.installed && !entry.ignored && !entry.pinnedVersion)
      : Boolean(entry.installed && !entry.ignored && !entry.pinnedVersion && entry.updateStatus === 'outdated');
    if (!shouldUpdate) continue;
    if (!entry.updateAction?.cmd && !manual.has(id)) {
      out.push({ id: 'update-skipped-manual', kind: 'harness', item: id, command, detail: `${id} needs a manual update but hm did not list it` });
    }
    if (entry.updateAction?.cmd && !reported.has(id)) {
      out.push({ id: 'update-skipped-outdated', kind: 'harness', item: id, command, detail: `${id} was outdated (${entry.installedVersion || seededFrom} -> ${entry.latestVersion || target}) but hm update --all skipped it` });
    }
  }
  for (const r of results) {
    out.push(...checkHarnessUpdate({ id: r.id, before: before.get(r.id), after: after.get(r.id), claimedOk: r.ok === true, target, command }));
  }
  // The sandbox blocks registry traffic. A utility, LSP or MCP check can therefore fail even when
  // every seeded harness updated successfully. Local app scans must still complete.
  const incomplete = json.incomplete === true && Array.isArray(json.failedKinds) && json.failedKinds.length > 0 &&
    json.failedKinds.every((kind) => kind === 'utility' || kind === 'lsp' || kind === 'mcp');
  const ok = results.every((r) => r.ok) && !incomplete;
  if ((json.incomplete === true) !== incomplete || json.ok !== ok || code !== (ok ? 0 : 1)) {
    out.push({ id: 'update-exit-mismatch', kind: 'harness', item: '', command, detail: `hm update --all exited ${code} with ok=${json.ok} and ${results.filter((r) => !r.ok).length} failed results` });
  }
  return out;
}

/**
 * `hm update <id>` for one harness.
 *
 * @param {{ id: string, json: any, code: number | null, before: any, after: any, target: string }} o
 */
export function checkUpdateOne({ id, json, code, before, after, target }) {
  const command = 'hm update <id>';
  if (!before?.installed) {
    // Not installed: hm must say so and change nothing.
    return code === 0 ? [{ id: 'update-missing-success', kind: 'harness', item: id, command, detail: `hm update ${id} exited 0 for a harness that is not installed` }] : [];
  }
  if (typeof json?.ok !== 'boolean') {
    return [{ id: 'update-bad-json', kind: 'harness', item: id, command, detail: `hm update ${id} returned no boolean ok` }];
  }
  const claimedOk = json.ok;
  if (json.ok !== (code === 0)) {
    return [{ id: 'update-exit-mismatch', kind: 'harness', item: id, command, detail: `hm update ${id} exited ${code} but its JSON says ok: ${json.ok}` }];
  }
  const out = checkHarnessUpdate({ id, before, after, claimedOk, target, command });
  // Nothing to do (up to date, managed, manual): success is fine only if nothing was promised.
  if (claimedOk && !isUpdatable(before) && before.updateStatus === 'outdated') {
    out.push({ id: 'update-manual-success', kind: 'harness', item: id, command, detail: `hm update ${id} reported success, but ${id} has no automated update command` });
  }
  return out;
}

/**
 * A command on PATH after an install or update: the first copy must answer `--version` with the
 * target, and an update must not add a second copy (a shadowed install).
 *
 * @param {{ item: string, kind: string, bin: string, before: { count: number }, after: { count: number, version: string | null }, target: string, command: string }} o
 */
export function checkCommandOnPath({ item, kind, bin, before, after, target, command }) {
  const out = [];
  if (after.count === 0) out.push({ id: 'install-not-on-path', kind, item, command, detail: `${bin} is not on PATH after ${command}` });
  else if (after.version !== target) out.push({ id: 'reinstall-stale-version', kind, item, command, detail: `${bin} on PATH reports ${after.version || 'no version'}, expected ${target}` });
  if (after.count > Math.max(1, before.count)) out.push({ id: 'reinstall-dual-install', kind, item, command, detail: `${bin} is on PATH ${after.count} times after ${command} (was ${before.count})` });
  return out;
}

/**
 * User files hm must never change: same set of paths, same digests.
 *
 * @param {Record<string, string>} before path label -> digest
 * @param {Record<string, string>} after
 * @param {string} command
 */
export function checkUserFiles(before, after, command) {
  const changed = Object.keys(before).filter((k) => before[k] !== after[k]);
  return changed.length ? [{ id: 'user-config-changed', kind: 'config', item: '', command, detail: `${command} changed user files: ${changed.slice(0, 5).join(', ')}` }] : [];
}

/**
 * User MCP wiring that must survive every step: the `keep-me` server in each harness config, still
 * running the seeded `node keep.js`.
 *
 * @param {{ claude: string, codex: string, gemini: string }} texts raw config texts ('' when missing)
 * @param {string} command
 */
export function checkMcpWiring(texts, command) {
  const lost = [];
  const json = (t) => {
    try {
      return JSON.parse(t);
    } catch {
      return null;
    }
  };
  const runsKeep = (e) => e?.command === 'node' && Array.isArray(e.args) && e.args.length === 1 && e.args[0] === 'keep.js';
  if (!runsKeep(json(texts.claude)?.mcpServers?.['keep-me'])) lost.push('claude');
  if (!runsKeep(tomlKeepMe(texts.codex || ''))) lost.push('codex');
  if (!runsKeep(json(texts.gemini)?.mcpServers?.['keep-me'])) lost.push('gemini');
  return lost.length ? [{ id: 'mcp-wiring-lost', kind: 'mcp', item: 'keep-me', command, detail: `the user MCP server keep-me is gone or changed in ${lost.join(', ')}` }] : [];
}

/** `command` and `args` of the `[mcp_servers.keep-me]` table in a Codex config.toml (simple values only). */
export function tomlKeepMe(text) {
  const lines = String(text).split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*\[mcp_servers\.(?:keep-me|"keep-me"|'keep-me')\]\s*$/.test(l));
  if (start < 0) return null;
  const out = {};
  for (const line of lines.slice(start + 1)) {
    if (/^\s*\[/.test(line)) break;
    const cmd = /^\s*command\s*=\s*["']([^"']*)["']\s*$/.exec(line);
    if (cmd) out.command = cmd[1];
    const args = /^\s*args\s*=\s*\[(.*)\]\s*$/.exec(line);
    if (args) out.args = [...args[1].matchAll(/["']([^"']*)["']/g)].map((m) => m[1]);
  }
  return out;
}

/**
 * A mutating command that reported success must have recorded a #259 pre-mutation snapshot.
 *
 * @param {{ before: any[], after: any[], trigger: string, command: string, kind: string, item?: string }} o
 */
export function checkBackupRecorded({ before, after, trigger, command, kind, item = '' }) {
  const seen = new Set((before || []).map((s) => s?.id));
  const fresh = (after || []).filter((s) => s && !seen.has(s.id) && s.trigger === trigger);
  return fresh.length ? [] : [{ id: 'backup-missing', kind, item, command, detail: `${command} changed the install but recorded no ${trigger} snapshot` }];
}

/**
 * After `hm skills sync --all` succeeded, every copy of a drifted skill must be byte-identical to
 * the seeded copy with the highest version (not just carry its version line).
 *
 * @param {{ name: string, copies: { scope: string, text: string | null }[] }} skill observed copies
 * @param {string} expectedVersion
 * @param {string} expectedText the full SKILL.md of the highest-version copy
 */
export function checkSkillConverged(skill, expectedVersion, expectedText) {
  const command = 'hm skills sync --all';
  const missing = skill.copies.filter((c) => c.text === null).map((c) => c.scope);
  if (missing.length) return [{ id: 'skill-copy-lost', kind: 'skill', item: skill.name, command, detail: `${skill.name} lost its copy in ${missing.join(', ')}` }];
  const stale = skill.copies.filter((c) => c.text !== expectedText).map((c) => c.scope);
  return stale.length ? [{ id: 'skill-drift-remains', kind: 'skill', item: skill.name, command, detail: `${skill.name} copies in ${stale.join(', ')} do not match the ${expectedVersion} copy after sync` }] : [];
}

/** The highest version among a skill's seeded copies. */
export function maxVersion(versions) {
  return [...versions].sort((a, b) => compareSemver(b, a))[0] || null;
}
