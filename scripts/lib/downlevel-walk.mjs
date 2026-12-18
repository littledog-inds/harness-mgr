// One round of the Fuzz Monkey downlevel QA runner (#680): build a fresh sandbox, seed it downlevel, walk
// the plan's update and management commands against the real `hm` CLI, check every invariant after
// every step, and destroy the sandbox whatever happened. Stops at the first failing step so the
// walk can be shrunk.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findIdentityLeaks } from '../e2e-lifecycle-smoke.mjs';
import { GENERIC_ACCOUNTS } from './bug-filer.mjs';
import { checkCommandInvariants } from './fuzz-monkey-oracle.mjs';
import { CANARY, NODE_LTS_TARGET, hostManifest, runHm, sandboxCommandAvailable, setShimFaults } from './fuzz-monkey-sandbox.mjs';
import { NATIVE_LINUX_PM_BINS } from './fuzz-monkey-shim-runtime.mjs';
import { PM_PROFILES } from './downlevel-plan.mjs';
import { checkBackupRecorded, checkCommandOnPath, checkMcpWiring, checkSeededDownlevelActionability, checkSkillConverged, checkUpdateAll, checkUpdateOne, checkUserFiles, isUpdatable, maxVersion, statusById } from './downlevel-oracle.mjs';
import { configDigest, createDownlevelSandbox, destroySandbox, digestFiles, ownsInstall, probeBin, readMcpConfigs, readSkillCopies, seedEnvironment, skillText } from './downlevel-sandbox.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Harnesses whose config files the sandbox seeds (see createFuzzMonkeySandbox).
const CONFIGURED_HARNESSES = new Set(['claude', 'codex', 'gemini']);

/** This account's name as a leak needle, unless it is a generic CI/container account. */
function leakUser() {
  try {
    const u = os.userInfo().username;
    return GENERIC_ACCOUNTS.has(String(u).toLowerCase()) ? '' : u;
  } catch {
    return '';
  }
}

/** The command a walk step runs, for labels and fingerprints (ids and versions stay out of it). */
export const STEP_COMMANDS = Object.freeze({
  'update-all': 'hm update --all',
  'update-one': 'hm update <id>',
  reinstall: 'hm install <id> --force',
  status: 'hm status',
  discover: 'hm discover',
  doctor: 'hm doctor',
  fix: 'hm doctor --fix',
  sync: 'hm skills sync --all',
  install: 'hm install <id>',
  uninstall: 'hm uninstall <id>',
  backup: 'hm backup create',
  undo: 'hm backup restore <latest>',
});

// Check both the reported path and its resolved target before allowing an update.
export function updateGuard(status, root, item, command) {
  const list = Array.isArray(status.json) ? status.json : status.json?.harnesses;
  if (status.code !== 0 || !Array.isArray(list) || !list.length ||
      list.some((h) => typeof h?.id !== 'string' || typeof h.installed !== 'boolean') ||
      (item && !list.some((h) => h.id === item))) {
    return { id: 'status-failed', kind: 'cli', item: item || '', command: 'hm status', detail: 'pre-update status did not return a usable harness list' };
  }
  const outside = list.filter((h) => {
    if (!h.installed || (item && h.id !== item)) return false;
    try {
      if (!path.isAbsolute(h.activePath) || !path.resolve(h.activePath).startsWith(root + path.sep)) return true;
      return !fs.realpathSync(h.activePath).startsWith(fs.realpathSync(root) + path.sep);
    } catch {
      return true;
    }
  });
  if (!outside.length) return null;
  const ids = outside.map((h) => h.id).join(',');
  return { id: 'host-harness-visible', kind: 'harness', item: ids, command, detail: `cannot verify a sandbox path for installed harnesses (${ids}); the update was not run` };
}

/**
 * Run one plan in a brand-new sandbox.
 *
 * @param {any} plan
 * @param {{ keep?: boolean, log?: (line: string) => void, parent?: string }} [opts]
 */
