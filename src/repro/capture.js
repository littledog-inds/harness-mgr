// @ts-check
// Stateless, read-only repro bundle capture (directory bundle + `--single-file` `.hm-repro.json`) (#1070).
// Reuses `discoverBackupTargetsDetailedAsync` + `redactExportBuffer` without ever creating or mutating
// snapshots in the host backup store, and aborts fail-closed with zero written files if any secret survives.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { getAppVersion } from '../app-version.js';
import { IS_WIN, IS_WSL, getConfigDir, readPlatformEnvVar, resolveExplicitEnvHomeDir } from '../platform.js';
import { isPathInsideDir, readRegularFileNoFollowSafe, writeFileAtomic } from '../fs-safe.js';
import { isWslInteropDir } from '../inventory-cache.js';
import { discoverBackupTargetsDetailedAsync, isBinaryBuffer } from '../backup.js';
import {
  ensureCleanExportDestination,
  isSafeExportRelPath,
  mapEntryToExportRelPath,
  redactExportBuffer,
  validateAncestorsNoSymlinkEscape,
} from '../backup-export-helpers.js';
import { buildCycloneDxSbom } from './cyclonedx.js';
import {
  buildRedactedOverlayInventory,
  extractShadowsAndProbes,
  filterFailedEcosystem,
  sanitizeDiagnostics,
} from './capture-inventory.js';
import {
  MAX_BUNDLE_FILE_BYTES,
  MAX_BUNDLE_FILES,
  MAX_BUNDLE_TOTAL_BYTES,
  MAX_SINGLE_FILE_BYTES,
  REPRO_BUNDLE_FORMAT,
  REPRO_ENV_SCHEMA_VERSION,
  REPRO_INTEGRITY_SCHEMA_VERSION,
  classifyReproConfigRelPath,
} from './inspect.js';
import { isUncPath } from './overlay.js';
import {
  anonymizeReproPath,
  anonymizeReproText,
  anonymizeReproValue,
  assertNoSurvivingSecrets,
  createReproAnonymizer,
  sanitizeWslDistros,
  scanForSurvivingSecrets,
} from './redact.js';

const MAX_CONFIG_BYTES = 256 * 1024;

/**
 * @param {Buffer | string} data
 * @returns {string}
 */
function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Collect strictly boolean network/TLS environment signals — never raw proxy URLs, credentials, or certs.
 *
 * @param {Record<string, string | undefined>} env
 * @param {boolean} offline
 */
export function collectNetworkTlsSignals(env = process.env, offline = true) {
  const has = (/** @type {string[]} */ names) =>
    names.some((n) => {
      const v = env?.[n];
      return typeof v === 'string' && v.trim().length > 0;
    });
  return {
    hasHttpProxy: has(['HTTP_PROXY', 'http_proxy']),
    hasHttpsProxy: has(['HTTPS_PROXY', 'https_proxy']),
    hasAllProxy: has(['ALL_PROXY', 'all_proxy']),
    hasNoProxy: has(['NO_PROXY', 'no_proxy']),
    hasNodeExtraCaCerts: has(['NODE_EXTRA_CA_CERTS']),
    hasSslCertFile: has(['SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE']),
    hasSslCertDir: has(['SSL_CERT_DIR']),
    hasTlsRejectUnauthorizedZero: String(env?.NODE_TLS_REJECT_UNAUTHORIZED || '').trim() === '0',
    offlineMode: Boolean(offline),
  };
}

/**
 * Build ordered, anonymized PATH entry records.
 *
 * @param {string} pathEnv
 * @param {import('./redact.js').ReproAnonymizerContext} ctx
 * @param {{ isWsl?: boolean, platform?: string, existsSync?: (p: string) => boolean }} [opts]
 */
