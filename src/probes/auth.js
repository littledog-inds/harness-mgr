// Strictly read-only Tier-1 harness auth expiry, env-conflict, and native CLI status probes.

import os from 'node:os';
import path from 'node:path';
import { getOpenCodeAuthPaths } from '../ecosystem/opencode-auth.js';
import { uninspectedOpenCodeAuth } from '../doctor/opencode-auth.js';
import { IS_WIN } from '../platform.js';
import { captureSubprocess } from '../subprocess.js';
import { redactSensitiveOutput } from '../redaction.js';
import { resolveWindowsNpmNodeShim } from '../updater.js';
import { isAbsolutePathAnyPlatform, resolveLocalPathSafe } from '../ecosystem/shared.js';
import {
  DEFAULT_AUTH_EXPIRY_SOON_MS,
  DEFAULT_LIVE_PROBE_TIMEOUT_MS,
  EXPIRY_KEY_RE,
  ID_TOKEN_KEY_RE,
  JWT_TOKEN_RE,
  KNOWN_GEMINI_AUTH_TYPES,
  MAX_AUTH_FILE_BYTES,
  MAX_CLAUDE_JSON_READ_BYTES,
  MAX_CONFIG_READ_BYTES,
  MAX_JSON_WALK_DEPTH,
  MAX_JSON_WALK_NODES,
  PRIMARY_TOKEN_KEY_RE,
  UNAUTHENTICATED_OUTPUT_RE,
  UNSUPPORTED_CLI_SUBCOMMAND_RE,
  loadNetModule,
} from './constants.js';
import {
  formatDurationCompact,
  isInsideWorkspaceDir,
  readJsonObjectBoundedSafe,
  resolveCodexHomeDir,
  resolveTrustedGlobalCwd,
} from './shared.js';
import { filterTrustedPathEnv } from './env.js';

/**
 * Decode ONLY the numeric `exp` claim (Unix epoch milliseconds) from a JWT string,
 * immediately discarding the payload so no secret or PII is retained.
 *
 * @param {unknown} rawToken
 * @returns {number | null}
 */
export function extractJwtExpiryMs(rawToken) {
  if (typeof rawToken !== 'string') return null;
  const trimmed = rawToken.trim();
  if (!JWT_TOKEN_RE.test(trimmed)) return null;
  const parts = trimmed.split('.');
  if (parts.length !== 3) return null;
  try {
    const decoded = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(decoded);
    const exp = payload?.exp;
    if (typeof exp === 'number' && Number.isFinite(exp) && exp > 1_000_000_000 && exp < 9_999_999_999) {
      return Math.round(exp * 1000);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Parse an explicit expiry timestamp field value into epoch milliseconds.
 *
 * @param {unknown} val
 * @returns {number | null}
 */
function parseExpiryTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    if (val >= 1_000_000_000 && val <= 9_999_999_999) return Math.round(val * 1000);
    if (val >= 1_000_000_000_000 && val <= 99_999_999_999_999) return Math.round(val);
    return null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (/^\d{10,14}$/.test(trimmed)) return parseExpiryTimestampMs(Number(trimmed));
    if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed) && parsed > 1_000_000_000_000) return parsed;
    }
  }
  return null;
}

/**
 * Return true if an auth credential object contains a non-empty refresh credential
 * (`refresh_token`, `refreshToken`, or OAuth `refresh`).
 *
 * @param {any} obj
 * @param {string | null} nodeType
 * @returns {boolean}
 */
function hasRefreshCredentialOnObject(obj, nodeType) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (nodeType === 'api') return false;
  for (const [k, v] of Object.entries(obj)) {
    const lower = k.toLowerCase();
    if (lower === 'refresh_token' || lower === 'refreshtoken' || (lower === 'refresh' && nodeType === 'oauth')) {
      if (typeof v === 'string' && v.trim().length > 0) return true;
    }
  }
  return false;
}

/**
 * Inspect a parsed auth JSON object strictly for credential presence and expiry metadata
 * without ever retaining raw token strings, emails, or account values.
 *
 * @param {any} rootObj
 * @returns {{
 *   hasOAuthData: boolean,
 *   hasApiKeyData: boolean,
 *   expiries: Array<{ expMs: number, priority: number, source: string, refreshable: boolean }>,
 *   providersWithOAuth: Set<string>,
 * }}
 */
