// Bridge from `hm remote compare` to Gold Setup (#664) export & pre-mutation-backed apply (#259).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { snapshotBeforeMutation } from '../auto-backup.js';
import { getConfigDir } from '../platform.js';
import { isPathInsideDir, lstatSafe, writeFileAtomic } from '../fs-safe.js';
import { redactPayloadDeep } from '../mcp-server.js';
import { isAuthOrSecretPath } from './data-rpc.js';

export const GOLD_SETUP_BRIDGE_FORMAT = 'hm-gold-setup-bridge';
export const GOLD_SETUP_BRIDGE_SCHEMA_VERSION = 1;
const REDACTED_MARKER_RE = /\[REDACTED[^\]]*\]/;

// Only real rule and harness config files are writeable; statuslines are synthetic summaries
// and shell profiles are always manual-review only.
const APPLYABLE_TEXT_CATEGORIES = new Set(['rules', 'configs']);

// Strict static allowlist of non-auth harness config logical paths that compare apply may write.
// Prevents an untrusted remote peer from steering writes to ~/.zshrc, LaunchAgents, autostart, or hm config.json.
const ALLOWED_APPLY_CONFIG_PATHS = Object.freeze(
  new Set([
    '~/.claude/settings.json',
    '~/.claude.json',
    '~/.codex/config.toml',
    '~/.gemini/settings.json',
    '~/.gemini/config/mcp_config.json',
    '~/.gemini/antigravity/mcp_config.json',
    '~/.config/opencode/opencode.json',
    '~/.config/opencode/opencode.jsonc',
    '~/.hermes/config.yaml',
    '~/.pi/agent/settings.json',
    '~/.cursor/mcp.json',
    '~/.cursor/cli-config.json',
    '~/.grok/config.json',
  ])
);

const ALLOWED_APPLY_RULE_PATHS = Object.freeze(
  new Set([
    '~/.claude/claude.md',
    '~/.codex/agents.md',
    '~/.gemini/gemini.md',
    '~/.opencode/agents.md',
    '~/.hermes/soul.md',
  ])
);

/**
 * Verify that `logicalPath` is an explicitly allowlisted non-auth path for `category`.
 *
 * @param {string} category
 * @param {string} logicalPath
 * @returns {boolean}
 */
export function isAllowedCompareApplyPath(category, logicalPath) {
  const norm = String(logicalPath || '').trim().replace(/\\/g, '/');
  if (!norm || norm.includes('\0') || norm.includes('..') || isAuthOrSecretPath(norm)) return false;
  const lower = norm.toLowerCase();
  if (category === 'configs') return ALLOWED_APPLY_CONFIG_PATHS.has(lower);
  if (category === 'rules') return ALLOWED_APPLY_RULE_PATHS.has(lower);
  return false;
}

function selectReportItems(report, { keys = null, categories = null, includeDrifted = true, includeRemoteOnly = true } = {}) {
  const keySet = Array.isArray(keys) && keys.length > 0 ? new Set(keys.map((k) => String(k).toLowerCase())) : null;
  const catSet = Array.isArray(categories) && categories.length > 0 ? new Set(categories) : null;
  return (Array.isArray(report?.items) ? report.items : []).filter((it) => {
    if (it.displayPath && isAuthOrSecretPath(it.displayPath)) return false;
    if (catSet && !catSet.has(it.category)) return false;
    if (keySet) {
      // Match strictly on the locally synthesized `${category}:${key}` id so a peer-controlled
      // `key` on a `configs` entry can never collide with a selected `rules` item id.
      return keySet.has(String(it.id || '').toLowerCase());
    }
    if (it.status === 'remote-only' && includeRemoteOnly) return true;
    if (it.status === 'drifted' && includeDrifted) return true;
    return false;
  });
}

/**
 * Build a portable, strictly redacted Gold Setup (#664) manifest from a comparison report.
 * Never includes protected auth files or raw secret values.
 *
 * @param {Record<string, any>} report
 * @param {{ keys?: string[] | null, categories?: string[] | null, includeDrifted?: boolean, includeRemoteOnly?: boolean }} [opts]
 * @feature remote-control
 * @feature secret-redaction
 * @boundary Builds a strictly redacted, OS-neutral Gold Setup bridge manifest from selected compared items with zero auth files or raw secrets.
 */
