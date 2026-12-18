// @ts-check
// Change-only local auto-SBOM persistence (`sbom.cdx.json` + `sbom.prev.cdx.json`) (#1070).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, getConfigDir, readPlatformEnvVar } from '../platform.js';
import { acquireWriterLock } from '../file-lock.js';
import { readRegularFileNoFollowSafe, writeFileAtomic } from '../fs-safe.js';
import { buildCycloneDxSbom, computeSbomNormalizedHash } from './cyclonedx.js';
import { assertNoSurvivingSecrets, createReproAnonymizer, scanForSurvivingSecrets } from './redact.js';

export const AUTO_SBOM_FILENAME = 'sbom.cdx.json';
export const AUTO_SBOM_PREV_FILENAME = 'sbom.prev.cdx.json';
const MAX_SBOM_BYTES = 8 * 1024 * 1024;
const TRUTHY_RE = /^(?:1|true|yes)$/i;

/**
 * Resolve `<configDir>/sbom.cdx.json` and `<configDir>/sbom.prev.cdx.json`.
 *
 * @param {{ configDir?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {{ configDir: string, currentPath: string, prevPath: string }}
 */
export function getLocalSbomPaths(opts = {}) {
  const env = opts.env || process.env;
  const envConfigDir = readPlatformEnvVar(env, 'HM_CONFIG_DIR', IS_WIN);
  const rawDir =
    typeof opts.configDir === 'string' && opts.configDir.trim()
      ? opts.configDir.trim()
      : envConfigDir || getConfigDir(opts.env ? { env } : undefined);
  const configDir = path.resolve(rawDir);
  return {
    configDir,
    currentPath: path.join(configDir, AUTO_SBOM_FILENAME),
    prevPath: path.join(configDir, AUTO_SBOM_PREV_FILENAME),
  };
}

/**
 * Determine whether automatic local SBOM maintenance must be skipped for this run.
 *
 * @param {{
 *   dryRun?: boolean,
 *   check?: boolean,
 *   env?: Record<string, string | undefined>,
 *   config?: { autoSbom?: boolean } | null,
 * }} [opts]
 * @returns {{ skip: boolean, reason: string | null }}
 */
export function shouldSkipAutoSbom(opts = {}) {
  if (opts.dryRun) return { skip: true, reason: 'dry-run' };
  if (opts.check) return { skip: true, reason: 'check-only' };
  const env = opts.env || process.env;
  if (TRUTHY_RE.test(String(env?.HM_NO_CACHE || '').trim())) return { skip: true, reason: 'HM_NO_CACHE' };
  if (TRUTHY_RE.test(String(env?.HM_DISABLE_HOST_DISCOVERY || '').trim())) {
    return { skip: true, reason: 'HM_DISABLE_HOST_DISCOVERY' };
  }
  if (String(env?.HM_SANDBOX_ROOT || '').trim()) return { skip: true, reason: 'HM_SANDBOX_ROOT' };
  if (String(env?.HM_REPRO_OVERLAY || '').trim()) return { skip: true, reason: 'HM_REPRO_OVERLAY' };
  if (opts.config && opts.config.autoSbom === false) return { skip: true, reason: 'autoSbom:false' };
  return { skip: false, reason: null };
}

/**
 * Safely read and parse an on-disk CycloneDX SBOM JSON file (no symlink follow, bounded size).
 *
 * @param {string} filePath
 * @returns {{ ok: true, bom: Record<string, any>, raw: string, sha256: string } | { ok: false, reason: string }}
 */
export function readLocalSbomFile(filePath) {
  const res = readRegularFileNoFollowSafe(filePath, { maxBytes: MAX_SBOM_BYTES, skipTruncated: true });
  if (res.status !== 'ok') {
    return { ok: false, reason: res.status === 'missing' ? 'missing' : 'unreadable' };
  }
  if (res.truncated || typeof res.raw !== 'string') {
    return { ok: false, reason: res.truncated ? 'too-large' : 'unreadable' };
  }
  try {
    const parsed = JSON.parse(res.raw);
    const validComponents =
      Array.isArray(parsed?.components) &&
      parsed.components.every((c) => Boolean(c && typeof c === 'object' && !Array.isArray(c)));
    if (!parsed || typeof parsed !== 'object' || parsed.bomFormat !== 'CycloneDX' || !validComponents) {
      return { ok: false, reason: 'invalid-cyclonedx' };
    }
    const sha256 = crypto.createHash('sha256').update(res.raw, 'utf8').digest('hex');
    return { ok: true, bom: parsed, raw: res.raw, sha256 };
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }
}