function inspectAuthObjectMetadata(rootObj) {
  /** @type {Array<{ expMs: number, priority: number, source: string, refreshable: boolean }>} */
  const expiries = [];
  const providersWithOAuth = new Set();
  let hasOAuthData = false;
  let hasApiKeyData = false;
  let visited = 0;

  const walk = (node, depth, keyHint, parentProvider, parentType, parentHasRefresh = false) => {
    if (depth > MAX_JSON_WALK_DEPTH || visited >= MAX_JSON_WALK_NODES) return;
    if (node === null || node === undefined) return;
    visited++;

    if (typeof node === 'string') {
      const jwtExp = extractJwtExpiryMs(node);
      if (jwtExp !== null && parentType !== 'api') {
        hasOAuthData = true;
        const isIdTok = ID_TOKEN_KEY_RE.test(keyHint);
        expiries.push({ expMs: jwtExp, priority: isIdTok ? 2 : 1, source: 'jwt', refreshable: Boolean(parentHasRefresh) });
        if (parentProvider) providersWithOAuth.add(parentProvider);
      }
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) {
        if (visited >= MAX_JSON_WALK_NODES) break;
        walk(item, depth + 1, keyHint, parentProvider, parentType, parentHasRefresh);
      }
      return;
    }

    if (typeof node !== 'object') return;

    const nodeType = typeof node.type === 'string' ? node.type.trim().toLowerCase() : parentType;
    const objHasRefresh = hasRefreshCredentialOnObject(node, nodeType);
    if (nodeType === 'api' && typeof node.key === 'string' && node.key.trim().length > 0) {
      hasApiKeyData = true;
    }

    for (const [k, v] of Object.entries(node)) {
      if (visited >= MAX_JSON_WALK_NODES) break;
      const lowerKey = k.toLowerCase();
      let nextProvider = parentProvider;
      if (depth === 0 && (lowerKey === 'anthropic' || lowerKey === 'openai' || lowerKey === 'google' || lowerKey === 'gemini')) {
        nextProvider = lowerKey === 'google' ? 'gemini' : lowerKey;
      }

      if ((lowerKey === 'openai_api_key' || lowerKey === 'api_key' || lowerKey === 'apikey') && typeof v === 'string' && v.trim()) {
        hasApiKeyData = true;
      }

      if (
        nodeType !== 'api' &&
        (lowerKey === 'access_token' ||
          lowerKey === 'accesstoken' ||
          lowerKey === 'refresh_token' ||
          lowerKey === 'refreshtoken' ||
          (lowerKey === 'refresh' && nodeType === 'oauth') ||
          lowerKey === 'id_token' ||
          lowerKey === 'idtoken' ||
          lowerKey === 'claudeaioauth' ||
          lowerKey === 'oauthaccount' ||
          (lowerKey === 'type' && typeof v === 'string' && v.trim().toLowerCase() === 'oauth'))
      ) {
        if (v !== null && v !== undefined && v !== '') {
          const isEmptyObj = typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0;
          if (!isEmptyObj) {
            hasOAuthData = true;
            if (nextProvider) providersWithOAuth.add(nextProvider);
          }
        }
      }

      if (EXPIRY_KEY_RE.test(k) && nodeType !== 'api') {
        const expMs = parseExpiryTimestampMs(v);
        if (expMs !== null) {
          hasOAuthData = true;
          const prio = PRIMARY_TOKEN_KEY_RE.test(keyHint) ? 0 : 1;
          expiries.push({ expMs, priority: prio, source: 'field', refreshable: objHasRefresh });
          if (nextProvider) providersWithOAuth.add(nextProvider);
          continue;
        }
      }

      walk(v, depth + 1, k, nextProvider, nodeType, objHasRefresh);
    }
  };

  walk(rootObj, 0, '', null, null, false);
  return { hasOAuthData, hasApiKeyData, expiries, providersWithOAuth };
}

/**
 * Check if an env var is non-empty.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} varName
 * @returns {boolean}
 */
function hasNonEmptyEnv(env, varName) {
  if (!env || typeof env !== 'object') return false;
  const val = env[varName];
  return typeof val === 'string' && val.trim().length > 0;
}

/**
 * Read Gemini CLI's selected auth mode (`security.auth.selectedType`) safely.
 *
 * @param {string} homeDir
 * @returns {string | null}
 */
