// Only the explicitly requested SSH Doctor session imports the host scanners and fixers.
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { HARNESS_CATALOG } from '../catalog.js';
import { loadConfigReadOnly } from '../config.js';
import { HOME, LOCAL_APPDATA } from '../scanner/paths.js';
import { scanHostHarnesses } from '../scanner.js';
import { scanEcosystemAsync } from '../ecosystem.js';
import { runDoctorDiagnosticsAsync } from '../doctor-worker.js';
import { isTrustedStaleLockPath } from '../doctor.js';
import { applyDoctorFix, planDoctorFixes, planDoctorFix, KNOWN_DOCTOR_KINDS } from '../doctor-fixers.js';
import { readFileSingleFd, verifyNoSymlinkedAncestors, isRemoteOrWslUncPathLocal } from '../doctor/fixers/shared.js';
import { createPreMutationBackupAsync } from '../backup.js';
import { grantCapability, GRANT_TTL_MS } from './capability.js';

function harnessId(item) {
  const id = item.harness?.id ?? item.harness;
  return HARNESS_CATALOG.some((h) => h.id === id) ? id : 'other';
}

async function scan(signal) {
  const config = loadConfigReadOnly();
  const cwd = process.cwd();
  const [host, ecosystem] = await Promise.all([
    scanHostHarnesses({ config, useCachedInstalledOnly: true, skipCacheWrite: true, signal }),
    scanEcosystemAsync({ cwd, skipCacheWrite: true, signal }),
  ]);
  // Cached inventory lacks staleLockPath. Only Hermes produces it, and only
  // a failed live version probe can distinguish a broken update from a slow one.
  const hermes = host.harnesses.find((h) => h.id === 'hermes' && !h.custom && h.installed);
  const dir = process.platform === 'win32' ? path.join(LOCAL_APPDATA, 'hermes') : path.join(HOME, '.hermes');
  const lock = path.join(dir, '.hermes-update-in-progress.lock');
  if (hermes && verifyNoSymlinkedAncestors(HOME, lock).ok && isTrustedStaleLockPath(hermes, lock)) {
    const live = await scanHostHarnesses({ config, onlyIds: ['hermes'], skipCacheWrite: true, signal });
    const probe = live.harnesses.find((h) => h.id === 'hermes' && !h.custom);
    if (probe?.staleLockPath === lock) hermes.staleLockPath = lock;
  }
  const diagnostics = await runDoctorDiagnosticsAsync({
    harnesses: host.harnesses, ecosystem, cwd, detectDesktopApps: false, signal,
  });
  if (!diagnostics) throw new Error('Remote Doctor scan failed');
  return diagnostics.items;
}

// Neither commands nor caller-supplied paths can enter the plan. Only these file fixes
// have both a verifiable before image and a strict backup before the final write.
function eligible(item, home) {
  if (item.kind !== 'hook-crlf' && item.kind !== 'stale-lock') return false;
  const target = item.kind === 'hook-crlf' ? item.path : item.removeLockTarget?.path || item.path;
  return typeof target === 'string' && path.isAbsolute(target) && !isRemoteOrWslUncPathLocal(target) &&
    target === target.trim() && path.resolve(target) === target &&
    verifyNoSymlinkedAncestors(home, target).ok;
}

function planDigest(nonce, id, plan) {
  // Bind all mutation inputs including private paths and file identities, not rendered text.
  return createHash('sha256').update(JSON.stringify({
    nonce, id, kind: plan.kind, tier: plan.fixTier, target: plan.targetPath,
    anchor: plan.workspaceAnchor, before: plan.beforeSha256, mode: plan.preserveMode,
    count: plan.crlfCount, lock: plan.lockIdentity, harness: harnessId(plan.item),
  })).digest('hex');
}

/**
 * @param {{scan?: (signal: any) => Promise<any[]>, home?: string, now?: () => number,
 *   backup?: typeof createPreMutationBackupAsync, applyFix?: typeof applyDoctorFix, configDir?: string}} [deps]
 * @feature remote-control
 * @boundary Keeps plans private to one stdio session. Rechecks the selected Tier 1 plan, revocation, TTL and exact #259 backup entry before mutation.
 */
