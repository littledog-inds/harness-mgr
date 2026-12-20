import { activeKnowledge } from '../knowledge-consumers.js';
// Doctor submodule: auth.js

import path from 'node:path';
import { agyKeyringPresence, hasAgyTokenFile } from './agy-auth.js';
import { getOpenCodeAuthPaths } from '../ecosystem/opencode-auth.js';
import { uninspectedOpenCodeAuth } from './opencode-auth.js';
import { getCursorStateDbPaths } from '../ecosystem/cursor-auth.js';
import { resolveLocalPathSafe } from '../ecosystem/shared.js';
import { readJsonFileBoundedSafe } from './helpers.js';
import { STANDARD_AUTH_ENV_VARS, PROVIDER_OVERRIDE_ENV_VARS } from './constants.js';

const FALSY_ENV_FLAGS = new Set(['0', 'false', 'no', 'off']);

const HARNESS_ENV_VAR_MAP = new Map([
  ['claude', ['ANTHROPIC_API_KEY']],
  ['codex', ['OPENAI_API_KEY']],
  ['cursor', ['CURSOR_API_KEY']],
  ['gemini', ['GEMINI_API_KEY', 'GOOGLE_API_KEY']],
  ['agy', ['GEMINI_API_KEY']],
  ['grok', ['XAI_API_KEY']],
  ['opencode', ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY']],
  ['hermes', ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY']],
]);

function hasNonEmptyEnvVar(env, varName) {
  if (!env || typeof env !== 'object') return false;
  const val = env[varName];
  return typeof val === 'string' && val.trim().length > 0;
}

function isTruthyFlagEnv(env, varName) {
  if (!hasNonEmptyEnvVar(env, varName)) return false;
  const norm = env[varName].trim().toLowerCase();
  return !FALSY_ENV_FLAGS.has(norm);
}

/**
 * Strictly extract scheme + host[:port] from a base URL env var.
 * Strips userinfo, path, query string, and fragment; never returns raw values on failure.
 */
function redactBaseUrlOrigin(raw) {
  if (typeof raw !== 'string') return '(invalid URL)';
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return '(invalid URL)';
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return '(invalid URL)';
    if (!parsed.host) return '(invalid URL)';
    return `${proto}//${parsed.host}`;
  } catch {
    return '(invalid URL)';
  }
}

function hasClaudeJsonOAuthState(homeDir) {
  if (!homeDir) return false;
  const claudeJsonPath = path.join(homeDir, '.claude.json');
  const obj = readJsonFileBoundedSafe(claudeJsonPath, false);
  if (!obj) return false;
  for (const field of ['oauthAccount', 'claudeAiOauth']) {
    const val = obj[field];
    if (val && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length > 0) {
      return true;
    }
  }
  return false;
}

function hasLocalRegularFileSafe(filePath) {
  const res = resolveLocalPathSafe(filePath, { rejectProtectedAuth: false });
  return Boolean(res.ok && res.isFile);
}

const KNOWN_GEMINI_AUTH_TYPES = new Set([
  'oauth-personal',
  'gemini-api-key',
  'vertex-ai',
  'cloud-shell',
  'compute-default-credentials',
]);

function readGeminiSelectedAuthType(homeDir) {
  if (!homeDir) return null;
  const obj = readJsonFileBoundedSafe(path.join(homeDir, '.gemini', 'settings.json'), false);
  const raw = obj?.security?.auth?.selectedType;
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  return KNOWN_GEMINI_AUTH_TYPES.has(norm) ? norm : null;
}

function hasHarnessOAuthStateOnDisk(harnessId, homeDir, opts = {}) {
  if (!homeDir) return false;
  if (harnessId === 'agy') return hasAgyTokenFile(homeDir);
  if (harnessId === 'claude') {
    if (hasLocalRegularFileSafe(path.join(homeDir, '.claude', '.credentials.json'))) return true;
    return hasClaudeJsonOAuthState(homeDir);
  }
  if (harnessId === 'gemini') {
    // Presence-only local path checks — never read token/credential files
    if (hasLocalRegularFileSafe(path.join(homeDir, '.gemini', 'tokens.json'))) return true;
    if (hasLocalRegularFileSafe(path.join(homeDir, '.gemini', 'oauth_creds.json'))) return true;
  }
  if (harnessId === 'cursor') {
    // Presence-only local path checks — never read auth.json or desktop state.vscdb
    if (hasLocalRegularFileSafe(path.join(homeDir, '.cursor', 'auth.json'))) return true;
    const dbPaths = getCursorStateDbPaths({
      homeDir,
      appDataDir: opts.appDataDir,
      xdgConfigHome: opts.xdgConfigHome,
      env: opts.env,
      platform: opts.platform,
      isDefaultHomeDir: Boolean(opts._isDefaultHomeDir),
    });
    for (const dbPath of dbPaths) {
      if (hasLocalRegularFileSafe(dbPath)) return true;
    }
  }
  return false;
}

function missingAuthFinding(harness, record) {
  const name = harness.name || harness.id;
  const hint = harness.id === 'agy'
    ? 'Checked the OS keyring for OAuth, local auth files, and GEMINI_API_KEY.'
    : record.expectedEnvVars.length > 0
    ? `Expected auth file or env var (${record.expectedEnvVars.join(' / ')}).`
    : 'Expected harness auth file was not found.';
  return {
    key: `auth:${harness.id}`,
    kind: 'auth',
    severity: 'info',
    title: `${name} auth missing`,
    subtitle: 'missing',
    detail: `No authentication detected for ${name}. ${hint}`,
    harness,
    path: null,
    sizeBytes: 0,
    auth: record,
    actions: [],
  };
}

function authEnvironment(env) {
  const doctor = activeKnowledge().doctor;
  const additions = doctor?.authEnvVars || [];
  const extra = additions.filter(a => !STANDARD_AUTH_ENV_VARS.some(b => b.name === a.name));
  const envVars = [...STANDARD_AUTH_ENV_VARS, ...extra].map((spec) => {
    const present = hasNonEmptyEnvVar(env, spec.name);
    return {
      name: spec.name,
      harnessId: spec.harnessId,
      label: spec.label,
      present,
      status: present ? 'present' : 'missing',
    };
  });
  return { doctor, additions, envVars };
}

/**
 * Zero-leak auth presence check.
 * Checks presence of expected auth files, keyring entries and standard API key env vars,
 * flags OAuth + API-key override conflicts, and surfaces active custom base-URL / cloud-backend env overrides
 * without ever reading, storing, or printing any secret value.
 */
export function checkAuthPresence(harnesses = [], ecosystem = null, opts = {}) {
  const env = opts.env || process.env;
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;

  // An injected environment describes a separate scan. Do not mix it with host credentials.
  const probeAgyKeyring = opts.agyKeyringPresence ?? (env === process.env ? agyKeyringPresence : () => null);

  const { doctor, additions, envVars } = authEnvironment(env);
  const configById = new Map();
  for (const cfg of ecosystem?.configs || []) {
    if (cfg?.id) configById.set(cfg.id, cfg);
  }

  const installedHarnesses = (harnesses || []).filter((h) => h && h.installed);
  const installedById = new Map();
  for (const h of installedHarnesses) {
    if (h?.id && !installedById.has(h.id)) installedById.set(h.id, h);
  }

  const authHarnesses = [];
  const conflicts = [];
  const overrides = [];
  const items = [];

  for (const h of installedHarnesses) {
    const cfg = configById.get(h.id) || null;
    const expectedEnvNames = [...new Set([...(HARNESS_ENV_VAR_MAP.get(h.id) || []),
      ...additions.filter(a => a.harnessId === h.id).map(a => a.name)])];
    const declaresAuthFile = Array.isArray(cfg?.configFiles)
      ? cfg.configFiles.some((f) => Boolean(f?.isAuth))
      : Boolean(cfg?.hasAuth || cfg?.primaryIsAuth);
    const expectsAuth = declaresAuthFile || expectedEnvNames.length > 0;
    const hasEcosystemAuth = Boolean(cfg?.hasAuth || h.authPresent);
    const hasDiskOAuth = homeDir ? hasHarnessOAuthStateOnDisk(h.id, homeDir, opts) : false;
    const openCode = h.id === 'opencode' && homeDir
      ? getOpenCodeAuthPaths(homeDir, { ...opts, isDefaultHomeDir: opts._isDefaultHomeDir })
      : null;
    const hasAuthFile = hasEcosystemAuth || hasDiskOAuth || Boolean(openCode?.authFiles.some(hasLocalRegularFileSafe));
    const presentEnvNames = expectedEnvNames.filter((name) => hasNonEmptyEnvVar(env, name));
    const hasEnvKey = presentEnvNames.length > 0;
    const keyringPresent = h.id === 'agy' && !hasAuthFile && !hasEnvKey ? probeAgyKeyring(homeDir) : false;
    const present = hasAuthFile || hasEnvKey || keyringPresent === true;

    const sources = [];
    if (hasAuthFile) sources.push('auth file');
    if (keyringPresent) sources.push('OS keyring');
    for (const name of presentEnvNames) sources.push(name);

    const uninspected = !present && openCode ? uninspectedOpenCodeAuth(openCode, opts.cwd) : null;
    const status = present ? 'present' : keyringPresent === null || uninspected ? 'unknown' : expectsAuth ? 'missing' : 'n/a';

    const record = {
      id: h.id,
      name: h.name || h.id,
      present,
      status,
      hasAuthFile,
      hasEnvKey,
      expectedEnvVars: expectedEnvNames,
      sources,
    };
    if (uninspected) record.statusDetail = uninspected;
    authHarnesses.push(record);

    if (status === 'missing') {
      items.push(missingAuthFinding(h, record));
    }

    // OAuth / login state + overriding API key env var conflict detection (#155)
    if (h.id === 'claude' && hasAuthFile && hasNonEmptyEnvVar(env, 'ANTHROPIC_API_KEY')) {
      record.conflict = true;
      conflicts.push({ harnessId: 'claude', envVar: 'ANTHROPIC_API_KEY' });
      items.push({
        key: 'auth-conflict:claude',
        kind: 'auth-conflict',
        severity: 'warn',
        title: `${h.name || 'Claude Code'} auth override conflict`,
        subtitle: 'ANTHROPIC_API_KEY overrides OAuth',
        detail:
          'Both OAuth login state and ANTHROPIC_API_KEY are active. ANTHROPIC_API_KEY overrides OAuth login and bills API credits instead of your subscription. Fix: run `unset ANTHROPIC_API_KEY` (bash/zsh) or `Remove-Item Env:ANTHROPIC_API_KEY` (PowerShell).',
        harness: h,
        path: null,
        sizeBytes: 0,
        auth: record,
        envVar: 'ANTHROPIC_API_KEY',
        actions: [],
      });
    } else if (h.id === 'gemini' && hasAuthFile && hasNonEmptyEnvVar(env, 'GEMINI_API_KEY')) {
      record.conflict = true;
      conflicts.push({ harnessId: 'gemini', envVar: 'GEMINI_API_KEY' });
      const selectedType = readGeminiSelectedAuthType(homeDir);
      let subtitle;
      let detail;
      if (selectedType === 'oauth-personal') {
        subtitle = 'OAuth selected with GEMINI_API_KEY set';
        detail =
          'Both cached OAuth login state (security.auth.selectedType = "oauth-personal") and GEMINI_API_KEY coexist. Depending on CLI flags or sub-tools, GEMINI_API_KEY can conflict with OAuth credentials. Fix: run `unset GEMINI_API_KEY` (bash/zsh) or `Remove-Item Env:GEMINI_API_KEY` (PowerShell) if you want OAuth exclusively.';
      } else if (selectedType === 'gemini-api-key') {
        subtitle = 'GEMINI_API_KEY active with cached OAuth';
        detail =
          'Both cached OAuth login state and GEMINI_API_KEY are present, and Gemini settings select API-key auth (security.auth.selectedType = "gemini-api-key"). Fix: run `unset GEMINI_API_KEY` (bash/zsh) or `Remove-Item Env:GEMINI_API_KEY` (PowerShell) and switch auth mode if you want OAuth login.';
      } else {
        subtitle = 'GEMINI_API_KEY + cached OAuth coexist';
        detail =
          'Both cached OAuth login state and GEMINI_API_KEY are present. Depending on Gemini CLI auth settings (security.auth.selectedType), these credentials can conflict or route to different billing/quota. Fix: run `unset GEMINI_API_KEY` (bash/zsh) or `Remove-Item Env:GEMINI_API_KEY` (PowerShell) if you want OAuth login.';
      }
      items.push({
        key: 'auth-conflict:gemini',
        kind: 'auth-conflict',
        severity: 'warn',
        title: `${h.name || 'Gemini CLI'} auth coexistence conflict`,
        subtitle,
        detail,
        harness: h,
        path: null,
        sizeBytes: 0,
        auth: record,
        envVar: 'GEMINI_API_KEY',
        actions: [],
      });
    }
  }

  // Active custom base-URL & cloud-backend override env vars (#155)
  const authRecordById = new Map(authHarnesses.map((rec) => [rec.id, rec]));
  const providers = (doctor?.providerOverrideEnvVars || []).filter(a =>
    Array.isArray(a.harnessIds) && !PROVIDER_OVERRIDE_ENV_VARS.some(b => b.name === a.name));
  for (const spec of [...PROVIDER_OVERRIDE_ENV_VARS, ...providers]) {
    const matchedHarness = spec.harnessIds.map((id) => installedById.get(id)).find(Boolean) || null;
    if (!matchedHarness) continue;
    const matchedAuthRecord = authRecordById.get(matchedHarness.id) || null;

    if (spec.kind === 'base-url') {
      if (!hasNonEmptyEnvVar(env, spec.name)) continue;
      const safeOrigin = providers.includes(spec) ? '[redacted]' : redactBaseUrlOrigin(env[spec.name]);
      overrides.push({
        name: spec.name,
        kind: spec.kind,
        harnessId: matchedHarness.id,
        label: spec.label,
        active: true,
        target: safeOrigin,
      });
      items.push({
        key: `auth-override:${spec.name}`,
        kind: 'auth-override',
        severity: spec.severity || 'warn',
        title: `${spec.name} active (${matchedHarness.name || matchedHarness.id})`,
        subtitle: safeOrigin,
        detail: `${spec.name} overrides the default endpoint for ${matchedHarness.name || matchedHarness.id} (${safeOrigin}). If stale or unintended, unset it (\`unset ${spec.name}\` / \`Remove-Item Env:${spec.name}\`).`,
        harness: matchedHarness,
        auth: matchedAuthRecord,
        path: null,
        sizeBytes: 0,
        envVar: spec.name,
        overrideTarget: safeOrigin,
        actions: [],
      });
    } else if (spec.kind === 'cloud-backend') {
      if (!isTruthyFlagEnv(env, spec.name)) continue;
      overrides.push({
        name: spec.name,
        kind: spec.kind,
        harnessId: matchedHarness.id,
        label: spec.label,
        active: true,
        target: 'enabled',
      });
      items.push({
        key: `auth-override:${spec.name}`,
        kind: 'auth-override',
        severity: spec.severity || 'info',
        title: `${spec.name} enabled (${matchedHarness.name || matchedHarness.id})`,
        subtitle: 'cloud backend',
        detail: `${spec.name} is enabled, routing ${matchedHarness.name || matchedHarness.id} through ${spec.label}. Unset it (\`unset ${spec.name}\` / \`Remove-Item Env:${spec.name}\`) to use default provider auth.`,
        harness: matchedHarness,
        auth: matchedAuthRecord,
        path: null,
        sizeBytes: 0,
        envVar: spec.name,
        overrideTarget: 'enabled',
        actions: [],
      });
    }
  }

  return { harnesses: authHarnesses, envVars, conflicts, overrides, items };
}