function readGeminiSelectedAuthTypeSafe(homeDir) {
  const res = readJsonObjectBoundedSafe(path.join(homeDir, '.gemini', 'settings.json'), true, MAX_CONFIG_READ_BYTES);
  const raw = res.ok ? res.value?.security?.auth?.selectedType : null;
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  return KNOWN_GEMINI_AUTH_TYPES.has(norm) ? norm : null;
}

/**
 * Tier-1 harness metadata definitions for live read-only auth health probes.
 *
 * @param {string} homeDir
 * @param {ReturnType<typeof getOpenCodeAuthPaths>} openCode
 * @param {Record<string, string | undefined>} env
 */
function getTier1AuthSpecs(homeDir, openCode, env) {
  const { codexHome } = resolveCodexHomeDir(homeDir, env);
  return [
    {
      id: 'claude',
      name: 'Claude Code',
      authFiles: [
        // Scope BOTH Claude credential files to harness account fields so `mcpOAuth` or `mcpServers` tokens never trigger false Claude expiry
        { path: path.join(homeDir, '.claude', '.credentials.json'), oauthOnly: false, scopedKeys: ['claudeAiOauth', 'oauthAccount'], maxBytes: MAX_AUTH_FILE_BYTES },
        { path: path.join(homeDir, '.claude.json'), oauthOnly: true, scopedKeys: ['oauthAccount', 'claudeAiOauth'], maxBytes: MAX_CLAUDE_JSON_READ_BYTES },
      ],
      conflictEnvVars: ['ANTHROPIC_API_KEY'],
      cliProbeArgs: ['auth', 'status'],
    },
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      authFiles: codexHome ? [{ path: path.join(codexHome, 'auth.json'), oauthOnly: false, scopedKeys: null }] : [],
      conflictEnvVars: ['OPENAI_API_KEY'],
      cliProbeArgs: ['login', 'status'],
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      authFiles: [
        { path: path.join(homeDir, '.gemini', 'oauth_creds.json'), oauthOnly: false, scopedKeys: null },
        { path: path.join(homeDir, '.gemini', 'tokens.json'), oauthOnly: false, scopedKeys: null },
      ],
      conflictEnvVars: ['GEMINI_API_KEY'],
      cliProbeArgs: null,
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      database: openCode.database,
      authFiles: openCode.authFiles.map(path => ({ path, oauthOnly: false, scopedKeys: null })),
      conflictEnvVars: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY'],
      providerEnvMap: { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY' },
      cliProbeArgs: null,
    },
    {
      id: 'cursor',
      name: 'Cursor',
      authFiles: [{ path: path.join(homeDir, '.cursor', 'auth.json'), oauthOnly: false, scopedKeys: null }],
      conflictEnvVars: ['CURSOR_API_KEY'],
      cliProbeArgs: null,
    },
  ];
}

/**
 * Verify and resolve a harness CLI binary for read-only native auth status probing with `shell: false`.
 * Requires an explicit absolute path (never bare-name fallback), rejects workspace-local binaries
 * (e.g. `<repo>/node_modules/.bin/codex`) unless authorized, and unwraps verified Windows npm `.cmd` shims.
 *
 * @param {string | null | undefined} rawBin
 * @param {string[]} args
 * @param {{ cwd?: string | null, homeDir?: string | null, isRealCapture?: boolean }} opts
 * @returns {{ ok: boolean, cmd: string, args: string[], reason?: string }}
 */
function resolveCliProbeInvocation(rawBin, args, opts = {}) {
  if (typeof rawBin !== 'string' || !rawBin.trim()) {
    return { ok: false, cmd: '', args, reason: 'missing-path' };
  }
  const trimmed = rawBin.trim();
  if (!isAbsolutePathAnyPlatform(trimmed)) {
    return { ok: false, cmd: trimmed, args, reason: 'non-absolute-path' };
  }
  if (isInsideWorkspaceDir(trimmed, opts.cwd, opts.homeDir)) {
    return { ok: false, cmd: trimmed, args, reason: 'workspace-binary' };
  }
  if (opts.isRealCapture) {
    const localRes = resolveLocalPathSafe(trimmed, { rejectProtectedAuth: false });
    if (!localRes.ok || !localRes.isFile || !localRes.path) {
      return { ok: false, cmd: trimmed, args, reason: 'not-found' };
    }
    if (isInsideWorkspaceDir(localRes.path, opts.cwd, opts.homeDir)) {
      return { ok: false, cmd: trimmed, args, reason: 'workspace-binary' };
    }
  }
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(trimmed)) {
    const scriptPath = resolveWindowsNpmNodeShim(trimmed);
    if (scriptPath) {
      if (isInsideWorkspaceDir(scriptPath, opts.cwd, opts.homeDir)) {
        return { ok: false, cmd: trimmed, args, reason: 'workspace-binary' };
      }
      return { ok: true, cmd: process.execPath, args: [scriptPath, ...args] };
    }
    return { ok: false, cmd: trimmed, args, reason: 'unrecognized-windows-shim' };
  }
  return { ok: true, cmd: trimmed, args };
}

