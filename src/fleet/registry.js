// Named fleet host registry (<configDir>/fleet.json) for SSH, WSL, Docker, and URL targets (#676).
// Hub-pulls-only: never stores plaintext bearer tokens or credentials, and never wakes stopped WSL distros.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfigDir, IS_WIN } from '../platform.js';
import { lstatSafe, writeFileAtomic } from '../fs-safe.js';
import { isTrustedPathChain } from '../posix-path-trust.js';
import {
  TRUSTED_WINDOWS_OWNER_SIDS,
  runTrustedPowerShell,
  windowsPathChain,
} from '../remote/win-security.js';
import { ensurePrivateDir, isLoopbackHost } from '../remote/protocol.js';
import { sanitizeRemoteString } from '../remote/sanitize.js';

export const FLEET_REGISTRY_SCHEMA_VERSION = 1;
export const FLEET_TARGET_KINDS = Object.freeze(['ssh', 'wsl', 'docker', 'url']);
export const DEFAULT_URL_TOKEN_ENV = 'HM_REMOTE_TOKEN';
export const MAX_FLEET_REGISTRY_BYTES = 256 * 1024;
export const MAX_FLEET_HOSTS = 200;

// Validation patterns aligned with scripts/lib/fleet-core.mjs.
export const FLEET_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export const FLEET_DISTRO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const FLEET_DOCKER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
// Restrict URL token env vars to `HM_REMOTE_*` so every hm launch/handoff/scrub path automatically strips them.
export const FLEET_ENV_VAR_RE = /^HM_REMOTE_[A-Za-z0-9_]+$/i;
const WIN_DEVICE_RE = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;
const SSH_USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const SSH_IPV6_RE = /^\[[0-9a-fA-F:]{2,45}\]$/;
const REMOTE_HM_RE = /^[A-Za-z0-9._/\\-]{1,256}$/;

/**
 * @typedef {{
 *   name: string,
 *   kind: 'ssh',
 *   host: string,
 *   remoteHm: string,
 *   addedAt: string,
 * } | {
 *   name: string,
 *   kind: 'wsl',
 *   distro: string,
 *   remoteHm: string,
 *   addedAt: string,
 * } | {
 *   name: string,
 *   kind: 'docker',
 *   container: string,
 *   remoteHm: string,
 *   addedAt: string,
 * } | {
 *   name: string,
 *   kind: 'url',
 *   url: string,
 *   tokenEnv: string,
 *   tokenFile?: string,
 *   caFile?: string,
 *   allowInsecureHttp?: boolean,
 *   addedAt: string,
 * }} FleetHostEntry
 */

/**
 * Validate a fleet host label (name).
 *
 * @param {unknown} raw
 * @returns {{ ok: boolean, name?: string, error?: string }}
 */
export function validateFleetHostName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name || !FLEET_LABEL_RE.test(name) || WIN_DEVICE_RE.test(name)) {
    return {
      ok: false,
      error: `Invalid fleet host name "${sanitizeRemoteString(raw)}". Use 1-32 letters, digits, "-" or "_", starting with a letter or digit.`,
    };
  }
  return { ok: true, name };
}

/**
 * Validate an SSH target (`host`, `user@host`, or `[ipv6]`), rejecting option injection and shell metacharacters.
 *
 * @param {unknown} raw
 * @returns {{ ok: boolean, host?: string, error?: string }}
 */
export function validateSshHost(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value.startsWith('-')) {
    return { ok: false, error: `Invalid SSH host "${sanitizeRemoteString(raw)}". Host must not be empty or start with "-".` };
  }
  const atIdx = value.indexOf('@');
  if (atIdx !== -1) {
    if (value.indexOf('@', atIdx + 1) !== -1) {
      return { ok: false, error: `Invalid SSH host "${sanitizeRemoteString(raw)}".` };
    }
    const user = value.slice(0, atIdx);
    const host = value.slice(atIdx + 1);
    if (!SSH_USER_RE.test(user) || (!SSH_HOST_RE.test(host) && !SSH_IPV6_RE.test(host))) {
      return { ok: false, error: `Invalid SSH destination "${sanitizeRemoteString(raw)}". Expected <host> or <user>@<host>.` };
    }
    return { ok: true, host: `${user}@${host}` };
  }
  if (!SSH_HOST_RE.test(value) && !SSH_IPV6_RE.test(value)) {
    return { ok: false, error: `Invalid SSH host "${sanitizeRemoteString(raw)}". Expected a valid hostname or SSH config alias.` };
  }
  return { ok: true, host: value };
}

/**
 * Validate an optional remote `hm` binary name/path.
 *
 * @param {unknown} raw
 * @returns {{ ok: boolean, remoteHm?: string, error?: string }}
 */
