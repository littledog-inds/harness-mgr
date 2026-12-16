// @ts-check
// Gold Setup snapshot capture & export (`hm setup export`) (#664).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAppVersion } from '../app-version.js';
import { discoverBackupTargetsDetailed } from '../backup.js';
import { excludedBackupPathReason, isProtectedBackupAuthPath } from '../backup-path-rules.js';
import { loadConfigReadOnly } from '../config.js';
import { scanDesktopApps } from '../desktop.js';
import { scanEcosystemAsync } from '../ecosystem.js';
import { readRegularFileNoFollowSafe } from '../fs-safe.js';
import { IS_WSL } from '../platform.js';
import { getActiveRegistry } from '../registry.js';
import { scanHostHarnesses } from '../scanner.js';
import { listStatuslineScriptPaths, scanStatuslines } from '../statusline/scan.js';
import { scanInstalledUtilitiesAsync } from '../utilities.js';
import { encodeSetupBundle, sha256Hex, writeSetupBundleFile } from './bundle.js';
import {
  normalizeHostAlias,
  normalizeProfileName,
  parseCloneCategoryFilter,
} from './categories.js';
import {
  MAX_SETUP_FILE_BYTES,
  captureShellProfileFiles,
  captureSkillsInventory,
  captureStatuslineItems,
  collectDetailedMcpDefinitions,
  mapBackupCategoryToCloneCategory,
  prepareExportFileContent,
} from './export-helpers.js';
import { buildHostRoots, toLogicalPath } from './paths.js';
import { pushBundleToGitRemote, resolveSetupRemoteTarget } from './remote.js';
import { inferPackageManagerName } from './translate.js';

function shapeExportedTools(harnessRes, utilitiesRes, desktopRes, ecoRes, selected) {
  const rawHarnesses = Array.isArray(harnessRes?.harnesses) ? harnessRes.harnesses : [];
  const harnesses = selected.has('harnesses')
    ? rawHarnesses
        .filter((h) => h?.installed)
        .map((h) => ({
          id: h.id,
          name: h.name || h.id,
          version: h.installedVersion || null,
          tier: h.tier ?? null,
          commands: Array.isArray(h.commands) ? h.commands : [],
          packageManager: inferPackageManagerName(h.defaultInstall, h.packageManager || h.source),
          source: String(h.source || h.packageManager || 'unknown'),
          npmPackage: h.npmPackage || (Array.isArray(h.npmPackages) ? h.npmPackages[0] : null) || null,
        }))
    : [];

  const rawUtils = Array.isArray(utilitiesRes) ? utilitiesRes : [];
  const utilities = selected.has('utilities')
    ? rawUtils
        .filter((u) => u?.installed)
        .map((u) => ({
          id: u.id,
          name: u.name || u.id,
          version: u.version || null,
          command: u.command || null,
          packageManager: String(u.packageManager || u.source || 'unknown'),
          source: String(u.source || u.packageManager || 'unknown'),
          npmPackage: u.npmPkg || u.npmPackage || u.packageName || null,
        }))
    : [];

  const rawLsps = Array.isArray(ecoRes?.lsps) ? ecoRes.lsps : [];
  const lsps = selected.has('lsps')
    ? rawLsps
        .filter((l) => l?.installed)
        .map((l) => ({
          id: l.id,
          name: l.name || l.id,
          version: l.version || null,
          command: l.command || null,
          packageManager: String(l.packageManager || l.source || 'unknown'),
          source: String(l.source || l.packageManager || 'unknown'),
          configuredIn: Array.isArray(l.configuredIn) ? l.configuredIn : [],
        }))
    : [];

  const rawApps = Array.isArray(desktopRes?.installed)
    ? desktopRes.installed
    : Array.isArray(desktopRes?.apps)
      ? desktopRes.apps.filter((a) => a?.installed)
      : [];
  const apps = selected.has('apps')
    ? rawApps.map((a) => ({
        id: a.id,
        harnessId: a.harnessId || null,
        name: a.name || a.id,
        version: a.version || null,
        source: String(a.source || 'desktop'),
        bundleId: a.bundleId || null,
        cliCompanion: a.cliCompanion || null,
      }))
    : [];

  return { harnesses, utilities, lsps, apps };
}