/**
 * Update `<configDir>/sbom.cdx.json` atomically (`0600`) ONLY when the normalized inventory hash changes,
 * rotating the prior file to `<configDir>/sbom.prev.cdx.json`.
 * Never writes if fail-closed secret scanning detects any surviving sensitive pattern.
 *
 * @param {{
 *   harnesses?: any[],
 *   utilities?: any[],
 *   desktopApps?: any,
 *   ecosystem?: any,
 *   wslDistros?: any[],
 * }} inventory
 * @param {{
 *   configDir?: string,
 *   env?: Record<string, string | undefined>,
 *   config?: { autoSbom?: boolean } | null,
 *   dryRun?: boolean,
 *   check?: boolean,
 *   platform?: string,
 *   arch?: string,
 *   isWsl?: boolean,
 *   offline?: boolean,
 *   includeDesktop?: boolean,
 *   includeMcp?: boolean,
 *   includeSkills?: boolean,
 *   lockWaitMs?: number,
 * }} [opts]
 * @returns {{ ok: boolean, skipped?: boolean, updated: boolean, rotated?: boolean, reason?: string, path?: string, prevPath?: string, sha256?: string, normalizedHash?: string, error?: string }}
 * @feature config-writes
 * @boundary Atomically persists redacted local CycloneDX SBOM (0600) only when the normalized inventory hash changes, skipping read-only, sandbox, and opted-out runs.
 */
export function maybeUpdateAutoSbom(inventory, opts = {}) {
  const gate = shouldSkipAutoSbom(opts);
  if (gate.skip) {
    return { ok: true, skipped: true, updated: false, reason: gate.reason || 'skipped' };
  }

  const paths = getLocalSbomPaths(opts);
  const env = opts.env || process.env;
  const ctx = createReproAnonymizer({ env, platform: opts.platform });
  const bom = buildCycloneDxSbom(inventory, {
    ctx,
    env,
    platform: opts.platform,
    arch: opts.arch,
    isWsl: opts.isWsl,
    offline: opts.offline !== false,
    includeDesktop: opts.includeDesktop,
    includeMcp: opts.includeMcp,
    includeSkills: opts.includeSkills,
  });

  const nextNormalizedHash = computeSbomNormalizedHash(bom);
  const serialized = JSON.stringify(bom, null, 2) + '\n';

  if (Buffer.byteLength(serialized, 'utf8') > MAX_SBOM_BYTES) {
    return {
      ok: false,
      updated: false,
      reason: 'too-large',
      error: `Generated SBOM exceeds maximum local cache size (${MAX_SBOM_BYTES} bytes).`,
    };
  }

  // Fail closed BEFORE touching disk.
  try {
    assertNoSurvivingSecrets([{ label: AUTO_SBOM_FILENAME, text: serialized }], { ctx });
  } catch (err) {
    return {
      ok: false,
      updated: false,
      reason: 'secret-scan-blocked',
      error: err?.message || String(err),
    };
  }

  try {
    fs.mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
    const lockWaitMs = Number.isFinite(opts.lockWaitMs) ? Math.max(0, Number(opts.lockWaitMs)) : 0;
    const release = acquireWriterLock(path.join(paths.configDir, '.hm-sbom.lock'), { waitMs: lockWaitMs });
    if (!release) {
      return { ok: false, updated: false, reason: 'locked', error: 'Could not acquire SBOM writer lock.' };
    }
    try {
      const existing = readLocalSbomFile(paths.currentPath);
      if (existing.ok) {
        const prevNormalizedHash = computeSbomNormalizedHash(existing.bom);
        if (prevNormalizedHash === nextNormalizedHash) {
          return {
            ok: true,
            updated: false,
            rotated: false,
            reason: 'unchanged',
            path: paths.currentPath,
            prevPath: paths.prevPath,
            sha256: existing.sha256,
            normalizedHash: nextNormalizedHash,
          };
        }
      }
      let rotated = false;
      if (existing.ok && existing.raw && scanForSurvivingSecrets(existing.raw, { ctx, label: AUTO_SBOM_PREV_FILENAME }).ok) {
        writeFileAtomic(paths.prevPath, existing.raw, { mode: 0o600, tmpPrefix: '.hm-sbom-prev' });
        rotated = true;
      }
      writeFileAtomic(paths.currentPath, serialized, { mode: 0o600, tmpPrefix: '.hm-sbom' });
      const sha256 = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
      return {
        ok: true,
        updated: true,
        rotated,
        path: paths.currentPath,
        prevPath: paths.prevPath,
        sha256,
        normalizedHash: nextNormalizedHash,
      };
    } finally {
      release();
    }
  } catch (err) {
    return {
      ok: false,
      updated: false,
      reason: 'write-failed',
      error: err?.message || String(err),
    };
  }
}
