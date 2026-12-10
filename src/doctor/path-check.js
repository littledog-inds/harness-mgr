// Doctor submodule: startup self-PATH shadow check (#519)

import crypto from 'node:crypto';
import path from 'node:path';
import { checkHmInstallHygiene } from './installs.js';
import { getConfigPath } from '../config.js';
import { writeFileAtomic, readRegularFileNoFollowSafe } from '../fs-safe.js';
import { isCiEnv } from '../ansi.js';
import { sanitizeText } from '../text.js';

export const FIX_PATH_COMMAND = 'hm doctor --fix-path';
const MAX_SILENCED = 20;

/** `HM_NO_PATH_CHECK=1` and CI turn the unprompted check off. */
export function isPathCheckDisabled(env = process.env) {
  return env.HM_NO_PATH_CHECK === '1' || isCiEnv(env);
}

/** Stable id for one set of installs in PATH order; an upgrade or a new copy changes it. */
export function getHmInstallFingerprint(installs) {
  const parts = (installs || []).map((i) => [i?.execPath ?? null, i?.installType ?? null, i?.version ?? null]);
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

function silenceFilePath(opts) {
  return path.join(path.dirname(getConfigPath(opts)), 'path-check.json');
}

function readSilenced(opts) {
  try {
    const { raw } = readRegularFileNoFollowSafe(silenceFilePath(opts), { maxBytes: 8192 });
    const list = JSON.parse(String(raw))?.silenced;
    return Array.isArray(list) ? list.filter((f) => typeof f === 'string') : [];
  } catch {
    return [];
  }
}

export function isPathCheckSilenced(fingerprint, opts = {}) {
  return readSilenced(opts).includes(fingerprint);
}

/**
 * @param {string} fingerprint
 * @param {{ configDir?: string }} [opts]
 * @returns {{ ok: true } | { ok: false, error: string }}
 * @feature config-writes
 * @boundary Atomically writes silenced install-set fingerprints to <configDir>/path-check.json (mode 0600).
 */
export function silencePathCheck(fingerprint, opts = {}) {
  try {
    const silenced = [...readSilenced(opts).filter((f) => f !== fingerprint), fingerprint].slice(-MAX_SILENCED);
    writeFileAtomic(silenceFilePath(opts), `${JSON.stringify({ silenced }, null, 2)}\n`, { mode: 0o600 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Yield once (so a caller's first paint is not delayed), then scan PATH for distinct `hm` installs.
 * Filesystem reads only: no subprocess, no network.
 *
 * @param {Parameters<typeof checkHmInstallHygiene>[0]} [opts]
 * @returns {Promise<null | { item: any, active: any, shadowed: any[], cleanupCommands: any[], fingerprint: string }>}
 */
export async function checkHmSelfInstalls(opts = {}) {
  await new Promise((resolve) => setImmediate(resolve));
  const hygiene = checkHmInstallHygiene(opts);
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  if (!item) return null;
  return {
    item,
    active: item.activeInstall,
    shadowed: item.shadowedInstalls,
    cleanupCommands: item.cleanupCommands,
    fingerprint: getHmInstallFingerprint(item.allInstalls),
  };
}

export function describeHmInstall(inst) {
  const version = inst?.version ? ` v${inst.version}` : '';
  return sanitizeText(`${inst?.execPath || inst?.installDir || 'unknown'} (${inst?.installType || 'manual'}${version})`);
}