function collectPortableSetupFiles({ roots, env, selected, redacted, discovery, opts }) {
  /** @type {any[]} */
  const files = [];
  const seenLogical = new Set();
  const skippedAuth = [];
  const skippedAuthSeen = new Set();
  const recordSkippedAuth = (absPath) => {
    if (!absPath) return;
    const key = path.resolve(absPath);
    if (skippedAuthSeen.has(key)) return;
    skippedAuthSeen.add(key);
    skippedAuth.push(path.basename(key));
  };

  const addCandidateFile = (absPath, explicitCategory = null) => {
    if (!absPath) return;
    if (isProtectedBackupAuthPath(absPath)) {
      recordSkippedAuth(absPath);
      return;
    }
    if (excludedBackupPathReason(absPath)) return;
    const logical = toLogicalPath(absPath, roots);
    if (!logical || seenLogical.has(logical.logicalPath)) return;
    const cloneCategory = explicitCategory || 'configs';
    if (!selected.has(cloneCategory)) return;
    const read = readRegularFileNoFollowSafe(absPath, { maxBytes: MAX_SETUP_FILE_BYTES });
    if (read.status !== 'ok' || read.truncated) return;
    const buf = Buffer.from(read.raw, 'utf8');
    const prep = prepareExportFileContent(buf, absPath, cloneCategory, { redacted, homeDir: roots.homeDir, roots });
    if (!prep.ok) return;
    let mode = 0o600;
    try {
      const st = fs.lstatSync(absPath);
      if ((st.mode & 0o100) !== 0) mode = 0o700;
    } catch {
      // Default to 0600 if lstat fails.
    }
    seenLogical.add(logical.logicalPath);
    files.push({
      logicalPath: logical.logicalPath,
      logicalRoot: logical.logicalRoot,
      relPath: logical.relPath,
      category: cloneCategory,
      mode,
      content: prep.content,
      sha256: sha256Hex(prep.content),
      redacted: prep.wasRedacted,
    });
  };

  for (const target of discovery?.targets || []) {
    // Portable hm settings merge from `inventory.hmSettings` and Claude MCP state merges via Stage 3 (`mcps`),
    // avoiding wholesale replacement of `config.json` (tokens/remotes) or `.claude.json` (`oauthAccount`/`projects`).
    const absTarget = path.resolve(target.path);
    if (
      absTarget === path.resolve(roots.configDir, 'config.json') ||
      absTarget === path.resolve(roots.homeDir, '.claude.json')
    ) {
      continue;
    }
    addCandidateFile(target.path, mapBackupCategoryToCloneCategory(target.category, target.path));
  }
  for (const sk of discovery?.skipped || []) {
    if (sk?.path && (isProtectedBackupAuthPath(sk.path) || sk.reason === 'protected-auth')) {
      recordSkippedAuth(sk.path);
    }
  }
  for (const authCandidate of [
    path.join(roots.homeDir, '.claude', '.credentials.json'),
    path.join(roots.codexHome, 'auth.json'),
    path.join(roots.homeDir, '.gemini', 'oauth_creds.json'),
    path.join(roots.homeDir, '.ssh', 'id_rsa'),
    path.join(roots.homeDir, '.ssh', 'id_ed25519'),
  ]) {
    if (fs.existsSync(authCandidate) && isProtectedBackupAuthPath(authCandidate)) {
      recordSkippedAuth(authCandidate);
    }
  }

  if (selected.has('statuslines')) {
    addCandidateFile(path.join(roots.configDir, 'statusline.json'), 'statuslines');
    const scriptPaths = typeof opts.listStatuslineScriptsFn === 'function'
      ? opts.listStatuslineScriptsFn({ homeDir: roots.homeDir, env })
      : listStatuslineScriptPaths({ homeDir: roots.homeDir, env, codexHome: roots.codexHome, xdgConfigHome: roots.xdgConfigHome });
    for (const sp of scriptPaths) {
      addCandidateFile(sp, 'statuslines');
    }
  }

  let shellProfiles = [];
  if (selected.has('shell-profiles')) {
    const capturedShells = captureShellProfileFiles(roots, env, redacted);
    shellProfiles = capturedShells.profilesMeta;
    for (const sf of capturedShells.files) {
      if (!seenLogical.has(sf.logicalPath)) {
        seenLogical.add(sf.logicalPath);
        files.push(sf);
      }
    }
  }

  return { files, shellProfiles, skippedAuth };
}

/**
 * Capture the complete Gold Setup snapshot from a live host (or sandboxed opts).
 * Auth/credential files are strictly excluded via `src/backup-path-rules.js`.
 *
 * @param {Record<string, any>} [opts]
 * @returns {Promise<{ payload: Record<string, any>, summary: Record<string, any>, skippedAuth: string[] }>}
 * @feature backup-store
 * @feature secret-redaction
 * @boundary Captures installed tool inventories and logical-root-mapped configs while strictly excluding protected auth/credential paths and masking secrets when --redacted.
 */