/**
 * Scan all candidate auth files for a single Tier-1 harness spec and evaluate expiry status.
 *
 * @param {Record<string, any>} spec
 * @param {number} nowMs
 * @param {number} expiringSoonMs
 */
function inspectHarnessAuthFiles(spec, nowMs, expiringSoonMs) {
  let matchedAuthPath = null;
  let tokenStatus = 'missing';
  let expiresAtIso = null;
  let expiryAge = null;
  let hasOAuthCreds = false;
  let hasApiKeyCreds = false;
  let unreadableFile = null;
  const providersWithOAuth = new Set();
  /** @type {Array<{ expMs: number, priority: number, source: string, refreshable: boolean }>} */
  const collectedExpiries = [];

  for (const candidate of spec.authFiles) {
    const localCheck = resolveLocalPathSafe(candidate.path, { rejectProtectedAuth: false });
    if (!localCheck.ok || !localCheck.isFile) continue;

    const parsed = readJsonObjectBoundedSafe(candidate.path, true, candidate.maxBytes || MAX_AUTH_FILE_BYTES, spec.database);
    if (!parsed.ok || !parsed.value) {
      if (!candidate.oauthOnly && !unreadableFile) unreadableFile = candidate.path;
      continue;
    }

    let inspectTarget = parsed.value;
    if (Array.isArray(candidate.scopedKeys)) {
      /** @type {Record<string, any>} */
      const scoped = {};
      let foundScoped = false;
      for (const k of candidate.scopedKeys) {
        if (parsed.value[k] !== undefined && parsed.value[k] !== null) {
          scoped[k] = parsed.value[k];
          foundScoped = true;
        }
      }
      if (!foundScoped) {
        if (candidate.oauthOnly) continue;
        inspectTarget = {};
      } else {
        inspectTarget = scoped;
      }
    }

    const meta = inspectAuthObjectMetadata(inspectTarget);
    if (candidate.oauthOnly && !meta.hasOAuthData) continue;

    if (!matchedAuthPath) matchedAuthPath = candidate.path;
    if (meta.hasOAuthData) hasOAuthCreds = true;
    if (meta.hasApiKeyData) hasApiKeyCreds = true;
    for (const p of meta.providersWithOAuth) providersWithOAuth.add(p);
    collectedExpiries.push(...meta.expiries);
  }

  if (collectedExpiries.length > 0) {
    collectedExpiries.sort((a, b) => a.priority - b.priority || a.expMs - b.expMs);
    const topPriority = collectedExpiries[0].priority;
    const primaryExpiries = collectedExpiries.filter((e) => e.priority === topPriority);
    const unrefreshableExpired = primaryExpiries.find((e) => e.expMs - nowMs <= 0 && !e.refreshable);
    const soonest = unrefreshableExpired || primaryExpiries[0];
    const deltaMs = soonest.expMs - nowMs;
    expiresAtIso = new Date(soonest.expMs).toISOString();

    if (deltaMs <= 0) {
      if (soonest.refreshable) {
        tokenStatus = 'refreshable';
        expiryAge = `access token expired ${formatDurationCompact(-deltaMs)} ago (refreshable)`;
      } else {
        tokenStatus = 'expired';
        expiryAge = `expired ${formatDurationCompact(-deltaMs)} ago`;
      }
    } else if (deltaMs <= expiringSoonMs) {
      if (soonest.refreshable) {
        tokenStatus = 'valid';
        expiryAge = `expires in ${formatDurationCompact(deltaMs)} (refreshable)`;
      } else {
        tokenStatus = 'expiring-soon';
        expiryAge = `expires in ${formatDurationCompact(deltaMs)}`;
      }
    } else {
      tokenStatus = 'valid';
      expiryAge = `expires in ${formatDurationCompact(deltaMs)}`;
    }
  } else if (matchedAuthPath) {
    if (hasOAuthCreds || hasApiKeyCreds) {
      tokenStatus = 'valid';
      expiryAge = 'no expiry metadata';
    } else {
      tokenStatus = 'unknown';
      expiryAge = 'no recognized credentials found';
    }
  } else if (unreadableFile) {
    matchedAuthPath = unreadableFile;
    tokenStatus = 'unreadable';
    expiryAge = 'unreadable auth file';
  }

  return { matchedAuthPath, tokenStatus, expiresAtIso, expiryAge, hasOAuthCreds, providersWithOAuth };
}