export function collectPathEntries(pathEnv, ctx, opts = {}) {
  const platform = opts.platform || process.platform;
  const delim = platform === 'win32' ? ';' : ':';
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  const existsFn = typeof opts.existsSync === 'function' ? opts.existsSync : fs.existsSync;
  const rawParts = String(pathEnv || '').split(delim);
  const seen = new Set();

  return rawParts.map((raw, index) => {
    const cleaned = raw.replace(/^"|"$/g, '').trim();
    const isEmpty = cleaned.length === 0;
    const normKey = platform === 'win32' ? cleaned.toLowerCase() : cleaned;
    const isDuplicate = !isEmpty && seen.has(normKey);
    if (!isEmpty) seen.add(normKey);
    let exists = false;
    if (!isEmpty && !isUncPath(cleaned)) {
      try {
        exists = Boolean(existsFn(cleaned));
      } catch {
        exists = false;
      }
    }
    return {
      index,
      dir: isEmpty ? '' : anonymizeReproPath(cleaned, ctx),
      exists,
      isWslInterop: !isEmpty && isWslInteropDir(cleaned, { isWsl }),
      isDuplicate,
      isEmpty,
    };
  });
}

/**
 * Stateless, read-only config export using `discoverBackupTargetsDetailedAsync` + `redactExportBuffer`.
 * Never creates, locks, or mutates any snapshot in the host backup store.
 *
 * @param {{
 *   homeDir: string,
 *   configDir: string,
 *   env?: Record<string, string | undefined>,
 *   ctx: import('./redact.js').ReproAnonymizerContext,
 *   discoverTargetsFn?: Function,
 *   includeEnvironmentId?: boolean,
 *   signal?: AbortSignal | null,
 * }} opts
 * @returns {Promise<{
 *   files: Array<{ relPath: string, originalPath: string, sha256: string, sizeBytes: number, redacted: boolean }>,
 *   buffers: Map<string, string>,
 *   skippedSensitiveCount: number,
 *   skipped: Array<{ path: string, reason: string }>,
 *   containsEnvironmentId: boolean,
 * }>}
 */