export async function captureSetupSnapshot(opts = {}) {
  const platform = opts.platform || process.platform;
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  const env = opts.env || process.env;
  const redacted = Boolean(opts.redacted);
  const roots = buildHostRoots({ platform, isWsl, homeDir: opts.homeDir, configDir: opts.configDir, env });

  const profileRes = normalizeProfileName(opts.profile);
  if (!profileRes.ok) throw Object.assign(new Error(profileRes.error), { code: 'INVALID_OPTION' });
  const hostRes = normalizeHostAlias(opts.hostAlias, {
    fallbackHostname: redacted ? 'shared-template' : os.hostname(),
  });
  if (!hostRes.ok) throw Object.assign(new Error(hostRes.error), { code: 'INVALID_OPTION' });
  const catFilter = parseCloneCategoryFilter({ only: opts.only, exclude: opts.exclude });
  if (!catFilter.ok) throw Object.assign(new Error(catFilter.error), { code: 'INVALID_OPTION' });
  const selected = catFilter.set;

  const reg = getActiveRegistry({ readOnly: true });
  const offline = opts.offline !== false;
  const scanHarnessesFn = opts.scanHarnessesFn || scanHostHarnesses;
  const scanUtilitiesFn = opts.scanUtilitiesFn || scanInstalledUtilitiesAsync;
  const scanDesktopFn = opts.scanDesktopFn || scanDesktopApps;
  const scanEcosystemFn = opts.scanEcosystemFn || scanEcosystemAsync;
  const scanStatuslinesFn = opts.scanStatuslinesFn || scanStatuslines;

  const [harnessRes, utilitiesRes, desktopRes, ecoRes] = await Promise.all([
    selected.has('harnesses') ? scanHarnessesFn({ signal: opts.signal, offline, skipCacheWrite: true }) : Promise.resolve({ harnesses: [] }),
    selected.has('utilities') ? scanUtilitiesFn({ probeVersions: true, signal: opts.signal, offline, skipCacheWrite: true, registry: reg }) : Promise.resolve([]),
    selected.has('apps') ? scanDesktopFn({ signal: opts.signal, registryApps: reg?.apps || reg?.desktopApps }) : Promise.resolve({ apps: [], installed: [] }),
    selected.has('mcps') || selected.has('skills') || selected.has('lsps') || selected.has('statuslines')
      ? scanEcosystemFn({ signal: opts.signal, offline, skipCacheWrite: true, homeDir: roots.homeDir, env })
      : Promise.resolve({ mcpServers: [], skills: [], lsps: [], statuslines: [] }),
  ]);

  const { harnesses, utilities, lsps, apps } = shapeExportedTools(harnessRes, utilitiesRes, desktopRes, ecoRes, selected);
  const mcpCatalogMatches = selected.has('mcps')
    ? (Array.isArray(ecoRes?.mcpServers) ? ecoRes.mcpServers : []).map((m) => ({
        name: m.name, harnessId: m.harnessId || null, transport: m.transport || 'stdio', packageSpec: m.packageSpec || null,
      }))
    : [];
  const mcpDefinitions = selected.has('mcps') ? collectDetailedMcpDefinitions(roots, redacted) : [];
  const requiredMcpEnvVars = [...new Set(mcpDefinitions.flatMap((d) => d.requiredEnvVars || []))].sort();
  const skills = selected.has('skills')
    ? captureSkillsInventory(ecoRes?.skills || [], roots.homeDir, redacted)
    : { lockEntries: [], catalogIds: [], custom: [], linkedHarnesses: {} };
  const statuslineRecords = selected.has('statuslines')
    ? Array.isArray(ecoRes?.statuslines) && ecoRes.statuslines.length > 0
      ? ecoRes.statuslines
      : scanStatuslinesFn({ homeDir: roots.homeDir, env, codexHome: roots.codexHome, xdgConfigHome: roots.xdgConfigHome, skipPathCheck: true })
    : [];
  const statuslines = selected.has('statuslines') ? captureStatuslineItems(statuslineRecords, roots, redacted) : [];

  const discoverFn = opts.discoverBackupTargetsFn || discoverBackupTargetsDetailed;
  const discovery = discoverFn({
    homeDir: roots.homeDir, configDir: roots.configDir, xdgConfigHome: roots.xdgConfigHome,
    codexHome: roots.codexHome, appData: roots.appData, localAppData: roots.localAppData, skipSkills: true,
  });
  const { files, shellProfiles, skippedAuth } = collectPortableSetupFiles({ roots, env, selected, redacted, discovery, opts });

  const hmConfigObj = selected.has('settings') ? loadConfigReadOnly({ configDir: roots.configDir }) : null;
  const hmSettings = hmConfigObj
    ? { theme: hmConfigObj.theme, density: hmConfigObj.density, icons: hmConfigObj.icons, detectDesktopApps: hmConfigObj.detectDesktopApps, autoBackupEnabled: hmConfigObj.autoBackupEnabled }
    : null;
  const sourceRoots = redacted
    ? { platform, isWsl, logicalOnly: true }
    : { platform, isWsl, homeDir: roots.homeDir, configDir: roots.configDir, codexHome: roots.codexHome, xdgConfigHome: roots.xdgConfigHome, appData: roots.appData, localAppData: roots.localAppData };

  const payload = {
    schemaVersion: 2,
    hmVersion: getAppVersion(),
    createdAt: new Date().toISOString(),
    profile: profileRes.value,
    redacted,
    categories: catFilter.selected,
    source: { hostAlias: hostRes.value, platform, arch: process.arch, isWsl, roots: sourceRoots },
    inventory: {
      harnesses, utilities, lsps, apps,
      mcps: { catalogSummary: mcpCatalogMatches, definitions: mcpDefinitions, requiredEnvVars: requiredMcpEnvVars },
      skills, statuslines, shellProfiles, hmSettings,
    },
    files,
  };
  const summary = {
    profile: profileRes.value, categories: catFilter.selected, harnesses: harnesses.length, utilities: utilities.length,
    lsps: lsps.length, apps: apps.length, mcps: mcpDefinitions.length || mcpCatalogMatches.length,
    skills: skills.catalogIds.length + skills.custom.length, statuslines: statuslines.length,
    shellProfiles: shellProfiles.length, files: files.length, excludedAuthFiles: skippedAuth.length,
  };
  return { payload, summary, skippedAuth };
}

