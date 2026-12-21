#!/usr/bin/env node
// Run from a trusted checkout. Probe the live host offline, without installing anything.
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HARNESS_CATALOG } from '../src/catalog.js';
import { getActiveRegistry, loadBundledRegistry } from '../src/registry.js';
import { isEntrySupportedInEnvironment } from '../src/discover.js';
import { DESKTOP_CATALOG, getEffectiveDesktopCatalog } from '../src/desktop/catalog.js';
import { mergeRegistryDesktopApps, registryAppDesktopId } from '../src/desktop-registry.js';
import { IS_WSL } from '../src/platform.js';
import { createProbe, ProbeError } from './lib/discover-ground-truth.mjs';

const registryBundle = loadBundledRegistry();
const builtins = new Set(HARNESS_CATALOG.map(entry => entry.id));
const publicIds = new Set([...builtins, ...registryBundle.harnesses.map(h => h.id),
  ...registryBundle.apps.map(a => a.id), ...registryBundle.utilities.map(u => u.id)]);
const kinds = new Set(['app', 'cli', 'tui', 'utility']);
const byId = rows => new Map(rows.map(row => [row.id, row]));

export function readCli(command, args, env = process.env) {
  const bin = fileURLToPath(new URL('../bin/hm.js', import.meta.url));
  const result = spawnSync(process.execPath, [bin, command, ...args, '--desktop', '--json', '--offline'], {
    env, shell: false, windowsHide: true, encoding: 'utf8', timeout: 120000, maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw new ProbeError(command, result);
  return JSON.parse(result.stdout);
}

export function auditDiscover({
  discover, status, registry, catalog, probe, platform = process.platform, isWsl = IS_WSL,
}) {
  const desktop = byId(status.desktopApps);
  const utilities = byId(status.utilities);
  const harnesses = byId(status.harnesses);
  const metadata = byId(catalog);
  const rows = discover.filter(row => kinds.has(row.discoverKind));
  if (!rows.length || rows.some(row => typeof row.alreadyInstalled !== 'boolean')) {
    throw new Error('Invalid Discover inventory');
  }

  // With --limit all, Discover omits installed apps and harnesses. Utilities stay visible.
  // Reconcile those omissions against the supported catalog, including the inverse mismatch.
  const visible = new Set(rows.map(row => row.discoverKind + ':' + row.id));
  const missing = [];
  function includeHidden(item, discoverKind) {
    if (item.archived === true || visible.has(discoverKind + ':' + item.id) ||
        !isEntrySupportedInEnvironment(item, discoverKind, { platform, isWsl })) return;
    if (discoverKind === 'utility') {
      missing.push({ ...item, discoverKind });
      return;
    }
    rows.push({ ...item, discoverKind, alreadyInstalled: true });
  }
  for (const item of registry.apps) includeHidden(item, 'app');
  for (const item of registry.utilities) includeHidden(item, 'utility');
  const registered = byId(registry.harnesses);
  for (const h of status.harnesses) {
    const item = { ...h, platforms: registered.get(h.id)?.platforms || h.platforms };
    includeHidden(item, h.category === 'Agent TUI' ? 'tui' : 'cli');
  }

  const differences = [];
  const label = item => publicIds.has(item.id) ? item.id : '[custom ' + item.discoverKind + ']';
  for (const item of missing) differences.push(label(item) + ' discover=missing');
  let observed = 0;
  for (const item of rows) {
    const kind = item.discoverKind;
    const id = kind === 'app' ? registryAppDesktopId(item) : item.id;
    const app = kind === 'app' ? metadata.get(id) : undefined;
    let installed;
    if (kind === 'app') {
      const match = desktop.get(id);
      const server = item.serverInstall?.[isWsl ? 'wsl' : platform];
      installed = Boolean(match && (!match.headless || (platform === 'linux' && server)));
    } else if (kind === 'utility') {
      installed = utilities.has(id);
    } else {
      installed = harnesses.get(id)?.installed ?? (builtins.has(id) ? false : undefined);
    }
    const evidence = probe(item, app);
    if (evidence) observed++;
    const state = item.alreadyInstalled;
    if ((installed !== undefined && state !== installed) || (!state && evidence)) {
      differences.push(label(item) + ' discover=' + state + ' status=' + (installed ?? 'untracked') +
        (evidence ? ' OS=' + evidence : ''));
    }
  }
  return { checked: rows.length, observed, differences, exitCode: differences.length ? 1 : 0 };
}

export function runAudit() {
  const discover = readCli('discover', ['all', '--limit', 'all']);
  const status = readCli('status', []);
  const registry = getActiveRegistry({ readOnly: true });
  const catalog = getEffectiveDesktopCatalog({}, mergeRegistryDesktopApps(DESKTOP_CATALOG, registry.apps));
  return auditDiscover({ discover, status, registry, catalog, probe: createProbe() });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = runAudit();
    console.log(`Discover QA checked ${report.checked} entries, OS evidence for ${report.observed}.`);
    for (const diff of report.differences) console.error(diff);
    process.exitCode = report.exitCode;
  } catch (error) {
    console.error(error instanceof ProbeError ? error.message : 'Discover QA could not complete the CLI or native OS scan.');
    process.exitCode = 2;
  }
}
