// Doctor reads only the supported global files. Neither a finding nor a workspace supplies a command.
import { HM_MCP_TARGETS, applyMcpInstallPlan, planHmInstall, readHmRegistration } from '../mcp-install.js';
import { staleHmLauncher } from '../mcp-hm-launcher.js';
import { sha256Hex } from '../sync/drift-store.js';
import { invokeBackupStrict } from './fixers/shared.js';

const kind = 'mcp-hm-launcher-stale';

export function collectHmLauncherIssues(opts) {
  if (!opts.homeDir) return [];
  const items = [];
  for (const target of HM_MCP_TARGETS) {
    const record = readHmRegistration(target, opts);
    const reason = staleHmLauncher(record.server, opts.platform);
    if (!reason) continue;
    items.push({
      kind, key: kind + ':' + target.id, harness: target.id, path: record.path,
      severity: 'warn', fixTier: record.layered ? 'manual-guided' : 'safe-auto', title: `hm MCP launcher (${target.label})`,
      subtitle: reason, detail: record.layered
        ? 'Review the hm entry in opencode.json and opencode.jsonc before repair.'
        : `${reason}. Run hm doctor --fix ${kind} to register the current read-only launcher.`,
      actions: ['preview', 'open-config'],
    });
  }
  return items;
}

// Only expose a file hash in the Doctor plan. Rendered configs can contain credentials.
function prepare(item, opts) {
  const target = HM_MCP_TARGETS.find((t) => t.id === item.harness);
  if (!target || item.key !== kind + ':' + target.id) return null;
  const record = readHmRegistration(target, opts);
  if (record.layered || !record.hash || record.path !== item.path || !staleHmLauncher(record.server, opts.platform)) return null;
  const install = planHmInstall({ ...opts, harnessIds: [target.id], force: true, allowWrite: false });
  const edit = install.targets[0];
  if (edit?.status !== 'replace' || edit.expectedHash !== record.hash || edit.absPath !== record.path) return null;
  return { install, edit };
}

export function planHmLauncherFix(item, opts) {
  const base = { kind, key: item.key, title: item.title, item, fixTier: 'safe-auto', targetPath: item.path };
  const job = prepare(item, opts);
  if (!job) return { ...base, ok: false, status: 'skipped', reason: 'No safely replaceable stale hm launcher.' };
  return {
    ...base, ok: true, status: 'planned', beforeSha256: job.edit.expectedHash,
    summary: 'Replace the stale hm launcher with the current Node and hm paths in read-only mode.',
  };
}

/**
 * @feature config-writes
 * @boundary Replans a stale global hm launcher, takes a strict backup, and replaces only the hash-matched config.
 */
export async function applyHmLauncherFix(plan, opts) {
  const failed = (error) => ({ ...plan, ok: false, status: 'failed', error });
  const job = prepare(plan.item, opts);
  if (!job || job.edit.expectedHash !== plan.beforeSha256 || job.edit.absPath !== plan.targetPath) {
    return failed('Registration changed or no longer needs repair. Run Doctor again.');
  }
  const { install, edit } = job;
  const snapshot = async (paths) => {
    const backup = await invokeBackupStrict('doctor-fix-mcp-hm', paths, { ...opts, extraAllowedRoots: [edit.rootDir] });
    if (!backup.ok || !backup.backupId) throw new Error('Backup failed');
    return backup.backupId;
  };
  try {
    const result = await applyMcpInstallPlan(install, { signal: opts.signal, snapshot });
    if (result.targets[0]?.status !== 'replaced') return failed('Could not safely update the hm launcher.');
    const afterSha256 = sha256Hex(edit.content);
    return {
      ...plan, ok: true, status: 'applied', backupId: result.backupId, afterSha256,
      afterSha256ByPath: { [edit.absPath]: afterSha256 }, message: 'Updated the read-only hm launcher.',
    };
  } catch {
    opts.signal?.throwIfAborted();
    return failed('Could not back up the hm registration.');
  }
}