/**
 * Capture, encode, and write/push a Gold Setup `.hmbundle` (local file or Git remote).
 *
 * @param {Record<string, any>} opts
 * @returns {Promise<Record<string, any>>}
 */
export async function exportSetupBundle(opts) {
  const redacted = Boolean(opts.redacted);
  const passphrase = typeof opts.passphrase === 'string' ? opts.passphrase : '';
  if (redacted && passphrase) {
    throw Object.assign(
      new Error('Cannot combine `redacted: true` with an encryption passphrase; omit `passphrase` for a shareable redacted bundle or omit `redacted` for an encrypted bundle.'),
      { code: 'INVALID_OPTION' }
    );
  }
  const mode = redacted ? 'redacted' : 'encrypted';
  if (mode === 'encrypted' && !passphrase) {
    throw Object.assign(
      new Error('Encrypted export requires a passphrase (`--passphrase-file <path>` or `HM_SETUP_PASSPHRASE`), or pass `--redacted` for a shareable redacted bundle.'),
      { code: 'PASSPHRASE_REQUIRED' }
    );
  }

  const cfg = opts.config || loadConfigReadOnly(opts.configDir ? { configDir: opts.configDir } : {});
  const remote = resolveSetupRemoteTarget(opts.target, cfg);
  if (remote.isRemote && remote.error) {
    throw Object.assign(new Error(remote.error), { code: 'INVALID_OPTION' });
  }

  const { payload, summary, skippedAuth } = await captureSetupSnapshot(opts);
  const envelope = encodeSetupBundle(payload, {
    mode,
    passphrase: passphrase || null,
    profile: payload.profile,
    host: payload.source.hostAlias,
    summary,
    note: opts.note || null,
    homeDir: opts.homeDir || os.homedir(),
  });

  if (remote.isRemote && remote.url) {
    const pushRes = await pushBundleToGitRemote(
      { url: remote.url, displayUrl: remote.displayUrl || remote.url },
      envelope,
      {
        host: payload.source.hostAlias,
        profile: payload.profile,
        dryRun: Boolean(opts.dryRun),
        signal: opts.signal,
        env: opts.env,
        gitExe: opts.gitExe,
      }
    );
    return {
      ok: true,
      dryRun: Boolean(opts.dryRun),
      transport: 'git-remote',
      destination: pushRes.remoteDisplayUrl,
      bundleRelPath: pushRes.bundleRelPath,
      host: pushRes.host,
      profile: pushRes.profile,
      mode,
      encrypted: Boolean(passphrase),
      redacted,
      pushed: pushRes.pushed,
      summary,
      excludedAuthFiles: skippedAuth.length,
    };
  }

  const absOut = path.resolve(opts.target);
  if (opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      transport: 'file',
      destination: absOut,
      profile: payload.profile,
      host: payload.source.hostAlias,
      mode,
      encrypted: Boolean(passphrase),
      redacted,
      bytes: Buffer.byteLength(JSON.stringify(envelope, null, 2) + '\n', 'utf8'),
      sha256: null,
      summary,
      excludedAuthFiles: skippedAuth.length,
    };
  }

  const written = writeSetupBundleFile(absOut, envelope);
  return {
    ok: true,
    dryRun: false,
    transport: 'file',
    destination: written.path,
    profile: payload.profile,
    host: payload.source.hostAlias,
    mode,
    encrypted: Boolean(passphrase),
    redacted,
    bytes: written.bytes,
    sha256: written.sha256,
    summary,
    excludedAuthFiles: skippedAuth.length,
  };
}
