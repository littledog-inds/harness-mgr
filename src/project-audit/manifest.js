// Optional project manifest (`hm.json`) discovery, opt-in host probes, and skill-lint evaluation.

import os from 'node:os';
import path from 'node:path';
import { IS_WIN } from '../platform.js';
import {
  collectManifestMcpCandidates,
  discoverProjectManifest,
  evaluateProjectManifest,
  isManifestMcpRequirementSatisfied,
} from '../project-manifest.js';
import { projectSkillLintFindings } from '../doctor/skill-budget.js';
import { resolveSkillLimits } from '../ecosystem/skill-budget.js';
import { toPosixRelPath } from './shared.js';
import { collectRepoMcpServersInChain } from './mcp.js';

const SCANNER_MOD_URL = new URL('../scanner.js', import.meta.url);
const MCP_MOD_URL = new URL('../ecosystem/mcp.js', import.meta.url);
const CONFIG_MOD_URL = new URL('../config.js', import.meta.url);

function createEmptyManifestEval() {
  return {
    found: false,
    valid: true,
    status: 'absent',
    path: null,
    relPath: null,
    projectRoot: null,
    hostChecksSkipped: false,
    checks: {
      harnessesChecked: 0,
      harnessesMissing: 0,
      harnessesOutdated: 0,
      harnessesSkipped: 0,
      mcpsChecked: 0,
      mcpsMissing: 0,
      mcpsSkipped: 0,
      instructionsChecked: 0,
      instructionsMissing: 0,
    },
    items: /** @type {Array<any>} */ ([]),
  };
}

/**
 * Scan host harnesses on explicit opt-in (`includeHost: true`) without triggering config migrations.
 *
 * @param {AbortSignal | null} signal
 * @param {() => void} throwIfAborted
 * @returns {Promise<{ harnesses: Array<any>, failed: boolean }>}
 */
async function probeHostHarnessesForManifest(signal, throwIfAborted) {
  throwIfAborted();
  let harnesses = [];
  let failed = false;
  try {
    const { scanHostHarnesses } = await import(SCANNER_MOD_URL.href);
    const { loadConfigReadOnly } = await import(CONFIG_MOD_URL.href);
    // Read-only config: the audit must never trigger legacy config/cache directory migrations.
    const scanRes = await scanHostHarnesses({
      skipCacheWrite: true,
      config: loadConfigReadOnly(),
      ...(signal ? { signal } : {}),
    });
    if (Array.isArray(scanRes?.harnesses)) harnesses = scanRes.harnesses;
    else failed = true;
  } catch {
    failed = true;
  }
  // `scanHostHarnesses` returns an empty result on abort instead of throwing.
  throwIfAborted();
  return { harnesses: failed ? [] : harnesses, failed };
}

/**
 * Scan user-HOME MCP configs on explicit opt-in (`includeHost: true`) when repo MCPs did not satisfy requirements.
 *
 * @param {string} absCwd
 * @param {string | null} homeDir
 * @param {() => void} throwIfAborted
 * @returns {Promise<{ mcpServers: Array<any>, failed: boolean }>}
 */
async function probeUserMcpsForManifest(absCwd, homeDir, throwIfAborted) {
  throwIfAborted();
  let mcpServers = [];
  let failed = false;
  try {
    const { scanHarnessConfigsAndMcps } = await import(MCP_MOD_URL.href);
    const effHome = typeof homeDir === 'string' && homeDir.trim() ? homeDir : os.homedir();
    const appData =
      typeof homeDir === 'string' && homeDir.trim()
        ? path.join(effHome, 'AppData', 'Roaming')
        : process.env.APPDATA || path.join(effHome, 'AppData', 'Roaming');
    const localAppData =
      typeof homeDir === 'string' && homeDir.trim()
        ? path.join(effHome, 'AppData', 'Local')
        : process.env.LOCALAPPDATA || path.join(effHome, 'AppData', 'Local');
    const hermesHome = IS_WIN ? path.join(localAppData, 'hermes') : path.join(effHome, '.hermes');
    const ecoRes = scanHarnessConfigsAndMcps({
      ...(typeof homeDir === 'string' && homeDir.trim() ? { home: effHome } : {}),
      appData,
      hermesHome,
      opts: { cwd: absCwd },
    });
    if (Array.isArray(ecoRes?.mcpServers)) mcpServers = ecoRes.mcpServers;
    else failed = true;
  } catch {
    failed = true;
  }
  throwIfAborted();
  return { mcpServers: failed ? [] : mcpServers, failed };
}

