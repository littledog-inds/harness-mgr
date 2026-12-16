// @ts-check
// Repro provisioning plan builder and public barrel for validation, script emission, and fidelity diff (#1071).
// Zero runtime dependencies — Node.js built-ins only.

import crypto from 'node:crypto';
import { EXCLUDED_DIR_SEGMENTS, isProtectedBackupAuthPath } from '../backup-path-rules.js';
import { getComponentProperty } from './cyclonedx.js';
import { classifyReproConfigRelPath, inspectReproBundle } from './inspect.js';
import { scanForSurvivingSecrets } from './redact.js';
import {
  defaultFormatForPlatform,
  resolveProvisionFormat,
  sanitizeCommentText,
  validateProvisionPurl,
} from './provision-validate.js';

export {
  ALLOWED_PROVISION_COMMANDS,
  SUPPORTED_PURL_ECOSYSTEMS,
  VALID_PROVISION_FORMATS,
  defaultFormatForPlatform,
  parsePurl,
  resolveProvisionFormat,
  sanitizeCommentText,
  validateAllowlistedArgv,
  validateProvisionPurl,
} from './provision-validate.js';
export {
  computeProvisionFidelityDiff,
  computeScriptBundleRelDir,
  renderProvisionScript,
} from './provision-scripts.js';

/** @type {Readonly<Record<'ps1' | 'sh' | 'dockerfile', ReadonlySet<string>>>} */
const FORMAT_SUPPORTED_COMMANDS = Object.freeze({
  ps1: new Set(['winget', 'npm', 'uv', 'cargo', 'scoop']),
  sh: new Set(['npm', 'brew', 'uv', 'cargo']),
  dockerfile: new Set(['npm', 'uv', 'cargo']),
});

const ALLOWED_APPDATA_SUBROOTS = new Set(['local', 'roaming']);
const ALLOWED_APPDATA_APP_DIRS = new Set([
  'claude', 'cursor', 'code', 'code - insiders', 'zed', 'windsurf', 'opencode', 'antigravity',
  'harness-mgr', 'cline', 'roo', 'continue', 'goose', 'aider', 'codex', 'gemini', 'hermes',
  'pi', 'grok', 'github-copilot', 'amp', 'crush', 'kilocode', 'droid', 'herdr',
]);

