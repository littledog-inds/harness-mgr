// Shared owning-manager update helpers for Desktop Apps and LSPs (#632, #811).

import os from 'node:os';
import { resolveInstallItemOutsideCheckout, resolveStandaloneInstallerCommand } from '../utilities.js';
import {
  buildAppUpdateTarget,
  buildLspUpdateTarget,
  findRegistryAppEntry,
  resolveUpdateTargetOutsideCheckout,
} from '../update-targets.js';
import { getActiveRegistry } from '../registry.js';

/**
 * Run an owning-manager update outside the current project checkout.
 * @param {Record<string, any>} services
 * @param {Record<string, any>} target
 * @param {(line: string, isErr?: boolean) => void} onLine
 * @param {AbortSignal} signal
 */
export async function runOwnedTargetUpdate(services, target, onLine, signal) {
  const resolver = services.resolveStandaloneInstallerCommand || resolveStandaloneInstallerCommand;
  const safe = resolveUpdateTargetOutsideCheckout(target, (it) => resolveInstallItemOutsideCheckout(it, { resolver }));
  if (safe.ok === false) {
    onLine(safe.error, true);
    return { ok: false, code: null, error: safe.error };
  }
  return services.updateHostHarness(safe.target, onLine, { signal, ...(safe.env ? { env: safe.env } : {}) });
}

/**
 * Resolve an owning-manager update target and runInModal metadata for an Installed Desktop App or LSP item.
 * @param {Record<string, any>} item
 * @param {Record<string, any>} [services]
 */
export function resolveInstalledOwnedUpdate(item, services = {}) {
  if (!item) return null;
  if (item.itemKind === 'app') {
    const getReg = typeof services.getActiveRegistry === 'function' ? services.getActiveRegistry : getActiveRegistry;
    const buildApp = typeof services.buildAppUpdateTarget === 'function' ? services.buildAppUpdateTarget : buildAppUpdateTarget;
    const target = buildApp(item, findRegistryAppEntry(getReg(), item.id), { home: os.homedir() });
    if (!target?.updateAction?.cmd) return null;
    return {
      target,
      modalOpts: {
        actionLabel: `Updating ${item.name}`,
        commandLabel: target.updateAction.label,
        beforeVersion: item.version || null,
        refreshTarget: { kind: 'bucket', bucket: 'desktopApps', name: 'desktop apps' },
        invalidates: { bucket: 'desktopApps' },
      },
    };
  }
  if (item.itemKind === 'lsp' && item.lsp) {
    const buildLsp = typeof services.buildLspUpdateTarget === 'function' ? services.buildLspUpdateTarget : buildLspUpdateTarget;
    const target = buildLsp(item.lsp);
    if (!target?.updateAction?.cmd) return null;
    return {
      target,
      modalOpts: {
        actionLabel: `Updating ${item.name}`,
        commandLabel: target.updateAction.label,
        beforeVersion: item.installedVersion || null,
        refreshTarget: { kind: 'bucket', bucket: 'ecosystem', name: 'ecosystem' },
        invalidates: { bucket: 'ecosystem' },
      },
    };
  }
  return null;
}