export function buildGoldSetupManifest(report, opts = {}) {
  const selected = selectReportItems(report, opts);
  /** @type {Record<string, any[]>} */
  const setup = {
    harnesses: [],
    utilities: [],
    lsps: [],
    apps: [],
    mcps: [],
    skills: [],
    statuslines: [],
    rules: [],
    configs: [],
    shellProfiles: [],
  };

  for (const item of selected) {
    if (!Object.hasOwn(setup, item.category)) continue;
    const remote = item.remote || {};
    setup[item.category].push({
      id: item.id,
      key: item.key,
      name: item.name,
      status: item.status,
      ...(item.displayPath ? { logicalPath: item.displayPath } : {}),
      ...(remote.version ? { version: remote.version } : {}),
      ...(remote.harness ? { harness: remote.harness } : {}),
      ...(remote.transport ? { transport: remote.transport, command: remote.command || null, origin: remote.origin || null } : {}),
      ...(Array.isArray(remote.harnesses) ? { harnesses: remote.harnesses } : {}),
      ...(Array.isArray(remote.scopes) ? { scopes: remote.scopes } : {}),
      ...(remote.fingerprint ? { fingerprint: remote.fingerprint } : {}),
      ...(typeof item.remoteContent === 'string' ? { content: item.remoteContent } : {}),
    });
  }

  return redactPayloadDeep({
    schemaVersion: GOLD_SETUP_BRIDGE_SCHEMA_VERSION,
    format: GOLD_SETUP_BRIDGE_FORMAT,
    generatedAt: new Date().toISOString(),
    redacted: true,
    bridgeTargetIssue: 664,
    sourceHost: report?.remote || null,
    targetHost: report?.local || null,
    itemCount: selected.length,
    setup,
  });
}

/**
 * Export a Gold Setup bridge manifest atomically with mode 0600.
 *
 * @param {string} outPath
 * @param {Record<string, any>} report
 * @param {Record<string, any>} [opts]
 * @feature config-writes
 * @boundary Writes a redacted Gold Setup manifest atomically with mode 0600, refusing symlinked destinations.
 */
export function exportGoldSetupManifest(outPath, report, opts = {}) {
  const resolved = path.resolve(String(outPath || ''));
  const st = lstatSafe(resolved);
  if (st?.isSymbolicLink()) {
    throw new Error(`Refusing to write Gold Setup manifest to symlink "${resolved}".`);
  }
  const manifest = buildGoldSetupManifest(report, opts);
  writeFileAtomic(resolved, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
    tmpPrefix: '.hm-compare-gold',
  });
  return { ok: true, path: resolved, itemCount: manifest.itemCount, manifest };
}

/**
 * Resolve an OS-neutral logical path (`~/...` or `$HM_CONFIG_DIR/...`) strictly inside local home/config roots.
 *
 * @param {string} logicalPath
 * @param {{ homeDir?: string, configDir?: string }} [opts]
 * @returns {{ ok: boolean, absPath?: string, rootDir?: string, error?: string }}
 */
export function resolveLogicalLocalPath(logicalPath, { homeDir = os.homedir(), configDir = getConfigDir() } = {}) {
  const raw = String(logicalPath || '').trim().replace(/\\/g, '/');
  if (!raw || raw.includes('\0')) return { ok: false, error: 'Empty or invalid logical path.' };

  let rootDir = null;
  let rel = null;
  if (raw.startsWith('~/')) {
    rootDir = path.resolve(homeDir);
    rel = raw.slice(2);
  } else if (raw.startsWith('$HM_CONFIG_DIR/')) {
    rootDir = path.resolve(configDir);
    rel = raw.slice('$HM_CONFIG_DIR/'.length);
  } else {
    return { ok: false, error: `Unsupported logical path "${raw}" (must start with ~/ or $HM_CONFIG_DIR/).` };
  }

  const segs = rel.split('/').filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === '.' || s === '..')) {
    return { ok: false, error: `Unsafe path traversal in "${raw}".` };
  }
  const absPath = path.resolve(rootDir, ...segs);
  if (!isPathInsideDir(absPath, rootDir)) {
    return { ok: false, error: `Resolved path escapes local root: "${raw}".` };
  }
  if (isAuthOrSecretPath(absPath)) {
    return { ok: false, error: `Refused protected auth/credential path "${raw}".` };
  }

  // Reject any existing symlink along the target path or its parent directories inside rootDir
  let cur = rootDir;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    const st = lstatSafe(cur);
    if (st?.isSymbolicLink()) {
      return { ok: false, error: `Refused symlinked destination "${raw}".` };
    }
  }
  return { ok: true, absPath, rootDir };
}

function buildManualInstallHint(item) {
  if (item.category === 'harnesses' || item.category === 'utilities' || item.category === 'lsps' || item.category === 'apps') {
    return `hm install ${item.key}`;
  }
  if (item.category === 'skills') return `hm skills install ${item.key}`;
  if (item.category === 'mcps') return `hm mcp sync (configure "${item.name}" from compared machine)`;
  if (item.category === 'statuslines') return `hm statusline sync (or review ${item.displayPath || item.name})`;
  if (item.category === 'shellProfiles') return `Review diff and merge into ${item.displayPath || item.name} manually`;
  return `Review ${item.name}`;
}