/**
 * Discover and evaluate optional `hm.json` project manifest plus repo skill lint findings.
 * Strictly repo-only by default; host harness and user-HOME MCP scans run only with `includeHost: true`
 * or caller-supplied `harnesses`/`mcpServers`.
 *
 * @param {{
 *   absCwd: string,
 *   gitRoot: string | null,
 *   containmentRoots: string[],
 *   platform: string,
 *   harnesses: Array<any> | null,
 *   mcpServers: Array<any> | null,
 *   homeDir: string | null,
 *   includeHost: boolean,
 *   signal: AbortSignal | null,
 *   repoMcpServers: Array<{ name: string, harnessId: string, scope: 'project', projectPath: string, configPath: string, enabled: boolean }>,
 *   workspaceSkills: any,
 *   budget: any,
 *   skillBudget: any,
 *   pushItem: (item: any) => void,
 *   throwIfAborted: () => void,
 * }} opts
 */
export async function auditProjectManifest({
  absCwd,
  gitRoot,
  containmentRoots,
  platform,
  harnesses,
  mcpServers,
  homeDir,
  includeHost,
  signal,
  repoMcpServers,
  workspaceSkills,
  budget,
  skillBudget,
  pushItem,
  throwIfAborted,
}) {
  const manifestDiscovery = discoverProjectManifest(absCwd, { gitRoot, platform });

  const displayPath = (p) => toPosixRelPath(p, absCwd);
  const skillLimits = resolveSkillLimits(manifestDiscovery.valid ? manifestDiscovery.manifest?.skills : null);
  for (const item of projectSkillLintFindings(workspaceSkills, budget, skillBudget, skillLimits, displayPath)) {
    pushItem(item);
  }

  let projectManifestEval = createEmptyManifestEval();
  let filesChecked = 0;

  if (manifestDiscovery.found) {
    filesChecked++;
    let resolvedHarnesses = Array.isArray(harnesses) ? harnesses : [];
    let resolvedEcoMcps = Array.isArray(mcpServers) ? mcpServers : [];
    const allowHostProbes = Boolean(includeHost);
    let skipHostHarnessCheck = harnesses === null && !allowHostProbes;
    let skipUserMcpCheck = mcpServers === null && !allowHostProbes;
    let harnessScanFailed = false;
    let userMcpScanFailed = false;

    if (manifestDiscovery.valid && manifestDiscovery.manifest) {
      const manifest = manifestDiscovery.manifest;
      // 1. Collect repo MCP configs from every directory between cwd and the Git/project root (cwd is already read).
      repoMcpServers.push(
        ...collectRepoMcpServersInChain(absCwd, {
          topDir: manifestDiscovery.gitRoot || gitRoot || manifestDiscovery.projectRoot,
          projectRoot: manifestDiscovery.projectRoot,
          containmentRoots,
          skipCwd: true,
        })
      );

      // 2. Host harness scanning requires explicit `includeHost: true` (never triggered automatically in repo-only CI!)
      if (allowHostProbes && harnesses === null && manifest.harnesses.length > 0) {
        skipHostHarnessCheck = false;
        const probe = await probeHostHarnessesForManifest(signal, throwIfAborted);
        resolvedHarnesses = probe.harnesses;
        harnessScanFailed = probe.failed;
      }

      // 3. User-HOME MCP scanning requires explicit `includeHost: true` AND only runs if repo MCPs didn't satisfy
      // Same match criteria as the evaluator (name + scope + harness), not the server name alone.
      // Project-scoped requirements count too: Claude keeps them in `~/.claude.json` under
      // `projects[<dir>].mcpServers`. The evaluator then drops host entries that belong to another project.
      const repoMcpCandidates = collectManifestMcpCandidates({ repoMcpServers });
      const needsUserMcpScan =
        allowHostProbes &&
        mcpServers === null &&
        manifest.mcp.some((req) => !isManifestMcpRequirementSatisfied(req, repoMcpCandidates));
      if (needsUserMcpScan) {
        skipUserMcpCheck = false;
        const probe = await probeUserMcpsForManifest(absCwd, homeDir, throwIfAborted);
        resolvedEcoMcps = probe.mcpServers;
        userMcpScanFailed = probe.failed;
      }
    }

    projectManifestEval = evaluateProjectManifest({
      manifestResult: manifestDiscovery,
      cwd: absCwd,
      harnesses: resolvedHarnesses,
      repoMcpServers,
      ecosystemMcpServers: resolvedEcoMcps,
      skipHostHarnessCheck,
      skipUserMcpCheck,
      harnessScanFailed,
      userMcpScanFailed,
      platform,
    });
    for (const item of projectManifestEval.items) {
      pushItem(item);
    }
  }

  return { manifestDiscovery, projectManifestEval, skillLimits, filesChecked };
}