/**
 * Detect environment-variable vs OAuth login conflicts for a single Tier-1 harness.
 *
 * @param {Record<string, any>} spec
 * @param {boolean} hasOAuthCreds
 * @param {Set<string>} providersWithOAuth
 * @param {string} homeDir
 * @param {Record<string, string | undefined>} env
 * @returns {Array<{ envVar: string, message: string }>}
 */
function detectHarnessAuthConflicts(spec, hasOAuthCreds, providersWithOAuth, homeDir, env) {
  /** @type {Array<{ envVar: string, message: string }>} */
  const conflicts = [];
  if (!hasOAuthCreds) return conflicts;

  if (spec.providerEnvMap) {
    for (const [prov, envVar] of Object.entries(spec.providerEnvMap)) {
      if (providersWithOAuth.has(prov) && hasNonEmptyEnv(env, envVar)) {
        conflicts.push({
          envVar,
          message: `${envVar} is set while ${spec.name} OAuth credentials exist for ${prov}; the env var overrides subscription login.`,
        });
      }
    }
  } else if (spec.id === 'gemini') {
    if (hasNonEmptyEnv(env, 'GEMINI_API_KEY')) {
      const selectedType = readGeminiSelectedAuthTypeSafe(homeDir);
      const message =
        selectedType === 'oauth-personal'
          ? 'Both cached OAuth login state (security.auth.selectedType = "oauth-personal") and GEMINI_API_KEY coexist. Depending on CLI flags or sub-tools, GEMINI_API_KEY can conflict with OAuth credentials.'
          : selectedType === 'gemini-api-key'
            ? 'Both cached OAuth login state and GEMINI_API_KEY are present, and Gemini settings select API-key auth (security.auth.selectedType = "gemini-api-key").'
            : 'Both cached OAuth login state and GEMINI_API_KEY are present. Depending on Gemini CLI auth settings (security.auth.selectedType), these credentials can conflict or route to different billing/quota.';
      conflicts.push({ envVar: 'GEMINI_API_KEY', message });
    }
  } else {
    for (const envVar of spec.conflictEnvVars) {
      if (hasNonEmptyEnv(env, envVar)) {
        conflicts.push({
          envVar,
          message: `${envVar} is set while ${spec.name} OAuth credentials exist; ${envVar} overrides subscription login and bills API credits.`,
        });
      }
    }
  }
  return conflicts;
}

/**
 * Run an optional read-only native CLI auth status probe with sanitized PATH and fixed status messages.
 *
 * @param {Record<string, any>} spec
 * @param {Record<string, any> | null} harness
 * @param {{
 *   runCliAuthProbes: boolean,
 *   installed: boolean,
 *   signal: AbortSignal | null | undefined,
 *   isAuthProbeOffline: () => boolean,
 *   cwd: string | null,
 *   homeDir: string,
 *   trustedCwd: string,
 *   env: Record<string, string | undefined>,
 *   timeoutMs: number,
 *   captureFn: typeof captureSubprocess,
 *   isRealCapture: boolean,
 * }} ctx
 * @returns {Promise<{ cliStatus: string, cliDetail: string | null }>}
 */