export function validateRemoteHmCommand(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, remoteHm: 'hm' };
  const val = typeof raw === 'string' ? raw.trim() : '';
  if (!val || val.startsWith('-') || !REMOTE_HM_RE.test(val) || val.split(/[\\/]/).includes('..')) {
    return { ok: false, error: `Invalid remote hm executable "${sanitizeRemoteString(raw)}".` };
  }
  return { ok: true, remoteHm: val };
}

/**
 * Derive a valid default fleet host name from a target identifier.
 *
 * @param {string} kind
 * @param {string} rawId
 * @returns {string}
 */
function deriveHostName(kind, rawId) {
  const afterAt = rawId.includes('@') ? rawId.slice(rawId.indexOf('@') + 1) : rawId;
  const cleaned = afterAt
    .replace(/^\[|\]$/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+$/g, '')
    .slice(0, 32);
  if (cleaned && FLEET_LABEL_RE.test(cleaned) && !WIN_DEVICE_RE.test(cleaned)) {
    return cleaned;
  }
  return `${kind}-host`;
}

const isLoopbackUrlHost = (hostname) => isLoopbackHost(hostname) || /^127(\.\d{1,3}){3}$/.test(hostname);

/**
 * Parse a target spec (`ssh:studio`, `wsl:Ubuntu`, `docker:dev`, `url:https://...`, or `name=ssh:studio`)
 * into a validated, secret-free `FleetHostEntry`.
 *
 * @param {string} rawSpec
 * @param {{
 *   name?: string | null,
 *   tokenEnv?: string | null,
 *   tokenFile?: string | null,
 *   caFile?: string | null,
 *   allowInsecureHttp?: boolean,
 *   remoteHm?: string | null,
 *   now?: string,
 * }} [opts]
 * @returns {{ ok: boolean, entry?: FleetHostEntry, error?: string, code?: string }}
 */