/**
 * Apply selected remote-only / drifted items to the local machine safely with `#259` pre-mutation backups.
 * Only explicitly allowlisted non-auth rules/configs are written atomically (refusing `[REDACTED...]` placeholders
 * unless `force: true`); tools, skills, MCPs, statuslines, and shell profiles emit explicit manual/Gold Setup plans.
 *
 * @param {Record<string, any>} report
 * @param {{
 *   keys?: string[] | null,
 *   categories?: string[] | null,
 *   dryRun?: boolean,
 *   force?: boolean,
 *   homeDir?: string,
 *   configDir?: string,
 *   preMutationBackup?: (targets: string[]) => Promise<{ ok: boolean, backupId?: string | null, error?: string }>,
 *   signal?: AbortSignal | null,
 * }} [opts]
 * @feature config-writes
 * @feature backup-store
 * @boundary Applies only explicitly allowlisted non-auth compared rules/configs atomically with mode 0600 after taking a #259 pre-mutation backup, refusing untrusted peer paths, auth files, symlink escapes, and placeholder overwrites without --force.
 */
export async function applyCompareSelection(report, opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const configDir = opts.configDir || getConfigDir();
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);
  const explicitKeys = Array.isArray(opts.keys) && opts.keys.length > 0;
  const selected = selectReportItems(report, { keys: opts.keys, categories: opts.categories });

  const plannedWrites = [];
  const skipped = [];
  const manualPlans = [];

  for (const item of selected) {
    if (!APPLYABLE_TEXT_CATEGORIES.has(item.category)) {
      manualPlans.push({
        id: item.id,
        category: item.category,
        name: item.name,
        command: buildManualInstallHint(item),
      });
      continue;
    }
    // Config files (settings.json, config.toml, .claude.json) can hold hooks/MCP commands; require explicit item selection.
    if (item.category === 'configs' && !explicitKeys) {
      manualPlans.push({
        id: item.id,
        category: item.category,
        name: item.name,
        command: `Inspect redacted diff and apply explicitly in TUI or review ${item.displayPath || item.name}`,
      });
      continue;
    }
    if (item.truncated === true || item.remote?.truncated === true) {
      skipped.push({ id: item.id, name: item.name, reason: 'Remote file was truncated at size limit and cannot be safely applied.' });
      continue;
    }
    if (typeof item.remoteContent !== 'string' || !item.displayPath) {
      skipped.push({ id: item.id, name: item.name, reason: 'No redacted file content available to apply.' });
      continue;
    }
    if (!isAllowedCompareApplyPath(item.category, item.displayPath)) {
      skipped.push({
        id: item.id,
        name: item.name,
        reason: `Refused unallowlisted apply path "${item.displayPath}" for category "${item.category}".`,
      });
      continue;
    }
    const target = resolveLogicalLocalPath(item.displayPath, { homeDir, configDir });
    if (!target.ok) {
      skipped.push({ id: item.id, name: item.name, reason: target.error });
      continue;
    }
    if (!force && (item.remote?.redacted === true || REDACTED_MARKER_RE.test(item.remoteContent))) {
      skipped.push({
        id: item.id,
        name: item.name,
        reason: 'Remote file contains [REDACTED] secret placeholders or rewritten paths; pass --force or merge manually to avoid clobbering local config.',
      });
      continue;
    }
    plannedWrites.push({ item, absPath: target.absPath, content: item.remoteContent });
  }

  if (dryRun || plannedWrites.length === 0) {
    return {
      ok: true,
      dryRun,
      backupId: null,
      applied: plannedWrites.map((w) => ({ id: w.item.id, name: w.item.name, path: w.absPath, displayPath: w.item.displayPath })),
      failed: [],
      skipped,
      manualPlans,
    };
  }

  const targetPaths = plannedWrites.map((w) => w.absPath);
  const backupFn =
    typeof opts.preMutationBackup === 'function'
      ? opts.preMutationBackup
      : (targets) => snapshotBeforeMutation('remote-compare-apply', targets, { allowSkipped: true, signal: opts.signal });
  const backupRes = await backupFn(targetPaths);
  if (!backupRes?.ok && !force) {
    return {
      ok: false,
      code: 'BACKUP_FAILED',
      error: `Aborting compare apply: pre-mutation backup failed (${backupRes?.error || 'unknown error'}).`,
      dryRun: false,
      backupId: null,
      applied: [],
      failed: [],
      skipped,
      manualPlans,
    };
  }

  const applied = [];
  const failed = [];
  for (const w of plannedWrites) {
    try {
      fs.mkdirSync(path.dirname(w.absPath), { recursive: true, mode: 0o700 });
      writeFileAtomic(w.absPath, w.content, { mode: 0o600, tmpPrefix: '.hm-compare-apply' });
      applied.push({ id: w.item.id, name: w.item.name, path: w.absPath, displayPath: w.item.displayPath });
    } catch (err) {
      failed.push({
        id: w.item.id,
        name: w.item.name,
        path: w.absPath,
        displayPath: w.item.displayPath,
        error: err?.message || String(err),
      });
    }
  }

  const backupSkipped = !backupRes?.ok;
  return {
    ok: failed.length === 0,
    ...(failed.length > 0 ? { code: 'PARTIAL_APPLY_FAILED', error: `Failed to write ${failed.length} file(s).` } : {}),
    dryRun: false,
    backupId: backupRes?.backupId || null,
    ...(backupSkipped ? { backupSkipped: true, backupError: backupRes?.error || 'unknown error' } : {}),
    applied,
    failed,
    skipped,
    manualPlans,
  };
}