async function runNativeCliAuthProbe(spec, harness, ctx) {
  if (!ctx.runCliAuthProbes || !ctx.installed || !Array.isArray(spec.cliProbeArgs) || ctx.signal?.aborted) {
    return { cliStatus: 'not-run', cliDetail: null };
  }
  if (ctx.isAuthProbeOffline()) {
    return { cliStatus: 'skipped', cliDetail: 'Skipped native auth status probe in offline mode' };
  }
  const inv = resolveCliProbeInvocation(harness?.activePath, spec.cliProbeArgs, {
    cwd: ctx.cwd,
    homeDir: ctx.homeDir,
    isRealCapture: ctx.isRealCapture,
  });
  if (!inv.ok) {
    if (inv.reason === 'workspace-binary') {
      return { cliStatus: 'skipped', cliDetail: 'Skipped auth status probe because detected CLI binary resides inside the workspace' };
    }
    if (inv.reason === 'unrecognized-windows-shim') {
      return { cliStatus: 'unsupported', cliDetail: 'Installed wrapper cannot be probed safely with shell: false' };
    }
    return { cliStatus: 'unavailable', cliDetail: null };
  }

  // Strip workspace-local/relative PATH entries before running native CLI auth status probes
  // so POSIX `#!/usr/bin/env node` shebangs cannot resolve a repository-local interpreter.
  /** @type {Record<string, string | undefined>} */
  const safeAuthEnv = { ...ctx.env };
  for (const k of Object.keys(safeAuthEnv)) {
    if (k.toLowerCase() === 'path' && typeof safeAuthEnv[k] === 'string') {
      safeAuthEnv[k] = filterTrustedPathEnv(safeAuthEnv[k], ctx.cwd, ctx.homeDir);
    }
  }
  const res = await ctx.captureFn(inv.cmd, inv.args, {
    timeoutMs: Math.min(ctx.timeoutMs, 5000),
    signal: ctx.signal || null,
    cwd: ctx.trustedCwd,
    env: safeAuthEnv,
  });
  const combinedRaw = [res.stdout || '', res.stderr || ''].filter(Boolean).join(' ');

  if (res.aborted) return { cliStatus: 'aborted', cliDetail: 'Aborted' };
  if (res.timedOut) {
    return { cliStatus: 'timeout', cliDetail: `Auth status command timed out after ${Math.min(ctx.timeoutMs, 5000)}ms` };
  }
  if (res.error && /ENOENT|spawn/i.test(res.error)) return { cliStatus: 'unavailable', cliDetail: null };
  if (!res.ok && UNSUPPORTED_CLI_SUBCOMMAND_RE.test(combinedRaw)) {
    return { cliStatus: 'unsupported', cliDetail: 'Auth status subcommand not supported by installed version' };
  }
  if (UNAUTHENTICATED_OUTPUT_RE.test(combinedRaw)) {
    return { cliStatus: 'unauthenticated', cliDetail: 'Not logged in or session expired' };
  }
  if (res.ok) return { cliStatus: 'authenticated', cliDetail: 'Authenticated' };
  return { cliStatus: 'error', cliDetail: `Auth status check exited with code ${Number.isInteger(res.code) ? res.code : 1}` };
}

/**
 * Append Doctor diagnostic items derived from a single harness auth health result.
 *
 * @param {Array<Record<string, any>>} items
 * @param {Record<string, any>} spec
 * @param {{
 *   tokenStatus: string,
 *   expiryAge: string | null,
 *   matchedAuthPath: string | null,
 *   redactedAuthPath: string | null,
 *   conflicts: Array<{ envVar: string, message: string }>,
 *   cliStatus: string,
 *   cliDetail: string | null,
 * }} info
 */