export function parseFleetTargetSpec(rawSpec, opts = {}) {
  const input = typeof rawSpec === 'string' ? rawSpec.trim() : '';
  if (!input) {
    return { ok: false, error: 'Missing fleet target (expected ssh:<host>, wsl:<distro>, docker:<container>, or url:<http(s)://...>).', code: 'MISSING_ARG' };
  }

  let explicitName = typeof opts.name === 'string' && opts.name.trim() ? opts.name.trim() : null;
  let spec = input;

  // Allow `<name>=<kind>:<value>` shorthand when no separate name argument was supplied.
  if (!explicitName) {
    const eqMatch = /^([^=:/]+)=((?:ssh|wsl|docker|url|https?):.*)$/i.exec(input);
    if (eqMatch) {
      explicitName = eqMatch[1].trim();
      spec = eqMatch[2].trim();
    }
  }

  const colonIdx = spec.indexOf(':');
  if (colonIdx <= 0) {
    return {
      ok: false,
      error: `Invalid fleet target "${sanitizeRemoteString(input)}". Prefix targets with ssh:, wsl:, docker:, or url:.`,
      code: 'INVALID_TARGET',
    };
  }

  const rawScheme = spec.slice(0, colonIdx).toLowerCase();
  let kind = rawScheme;
  let value = spec.slice(colonIdx + 1).trim();
  if (rawScheme === 'http' || rawScheme === 'https') {
    kind = 'url';
    value = spec;
  }

  if (!FLEET_TARGET_KINDS.includes(/** @type {any} */ (kind))) {
    return {
      ok: false,
      error: `Unsupported fleet target kind "${sanitizeRemoteString(rawScheme)}". Expected ssh:, wsl:, docker:, or url:.`,
      code: 'INVALID_TARGET',
    };
  }

  const addedAt = typeof opts.now === 'string' && opts.now ? opts.now : new Date().toISOString();
  const hmCheck = validateRemoteHmCommand(opts.remoteHm);
  if (!hmCheck.ok) return { ok: false, error: hmCheck.error, code: 'INVALID_OPTION' };

  if (kind === 'ssh') {
    const check = validateSshHost(value);
    if (!check.ok) return { ok: false, error: check.error, code: 'INVALID_TARGET' };
    const nameCheck = validateFleetHostName(explicitName || deriveHostName('ssh', check.host));
    if (!nameCheck.ok) return { ok: false, error: nameCheck.error, code: 'INVALID_NAME' };
    return { ok: true, entry: { name: nameCheck.name, kind: 'ssh', host: check.host, remoteHm: hmCheck.remoteHm, addedAt } };
  }

  if (kind === 'wsl') {
    if (!value || value.startsWith('-') || !FLEET_DISTRO_RE.test(value)) {
      return { ok: false, error: `Invalid WSL distro name "${sanitizeRemoteString(value)}".`, code: 'INVALID_TARGET' };
    }
    const nameCheck = validateFleetHostName(explicitName || deriveHostName('wsl', value));
    if (!nameCheck.ok) return { ok: false, error: nameCheck.error, code: 'INVALID_NAME' };
    return { ok: true, entry: { name: nameCheck.name, kind: 'wsl', distro: value, remoteHm: hmCheck.remoteHm, addedAt } };
  }

  if (kind === 'docker') {
    if (!value || value.startsWith('-') || !FLEET_DOCKER_NAME_RE.test(value)) {
      return { ok: false, error: `Invalid Docker container name "${sanitizeRemoteString(value)}".`, code: 'INVALID_TARGET' };
    }
    const nameCheck = validateFleetHostName(explicitName || deriveHostName('docker', value));
    if (!nameCheck.ok) return { ok: false, error: nameCheck.error, code: 'INVALID_NAME' };
    return { ok: true, entry: { name: nameCheck.name, kind: 'docker', container: value, remoteHm: hmCheck.remoteHm, addedAt } };
  }

  // kind === 'url'
  let parsedUrl;
  try {
    parsedUrl = new URL(value);
  } catch {
    return { ok: false, error: `Invalid URL target "${sanitizeRemoteString(value)}". Expected url:https://<host>:<port>.`, code: 'INVALID_TARGET' };
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return { ok: false, error: `Unsupported URL protocol "${sanitizeRemoteString(parsedUrl.protocol)}". Use http:// or https://.`, code: 'INVALID_TARGET' };
  }
  if (parsedUrl.username || parsedUrl.password) {
    return { ok: false, error: 'Refusing to store credentials embedded in a fleet URL. Use --token-env or --token-file locally.', code: 'SECRET_IN_URL' };
  }
  if (parsedUrl.search || parsedUrl.hash) {
    return { ok: false, error: 'Fleet URLs must not include query parameters or fragments (use origin only, e.g. https://host:port).', code: 'INVALID_TARGET' };
  }
  if (parsedUrl.pathname && parsedUrl.pathname !== '/') {
    return { ok: false, error: 'Fleet URLs must specify an origin only with no path (e.g. https://host:port).', code: 'INVALID_TARGET' };
  }
  const allowInsecureHttp = Boolean(opts.allowInsecureHttp);
  if (parsedUrl.protocol === 'http:' && !isLoopbackUrlHost(parsedUrl.hostname) && !allowInsecureHttp) {
    return {
      ok: false,
      error: `Refusing to register non-loopback plaintext HTTP target "${parsedUrl.hostname}". Use https://, or pass --allow-insecure-http.`,
      code: 'INSECURE_HTTP',
    };
  }
  const tokenEnv = typeof opts.tokenEnv === 'string' && opts.tokenEnv.trim() ? opts.tokenEnv.trim() : DEFAULT_URL_TOKEN_ENV;
  if (!FLEET_ENV_VAR_RE.test(tokenEnv)) {
    return {
      ok: false,
      error: `Invalid --token-env variable name "${sanitizeRemoteString(tokenEnv)}". Use an HM_REMOTE_* variable name (e.g. HM_REMOTE_TOKEN or HM_REMOTE_STUDIO_TOKEN).`,
      code: 'INVALID_OPTION',
    };
  }
  const tokenFile = typeof opts.tokenFile === 'string' && opts.tokenFile.trim() ? path.resolve(opts.tokenFile.trim()) : undefined;
  const caFile = typeof opts.caFile === 'string' && opts.caFile.trim() ? path.resolve(opts.caFile.trim()) : undefined;
  const origin = `${parsedUrl.protocol}//${parsedUrl.host}`;
  const nameCheck = validateFleetHostName(explicitName || deriveHostName('url', parsedUrl.hostname));
  if (!nameCheck.ok) return { ok: false, error: nameCheck.error, code: 'INVALID_NAME' };

  /** @type {FleetHostEntry} */
  const entry = {
    name: nameCheck.name,
    kind: 'url',
    url: origin,
    tokenEnv,
    ...(tokenFile ? { tokenFile } : {}),
    ...(caFile ? { caFile } : {}),
    ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
    addedAt,
  };
  return { ok: true, entry };
}

/**
 * Format a FleetHostEntry back into its canonical `<kind>:<value>` target string.
 *
 * @param {FleetHostEntry} entry
 * @returns {string}
 */
export function formatFleetTargetSpec(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (entry.kind === 'ssh') return `ssh:${entry.host}`;
  if (entry.kind === 'wsl') return `wsl:${entry.distro}`;
  if (entry.kind === 'docker') return `docker:${entry.container}`;
  if (entry.kind === 'url') return `url:${entry.url}`;
  return '';
}