export async function runDownlevelPlan(plan, { keep = false, log = () => {}, parent } = {}) {
  const runStarted = Date.now();
  const sb = createDownlevelSandbox(plan, { parent });
  const hostBefore = hostManifest();
  const expectedDirs = [path.dirname(process.execPath), path.dirname(fs.realpathSync(process.execPath)), ROOT, sb.top];
  const redact = (text) => String(text).replaceAll(sb.top, '<sandbox>').replaceAll(os.homedir(), '~');
  /** @type {any[]} */
  const violations = [];
  const steps = [];
  const upgraded = [];
  const freshInstalled = [];
  let seed = { seeded: [], skipped: [], foreignSeeded: [] };
  let teardown = { ok: true, residue: null };
  try {
    const disc = await runHm(sb, ['discover', '--limit', 'all', '--json']);
    // Without the catalog nothing can be seeded, and an empty round would pass without testing.
    if (disc.code !== 0 || !Array.isArray(disc.json) || disc.json.length === 0) {
      throw new Error(`setup: hm discover --json exited ${disc.code} without a catalog`);
    }
    const seededEnv = await seedEnvironment(sb, plan, disc.json);
    seed = seededEnv;
    // Scripted plans (tests, hand-written tapes) may arm package-manager faults; seeded plans never do.
    if (plan.faults && Object.keys(plan.faults).length) setShimFaults(sb, plan.faults);
    const userBefore = digestFiles(seededEnv.userFiles);
    const binsOf = (id) => seededEnv.specs.get(id)?.bins || [];
    const kindOf = (id) => seededEnv.specs.get(id)?.kind || 'item';
    const harnessIds = new Set(seededEnv.seeded.filter((s) => s.kind === 'harness').map((s) => s.id));
    // Track current seeded downlevel versions for non-circular update/actionability assertions (#723).
    const seededHarnessVersions = new Map(
      seededEnv.seeded.filter((s) => s.kind === 'harness').map((s) => [s.id, s.from])
    );
    const keptPms = new Set(PM_PROFILES[plan.env.profile]?.pms || []);
    const isDroppedPm = (pm) => Boolean(pm) && !keptPms.has(pm) && !NATIVE_LINUX_PM_BINS.has(pm);
    const droppedHarnessPms = new Map(
      seededEnv.seeded
        .filter((s) => s.kind === 'harness' && isDroppedPm(s.pm))
        .map((s) => [s.id, s.pm])
    );
    // Establish the baseline before any walk command can change a seeded version.
    const baseline = await runHm(sb, ['status', '--json']);
    const startingStatus = statusById(baseline.json);
    for (const h of seededEnv.seeded.filter((entry) => entry.kind === 'harness')) {
      const seen = startingStatus.get(h.id);
      if (baseline.code !== 0 || !seen?.installed || seen.installedVersion !== h.from) {
        violations.push({ step: -1, action: 'seed', id: 'seed-version-mismatch', kind: 'harness', item: h.id,
          command: 'hm status', detail: `expected ${h.id}@${h.from} after seeding, observed ${seen?.installedVersion || 'no version'}` });
      }
    }
    if (baseline.code === 0 && baseline.json) {
      const isCmdAvail = sandboxCommandAvailable(sb);
      const seededHarnesses = seededEnv.seeded.filter((s) => s.kind === 'harness');
      const activeHarnesses = seededHarnesses.filter((s) => !isDroppedPm(s.pm));
      const droppedPmHarnesses = seededHarnesses.filter((s) => isDroppedPm(s.pm));
      const seededUtilities = seededEnv.seeded.filter((s) => s.kind === 'utility');
      const activeUtilities = seededUtilities.filter((s) => !isDroppedPm(s.pm));
      const droppedPmUtilities = seededUtilities.filter((s) => isDroppedPm(s.pm));
      const activeSeeded = [
        ...activeHarnesses.map((s) => ({ id: s.id, kind: 'harness', from: s.from, target: plan.target })),
        ...activeUtilities.map((s) => ({ id: s.id, kind: 'utility', from: s.from, target: s.id === 'util-node' ? NODE_LTS_TARGET : plan.target })),
        ...(seededEnv.foreignSeeded || []).map((f) => ({ id: f.id, kind: f.kind || 'utility', from: f.from, target: f.target })),
      ];
      for (const v of checkSeededDownlevelActionability({
        seeded: activeSeeded,
        statusJson: baseline.json,
        target: plan.target,
        nodeLtsTarget: NODE_LTS_TARGET,
        isCommandAvailable: isCmdAvail,
        command: 'hm status',
      })) {
        violations.push({ step: -1, action: 'seed', ...v, detail: redact(v.detail) });
      }
      // Harnesses and utilities whose owning PM was intentionally dropped after seeding still verify
      // detection, latestVersion, outdated, and an updateAction targeting their owning PM (or updateGuidance).
      for (const s of [...droppedPmHarnesses, ...droppedPmUtilities]) {
        const ownPm = String(s.pm);
        const allowOwnPm = (cmd) =>
          isCmdAvail(cmd) ||
          (process.platform === 'win32'
            ? String(cmd).toLowerCase() === ownPm.toLowerCase()
            : String(cmd) === ownPm);
        for (const v of checkSeededDownlevelActionability({
          seeded: [{ id: s.id, kind: s.kind, from: s.from, target: s.id === 'util-node' ? NODE_LTS_TARGET : plan.target }],
          statusJson: baseline.json,
          target: plan.target,
          nodeLtsTarget: NODE_LTS_TARGET,
          isCommandAvailable: allowOwnPm,
          command: 'hm status',
        })) {
          violations.push({ step: -1, action: 'seed', ...v, detail: redact(v.detail) });
        }
      }
    }
    const fallback = seededEnv.seeded.find((h) => h.fallback);
    const skippedHarnesses = new Set(plan.harnesses.filter((h) => !harnessIds.has(h.id)).map((h) => h.id));
    log(`seeded ${seededEnv.seeded.map((s) => `${s.id}@${s.from}`).join(', ') || 'nothing'}; profile ${plan.env.profile}; skipped ${seededEnv.skipped.length}`);

    for (const step of plan.walk) {
      if (violations.length) break;
      const started = Date.now();
      /** @type {any[]} */
      const results = [];
      /** @type {any[]} */
      const found = [];
      const hm = async (args) => {
        const r = await runHm(sb, args);
        results.push(r);
        if (!args.includes('--dry-run') && ['install', 'uninstall', 'skills'].includes(args[0]) &&
            (typeof r.json?.ok !== 'boolean' || r.json.ok !== (r.code === 0))) {
          found.push({ id: 'command-result-mismatch', kind: 'cli', item: item || '', command, detail: `${command} exited ${r.code} with ok=${r.json?.ok}` });
        }
        return r;
      };
      const status = async () => {
        const r = await hm(['status', '--json']);
        const list = Array.isArray(r.json) ? r.json : r.json?.harnesses;
        if (r.code !== 0 || !Array.isArray(list)) found.push({ id: 'status-failed', kind: 'cli', item: item || '', command: 'hm status', detail: `hm status --json exited ${r.code} without a harness list` });
        return statusById(r.json);
      };
      const backups = async () => (await hm(['backup', 'list', '--json'])).json?.snapshots || [];
      const command = STEP_COMMANDS[step.action];
      const single = step.action === 'update-one';
      const item = single && fallback && skippedHarnesses.has(step.item) ? fallback.id : step.item;

      if (step.action === 'update-all' || single) {
        const snapshot = await hm(['status', '--json']);
        const guard = updateGuard(snapshot, sb.top, single ? item : null, command);
        if (guard) {
          found.push(guard);
        } else {
          const before = statusById(snapshot.json);
          const snaps = await backups();
          const r = await hm(single ? ['update', item, '--json'] : ['update', '--all', '--json']);
          const after = await status();
          if (step.action === 'update-all') {
            found.push(...checkUpdateAll({ json: r.json, code: r.code, before, after, target: plan.target, seeded: harnessIds, seededVersions: seededHarnessVersions, isCommandAvailable: sandboxCommandAvailable(sb), droppedPms: droppedHarnessPms }));
            for (const row of Array.isArray(r.json?.results) ? r.json.results : []) {
              if (!row || typeof row.id !== 'string') continue;
              const fromVer = before.get(row.id)?.installedVersion || seededHarnessVersions.get(row.id) || 'unknown';
              const toVer = after.get(row.id)?.installedVersion || 'unknown';
              upgraded.push({ id: row.id, kind: kindOf(row.id), from: fromVer, to: toVer, ok: Boolean(row.ok) });
              if (row.ok && after.get(row.id)?.installedVersion) seededHarnessVersions.set(row.id, after.get(row.id).installedVersion);
            }
          } else {
            found.push(...checkUpdateOne({ id: item, json: r.json, code: r.code, before: before.get(item), after: after.get(item), target: plan.target }));
            upgraded.push({
              id: item,
              kind: kindOf(item),
              from: before.get(item)?.installedVersion || seededHarnessVersions.get(item) || 'unknown',
              to: after.get(item)?.installedVersion || 'unknown',
              ok: r.code === 0 && r.json?.ok === true,
            });
            if (r.code === 0 && r.json?.ok === true && after.get(item)?.installedVersion) {
              seededHarnessVersions.set(item, after.get(item).installedVersion);
            }
          }
          // #259 snapshots what exists; only these harnesses have seeded configs ("nothing to back up is success").
          const updated = step.action === 'update-all' ? (Array.isArray(r.json?.results) ? r.json.results : []).filter((x) => x?.ok).map((x) => x.id) : r.code === 0 ? [item] : [];
          const ran = updated.some((id) => CONFIGURED_HARNESSES.has(id) && isUpdatable(before.get(id)));
          if (ran) found.push(...checkBackupRecorded({ before: snaps, after: await backups(), trigger: 'auto:update', command, kind: 'harness', item: item || '' }));
        }
      } else if ((step.action === 'install' && !seededEnv.runnable.has(item)) ||
                 ((step.action === 'reinstall' || step.action === 'uninstall') && !ownsInstall(sb, item))) {
        await hm([step.action === 'uninstall' ? 'uninstall' : 'install', item, '--dry-run', '--json']);
      } else if (step.action === 'reinstall' || step.action === 'install') {
        const bins = binsOf(item);
        const probesBefore = await Promise.all(bins.map((b) => probeBin(sb, b)));
        const snaps = await backups();
        const cfg = configDigest(sb);
        const r = await hm(['install', item, ...(step.action === 'reinstall' ? ['--force'] : []), '--yes', '--json']);
        const skipped = Boolean(r.json?.skipped || r.json?.alreadyInstalled);
        const probesAfter = (r.code === 0 && r.json?.ok === true && (!skipped || step.action === 'reinstall'))
          ? await Promise.all(bins.map((b) => probeBin(sb, b)))
          : null;
        if (step.action === 'reinstall') {
          const observedFrom = probesBefore.find((p) => p?.version)?.version || 'unknown';
          const observedTo = probesAfter?.find((p) => p?.version)?.version || observedFrom;
          upgraded.push({
            id: item,
            kind: kindOf(item),
            from: observedFrom,
            to: observedTo,
            ok: r.code === 0 && r.json?.ok === true && !skipped,
          });
        }
        if (r.code === 0 && r.json?.ok === true) {
          if (skipped && step.action === 'reinstall') found.push({ id: 'reinstall-skipped', kind: kindOf(item), item, command, detail: 'hm skipped an explicit forced reinstall' });
          if (!skipped || step.action === 'reinstall') {
            for (const [i, b] of bins.entries()) {
              found.push(...checkCommandOnPath({ item, kind: kindOf(item), bin: b, before: probesBefore[i], after: probesAfter[i], target: plan.target, command }));
            }
            if (step.action === 'install' && !skipped) {
              freshInstalled.push({
                id: item,
                kind: kindOf(item),
                version: probesAfter?.find((p) => p?.version)?.version || String(r.json?.version || plan.target),
                pm: seededEnv.specs.get(item)?.pm || 'npm',
              });
            }
            if (kindOf(item) === 'harness') {
              harnessIds.add(item);
              seededHarnessVersions.set(item, plan.target);
              const installedPm = seededEnv.specs.get(item)?.pm;
              if (isDroppedPm(installedPm)) droppedHarnessPms.set(item, installedPm);
              else droppedHarnessPms.delete(item);
            }
          }
          // #259: a config the install changed must have been snapshotted first.
          if (configDigest(sb) !== cfg) found.push(...checkBackupRecorded({ before: snaps, after: await backups(), trigger: 'auto:install', command, kind: kindOf(item), item }));
        }
      } else if (step.action === 'uninstall') {
        const r = await hm(['uninstall', item, '--yes', '--json']);
        if (r.code === 0 && r.json?.ok === true) {
          harnessIds.delete(item);
          seededHarnessVersions.delete(item);
          droppedHarnessPms.delete(item);
          for (const b of binsOf(item)) {
            const p = await probeBin(sb, b);
            if (p.count > 0) found.push({ id: 'uninstall-left-binary', kind: kindOf(item), item, command, detail: `${b} is still on PATH after a successful hm uninstall ${item}` });
          }
        }
      } else if (step.action === 'sync') {
        const r = await hm(['skills', 'sync', '--all', '--yes', '--json']);
        if (r.code === 0 && r.json?.ok === true) {
          for (const sk of plan.skills || []) {
            const top = maxVersion(sk.copies.map((c) => c.version));
            found.push(...checkSkillConverged(readSkillCopies(sb, sk), top, skillText(sk.name, top)));
          }
        }
      } else if (step.action === 'undo') {
        const last = (await backups()).sort((a, b) => String(b?.createdAt).localeCompare(String(a?.createdAt)))[0];
        if (last?.id) await hm(['backup', 'restore', last.id, '--yes', '--json']);
      } else if (step.action === 'backup') {
        await hm(['backup', 'create', '--note', 'fuzz-monkey downlevel', '--json']);
      } else if (step.action === 'status') {
        await hm(['status', '--json']);
      } else if (step.action === 'discover') {
        await hm(['discover', '--limit', 'all', '--json']);
      } else if (step.action === 'doctor') {
        await hm(['doctor', '--json']);
      } else if (step.action === 'fix') {
        await hm(['doctor', '--fix', '--yes', '--json']);
      }

      // Invariants every step must keep.
      found.push(...checkUserFiles(userBefore, digestFiles(seededEnv.userFiles), command));
      found.push(...checkMcpWiring(readMcpConfigs(sb), command));
      for (const r of results) found.push(...checkCommandInvariants(r).map((v) => ({ ...v, kind: 'cli', item: item || '', command })));
      const leaks = findIdentityLeaks(results.map((r) => `${r.stdout}\n${r.stderr}`).join('\n'), { expectedDirs, secret: CANARY, user: leakUser() });
      if (leaks.length) found.push({ id: 'leak', kind: 'cli', item: item || '', command, detail: `output names the ${leaks.join(', ')}` });
      const hostNow = hostManifest();
      const changed = Object.keys(hostBefore).filter((k) => hostBefore[k] !== hostNow[k]);
      if (changed.length) found.push({ id: 'host-mutation', kind: 'host', item: '', command, detail: `host changed: ${changed.join(', ')}` });

      const clean = found.map((f) => ({ ...f, detail: redact(f.detail) }));
      const label = [step.action, item].filter(Boolean).join(' ');
      const commands = results.map((r) => {
        const cmd = { args: r.args.map(redact), code: r.code, ms: r.ms };
        if (r.args[0] === 'update' && r.args.includes('--all') && Array.isArray(r.json?.results)) {
          cmd.failedUpdates = r.json.results.filter((row) => row?.ok !== true).length;
          cmd.failedKinds = Array.isArray(r.json.failedKinds)
            ? r.json.failedKinds.filter((kind) => ['app', 'utility', 'lsp'].includes(kind))
            : [];
        }
        return cmd;
      });
      steps.push({ i: step.i, label, ms: Date.now() - started, commands, violations: clean });
      log(`${clean.length ? 'FAIL' : 'ok  '} #${step.i} ${label} (${((Date.now() - started) / 1000).toFixed(1)}s)${clean.length ? ` -- ${clean.map((f) => `${f.id}: ${f.detail}`).join('; ')}` : ''}`);
      for (const f of clean) violations.push({ step: step.i, action: step.action, ...f });
      if (clean.length) break;
    }
  } finally {
    if (keep) log(`sandbox kept: ${sb.root}`);
    else teardown = destroySandbox(sb);
  }
  if (!teardown.ok) violations.push({ step: -1, action: 'teardown', id: 'teardown-residue', kind: 'sandbox', item: '', command: 'teardown', detail: 'the round sandbox survived teardown' });
  return {
    ok: violations.length === 0,
    violations,
    steps,
    seeded: seed.seeded.map(({ id, kind, from, pm }) => ({ id, kind, from, pm })),
    installed: freshInstalled,
    foreignSeeded: (Array.isArray(seed.foreignSeeded) ? seed.foreignSeeded : []).map((f) => ({ id: f.id, kind: f.kind || 'utility', from: f.from, layout: f.manager || f.layout || f.pm || plan.env.runtimeProfile })),
    upgraded,
    durationMs: Date.now() - runStarted,
    skipped: seed.skipped,
    teardown,
  };
}