async function collectRedactedConfigsStateless(opts) {
  const { homeDir, configDir, env, ctx, signal } = opts;
  const allowEnvironmentId = opts.includeEnvironmentId !== false;
  const hostPlatform = process.platform;
  const discoverFn = typeof opts.discoverTargetsFn === 'function' ? opts.discoverTargetsFn : discoverBackupTargetsDetailedAsync;
  const discoverOpts = {
    homeDir,
    configDir,
    ...(env?.XDG_CONFIG_HOME ? { xdgConfigHome: env.XDG_CONFIG_HOME } : {}),
    ...(env?.APPDATA ? { appData: env.APPDATA } : {}),
    ...(env?.LOCALAPPDATA ? { localAppData: env.LOCALAPPDATA } : {}),
    signal,
  };
  const discovery = await discoverFn(discoverOpts);
  const targets = Array.isArray(discovery?.targets) ? discovery.targets : [];

  /** @type {Array<{ relPath: string, originalPath: string, sha256: string, sizeBytes: number, redacted: boolean }>} */
  const files = [];
  /** @type {Map<string, string>} */
  const buffers = new Map();
  /** @type {Array<{ path: string, reason: string }>} */
  const skipped = [];
  let skippedSensitiveCount = 0;
  let collectedBytes = 0;
  let containsEnvironmentId = false;
  const maxConfigFiles = Math.max(0, MAX_BUNDLE_FILES - 3);
  const seenRelPaths = new Set();

  for (const target of targets) {
    if (signal?.aborted) {
      const err = new Error('Repro capture cancelled');
      err.name = 'AbortError';
      throw err;
    }
    const absPath = typeof target === 'string' ? target : target?.path;
    if (typeof absPath !== 'string' || !absPath || isUncPath(absPath)) continue;

    const anonOrig = anonymizeReproPath(absPath, ctx);
    // Validate the target path against the shared repro config policy BEFORE opening or reading its contents
    // (excludes personal agent memory like MEMORY.md/USER.md, shell rc files, and executables without touching them).
    const innerRel = mapEntryToExportRelPath(absPath, {
      homeDir,
      configDir,
      platform: hostPlatform,
      isPathInsideOrEqual: (a, b) => isPathInsideDir(a, b, hostPlatform),
    });
    const normalizedInner = innerRel.split(path.sep).join('/');
    if (!isSafeExportRelPath(normalizedInner)) {
      skipped.push({ path: anonOrig, reason: 'unsafe-rel-path' });
      continue;
    }
    const relPath = `configs/${normalizedInner}`;
    const policy = classifyReproConfigRelPath(relPath);
    if (policy.ok === false) {
      skipped.push({ path: anonOrig, reason: policy.reason });
      continue;
    }
    if (seenRelPaths.has(relPath)) continue;

    let lst;
    try {
      lst = fs.lstatSync(absPath);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      skipped.push({ path: anonOrig, reason: 'symlink-or-non-regular' });
      continue;
    }
    if (lst.size > MAX_CONFIG_BYTES) {
      skippedSensitiveCount += 1;
      skipped.push({ path: anonOrig, reason: 'too-large-to-redact' });
      continue;
    }

    const read = readRegularFileNoFollowSafe(absPath, { maxBytes: MAX_CONFIG_BYTES, skipTruncated: true });
    if (read.status !== 'ok') {
      skippedSensitiveCount += 1;
      skipped.push({ path: anonOrig, reason: 'unreadable' });
      continue;
    }
    if (read.truncated || typeof read.raw !== 'string') {
      skippedSensitiveCount += 1;
      skipped.push({ path: anonOrig, reason: read.truncated ? 'too-large-to-redact' : 'unreadable' });
      continue;
    }

    const rawBuf = Buffer.from(read.raw, 'utf8');
    const red = redactExportBuffer(rawBuf, absPath, homeDir, isBinaryBuffer);
    if (red.ok === false) {
      skippedSensitiveCount += 1;
      skipped.push({ path: anonOrig, reason: red.reason });
      continue;
    }

    let redactedText = red.buffer.toString('utf8');
    let extraRedacted = false;
    // Strip `environmentId` from exported hm `config.json` when `shareEnvironmentId` is disabled or caller opted out,
    // and anonymize decoded JSON string values (so JSON-escaped Windows backslashes & mixed case never survive).
    const isHmConfigJson =
      path.basename(absPath).toLowerCase() === 'config.json' && isPathInsideDir(absPath, configDir, hostPlatform);
    if (path.extname(absPath).toLowerCase() === '.json') {
      try {
        const parsedJson = JSON.parse(redactedText);
        if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
          if (isHmConfigJson && parsedJson.environmentId) {
            if (!allowEnvironmentId || parsedJson.shareEnvironmentId === false) {
              delete parsedJson.environmentId;
              extraRedacted = true;
            } else {
              containsEnvironmentId = true;
            }
          }
        }
        const anonymizedObj = anonymizeReproValue(parsedJson, ctx);
        const pretty = JSON.stringify(anonymizedObj, null, 2) + '\n';
        redactedText = Buffer.byteLength(pretty, 'utf8') <= MAX_CONFIG_BYTES ? pretty : JSON.stringify(anonymizedObj) + '\n';
        extraRedacted = true;
      } catch {
        if (isHmConfigJson && !allowEnvironmentId) {
          skippedSensitiveCount += 1;
          skipped.push({ path: anonOrig, reason: 'guid-opt-out-unparseable-config' });
          continue;
        }
        // Non-strict JSON (e.g. JSONC with comments) falls through to raw text anonymization below.
      }
    }

    if (Buffer.byteLength(redactedText, 'utf8') > MAX_CONFIG_BYTES) {
      skippedSensitiveCount += 1;
      skipped.push({ path: anonOrig, reason: 'too-large-to-redact' });
      continue;
    }

    const anonymizedText = anonymizeReproText(redactedText, ctx);
    if (Buffer.byteLength(anonymizedText, 'utf8') > MAX_CONFIG_BYTES) {
      skippedSensitiveCount += 1;
      skipped.push({ path: anonOrig, reason: 'too-large-to-redact' });
      continue;
    }
    const secCheck = scanForSurvivingSecrets(anonymizedText, { ctx, label: anonOrig });
    if (!secCheck.ok) {
      skippedSensitiveCount += 1;
      skipped.push({ path: anonOrig, reason: 'secret-pattern-survived' });
      continue;
    }

    seenRelPaths.add(relPath);

    const outBuf = Buffer.from(anonymizedText, 'utf8');
    if (buffers.size + 1 > maxConfigFiles) {
      const err = new Error(`Repro bundle exceeds maximum file count (${MAX_BUNDLE_FILES}).`);
      /** @type {any} */ (err).code = 'EFBIG';
      throw err;
    }
    if (collectedBytes + outBuf.length > MAX_BUNDLE_TOTAL_BYTES) {
      const err = new Error(`Repro bundle config files exceed maximum total limit (${MAX_BUNDLE_TOTAL_BYTES} bytes).`);
      /** @type {any} */ (err).code = 'EFBIG';
      throw err;
    }
    collectedBytes += outBuf.length;
    const sha256 = sha256Hex(outBuf);
    buffers.set(relPath, anonymizedText);
    files.push({
      relPath,
      originalPath: anonOrig,
      sha256,
      sizeBytes: outBuf.length,
      redacted: red.redacted || extraRedacted || anonymizedText !== read.raw,
    });
  }

  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return { files, buffers, skippedSensitiveCount, skipped, containsEnvironmentId };
}