const currentUid = () => (typeof process.getuid === 'function' ? process.getuid() : null);

// Check both Owner AND effective write/replace ACEs across the Windows path chain in one PowerShell .NET call.
// - Skips InheritOnly ACEs (they do not grant rights on the directory itself).
// - On ancestor directories (e.g. `C:\`, `C:\Users`), only flags rights that can delete, rename, or re-ACL
//   an existing path component (`Delete | DeleteSubdirectoriesAndFiles | ChangePermissions | TakeOwnership`),
//   never sibling-creation rights (`CreateFiles`/`CreateDirectories`) that standard Windows roots grant.
// - On the target path itself (fleet dir or hosts.json), flags any write/append/delete/re-ACL right.
const WIN_TRUSTED_ACL_SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
$self = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$null = $trusted.Add($self)
foreach ($sid in @(${TRUSTED_WINDOWS_OWNER_SIDS.map((s) => `'${s}'`).join(', ')})) { $null = $trusted.Add($sid) }
$leafMask = 0x000D0156
$ancestorMask = 0x000D0040
$inheritOnly = [Security.AccessControl.PropagationFlags]::InheritOnly
$paths = @($env:HM_ACL_CHECK_PATHS -split "\`n" | Where-Object { $_ })
$leafIndex = $paths.Count - 1
$lines = @('self=' + $self)
for ($i = 0; $i -lt $paths.Count; $i++) {
  $p = $paths[$i]
  $mask = if ($i -eq $leafIndex) { $leafMask } else { $ancestorMask }
  try {
    $sec = [Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Access
    if ([IO.Directory]::Exists($p)) { $sd = [Security.AccessControl.DirectorySecurity]::new($p, $sec) }
    else { $sd = [Security.AccessControl.FileSecurity]::new($p, $sec) }
    $owner = $sd.GetOwner([Security.Principal.SecurityIdentifier]).Value
    $bad = ''
    foreach ($rule in $sd.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
      if (($rule.PropagationFlags -band $inheritOnly) -ne 0) { continue }
      $rights = [int]$rule.FileSystemRights
      if (($rights -band $mask) -eq 0) { continue }
      $sid = $rule.IdentityReference.Value
      if (-not $trusted.Contains($sid)) { $bad = $sid; break }
    }
    $lines += ('owner' + $i + '=' + $owner)
    $lines += ('badwriter' + $i + '=' + $bad)
  } catch {
    $lines += ('owner' + $i + '=?')
    $lines += ('badwriter' + $i + '=?')
  }
}
[Console]::Out.Write(($lines -join "\`n") + "\`n")
`;

const WIN_SID_RE = /^S-1-\d+(?:-\d+)+$/;

/**
 * Verify on Windows that `target` and every directory above it are owned by the current user or
 * LocalSystem/Administrators/TrustedInstaller AND grant write/modify/delete/ACL-change access ONLY
 * to those trusted SIDs. Fails closed if the check cannot run or any untrusted writer exists.
 *
 * @param {string} target
 * @param {{ realpath?: (p: string) => string, spawnSync?: any, resolveSystemRoot?: () => string | null }} [opts]
 */
export function assertWindowsPrivateAclChain(target, opts = {}) {
  const checked = windowsPathChain(target, opts.realpath);
  if (checked.some((p) => /[\r\n]/.test(p))) {
    throw Object.assign(new Error('Refusing a fleet registry path that contains a line break.'), {
      code: 'FLEET_REGISTRY_UNSAFE',
      exitCode: 1,
    });
  }
  const out = runTrustedPowerShell(WIN_TRUSTED_ACL_SCRIPT, {
    ...opts,
    env: { HM_ACL_CHECK_PATHS: checked.join('\n') },
  });
  const selfSid = out.get('self') || '';
  if (!WIN_SID_RE.test(selfSid)) {
    throw Object.assign(new Error('Could not determine the current Windows user SID for fleet registry verification.'), {
      code: 'FLEET_REGISTRY_UNSAFE',
      exitCode: 1,
    });
  }
  const trusted = new Set([selfSid.toUpperCase(), ...TRUSTED_WINDOWS_OWNER_SIDS.map((s) => s.toUpperCase())]);
  for (let i = 0; i < checked.length; i++) {
    const owner = (out.get(`owner${i}`) || '').toUpperCase();
    if (!WIN_SID_RE.test(owner) || !trusted.has(owner)) {
      throw Object.assign(
        new Error(`Fleet registry path "${checked[i]}" is owned by an untrusted Windows account (${owner || 'unknown'}).`),
        { code: 'FLEET_REGISTRY_UNSAFE', exitCode: 1 }
      );
    }
    const badWriter = out.get(`badwriter${i}`) || '';
    if (badWriter) {
      throw Object.assign(
        new Error(`Fleet registry path "${checked[i]}" grants write access to an untrusted Windows account (${badWriter}).`),
        { code: 'FLEET_REGISTRY_UNSAFE', exitCode: 1 }
      );
    }
  }
}

/**
 * Resolve the path to the local fleet registry file (`<configDir>/fleet/hosts.json`).
 * Uses a dedicated private `fleet/` subdirectory so existing config directories keep their own permissions.
 * Honors `opts.filePath` > `opts.configDir` > `HM_CONFIG_DIR` > default config dir (matching `src/config.js`).
 *
 * @param {{ filePath?: string, configDir?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {string}
 */
export function getFleetRegistryPath(opts = {}) {
  if (typeof opts.filePath === 'string' && opts.filePath.trim()) {
    return path.resolve(opts.filePath.trim());
  }
  if (typeof opts.configDir === 'string' && opts.configDir.trim()) {
    return path.join(path.resolve(opts.configDir.trim()), 'fleet', 'hosts.json');
  }
  const env = opts.env || process.env;
  const envDir = typeof env?.HM_CONFIG_DIR === 'string' ? env.HM_CONFIG_DIR.trim() : '';
  const baseDir = envDir ? path.resolve(envDir) : getConfigDir();
  return path.join(baseDir, 'fleet', 'hosts.json');
}

/**
 * Verify that an existing parent directory is a real, user-owned, non-group/world-writable directory
 * without mutating permissions of any pre-existing directory.
 *
 * @param {string} dirPath
 * @param {{ fsOps?: typeof fs, isWin?: boolean, winOps?: any }} [opts]
 */
function assertTrustedRegistryDir(dirPath, opts = {}) {
  const fsOps = opts.fsOps || fs;
  const isWin = opts.isWin ?? IS_WIN;
  let st;
  try {
    st = fsOps.lstatSync(dirPath);
  } catch (err) {
    if (/** @type {any} */ (err)?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw Object.assign(new Error(`Fleet registry directory "${dirPath}" must be a regular directory, not a symlink.`), {
      code: 'FLEET_REGISTRY_UNSAFE',
      exitCode: 1,
    });
  }
  if (isWin) {
    if (IS_WIN || opts.winOps) {
      assertWindowsPrivateAclChain(dirPath, { realpath: fsOps.realpathSync?.native || fsOps.realpathSync, ...opts.winOps });
    }
    return;
  }
  const uid = currentUid();
  if (uid !== null && st.uid !== uid) {
    throw Object.assign(new Error(`Fleet registry directory "${dirPath}" is owned by another user.`), {
      code: 'FLEET_REGISTRY_UNSAFE',
      exitCode: 1,
    });
  }
  if ((st.mode & 0o022) !== 0) {
    throw Object.assign(new Error(`Fleet registry directory "${dirPath}" is writable by other users.`), {
      code: 'FLEET_REGISTRY_UNSAFE',
      exitCode: 1,
    });
  }
  if (fsOps === fs && !isTrustedPathChain(dirPath, uid)) {
    throw Object.assign(new Error(`Fleet registry directory "${dirPath}" sits under a path another user can replace.`), {
      code: 'FLEET_REGISTRY_UNSAFE',
      exitCode: 1,
    });
  }
}

/**
 * Validate a persisted host entry loaded from disk.
 *
 * @param {any} raw
 * @returns {FleetHostEntry | null}
 */
function normalizeStoredHost(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.kind === 'ssh' && (typeof raw.host !== 'string' || !raw.host.trim())) return null;
  if (raw.kind === 'wsl' && (typeof raw.distro !== 'string' || !raw.distro.trim())) return null;
  if (raw.kind === 'docker' && (typeof raw.container !== 'string' || !raw.container.trim())) return null;
  if (raw.kind === 'url' && (typeof raw.url !== 'string' || !raw.url.trim())) return null;
  const spec = formatFleetTargetSpec(raw);
  if (!spec) return null;
  const parsed = parseFleetTargetSpec(spec, {
    name: typeof raw.name === 'string' ? raw.name : null,
    tokenEnv: typeof raw.tokenEnv === 'string' ? raw.tokenEnv : null,
    tokenFile: typeof raw.tokenFile === 'string' ? raw.tokenFile : null,
    caFile: typeof raw.caFile === 'string' ? raw.caFile : null,
    allowInsecureHttp: raw.allowInsecureHttp === true,
    remoteHm: typeof raw.remoteHm === 'string' ? raw.remoteHm : null,
    now: typeof raw.addedAt === 'string' && raw.addedAt ? raw.addedAt : undefined,
  });
  return parsed.ok ? parsed.entry : null;
}

/**
 * Read a bounded JSON file under the same ownership, path and ACL rules as the fleet registry.
 * @param {string} filePath
 * @param {{ fsOps?: typeof fs, isWin?: boolean, winOps?: any }} [opts]
 */
export function readTrustedFleetJson(filePath, opts = {}) {
  const fsOps = opts.fsOps || fs;
  const isWin = opts.isWin ?? IS_WIN;
  const parentDir = path.dirname(filePath);
  assertTrustedRegistryDir(parentDir, { fsOps, isWin, winOps: opts.winOps });

  let fd = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    try {
      fd = fsOps.openSync(filePath, flags);
    } catch (err) {
      const code = /** @type {any} */ (err)?.code;
      if (code === 'ENOENT') {
        return null;
      }
      if (code === 'ELOOP') {
        throw Object.assign(new Error(`Fleet registry "${filePath}" must be a regular file, not a symlink.`), {
          code: 'FLEET_REGISTRY_UNSAFE',
        });
      }
      throw err;
    }
    const st = fsOps.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_FLEET_REGISTRY_BYTES) {
      throw Object.assign(new Error(`Fleet registry "${filePath}" is not a valid bounded regular file.`), {
        code: 'FLEET_REGISTRY_INVALID',
      });
    }
    if (!fs.constants.O_NOFOLLOW) {
      const leaf = fsOps.lstatSync(filePath);
      if (leaf.isSymbolicLink() || !leaf.isFile()) {
        throw Object.assign(new Error(`Fleet registry "${filePath}" must be a regular file, not a symlink.`), {
          code: 'FLEET_REGISTRY_UNSAFE',
        });
      }
    }
    if (isWin && (IS_WIN || opts.winOps)) {
      assertWindowsPrivateAclChain(filePath, { realpath: fsOps.realpathSync?.native || fsOps.realpathSync, ...opts.winOps });
    }
    if (!isWin) {
      const uid = currentUid();
      if (uid !== null && st.uid !== uid) {
        throw Object.assign(new Error(`Fleet registry "${filePath}" is owned by another user.`), {
          code: 'FLEET_REGISTRY_UNSAFE',
        });
      }
      if ((st.mode & 0o022) !== 0) {
        throw Object.assign(new Error(`Fleet registry "${filePath}" must not be group- or world-writable.`), {
          code: 'FLEET_REGISTRY_UNSAFE',
        });
      }
    }
    const buf = Buffer.alloc(st.size + 1);
    let len = 0;
    let n = 0;
    do {
      n = fsOps.readSync(fd, buf, len, buf.length - len, null);
      len += n;
    } while (n > 0 && len < buf.length);
    if (len > MAX_FLEET_REGISTRY_BYTES) {
      throw Object.assign(new Error(`Fleet registry "${filePath}" exceeds size limit.`), {
        code: 'FLEET_REGISTRY_INVALID',
      });
    }
    const rawBytes = buf.subarray(0, len);
    const rawText = rawBytes.toString('utf8');
    const contentHash = crypto.createHash('sha256').update(rawBytes).digest('hex');
    /** @type {any} */
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw Object.assign(new Error(`Fleet registry "${filePath}" contains invalid JSON.`), {
        code: 'FLEET_REGISTRY_CORRUPT',
      });
    }
    return { parsed, contentHash };
  } finally {
    if (fd !== null) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // Ignore close error on read-only descriptor cleanup.
      }
    }
  }
}

/**
 * Read the local fleet host registry without waking any WSL distros or spawning subprocesses.
 * Rejects symlinks, unsafe ownership/write permissions, unsupported schema versions, and corrupt
 * entries via single-descriptor `O_NOFOLLOW` + `fstat`. Only `ENOENT` returns an empty registry.
 *
 * @param {{ filePath?: string, configDir?: string, env?: Record<string, string | undefined>, fsOps?: typeof fs, isWin?: boolean, winOps?: any }} [opts]
 * @returns {{ schemaVersion: number, hosts: FleetHostEntry[], filePath: string, hash: string | null }}
 */
export function readFleetRegistry(opts = {}) {
  const filePath = getFleetRegistryPath(opts);
  const file = readTrustedFleetJson(filePath, opts);
  if (!file) return { schemaVersion: FLEET_REGISTRY_SCHEMA_VERSION, hosts: [], filePath, hash: null };
  const { parsed, contentHash } = file;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.hosts)) {
    throw Object.assign(new Error(`Fleet registry "${filePath}" has an invalid structure.`), {
      code: 'FLEET_REGISTRY_CORRUPT',
    });
  }
  if (parsed.schemaVersion !== FLEET_REGISTRY_SCHEMA_VERSION) {
    throw Object.assign(
      new Error(
        `Fleet registry "${filePath}" uses unsupported schemaVersion ${String(parsed.schemaVersion)}; expected ${FLEET_REGISTRY_SCHEMA_VERSION}.`
      ),
      { code: 'FLEET_REGISTRY_UNSUPPORTED_VERSION' }
    );
  }
  if (parsed.hosts.length > MAX_FLEET_HOSTS) {
    throw Object.assign(
      new Error(`Fleet registry "${filePath}" exceeds maximum host count (${MAX_FLEET_HOSTS}).`),
      { code: 'FLEET_REGISTRY_CORRUPT' }
    );
  }
  const seen = new Set();
  /** @type {FleetHostEntry[]} */
  const hosts = [];
  for (let idx = 0; idx < parsed.hosts.length; idx++) {
    const normalized = normalizeStoredHost(parsed.hosts[idx]);
    if (!normalized) {
      throw Object.assign(new Error(`Fleet registry "${filePath}" contains an invalid host entry at index ${idx}.`), {
        code: 'FLEET_REGISTRY_CORRUPT',
      });
    }
    const key = normalized.name.toLowerCase();
    if (seen.has(key)) {
      throw Object.assign(new Error(`Fleet registry "${filePath}" contains duplicate host name "${normalized.name}".`), {
        code: 'FLEET_REGISTRY_CORRUPT',
      });
    }
    seen.add(key);
    hosts.push(normalized);
  }
  return {
    schemaVersion: FLEET_REGISTRY_SCHEMA_VERSION,
    hosts,
    filePath,
    hash: contentHash,
  };
}

/**
 * Find the nearest existing ancestor directory of `targetDir` so we can verify trust before creating subdirs.
 *
 * @param {string} targetDir
 * @param {typeof fs} fsOps
 * @returns {string | null}
 */
function findNearestExistingDir(targetDir, fsOps) {
  let cur = path.resolve(targetDir);
  while (cur) {
    try {
      fsOps.lstatSync(cur);
      return cur;
    } catch (err) {
      if (/** @type {any} */ (err)?.code !== 'ENOENT') throw err;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) return null;
    cur = parent;
  }
  return null;
}

/**
 * Atomically write the fleet host registry with mode 0600 inside its private `fleet/` directory,
 * without modifying permissions on any pre-existing directory.
 *
 * @param {FleetHostEntry[]} hosts
 * @param {{ filePath?: string, configDir?: string, env?: Record<string, string | undefined>, expectedHash?: string | null, fsOps?: typeof fs, isWin?: boolean, winOps?: any }} [opts]
 * @returns {string}
 * @feature config-writes
 * @boundary Writes the local fleet host registry (<configDir>/fleet/hosts.json) atomically with mode 0600 inside a private directory without altering permissions of existing parent directories, storing zero secrets or bearer tokens.
 */
export function writeFleetRegistry(hosts, opts = {}) {
  const fsOps = opts.fsOps || fs;
  const isWin = opts.isWin ?? IS_WIN;
  const filePath = getFleetRegistryPath(opts);
  const dir = path.dirname(filePath);
  const payload = {
    schemaVersion: FLEET_REGISTRY_SCHEMA_VERSION,
    hosts: [...hosts].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())),
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > MAX_FLEET_REGISTRY_BYTES) {
    throw Object.assign(
      new Error(`Fleet registry exceeds maximum size (${MAX_FLEET_REGISTRY_BYTES} bytes). Remove unused hosts before adding more.`),
      { code: 'FLEET_REGISTRY_TOO_LARGE', exitCode: 1 }
    );
  }
  const existingDir = lstatSafe(dir, fsOps);
  if (existingDir) {
    // Never chmod or reset ACLs on a pre-existing directory; verify ownership/safety and fail closed if unsafe.
    assertTrustedRegistryDir(dir, { fsOps, isWin, winOps: opts.winOps });
  } else {
    // Verify the existing ancestor chain BEFORE creating any new directory so another user cannot race creation.
    const ancestor = findNearestExistingDir(path.dirname(dir), fsOps);
    if (ancestor) {
      assertTrustedRegistryDir(ancestor, { fsOps, isWin, winOps: opts.winOps });
    }
    if (isWin) {
      ensurePrivateDir(dir, fsOps, true, opts.winOps || null);
    } else {
      fsOps.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Re-verify the created directory without path-based chmodSync (which could follow a replacement symlink).
      assertTrustedRegistryDir(dir, { fsOps, isWin: false });
    }
  }
  writeFileAtomic(filePath, serialized, {
    mode: 0o600,
    expectedHash: opts.expectedHash ?? null,
    tmpPrefix: '.hm-fleet',
    fsOps,
  });
  return filePath;
}

/**
 * Add (or replace with `force: true`) a named fleet host in `<configDir>/fleet.json`.
 *
 * @param {string} rawSpec
 * @param {{
 *   name?: string | null,
 *   tokenEnv?: string | null,
 *   tokenFile?: string | null,
 *   caFile?: string | null,
 *   allowInsecureHttp?: boolean,
 *   remoteHm?: string | null,
 *   force?: boolean,
 *   filePath?: string,
 *   configDir?: string,
 *   env?: Record<string, string | undefined>,
 *   fsOps?: typeof fs,
 *   isWin?: boolean,
 * }} [opts]
 * @returns {{ host: FleetHostEntry, updated: boolean, filePath: string }}
 */
export function addFleetHost(rawSpec, opts = {}) {
  const parsed = parseFleetTargetSpec(rawSpec, opts);
  if (!parsed.ok) {
    throw Object.assign(new Error(parsed.error), { code: parsed.code || 'INVALID_TARGET', exitCode: 2 });
  }
  const current = readFleetRegistry(opts);
  const key = parsed.entry.name.toLowerCase();
  const existingIdx = current.hosts.findIndex((h) => h.name.toLowerCase() === key);
  if (existingIdx !== -1 && !opts.force) {
    throw Object.assign(
      new Error(`Fleet host "${parsed.entry.name}" already exists. Pass --force to overwrite, or pick another name.`),
      { code: 'FLEET_HOST_EXISTS', exitCode: 1 }
    );
  }
  if (existingIdx === -1 && current.hosts.length >= MAX_FLEET_HOSTS) {
    throw Object.assign(new Error(`Fleet registry limit reached (${MAX_FLEET_HOSTS} hosts).`), {
      code: 'FLEET_LIMIT_REACHED',
      exitCode: 1,
    });
  }
  const nextHosts = [...current.hosts];
  if (existingIdx !== -1) nextHosts[existingIdx] = parsed.entry;
  else nextHosts.push(parsed.entry);

  const filePath = writeFleetRegistry(nextHosts, { ...opts, expectedHash: current.hash });
  return { host: parsed.entry, updated: existingIdx !== -1, filePath };
}

/**
 * List all registered fleet hosts (strictly local read; never wakes stopped WSL distros).
 *
 * @param {{ filePath?: string, configDir?: string, env?: Record<string, string | undefined>, fsOps?: typeof fs }} [opts]
 * @returns {{ hosts: FleetHostEntry[], filePath: string }}
 */
export function listFleetHosts(opts = {}) {
  const reg = readFleetRegistry(opts);
  return { hosts: reg.hosts, filePath: reg.filePath };
}

/**
 * Look up a registered fleet host by name (case-insensitive).
 *
 * @param {string} name
 * @param {{ filePath?: string, configDir?: string, env?: Record<string, string | undefined>, fsOps?: typeof fs }} [opts]
 * @returns {FleetHostEntry | null}
 */
export function getFleetHost(name, opts = {}) {
  const needle = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (!needle) return null;
  const reg = readFleetRegistry(opts);
  return reg.hosts.find((h) => h.name.toLowerCase() === needle) || null;
}

/**
 * Remove a registered fleet host by name (case-insensitive).
 *
 * @param {string} name
 * @param {{ filePath?: string, configDir?: string, env?: Record<string, string | undefined>, fsOps?: typeof fs, isWin?: boolean }} [opts]
 * @returns {{ removed: FleetHostEntry, filePath: string }}
 */
export function removeFleetHost(name, opts = {}) {
  const needle = typeof name === 'string' ? name.trim() : '';
  if (!needle) {
    throw Object.assign(new Error('Missing fleet host name to remove.'), { code: 'MISSING_ARG', exitCode: 2 });
  }
  const current = readFleetRegistry(opts);
  const idx = current.hosts.findIndex((h) => h.name.toLowerCase() === needle.toLowerCase());
  if (idx === -1) {
    throw Object.assign(new Error(`Fleet host "${sanitizeRemoteString(needle)}" not found.`), {
      code: 'FLEET_HOST_NOT_FOUND',
      exitCode: 1,
    });
  }
  const removed = current.hosts[idx];
  const nextHosts = current.hosts.filter((_, i) => i !== idx);
  const filePath = writeFleetRegistry(nextHosts, { ...opts, expectedHash: current.hash });
  return { removed, filePath };
}