function appendAuthDoctorItems(items, spec, info) {
  if (info.tokenStatus === 'expired') {
    items.push({
      key: `live-auth-expired:${spec.id}`,
      kind: 'live-auth-expired',
      severity: 'error',
      title: `${spec.name} OAuth credentials expired`,
      subtitle: info.expiryAge || 'expired',
      detail: `${spec.name} OAuth token at ${info.redactedAuthPath || 'auth file'} is ${info.expiryAge || 'expired'}. Re-authenticate using the harness login command.`,
      harness: spec.id,
      path: info.matchedAuthPath,
      sizeBytes: 0,
      actions: [],
    });
  } else if (info.tokenStatus === 'expiring-soon') {
    items.push({
      key: `live-auth-expired:${spec.id}`,
      kind: 'live-auth-expired',
      severity: 'warn',
      title: `${spec.name} OAuth credentials expiring soon`,
      subtitle: info.expiryAge || 'expiring soon',
      detail: `${spec.name} OAuth token at ${info.redactedAuthPath || 'auth file'} ${info.expiryAge || 'is expiring soon'}. Refresh or re-login before it expires.`,
      harness: spec.id,
      path: info.matchedAuthPath,
      sizeBytes: 0,
      actions: [],
    });
  } else if (info.tokenStatus === 'unreadable') {
    items.push({
      key: `live-auth-expired:${spec.id}:unreadable`,
      kind: 'live-auth-expired',
      severity: 'warn',
      title: `${spec.name} auth file unreadable`,
      subtitle: 'unreadable',
      detail: `Could not read or parse ${info.redactedAuthPath || 'auth file'} safely within the bounded read cap.`,
      harness: spec.id,
      path: info.matchedAuthPath,
      sizeBytes: 0,
      actions: [],
    });
  }

  for (const cf of info.conflicts) {
    items.push({
      key: `live-auth-conflict:${spec.id}:${cf.envVar}`,
      kind: 'live-auth-conflict',
      severity: 'warn',
      title: `${spec.name} env var overrides OAuth login`,
      subtitle: `${cf.envVar} overrides OAuth`,
      detail: `${cf.message} Fix: unset ${cf.envVar} (bash/zsh) or Remove-Item Env:${cf.envVar} (PowerShell).`,
      harness: spec.id,
      harnessId: spec.id,
      envVar: cf.envVar,
      path: info.matchedAuthPath,
      sizeBytes: 0,
      actions: [],
    });
  }

  if (info.cliStatus === 'unauthenticated' || info.cliStatus === 'timeout' || info.cliStatus === 'error') {
    items.push({
      key: `live-auth-status:${spec.id}`,
      kind: 'live-auth-status',
      severity: 'warn',
      title: `${spec.name} live auth status ${info.cliStatus}`,
      subtitle: info.cliStatus,
      detail: info.cliDetail
        ? `${spec.name} auth status check reported ${info.cliStatus}: ${info.cliDetail}`
        : `${spec.name} auth status check reported ${info.cliStatus}.`,
      harness: spec.id,
      path: null,
      sizeBytes: 0,
      actions: [],
    });
  }
}

/**
 * Inspect Tier-1 harnesses (Claude Code, OpenAI Codex CLI, Gemini CLI, OpenCode, Cursor)
 * for OAuth/JWT expiry metadata, env-var override conflicts, and optional read-only native
 * CLI auth status probes. Strictly read-only and zero-leak.
 *
 * @param {{
 *   harnesses?: Array<Record<string, any>>,
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   xdgDataHome?: string | null,
 *   xdgConfigHome?: string | null,
 *   env?: Record<string, string | undefined>,
 *   offline?: boolean,
 *   configOffline?: boolean | { value: boolean, gen: number },
 *   nowMs?: number,
 *   expiringSoonMs?: number,
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   runCliAuthProbes?: boolean,
 *   captureSubprocess?: typeof captureSubprocess,
 *   debugLog?: ((msg: string, details?: unknown) => void) | null,
 * }} [opts]
 * @feature subprocess
 * @boundary Probes Tier-1 harness CLI auth health via read-only subprocesses and inspects JWT expiry metadata without exposing token values.
 */