export function createDoctorSession(deps = {}) {
  const home = deps.home || os.homedir();
  const now = deps.now || Date.now;
  const audit = { side: /** @type {const} */ ('remote'), configDir: deps.configDir, now };
  const nonce = randomUUID();
  const opts = { cwd: process.cwd(), homeDir: home, isTrustedStaleLockPath };
  const pending = new Map();
  let started = false;
  let busy = false;

  async function preview(check, signal) {
    if (started) throw new Error('Preview already requested');
    started = true;
    const items = await (deps.scan || scan)(signal);
    check();
    const findings = new Map();
    for (const item of items) {
      const kind = KNOWN_DOCTOR_KINDS.has(item.kind) ? item.kind : 'other';
      findings.set(kind, (findings.get(kind) || 0) + 1);
    }
    const bundle = await planDoctorFixes({ items: items.filter((item) => eligible(item, home)) },
      { ...opts, safeOnly: true, dryRun: true });
    check();
    const fixes = [];
    const targets = new Set();
    const issued = now();
    for (const plan of bundle.tier1) {
      if (plan.fixTier !== 'safe-auto' || plan.status !== 'planned' || !plan.ok ||
          !eligible(plan.item, home) || plan.kind !== plan.item.kind || targets.has(plan.targetPath)) continue;
      targets.add(plan.targetPath);
      const id = `F${fixes.length + 1}`;
      const hash = planDigest(nonce, id, plan);
      pending.set(id, { plan, hash, issued });
      fixes.push({ id, hash, harness: harnessId(plan.item), kind: plan.kind, count: plan.crlfCount ?? plan.lockIdentity.size });
    }
    return { findings: Array.from(findings, ([kind, count]) => ({ kind, count })), fixes };
  }

  async function apply({ id, hash }, check, signal) {
    const entry = pending.get(id);
    if (!entry || entry.hash !== hash) throw new Error('Invalid approval');
    pending.delete(id); // Consume synchronously, including on backup or revalidation failure.
    const { plan, issued } = entry;
    const live = () => {
      check();
      const age = now() - issued;
      if (!(age >= 0 && age < GRANT_TTL_MS) || !eligible(plan.item, home)) throw new Error('Stale approval');
    };
    live();
    const fresh = await planDoctorFix(plan.item, opts);
    if (!fresh.ok || fresh.status !== 'planned' || fresh.fixTier !== 'safe-auto') throw new Error('Stale plan');
    const current = planDigest(nonce, id, fresh);
    live();
    const run = grantCapability('write:doctor-tier1', hash, audit);
    return run('write:doctor-tier1', current, async () => {
      const createBackup = async (action, paths, options) => {
        live();
        if (paths.length !== 1 || paths[0] !== fresh.targetPath) throw new Error('Unexpected backup target');
        const snapshot = grantCapability('write:backup', hash, audit);
        const saved = await snapshot('write:backup', current, async () => {
          const res = await (deps.backup || createPreMutationBackupAsync)(action, paths, options);
          live();
          const before = fresh.beforeSha256 ?? fresh.lockIdentity.sha256;
          if (!res?.ok || !res.snapshot?.id || res.snapshot.skipped?.length ||
              !res.snapshot.entries?.some((e) => e.kind === 'file' && e.path === fresh.targetPath && e.sha256 === before)) {
            throw new Error('Incomplete pre-mutation backup');
          }
          return res;
        });
        // The backup may wait for a store lock. Recheck mode as well as the fixer's byte check.
        live();
        if (fresh.kind === 'hook-crlf') {
          const read = readFileSingleFd(fresh.targetPath);
          if (!read.ok || read.sha256 !== fresh.beforeSha256 || (read.mode & 0o777) !== fresh.preserveMode) {
            throw new Error('Hook changed during backup');
          }
        }
        return saved;
      };
      const result = await (deps.applyFix || applyDoctorFix)(fresh, { ...opts, signal, requireBackup: true, createBackup });
      return { id, ok: Boolean(result.ok && result.status === 'applied' && result.backupId &&
        result.verificationStatus !== 'verification-failed') };
    });
  }

  return async (method, params, check, signal) => {
    if (busy) throw new Error('Concurrent Doctor request');
    busy = true;
    try {
      check();
      if (method === 'doctor.preview') return await preview(check, signal);
      if (method === 'doctor.apply') return await apply(params, check, signal);
      throw new Error('Unknown Doctor request');
    } finally {
      busy = false;
    }
  };
}