/**
 * Write a verified directory repro bundle atomically (`0600` files, `0700` dirs) after secret scanning.
 *
 * @param {string} absOut
 * @param {{ bomText: string, envText: string, configBuffers: Map<string, string> }} artifacts
 * @param {string} integrityText
 */
function writeDirectoryBundleFiles(absOut, artifacts, integrityText) {
  const destCheck = ensureCleanExportDestination(absOut, { redact: true });
  if (destCheck.ok === false) {
    const err = new Error(destCheck.error);
    /** @type {any} */ (err).code = destCheck.code || 'EACCES';
    throw err;
  }
  const realDest = destCheck.realDest;

  writeFileAtomic(path.join(realDest, 'bom.cdx.json'), artifacts.bomText, { mode: 0o600, tmpPrefix: '.hm-repro-bom' });
  writeFileAtomic(path.join(realDest, 'env.json'), artifacts.envText, { mode: 0o600, tmpPrefix: '.hm-repro-env' });

  for (const [relPath, content] of artifacts.configBuffers.entries()) {
    const targetFile = path.resolve(realDest, relPath);
    if (!isPathInsideDir(targetFile, realDest)) {
      const err = new Error(`Path traversal blocked while writing config "${relPath}".`);
      /** @type {any} */ (err).code = 'EACCES';
      throw err;
    }
    const targetDir = path.dirname(targetFile);
    const ancCheck = validateAncestorsNoSymlinkEscape(targetDir, realDest);
    if (!ancCheck.ok) {
      const err = new Error(ancCheck.error);
      /** @type {any} */ (err).code = 'EACCES';
      throw err;
    }
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(targetFile, content, { mode: 0o600, tmpPrefix: '.hm-repro-cfg' });
  }

  writeFileAtomic(path.join(realDest, 'integrity.json'), integrityText, { mode: 0o600, tmpPrefix: '.hm-repro-int' });
  return realDest;
}

/**
 * Write a verified single-file `.hm-repro.json` bundle atomically (`0600`) after fail-closed secret scanning.
 *
 * @param {string} absOut
 * @param {{ bomText: string, envText: string, configBuffers: Map<string, string> }} artifacts
 * @param {Record<string, any>} integrity
 * @param {Array<{ label: string, text: string }>} scanTargets
 * @param {import('./redact.js').ReproAnonymizerContext} ctx
 */