export async function probeTier1AuthHealth(opts = {}) {
  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : os.homedir();
  const cwd =
    typeof opts.cwd === 'string' && opts.cwd.trim()
      ? opts.cwd.trim()
      : opts.cwd === null
        ? null
        : process.cwd();
  const env = opts.env || process.env;
  const isDefaultHomeDir = typeof opts.homeDir !== 'string' || !opts.homeDir.trim();
  const openCode = getOpenCodeAuthPaths(homeDir, { ...opts, isDefaultHomeDir });
  const nowMs = Number.isFinite(opts.nowMs) ? Number(opts.nowMs) : Date.now();
  const expiringSoonMs = Number.isFinite(opts.expiringSoonMs)
    ? Number(opts.expiringSoonMs)
    : DEFAULT_AUTH_EXPIRY_SOON_MS;
  const { resolveNetworkTimeoutMs, isOfflineMode } = await loadNetModule();
  const isAuthProbeOffline = () =>
    isOfflineMode({
      env,
      ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
      ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
    });
  const timeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: opts.timeoutMs,
    defaultMs: DEFAULT_LIVE_PROBE_TIMEOUT_MS,
    env,
  });
  const runCliAuthProbes = opts.runCliAuthProbes !== false;
  const captureFn = typeof opts.captureSubprocess === 'function' ? opts.captureSubprocess : captureSubprocess;
  const isRealCapture = captureFn === captureSubprocess;
  const trustedCwd = resolveTrustedGlobalCwd(homeDir);

  const harnessById = new Map();
  for (const h of Array.isArray(opts.harnesses) ? opts.harnesses : []) {
    if (h && typeof h === 'object' && typeof h.id === 'string') {
      harnessById.set(h.id.toLowerCase(), h);
    }
  }

  const specs = getTier1AuthSpecs(homeDir, openCode, env);
  /** @type {Array<Record<string, any>>} */
  const authResults = [];
  /** @type {Array<Record<string, any>>} */
  const items = [];

  for (const spec of specs) {
    const harness = harnessById.get(spec.id) || null;
    const installed = Boolean(harness?.installed);
    const fileInfo = inspectHarnessAuthFiles(spec, nowMs, expiringSoonMs);
    if (spec.id === 'opencode' && (!harness || installed) && fileInfo.tokenStatus === 'missing') {
      const reason = uninspectedOpenCodeAuth(openCode, isDefaultHomeDir ? cwd : opts.cwd);
      if (reason) {
        fileInfo.tokenStatus = 'unknown';
        fileInfo.expiryAge = reason;
      }
    }
    const redactedAuthPath = fileInfo.matchedAuthPath ? redactSensitiveOutput(fileInfo.matchedAuthPath, homeDir) : null;
    const conflicts = detectHarnessAuthConflicts(spec, fileInfo.hasOAuthCreds, fileInfo.providersWithOAuth, homeDir, env);
    const { cliStatus, cliDetail } = await runNativeCliAuthProbe(spec, harness, {
      runCliAuthProbes,
      installed,
      signal: opts.signal,
      isAuthProbeOffline,
      cwd,
      homeDir,
      trustedCwd,
      env,
      timeoutMs,
      captureFn,
      isRealCapture,
    });

    const severity =
      fileInfo.tokenStatus === 'expired'
        ? 'error'
        : fileInfo.tokenStatus === 'expiring-soon' ||
            fileInfo.tokenStatus === 'unreadable' ||
            conflicts.length > 0 ||
            cliStatus === 'unauthenticated' ||
            cliStatus === 'timeout' ||
            cliStatus === 'error'
          ? 'warn'
          : fileInfo.tokenStatus === 'valid' || fileInfo.tokenStatus === 'refreshable' || cliStatus === 'authenticated'
            ? 'ok'
            : 'info';

    authResults.push({
      harnessId: spec.id,
      name: spec.name,
      installed,
      authPath: redactedAuthPath,
      tokenStatus: fileInfo.tokenStatus,
      expiresAt: fileInfo.expiresAtIso,
      expiryAge: fileInfo.expiryAge,
      hasOAuth: fileInfo.hasOAuthCreds,
      conflicts: conflicts.map((cf) => ({ envVar: cf.envVar, message: cf.message })),
      cliStatus,
      cliDetail,
      severity,
    });

    appendAuthDoctorItems(items, spec, {
      tokenStatus: fileInfo.tokenStatus,
      expiryAge: fileInfo.expiryAge,
      matchedAuthPath: fileInfo.matchedAuthPath,
      redactedAuthPath,
      conflicts,
      cliStatus,
      cliDetail,
    });
  }

  return {
    auth: authResults,
    items,
    summary: {
      checked: authResults.length,
      expired: authResults.filter((a) => a.tokenStatus === 'expired').length,
      expiringSoon: authResults.filter((a) => a.tokenStatus === 'expiring-soon').length,
      conflicts: authResults.reduce((acc, a) => acc + a.conflicts.length, 0),
      cliChecked: authResults.filter(
        (a) => a.cliStatus !== 'not-run' && a.cliStatus !== 'unavailable' && a.cliStatus !== 'unsupported' && a.cliStatus !== 'skipped'
      ).length,
      cliIssues: authResults.filter((a) => a.cliStatus === 'unauthenticated' || a.cliStatus === 'timeout' || a.cliStatus === 'error').length,
    },
  };
}