const WIN_INVALID_SEG_CHARS_RE = /[<>:"|?*]/;
const WIN_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * Stricter host-restore config allowlist layered atop `classifyReproConfigRelPath`:
 * rejects Windows path aliases (trailing dots/spaces, ADS colons, reserved device names) across all OSes,
 * excludes the backup store under both `config` and `home` buckets, and narrows `configs/home/AppData/...`
 * to known supported harness/app subdirectories so provisioning scripts and host `--apply` can never drop
 * files into unrelated Windows apps.
 *
 * @param {string} relPath
 * @returns {{ ok: true, bucket: 'config' | 'home', inner: string[] } | { ok: false, reason: string }}
 */
export function classifyProvisionConfigRelPath(relPath) {
  if (typeof relPath !== 'string' || /[\x00-\x1f\x7f]/.test(relPath)) {
    return { ok: false, reason: 'control-char' };
  }
  const rawSegs = relPath.split(/[\\/]+/);
  for (const seg of rawSegs) {
    if (!seg) continue;
    if (/[.\s]$/.test(seg)) return { ok: false, reason: 'windows-path-alias' };
    if (WIN_INVALID_SEG_CHARS_RE.test(seg)) return { ok: false, reason: 'windows-invalid-char' };
    if (WIN_RESERVED_DEVICE_RE.test(seg)) return { ok: false, reason: 'windows-reserved-device' };
  }
  const policy = classifyReproConfigRelPath(relPath);
  if (policy.ok === false) return policy;
  if (policy.inner.some((seg) => /[\x00-\x1f\x7f]/.test(seg))) {
    return { ok: false, reason: 'control-char' };
  }
  const syntheticPosix = `/${policy.inner.join('/')}`;
  if (isProtectedBackupAuthPath(syntheticPosix)) {
    return { ok: false, reason: 'protected-auth-path' };
  }
  if (
    (policy.bucket === 'config' && policy.inner[0]?.toLowerCase() === 'backups') ||
    policy.inner.some((seg, idx) => seg.toLowerCase() === 'harness-mgr' && policy.inner[idx + 1]?.toLowerCase() === 'backups')
  ) {
    return { ok: false, reason: 'backup-store-excluded' };
  }
  if (policy.inner.some((seg) => EXCLUDED_DIR_SEGMENTS.has(seg.toLowerCase()))) {
    return { ok: false, reason: 'excluded-dir-segment' };
  }
  if (policy.bucket === 'home' && policy.inner[0]?.toLowerCase() === 'appdata') {
    if (policy.inner.length < 4) return { ok: false, reason: 'disallowed-appdata-root' };
    const subRoot = policy.inner[1].toLowerCase();
    const appDir = policy.inner[2].toLowerCase();
    if (!ALLOWED_APPDATA_SUBROOTS.has(subRoot) || !ALLOWED_APPDATA_APP_DIRS.has(appDir)) {
      return { ok: false, reason: 'disallowed-appdata-app' };
    }
  }
  return policy;
}

/**
 * Validate and collect allowlisted config copy steps (with SHA-256 integrity digests) from bundle configs.
 *
 * @param {Record<string, string> | undefined} configs
 * @param {string[]} errors
 * @returns {Array<{ relPath: string, bucket: 'config' | 'home', inner: string[], sha256: string }>}
 */
function collectAllowlistedConfigSteps(configs, errors) {
  /** @type {Array<{ relPath: string, bucket: 'config' | 'home', inner: string[], sha256: string }>} */
  const configSteps = [];
  if (!configs || typeof configs !== 'object') return configSteps;
  for (const relPath of Object.keys(configs).sort()) {
    const policy = classifyProvisionConfigRelPath(relPath);
    if (policy.ok === false) {
      errors.push(`Config "${sanitizeCommentText(relPath, 160)}" blocked by allowlist policy (${policy.reason}).`);
      continue;
    }
    if (policy.inner.some((seg) => /[\x00-\x1f\x7f]/.test(seg))) {
      errors.push(`Config "${sanitizeCommentText(relPath, 160)}" contains control characters.`);
      continue;
    }
    const content = typeof configs[relPath] === 'string' ? configs[relPath] : '';
    const sha256 = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    configSteps.push({ relPath, bucket: policy.bucket, inner: policy.inner, sha256 });
  }
  return configSteps;
}

/**
 * Build an empty failed plan payload with standardized shape.
 *
 * @param {string[]} errors
 * @param {Record<string, any>} meta
 */
function failedPlanResult(errors, meta) {
  return {
    ok: false,
    errors,
    rejected: [],
    format: meta.format,
    bundlePath: meta.bundlePath ?? null,
    bundleFormat: meta.bundleFormat ?? null,
    bundlePlatform: meta.bundlePlatform ?? null,
    bundleArch: meta.bundleArch ?? null,
    hmVersion: meta.hmVersion ?? null,
    includeConfigs: Boolean(meta.includeConfigs),
    steps: [],
    manualSteps: [],
    skippedInactive: [],
    configSteps: [],
    _bundle: null,
  };
}

const LOCAL_NODE_MODULES_BIN_RE = /(?:^|[\\/])node_modules[\\/]\.bin(?:[\\/]|$)/i;

/**
 * Determine whether an active CycloneDX component came from a project-local or unverified install
 * (checking both SBOM properties and captured overlay inventory) so provisioning never turns a
 * local/forked package into a global registry install.
 *
 * @param {any} comp
 * @param {string} kind
 * @param {string} id
 * @param {any} env
 * @returns {string | null}
 */
function detectLocalOrUnverifiedProvenance(comp, kind, id, env) {
  if (getComponentProperty(comp, 'hm:installScope') === 'local') return 'project-local-install';
  if (getComponentProperty(comp, 'hm:localRegistrySpecValid') === 'false') return 'unverified-local-registry-spec';
  const compPath = getComponentProperty(comp, 'hm:path') || '';
  if (LOCAL_NODE_MODULES_BIN_RE.test(compPath)) return 'project-local-node-modules';
  const invList =
    kind === 'harness'
      ? env?.inventory?.harnesses
      : kind === 'utility'
        ? env?.inventory?.utilities
        : null;
  if (Array.isArray(invList)) {
    const idLower = String(id || '').toLowerCase();
    const match = invList.find((item) => item && String(item.id || '').toLowerCase() === idLower);
    if (match) {
      if (match.localRegistrySpecValid === false) return 'unverified-local-registry-spec';
      if (match.localPackageManager) return 'project-local-install';
      const invSource = String(match.source || '').trim().toLowerCase();
      if (invSource === 'local' || invSource.startsWith('local ') || invSource.startsWith('custom:')) {
        return 'project-local-or-custom-source';
      }
      if (LOCAL_NODE_MODULES_BIN_RE.test(String(match.activePath || ''))) return 'project-local-node-modules';
    }
  }
  return null;
}

/**
 * Build a validated provisioning plan from a repro bundle (path or pre-inspected bundle payload).
 * Fails closed (`ok: false`) if any active component PURL fails strict allowlist validation or if
 * any requested config relative path fails the shared allowlist policy.
 *
 * @param {string | { bom: any, env: any, configs?: Record<string, string>, path?: string, format?: string }} bundleOrPath
 * @param {{ format?: string | null, includeConfigs?: boolean, hostPlatform?: string }} [opts]
 */
export function buildProvisionPlan(bundleOrPath, opts = {}) {
  let bundle = null;
  let bundlePath = null;
  let bundleFormat = null;
  /** @type {string[]} */
  const errors = [];

  if (typeof bundleOrPath === 'string') {
    const insp = inspectReproBundle(bundleOrPath);
    bundlePath = insp.path || bundleOrPath;
    bundleFormat = insp.format || null;
    if (!insp.ok || !insp._bundle) {
      return failedPlanResult(insp.errors?.length ? [...insp.errors] : ['Repro bundle failed validation.'], {
        format: defaultFormatForPlatform(opts.hostPlatform),
        bundlePath,
        bundleFormat,
        bundlePlatform: insp.host?.platform || null,
        bundleArch: insp.host?.arch || null,
        hmVersion: insp.hmVersion || null,
        includeConfigs: opts.includeConfigs,
      });
    }
    if (insp.secretScanClean === false) {
      return failedPlanResult(
        [
          'Refused to provision bundle: secret scanner flagged potential sensitive patterns in bundle.',
          ...(Array.isArray(insp.warnings) ? insp.warnings : []),
        ],
        {
          format: defaultFormatForPlatform(insp.host?.platform || opts.hostPlatform),
          bundlePath,
          bundleFormat,
          bundlePlatform: insp.host?.platform || null,
          bundleArch: insp.host?.arch || null,
          hmVersion: insp.hmVersion || null,
          includeConfigs: opts.includeConfigs,
        }
      );
    }
    bundle = insp._bundle;
  } else if (bundleOrPath && typeof bundleOrPath === 'object') {
    bundle = {
      bom: bundleOrPath.bom,
      env: bundleOrPath.env,
      configs: bundleOrPath.configs && typeof bundleOrPath.configs === 'object' ? bundleOrPath.configs : {},
    };
    bundlePath = typeof bundleOrPath.path === 'string' ? bundleOrPath.path : null;
    bundleFormat = typeof bundleOrPath.format === 'string' ? bundleOrPath.format : null;
  } else {
    errors.push('Missing repro bundle.');
  }

  const bundlePlatform = typeof bundle?.env?.host?.platform === 'string' ? bundle.env.host.platform : null;
  const bundleArch = typeof bundle?.env?.host?.arch === 'string' ? bundle.env.host.arch : null;
  const hmVersion = typeof bundle?.env?.hmVersion === 'string' ? bundle.env.hmVersion : null;
  const includeConfigs = Boolean(opts.includeConfigs);

  const fmtRes = resolveProvisionFormat(opts.format, bundlePlatform || opts.hostPlatform);
  if (fmtRes.ok === false) {
    return failedPlanResult([fmtRes.error], {
      format: defaultFormatForPlatform(bundlePlatform || opts.hostPlatform),
      bundlePath,
      bundleFormat,
      bundlePlatform,
      bundleArch,
      hmVersion,
      includeConfigs,
    });
  }
  const format = fmtRes.format;
  const allowedForFormat = FORMAT_SUPPORTED_COMMANDS[format];

  /** @type {Array<any>} */ const steps = [];
  /** @type {Array<any>} */ const manualSteps = [];
  /** @type {Array<{ bomRef: string, name: string, purl: string }>} */ const skippedInactive = [];
  /** @type {Array<{ bomRef: string, name: string, purl: string, error: string }>} */ const rejected = [];
  const seenCmdKeys = new Set();

  for (const comp of Array.isArray(bundle?.bom?.components) ? bundle.bom.components : []) {
    if (!comp || typeof comp !== 'object') continue;
    const bomRef = String(comp['bom-ref'] || comp.name || 'unknown');
    const name = String(comp.name || bomRef);
    const purl = typeof comp.purl === 'string' ? comp.purl : '';
    if (getComponentProperty(comp, 'hm:active') === 'false') {
      skippedInactive.push({ bomRef, name, purl });
      continue;
    }
    const kind = getComponentProperty(comp, 'hm:kind') || 'application';
    const id = getComponentProperty(comp, 'hm:id') || name;
    const source = getComponentProperty(comp, 'hm:source');

    if (!purl) {
      manualSteps.push({
        bomRef, kind, id, name: sanitizeCommentText(name, 120), purl: '', ecosystem: 'generic',
        packageId: sanitizeCommentText(id, 120),
        version: typeof comp.version === 'string' ? sanitizeCommentText(comp.version, 64) : null,
        reason: 'missing-purl',
      });
      continue;
    }

    const validated = validateProvisionPurl(purl, { source, kind });
    if (validated.ok === false) {
      rejected.push({ bomRef, name: sanitizeCommentText(name, 120), purl: sanitizeCommentText(purl, 160), error: validated.error });
      errors.push(`Component "${sanitizeCommentText(bomRef, 80)}": ${validated.error}`);
      continue;
    }
    const localReason = detectLocalOrUnverifiedProvenance(comp, kind, id, bundle?.env);
    if (localReason || validated.manualOnly === true || !allowedForFormat.has(validated.command)) {
      manualSteps.push({
        bomRef, kind, id, name: sanitizeCommentText(name, 120), purl: sanitizeCommentText(purl, 200),
        ecosystem: validated.ecosystem, packageId: validated.packageId, version: validated.version,
        reason: localReason || (validated.manualOnly === true ? validated.reason : `manager-not-available-for-${format}`),
      });
      continue;
    }

    const cmdKey = `${validated.command}\0${validated.args.join('\0')}`;
    if (seenCmdKeys.has(cmdKey)) continue;
    seenCmdKeys.add(cmdKey);
    steps.push({
      bomRef, kind, id, name: sanitizeCommentText(name, 120), purl,
      ecosystem: validated.ecosystem, packageId: validated.packageId, version: validated.version,
      versionPinned: validated.versionPinned, command: validated.command, args: validated.args,
    });
  }

  const configSteps = includeConfigs ? collectAllowlistedConfigSteps(bundle?.configs, errors) : [];
  if (errors.length === 0) {
    const metaScan = scanForSurvivingSecrets(JSON.stringify({ steps, manualSteps }, null, 2), { label: 'provision-plan' });
    if (!metaScan.ok) {
      errors.push(`Refused to export provisioning plan: secret scanner flagged metadata (${metaScan.findings.map((f) => f.kind).join(', ')}).`);
    }
  }
  return {
    ok: errors.length === 0 && bundle !== null,
    errors, rejected, format, bundlePath, bundleFormat, bundlePlatform, bundleArch, hmVersion,
    includeConfigs, steps, manualSteps, skippedInactive, configSteps,
    _bundle: errors.length === 0 ? bundle : null,
  };
}