function writeSingleFileBundle(absOut, artifacts, integrity, scanTargets, ctx) {
  /** @type {Record<string, string>} */
  const configsObj = {};
  for (const [relPath, content] of artifacts.configBuffers.entries()) {
    configsObj[relPath] = content;
  }
  const bundlePayload = {
    format: REPRO_BUNDLE_FORMAT,
    schemaVersion: REPRO_INTEGRITY_SCHEMA_VERSION,
    integrity,
    bom: JSON.parse(artifacts.bomText),
    env: JSON.parse(artifacts.envText),
    configs: configsObj,
  };
  const singleFileText = JSON.stringify(bundlePayload, null, 2) + '\n';
  const totalBytes = Buffer.byteLength(singleFileText, 'utf8');
  if (totalBytes > MAX_SINGLE_FILE_BYTES) {
    const err = new Error(`Single-file repro bundle (${totalBytes} bytes) exceeds maximum limit (${MAX_SINGLE_FILE_BYTES} bytes).`);
    /** @type {any} */ (err).code = 'EFBIG';
    throw err;
  }
  assertNoSurvivingSecrets([...scanTargets, { label: absOut === '-' ? 'stdout' : path.basename(absOut), text: singleFileText }], { ctx });

  if (absOut === '-') {
    return { sha256: sha256Hex(Buffer.from(singleFileText, 'utf8')), text: singleFileText };
  }
  try {
    const st = fs.lstatSync(absOut);
    if (st.isSymbolicLink() || st.isDirectory()) {
      const err = new Error(`Refused to write single-file repro bundle over symlink or directory: ${absOut}`);
      /** @type {any} */ (err).code = 'EACCES';
      throw err;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  fs.mkdirSync(path.dirname(absOut), { recursive: true, mode: 0o700 });
  writeFileAtomic(absOut, singleFileText, { mode: 0o600, tmpPrefix: '.hm-repro' });
  return { sha256: sha256Hex(Buffer.from(singleFileText, 'utf8')), text: null };
}

/**
 * Enforce reader artifact count, per-file, and total byte budgets before writing any bundle files.
 *
 * @param {{ bomText: string, envText: string, configBuffers: Map<string, string> }} artifacts
 * @param {string} integrityText
 * @param {boolean} singleFile
 */
function assertBundleBudget(artifacts, integrityText, singleFile) {
  const allArtifacts = [
    ['bom.cdx.json', artifacts.bomText],
    ['env.json', artifacts.envText],
    ['integrity.json', integrityText],
    ...artifacts.configBuffers.entries(),
  ];
  if (allArtifacts.length > MAX_BUNDLE_FILES) {
    const err = new Error(`Repro bundle exceeds maximum file count (${MAX_BUNDLE_FILES}).`);
    /** @type {any} */ (err).code = 'EFBIG';
    throw err;
  }
  let totalDirBytes = 0;
  for (const [label, text] of allArtifacts) {
    const len = Buffer.byteLength(text, 'utf8');
    if (len > MAX_BUNDLE_FILE_BYTES) {
      const err = new Error(`Repro bundle artifact "${label}" (${len} bytes) exceeds maximum per-file limit (${MAX_BUNDLE_FILE_BYTES} bytes).`);
      /** @type {any} */ (err).code = 'EFBIG';
      throw err;
    }
    totalDirBytes += len;
  }
  if (!singleFile && totalDirBytes > MAX_BUNDLE_TOTAL_BYTES) {
    const err = new Error(`Repro bundle (${totalDirBytes} bytes) exceeds maximum total limit (${MAX_BUNDLE_TOTAL_BYTES} bytes).`);
    /** @type {any} */ (err).code = 'EFBIG';
    throw err;
  }
}

/**
 * Capture a stateless, redacted repro bundle (directory or `--single-file` `.hm-repro.json`).
 * Strictly read-only on the host: never mutates the backup store or writes any file if secret scanning fails.
 *
 * @param {{
 *   inventory: { harnesses?: any[], utilities?: any[], desktopApps?: any, ecosystem?: any, wslDistros?: any[] },
 *   diagnostics?: any,
 *   outPath: string,
 *   singleFile?: boolean,
 *   includeConfigs?: boolean,
 *   includeDoctor?: boolean,
 *   includeEnvironmentId?: boolean,
 *   failedOnly?: boolean,
 *   online?: boolean,
 *   note?: string | null,
 *   env?: Record<string, string | undefined>,
 *   homeDir?: string,
 *   configDir?: string,
 *   platform?: string,
 *   arch?: string,
 *   release?: string,
 *   isWsl?: boolean,
 *   discoverTargetsFn?: Function,
 *   extraArtifactTransform?: (artifacts: { bomText: string, envText: string, configBuffers: Map<string, string> }) => void,
 *   signal?: AbortSignal | null,
 * }} opts
 * @returns {Promise<{
 *   ok: true,
 *   format: 'directory' | 'single-file',
 *   path: string,
 *   stdoutText?: string,
 *   componentCount: number,
 *   configCount: number,
 *   skippedSensitiveCount: number,
 *   containsEnvironmentId: boolean,
 *   sha256: string,
 *   integrity: Record<string, any>,
 * }>}
 * @feature secret-redaction
 * @boundary Captures a redacted, anonymized repro bundle statelessly and aborts fail-closed with zero written files if any secret pattern survives.
 */
export async function captureReproBundle(opts) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  const homeDir =
    opts.homeDir ||
    readPlatformEnvVar(env, 'HOME', IS_WIN, { trim: IS_WIN }) ||
    resolveExplicitEnvHomeDir(env, IS_WIN) ||
    readPlatformEnvVar(env, 'USERPROFILE', IS_WIN) ||
    os.homedir();
  const envConfigDir = readPlatformEnvVar(env, 'HM_CONFIG_DIR', IS_WIN);
  const configDir = path.resolve(opts.configDir || envConfigDir || getConfigDir({ env }));
  const offline = !opts.online;
  const singleFile = Boolean(opts.singleFile);
  const includeConfigs = opts.includeConfigs !== false;
  const includeDoctor = opts.includeDoctor !== false;
  const failedOnly = Boolean(opts.failedOnly);

  if (!opts.outPath || typeof opts.outPath !== 'string' || opts.outPath.includes('\0') || isUncPath(opts.outPath)) {
    const err = new Error('Invalid repro bundle output path (empty, null byte, or UNC path refused).');
    /** @type {any} */ (err).code = 'EINVAL';
    throw err;
  }

  const ctx = createReproAnonymizer({ env, homeDir, platform });
  const inv = opts.inventory || {};

  const pathEnv = String(env.PATH ?? env.Path ?? '');
  const pathEntries = collectPathEntries(pathEnv, ctx, { isWsl, platform });
  const { shadows, probes, packageManagers } = extractShadowsAndProbes(inv.harnesses || [], inv.utilities || [], ctx, {
    failedOnly,
  });
  const overlayInventory = buildRedactedOverlayInventory(inv, ctx, { failedOnly });

  // Under `--failed-only`, build the exported SBOM strictly from the filtered inventory so healthy entries are excluded
  // while keeping broken MCP servers and broken/dangling/shadowed skills.
  const bomInventory = failedOnly
    ? {
        harnesses: overlayInventory.harnesses,
        utilities: overlayInventory.utilities,
        desktopApps: overlayInventory.desktopApps,
        ecosystem: filterFailedEcosystem(inv.ecosystem),
        wslDistros: inv.wslDistros,
      }
    : inv;
  const bom = buildCycloneDxSbom(bomInventory, {
    ctx,
    env,
    platform,
    arch,
    release: opts.release,
    isWsl,
    offline,
  });

  const configResult = includeConfigs
    ? await collectRedactedConfigsStateless({
        homeDir,
        configDir,
        env,
        ctx,
        discoverTargetsFn: opts.discoverTargetsFn,
        includeEnvironmentId: opts.includeEnvironmentId,
        signal: opts.signal,
      })
    : { files: [], buffers: new Map(), skippedSensitiveCount: 0, skipped: [], containsEnvironmentId: false };

  const shellRaw = env.SHELL || env.ComSpec || '';
  const shellName = shellRaw ? path.basename(shellRaw) : null;

  const envDoc = anonymizeReproValue(
    {
      schemaVersion: REPRO_ENV_SCHEMA_VERSION,
      capturedAt: new Date().toISOString(),
      hmVersion: getAppVersion(),
      offline,
      failedOnly,
      note: opts.note ? anonymizeReproText(opts.note, ctx) : null,
      host: {
        platform,
        arch,
        release: anonymizeReproText(opts.release || os.release(), ctx),
        nodeVersion: process.version,
        isWsl,
        shell: shellName,
        wslDistros: sanitizeWslDistros(inv.wslDistros),
      },
      pathEntries,
      shadows,
      packageManagers,
      probes,
      networkTlsSignals: collectNetworkTlsSignals(env, offline),
      diagnostics: includeDoctor ? sanitizeDiagnostics(opts.diagnostics, ctx, { failedOnly }) : { included: false, errorCount: 0, warnCount: 0, issues: [] },
      inventory: overlayInventory,
      configs: {
        included: includeConfigs,
        exportedCount: configResult.files.length,
        skippedSensitiveCount: configResult.skippedSensitiveCount,
        files: configResult.files,
        skipped: configResult.skipped,
      },
    },
    ctx
  );

  const artifacts = {
    bomText: JSON.stringify(bom, null, 2) + '\n',
    envText: JSON.stringify(envDoc, null, 2) + '\n',
    configBuffers: configResult.buffers,
  };
  if (typeof opts.extraArtifactTransform === 'function') {
    opts.extraArtifactTransform(artifacts);
  }

  // Build integrity manifest in memory.
  /** @type {Record<string, string>} */
  const integrityFiles = {
    'bom.cdx.json': sha256Hex(Buffer.from(artifacts.bomText, 'utf8')),
    'env.json': sha256Hex(Buffer.from(artifacts.envText, 'utf8')),
  };
  for (const [relPath, content] of [...artifacts.configBuffers.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    integrityFiles[relPath] = sha256Hex(Buffer.from(content, 'utf8'));
  }
  const integrity = {
    schemaVersion: REPRO_INTEGRITY_SCHEMA_VERSION,
    algorithm: 'sha256',
    files: integrityFiles,
  };
  const integrityText = JSON.stringify(integrity, null, 2) + '\n';

  // Fail-closed secret scan BEFORE creating any directory or writing any file.
  /** @type {Array<{ label: string, text: string }>} */
  const scanTargets = [
    { label: 'bom.cdx.json', text: artifacts.bomText },
    { label: 'env.json', text: artifacts.envText },
    { label: 'integrity.json', text: integrityText },
  ];
  for (const [relPath, content] of artifacts.configBuffers.entries()) {
    scanTargets.push({ label: relPath, text: content });
  }

  if (opts.signal?.aborted) {
    const err = new Error('Repro capture cancelled');
    err.name = 'AbortError';
    throw err;
  }

  assertBundleBudget(artifacts, integrityText, singleFile);

  const absOut = opts.outPath === '-' ? '-' : path.resolve(opts.outPath);

  if (singleFile) {
    const singleRes = writeSingleFileBundle(absOut, artifacts, integrity, scanTargets, ctx);
    return {
      ok: true,
      format: 'single-file',
      path: absOut,
      ...(singleRes.text !== null ? { stdoutText: singleRes.text } : {}),
      componentCount: Array.isArray(bom.components) ? bom.components.length : 0,
      configCount: artifacts.configBuffers.size,
      skippedSensitiveCount: configResult.skippedSensitiveCount,
      containsEnvironmentId: configResult.containsEnvironmentId,
      sha256: singleRes.sha256,
      integrity,
    };
  }

  // Directory bundle: fail-closed secret scan BEFORE touching destination directory.
  assertNoSurvivingSecrets(scanTargets, { ctx });
  const realDest = writeDirectoryBundleFiles(absOut, artifacts, integrityText);

  return {
    ok: true,
    format: 'directory',
    path: realDest,
    componentCount: Array.isArray(bom.components) ? bom.components.length : 0,
    configCount: artifacts.configBuffers.size,
    skippedSensitiveCount: configResult.skippedSensitiveCount,
    containsEnvironmentId: configResult.containsEnvironmentId,
    sha256: sha256Hex(Buffer.from(integrityText, 'utf8')),
    integrity,
  };
}

const CAPTURE_WORKER_SENTINEL = '__hmReproCaptureWorker';
const CAPTURE_WORKER_URL = new URL('./capture.js', import.meta.url);

/**
 * Serialize capture options to a structured-clone-safe plain payload for worker-thread execution.
 *
 * @param {Record<string, any>} opts
 */
function buildWorkerCaptureOptions(opts) {
  const plainEnv = {};
  const srcEnv = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  for (const [k, v] of Object.entries(srcEnv)) {
    if (typeof v === 'string') plainEnv[k] = v;
  }
  const cloneJson = (/** @type {any} */ v) => {
    if (v === undefined || v === null) return v ?? null;
    try {
      return JSON.parse(JSON.stringify(v));
    } catch {
      return null;
    }
  };
  return {
    inventory: cloneJson(opts.inventory) || {},
    diagnostics: cloneJson(opts.diagnostics),
    outPath: opts.outPath,
    singleFile: Boolean(opts.singleFile),
    includeConfigs: opts.includeConfigs !== false,
    includeDoctor: opts.includeDoctor !== false,
    includeEnvironmentId: opts.includeEnvironmentId !== false,
    failedOnly: Boolean(opts.failedOnly),
    online: Boolean(opts.online),
    note: typeof opts.note === 'string' ? opts.note : undefined,
    homeDir: typeof opts.homeDir === 'string' ? opts.homeDir : undefined,
    configDir: typeof opts.configDir === 'string' ? opts.configDir : undefined,
    platform: typeof opts.platform === 'string' ? opts.platform : undefined,
    arch: typeof opts.arch === 'string' ? opts.arch : undefined,
    release: typeof opts.release === 'string' ? opts.release : undefined,
    isWsl: typeof opts.isWsl === 'boolean' ? opts.isWsl : undefined,
    env: plainEnv,
  };
}

/**
 * Run `captureReproBundle` off the main thread in a cancellable worker thread so TUI rendering
 * and keyboard input stay responsive even for large config captures.
 *
 * @param {Record<string, any>} opts
 */
export function captureReproBundleAsync(opts) {
  if (typeof opts?.discoverTargetsFn === 'function') {
    return captureReproBundle(/** @type {any} */ (opts));
  }
  const signal = opts?.signal || null;
  if (signal?.aborted) {
    const err = new Error('Repro capture cancelled');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(CAPTURE_WORKER_URL, {
      workerData: {
        [CAPTURE_WORKER_SENTINEL]: true,
        opts: buildWorkerCaptureOptions(opts || {}),
      },
    });
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate().catch(() => undefined);
      const err = new Error('Repro capture cancelled');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (msg) => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate().catch(() => undefined);
      if (msg?.ok) resolve(msg.result);
      else {
        const err = new Error(msg?.error || 'Repro capture failed');
        if (msg?.code) /** @type {any} */ (err).code = msg.code;
        if (msg?.name) err.name = msg.name;
        reject(err);
      }
    });
    worker.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate().catch(() => undefined);
      reject(err);
    });
    worker.once('exit', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Repro capture worker exited unexpectedly (code ${code}).`));
    });
  });
}

if (!isMainThread && workerData && workerData[CAPTURE_WORKER_SENTINEL] === true) {
  captureReproBundle(workerData.opts)
    .then((result) => parentPort?.postMessage({ ok: true, result }))
    .catch((err) =>
      parentPort?.postMessage({
        ok: false,
        error: err?.message || String(err),
        code: err?.code || null,
        name: err?.name || null,
      })
    );
}
